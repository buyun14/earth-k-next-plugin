/**
 * 小功能：弹琴 / 今日运势 / 表情合成
 *
 * 命令：
 *   #钢琴 <简谱>                弹一段（乐器与音调见 #弹琴帮助）
 *   #弹琴帮助                   乐器、音调、时值与倍速说明
 *   #今日运势                   今日运势
 *   #开启表情合成 / #关闭表情合成           当前群（或私聊），需群管
 *   #全局开启表情合成 / #全局关闭表情合成   全局，需主人
 *   直接发送两个表情             合成表情（需开启）
 *
 * 相对旧版（apps/LittleTool.js）的改动：
 *   - 规则不再用带 g 标志的正则：云崽用 reg.test() 匹配，lastIndex 会让规则隔一次失效
 *   - 弹琴在渲染前就校验乐谱、音源与倍速，旧版解析失败会直接抛 TypeError
 *   - 弹琴合成改为逐采样对齐起音 + 按时值截断淡出 + 限幅，快音不再被吞，尾音不再侵入休止
 *   - 弹琴输出改为每次独立的临时文件，旧版共用 resources/output2.mp3，并发会互相覆盖
 *   - 表情合成改用字素切分，并走 HTTP 底座（超时 / 体积上限 / 结果校验）
 *   - 今日运势的兜底接口纳入统一重试链路，旧版兜底失败会把异常冒到事件循环
 *   - 旧版 #酷我 依赖 e.bot.sendOidb 发分享卡片，在 OneBot / Milky 适配器下从未生效，
 *     点歌功能已重写，这里不再保留
 */
import fs from 'node:fs'
import path from 'node:path'
import plugin from '../../lib/plugin.js'
import { config, paths } from '../../lib/config.js'
import { logger } from '../../lib/logger.js'
import { isFeatureEnabled, setFeatureEnabled, clearGateCache } from '../../lib/registry.js'
import { ToolsError, toUserMessage } from './errors.js'
import { toImage, toRecord, isSendError } from './send.js'
import {
  INSTRUMENTS,
  INSTRUMENT_NAMES,
  parseScore,
  resolveNotes,
  prepareOutput,
  renderScore,
  scheduleCleanup,
  sweepTemp,
} from './piano.js'
import { fetchFortune, formatFortune } from './fortune.js'
import { matchTwoEmojis, fetchEmojiMix } from './emojimix.js'

const log = logger.child('tools')

const PIANO_RE = new RegExp(`^#(${INSTRUMENT_NAMES.join('|')})\\s*(.*)$`)
const FORTUNE_RE = /^#今日运势$/

/** 模块级单例：云崽会为每条消息新建插件实例，共享状态必须放在这里 */
const ctx = {
  cfg: {},
  cooldown: new Map(),
  inflight: 0,
}

function setup() {
  ctx.cfg = config.get('tools', {}) ?? {}
  clearGateCache()
}

setup()
config.onChange(setup)

function scopeOf(e) {
  if (e.group_id) return `group:${e.group_id}`
  if (e.user_id) return `user:${e.user_id}`
  return 'global'
}

function sampleDir() {
  const custom = String(ctx.cfg.piano?.sampleDir ?? '').trim()
  return custom || path.join(paths.root, 'resources', 'tanqin')
}

function tempDir() {
  const custom = String(ctx.cfg.piano?.tempDir ?? '').trim()
  return custom || path.join(paths.root, 'temp', 'piano')
}

/** 配置里的数值：非数字或非正数时回落到默认值，避免把 0 / NaN 传给解析器与 ffmpeg */
function positive(value, fallback) {
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : fallback
}

/** 冷却判定：命中则返回 false，并顺手清理过期条目 */
function hitCooldown(e, bucket) {
  const seconds = Number(ctx.cfg.limit?.userCooldown || 0)
  if (seconds <= 0 || !e.user_id) return true

  const now = Date.now()
  const key = `${bucket}:${e.user_id}`
  if ((ctx.cooldown.get(key) ?? 0) > now) return false
  ctx.cooldown.set(key, now + seconds * 1000)

  if (ctx.cooldown.size > 2000) {
    for (const [id, until] of ctx.cooldown) if (until <= now) ctx.cooldown.delete(id)
  }
  return true
}

/** 业务错误是预期内的提示，只记 debug；其余异常记 warn 便于排查 */
function reportError(err) {
  if (err instanceof ToolsError) log.debug(`小功能提示：${err.message}${err.detail ? `（${err.detail}）` : ''}`)
  else log.warn('小功能执行失败', err)
}

/** 只做功能开关与异常兜底，用于帮助这类轻量命令 */
async function guard(e, fn) {
  if (!(await isFeatureEnabled('tools', scopeOf(e)))) return
  try {
    return await fn()
  } catch (err) {
    reportError(err)
    return e.reply(toUserMessage(err), true)
  }
}

/** 子功能开关 + 冷却 + 并发上限 + 异常兜底 */
async function run(e, bucket, fn) {
  if (!(await isFeatureEnabled('tools', scopeOf(e)))) return
  if (ctx.cfg[bucket]?.enable === false) return
  if (!hitCooldown(e, bucket)) return

  const maxConcurrent = Number(ctx.cfg.limit?.maxConcurrent || 0)
  if (maxConcurrent > 0 && ctx.inflight >= maxConcurrent) {
    return e.reply('正在处理上一条，请稍等~', true)
  }

  ctx.inflight++
  try {
    return await fn()
  } catch (err) {
    reportError(err)
    return e.reply(toUserMessage(err), true)
  } finally {
    ctx.inflight--
  }
}

export default class Tools extends plugin {
  constructor() {
    super({
      name: '[土块Next]小功能',
      dsc: '弹琴、今日运势与表情合成',
      event: 'message',
      priority: 9000,
      rule: [
        { reg: `^#(${INSTRUMENT_NAMES.join('|')})\\s*(.*)$`, fnc: 'play' },
        { reg: '^#弹琴帮助$', fnc: 'pianoHelp' },
        { reg: '^#今日运势$', fnc: 'fortune' },
        { reg: '^#全局(开启|关闭)表情合成$', fnc: 'toggleEmojiMixAll', permission: 'master' },
        { reg: '^#(开启|关闭)表情合成$', fnc: 'toggleEmojiMix', permission: 'admin' },
      ],
    })
  }

  async play(e) {
    return await run(e, 'piano', async () => {
      const match = e.msg.match(PIANO_RE)
      const label = match?.[1]
      const score = match?.[2] ?? ''
      if (!label || !INSTRUMENTS[label]) throw new ToolsError('未知乐器')

      const cfg = ctx.cfg.piano ?? {}
      const parsed = parseScore(score, {
        defaultBpm: positive(cfg.defaultBpm, 100),
        minBpm: positive(cfg.minBpm, 30),
        maxBpm: positive(cfg.maxBpm, 300),
        maxNotes: positive(cfg.maxNotes, 120),
        tailBeats: positive(cfg.tailBeats, 1),
      })
      const notes = resolveNotes(parsed, {
        sampleDir: sampleDir(),
        instrument: INSTRUMENTS[label],
        label,
      })

      await e.reply(`好嘞，开始弹${label}，共 ${notes.length} 个音符，约 ${Math.ceil(parsed.totalMs / 1000)} 秒`)

      const dir = tempDir()
      sweepTemp(dir)
      const outFile = prepareOutput(dir)
      try {
        const { size } = await renderScore({
          notes,
          totalMs: parsed.totalMs,
          outFile,
          ffmpegPath: String(cfg.ffmpegPath || 'ffmpeg'),
          timeout: positive(cfg.timeout, 60000),
          sampleRate: positive(cfg.sampleRate, 44100),
          bitrate: String(cfg.bitrate || '64k'),
          limit: positive(cfg.limit, 0.89),
          fadeMs: positive(cfg.fadeMs, 8),
        })

        const maxBytes = Number(cfg.maxBytes || 0)
        if (maxBytes && size > maxBytes) {
          throw new ToolsError(`音频 ${(size / 1048576).toFixed(1)}MB 超出上限，请减少音符`)
        }

        const result = await e.reply(toRecord(outFile))
        if (isSendError(result)) return e.reply('语音发送失败，请稍后再试', true)
      } finally {
        scheduleCleanup(outFile, Number(cfg.keepSeconds || 60) * 1000)
      }
    })
  }

  async pianoHelp(e) {
    return await guard(e, async () =>
      e.reply(
        [
          `可弹的乐器：${INSTRUMENT_NAMES.join('、')}`,
          '音调：-1 ~ -7、0、1 ~ 7、+1 ~ +7（钢琴额外支持 ++1 ~ ++7）',
          '时值：音符后加 _ 间隔减半，__ 四分之一，___ 八分之一',
          '分隔：空格或逗号',
          '倍速：末尾加 |BPM，例如 #钢琴1 2 3|200（默认 100）',
          '示例：#钢琴1 2 3 1 1 2 3 1',
        ].join('\n'),
      ),
    )
  }

  async fortune(e) {
    return await run(e, 'fortune', async () => {
      if (!FORTUNE_RE.test(e.msg)) return
      const data = await fetchFortune(e.user_id, ctx.cfg.fortune ?? {})
      const parts = []
      const at = globalThis.segment?.at?.(e.user_id)
      if (at) parts.push(at, '\n')
      parts.push(formatFortune(data))
      return e.reply(parts)
    })
  }

  async toggleEmojiMix(e) {
    return await this.toggle(e, e.msg.includes('开启'), scopeOf(e))
  }

  async toggleEmojiMixAll(e) {
    return await this.toggle(e, e.msg.includes('开启'), 'global')
  }

  async toggle(e, value, scope) {
    await setFeatureEnabled('emojimix', scope, value)
    const where = scope === 'global' ? '全局' : scope.startsWith('group:') ? '本群' : '当前会话'
    return e.reply(`表情合成已${value ? '开启' : '关闭'}（${where}）`)
  }

  /**
   * 两个表情直接触发。云崽对每个插件的每条消息都会调用 accept，
   * 所以这里必须便宜且不能抛异常（loader 不捕获 accept 的错误）。
   */
  async accept(e) {
    try {
      if (!e?.msg) return
      const cfg = ctx.cfg.emojimix ?? {}
      if (cfg.enable === false) return
      if (e.isPrivate && cfg.allowPrivate === false) return

      const pair = matchTwoEmojis(e.msg)
      if (!pair) return

      return await run(e, 'emojimix', async () => {
        if (!(await isFeatureEnabled('emojimix', scopeOf(e)))) return
        const result = await fetchEmojiMix(pair, cfg)
        if (result.unsupported) {
          log.debug(`表情合成不支持 ${pair.join('')}：${result.reason}`)
          return
        }
        return e.reply(toImage(result.buffer))
      })
    } catch (err) {
      reportError(err)
      return e.reply(toUserMessage(err), true)
    }
  }
}

/** 供冒烟测试与排查使用：当前生效的音源目录 */
export function currentSampleDir() {
  return sampleDir()
}

/** 供冒烟测试使用：确认音源目录里有哪些乐器可用 */
export function availableInstruments() {
  const dir = sampleDir()
  return INSTRUMENT_NAMES.filter(label => fs.existsSync(path.join(dir, INSTRUMENTS[label])))
}
