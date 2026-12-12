/**
 * 弹琴：把简谱合成为一段语音
 *
 * 命令：
 *   #钢琴 <简谱>                弹一段（乐器与音调见 #弹琴帮助）
 *   #弹琴帮助                   乐器、音调、时值与倍速说明
 *   #开启弹琴 / #关闭弹琴               当前群（或私聊），需群管
 *   #全局开启弹琴 / #全局关闭弹琴       全局，需主人
 *
 * 合成方式见 synth.js：逐采样对齐起音 + 按时值淡出 + 限幅后发 MP3。
 * 开关在 features.piano，冷却与并发在 piano.limit。
 */
import fs from 'node:fs'
import path from 'node:path'
import plugin from '../../lib/plugin.js'
import { config, paths } from '../../lib/config.js'
import { logger } from '../../lib/logger.js'
import { clearGateCache } from '../../lib/registry.js'
import { createGuard, scopeOf, applyToggle } from '../../lib/guard.js'
import { FriendlyError } from '../../lib/errors.js'
import { toRecord, isSendError } from '../../lib/send.js'
import {
  INSTRUMENTS,
  INSTRUMENT_NAMES,
  parseScore,
  resolveNotes,
  prepareOutput,
  renderScore,
  scheduleCleanup,
  sweepTemp,
} from './synth.js'

const NAME = 'piano'
const LABEL = '弹琴'
const log = logger.child(NAME)

const PIANO_RE = new RegExp(`^#(${INSTRUMENT_NAMES.join('|')})\\s*(.*)$`)

/** 模块级单例：云崽会为每条消息新建插件实例，共享状态必须放在这里 */
const ctx = {
  cfg: {},
}

const { run, guard } = createGuard({ name: NAME, log })

function setup() {
  ctx.cfg = config.get(NAME, {}) ?? {}
  clearGateCache()
}

setup()
config.onChange(setup)

function sampleDir() {
  const custom = String(ctx.cfg.sampleDir ?? '').trim()
  return custom || path.join(paths.root, 'resources', 'tanqin')
}

function tempDir() {
  const custom = String(ctx.cfg.tempDir ?? '').trim()
  return custom || path.join(paths.root, 'temp', 'piano')
}

/** 配置里的数值：非数字或非正数时回落到默认值，避免把 0 / NaN 传给解析器与 ffmpeg */
function positive(value, fallback) {
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : fallback
}

export default class Piano extends plugin {
  constructor() {
    super({
      name: '[土块Next]弹琴',
      dsc: '把简谱合成为语音',
      event: 'message',
      priority: 9000,
      rule: [
        { reg: `^#(${INSTRUMENT_NAMES.join('|')})\\s*(.*)$`, fnc: 'play' },
        { reg: '^#弹琴帮助$', fnc: 'help' },
        { reg: '^#(开启|关闭)弹琴$', fnc: 'toggle', permission: 'admin' },
        { reg: '^#全局(开启|关闭)弹琴$', fnc: 'toggleAll', permission: 'master' },
      ],
    })
  }

  async play(e) {
    return await run(e, async () => {
      const match = e.msg.match(PIANO_RE)
      const label = match?.[1]
      const score = match?.[2] ?? ''
      if (!label || !INSTRUMENTS[label]) throw new FriendlyError('未知乐器')

      const cfg = ctx.cfg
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
          limit: positive(cfg.peakLimit, 0.89),
          fadeMs: positive(cfg.fadeMs, 8),
        })

        const maxBytes = Number(cfg.maxBytes || 0)
        if (maxBytes && size > maxBytes) {
          throw new FriendlyError(`音频 ${(size / 1048576).toFixed(1)}MB 超出上限，请减少音符`)
        }

        const result = await e.reply(toRecord(outFile))
        if (isSendError(result)) return e.reply('语音发送失败，请稍后再试', true)
      } finally {
        scheduleCleanup(outFile, positive(cfg.keepSeconds, 60) * 1000)
      }
    })
  }

  async help(e) {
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

  async toggle(e) {
    return await applyToggle(e, { name: NAME, label: LABEL, value: e.msg.includes('开启'), scope: scopeOf(e) })
  }

  async toggleAll(e) {
    return await applyToggle(e, { name: NAME, label: LABEL, value: e.msg.includes('开启'), scope: 'global' })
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
