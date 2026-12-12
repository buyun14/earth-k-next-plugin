/**
 * 点歌 / 歌单
 *
 * 命令：
 *   #点歌 [网易云|qq] <歌名>     搜索并列出结果（默认音源见配置）
 *   #听 <序号>                   播放最近一次 #点歌 的第 N 首
 *   #播放 <歌名>                 直接播放搜到的第一首可播歌曲（#网易播放 强制网易云）
 *   #我的歌单                    查看自己的歌单
 *   #新增歌单 <歌名> / #去除歌单 <序号>
 *   #顺序播放 / #下一首 / #上一首 / #播歌单 <序号>
 *
 * 设计要点：
 *   - 搜索结果按用户存入会话（Redis），#听<序号> 不会串到别人的搜索结果
 *   - 音源可插拔：网易云（搜索 + 播放）、QQ（仅搜索，播放接口已失效）
 *   - 网易云 cookie 只从环境变量 EKN_MUSIC_NETEASE_COOKIE（或配置文件）读取。
 *     故意不提供聊天录入命令：云崽会在鉴权前把消息正文写进日志（lib/plugins/loader.js:310），
 *     在聊天里发 cookie 必然泄漏；#填写网易ck 只保留为「已废弃」提示。
 */
import plugin from '../../lib/plugin.js'
import { config } from '../../lib/config.js'
import { logger } from '../../lib/logger.js'
import { isFeatureEnabled, clearGateCache } from '../../lib/registry.js'
import { NeteaseProvider } from './netease.js'
import { QQProvider } from './qq.js'
import { session } from './session.js'
import { playlist } from './playlist.js'
import { sendSong } from './send.js'
import { MusicError, toUserMessage } from './errors.js'

const log = logger.child('music')

const SOURCE_ALIASES = {
  网易云: 'netease',
  网易: 'netease',
  netease: 'netease',
  qq: 'qq',
  酷狗: 'kugou',
  kugou: 'kugou',
}

/** 音源别名归一化：先精确匹配，再忽略大小写 */
function resolveAlias(alias) {
  if (!alias) return null
  return SOURCE_ALIASES[alias] ?? SOURCE_ALIASES[String(alias).toLowerCase()] ?? null
}

/** 模块级单例：云崽会为每条消息新建插件实例 */
const ctx = {
  providers: new Map(),
  cfg: {},
  // 搜索与播放分开计冷却：搜完立刻 #听<序号> 是正常流程，不能被搜索的冷却吞掉
  cooldown: { search: new Map(), play: new Map() },
  inflight: 0,
}

function setup() {
  const cfg = config.get('music', {}) ?? {}
  ctx.cfg = cfg
  ctx.providers = new Map([
    ['netease', new NeteaseProvider(cfg.netease)],
    ['qq', new QQProvider(cfg.qq)],
  ])
  clearGateCache()
}

setup()
config.onChange(setup)

function scopeOf(e) {
  if (e.group_id) return `group:${e.group_id}`
  if (e.user_id) return `user:${e.user_id}`
  return 'global'
}

function pickProvider(alias) {
  const id = alias ? resolveAlias(alias) : ctx.cfg.defaultSource || 'netease'
  if (!id) return { error: `未知音源「${alias}」，可用：网易云、qq` }
  if (id === 'kugou') return { error: '酷狗音源已下线（播放接口失效），请使用网易云' }

  const enabled = ctx.cfg.sources ?? ['netease']
  if (!enabled.includes(id)) return { error: `音源「${id}」未在配置中启用` }

  const provider = ctx.providers.get(id)
  return provider ? { provider } : { error: `音源「${id}」不可用` }
}

/**
 * 播放时的音源选择：显式指定（如 #网易播放）优先；
 * 否则默认音源不能播放时退到第一个可播音源，避免 #播放 / 歌单播放落到只能搜索的 QQ。
 */
function pickPlayableProvider(alias) {
  if (alias) return pickProvider(alias)

  const preferred = pickProvider()
  if (preferred.error || preferred.provider.canPlay) return preferred

  for (const id of ctx.cfg.sources ?? []) {
    const provider = ctx.providers.get(id)
    if (provider?.canPlay) return { provider, fallbackFrom: preferred.provider.label }
  }
  return { error: '当前没有可播放的音源（QQ 仅支持搜索），请发送 #点歌 网易云 <歌名> 后用 #听<序号> 播放' }
}

/** 网易云 cookie：环境变量优先（配置层已处理），不读聊天记录、不落日志 */
function neteaseCookie() {
  return config.get('music.netease.cookie', '') || ''
}

function hitCooldown(e, bucket) {
  const seconds = Number(ctx.cfg.limit?.userCooldown || 0)
  if (seconds <= 0 || !e.user_id) return true

  const map = ctx.cooldown[bucket]
  const now = Date.now()
  const key = String(e.user_id)
  if ((map.get(key) ?? 0) > now) return false
  map.set(key, now + seconds * 1000)

  if (map.size > 2000) {
    for (const [id, until] of map) if (until <= now) map.delete(id)
  }
  return true
}

/** 业务错误（无 cookie、无版权等）是预期内的提示，只记 debug；其余异常记 warn 便于排查 */
function reportError(err) {
  if (err instanceof MusicError) log.debug(`音乐操作提示：${err.message}`)
  else log.warn('音乐操作失败', err)
}

/** 只做功能开关与异常兜底，用于歌单增删查这类轻量命令 */
async function guard(e, fn) {
  if (!(await isFeatureEnabled('music', scopeOf(e)))) return
  try {
    return await fn()
  } catch (err) {
    reportError(err)
    return e.reply(toUserMessage(err), true)
  }
}

/** 开关 + 冷却 + 并发上限 + 异常兜底，用于搜索与播放 */
async function run(e, fn, bucket = 'play') {
  if (!(await isFeatureEnabled('music', scopeOf(e)))) return
  if (!hitCooldown(e, bucket)) return

  const maxConcurrent = Number(ctx.cfg.limit?.maxConcurrent || 0)
  if (maxConcurrent > 0 && ctx.inflight >= maxConcurrent) {
    return e.reply('正在处理上一首，请稍等~', true)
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

async function playSong(e, sourceId, song) {
  const provider = ctx.providers.get(sourceId)
  if (!provider) throw new MusicError('音源不可用')

  const auth = sourceId === 'netease' ? { cookie: neteaseCookie() } : {}
  const audio = await provider.play(song, auth)
  await sendSong(e, {
    song,
    audio,
    withInfo: ctx.cfg.send?.withInfo !== false,
    maxBytes: Number(ctx.cfg.send?.maxBytes || 0),
  })
}

/** 直接播放时最多尝试几首候选（遇到无版权 / 会员歌曲自动换下一首） */
function candidateCount() {
  return Math.max(1, Number(ctx.cfg.play?.candidates || 3))
}

/** 依次尝试候选，只跳过「无版权 / 会员」这类可预期的失败，其余异常直接抛出 */
async function playFirstPlayable(e, provider, songs) {
  let lastError
  for (const song of songs) {
    try {
      return await playSong(e, provider.id, song)
    } catch (err) {
      if (!err?.skip) throw err
      lastError = err
    }
  }
  throw lastError ?? new MusicError('没有可播放的歌曲')
}

/** 歌单播放：按歌名搜第一首可播的 */
async function playByKeyword(e, keyword, position, total) {
  const { provider, error, fallbackFrom } = pickPlayableProvider()
  if (error) return e.reply(error)

  const songs = await provider.search(keyword, { limit: candidateCount() })
  if (!songs.length) return e.reply(`歌单第 ${position + 1} 首「${keyword}」没搜到，已跳过`)

  const note = fallbackFrom ? `（默认音源 ${fallbackFrom} 不支持播放，已改用 ${provider.label}）` : ''
  await e.reply(`正在播放歌单 ${position + 1}/${total}：${keyword}${note}`)
  return await playFirstPlayable(e, provider, songs)
}

export default class Music extends plugin {
  constructor() {
    super({
      name: '[土块Next]点歌',
      dsc: '点歌与歌单',
      event: 'message',
      priority: 1000,
      rule: [
        { reg: '^#?点歌\\s*(网易云|网易|netease|qq|QQ|酷狗|kugou)?\\s*(.*)$', fnc: 'search' },
        { reg: '^#?听\\s*(\\d+)$', fnc: 'playIndex' },
        { reg: '^#?(网易)?播放\\s*(.*)$', fnc: 'playDirect' },
        { reg: '^#?我的歌单$', fnc: 'showPlaylist' },
        { reg: '^#?新增歌单\\s*(.+)$', fnc: 'addPlaylist' },
        { reg: '^#?去除歌单\\s*(\\d+)$', fnc: 'removePlaylist' },
        { reg: '^#?(顺序播放|下一首|上一首)$', fnc: 'playPlaylist' },
        { reg: '^#?播歌单\\s*(\\d+)$', fnc: 'playPlaylistAt' },
        // 已废弃：只提示、不保存（聊天内容会进宿主日志）
        { reg: '^#?填写网易ck(?:\\s*(.*))?$', fnc: 'cookieDeprecated' },
      ],
    })
  }

  async search(e) {
    return await run(
      e,
      async () => {
        const match = e.msg.match(/^#?点歌\s*(网易云|网易|netease|qq|QQ|酷狗|kugou)?\s*(.*)$/i)
        const keyword = (match?.[2] ?? '').trim()
        if (!keyword) return e.reply('请发送 #点歌 <歌名>，例如：#点歌 晴天')

        const { provider, error } = pickProvider(match?.[1])
        if (error) return e.reply(error)

        const pageSize = Number(ctx.cfg.list?.pageSize || 10)
        // 个别后端会忽略 limit（QQ 固定返回 30 条），这里统一截断，避免刷屏
        const songs = (await provider.search(keyword, { limit: pageSize })).slice(0, pageSize)
        if (!songs.length) return e.reply(`没有找到与「${keyword}」相关的歌曲`)

        await session.save(
          e.user_id,
          { keyword, source: provider.id, songs },
          Number(ctx.cfg.search?.sessionTtl || 600),
        )

        // 不能播放的音源（QQ）必须把链接给出来，否则「仅提供链接」就是空话
        const lines = songs.map((song, index) => {
          const head = `${index + 1}. ${song.name}${song.artist ? ` - ${song.artist}` : ''}`
          return provider.canPlay ? head : `${head}\n   ${song.link}`
        })
        const tip = provider.canPlay
          ? '回复 #听<序号> 播放，例如 #听1'
          : `${provider.label} 音源暂不支持直接播放，请点击上面的链接试听`
        return e.reply(`「${keyword}」找到 ${songs.length} 首（${provider.label}）：\n${lines.join('\n')}\n${tip}`)
      },
      'search',
    )
  }

  async playIndex(e) {
    return await run(e, async () => {
      const index = Number.parseInt(e.msg.replace(/^#?听\s*/, ''), 10)
      const data = await session.load(e.user_id)
      if (!data) return e.reply('没有可播放的搜索结果，请先发送 #点歌 <歌名>')

      const song = data.songs[index - 1]
      if (!song) return e.reply(`序号超出范围（1~${data.songs.length}）`)

      const provider = ctx.providers.get(data.source)
      if (provider && !provider.canPlay) {
        return e.reply(`${provider.label} 音源暂不支持直接播放，可点击链接试听：\n${song.link}`)
      }
      return await playSong(e, data.source, song)
    })
  }

  async playDirect(e) {
    return await run(e, async () => {
      const match = e.msg.match(/^#?(网易)?播放\s*(.*)$/)
      const keyword = (match?.[2] ?? '').trim()
      if (!keyword) return e.reply('请发送 #播放 <歌名>，例如：#播放 晴天')

      // #网易播放 明确要求网易云；#播放 在默认音源不可播时自动换可播音源
      const { provider, error, fallbackFrom } = pickPlayableProvider(match?.[1] ? '网易云' : undefined)
      if (error) return e.reply(error)
      if (fallbackFrom) await e.reply(`默认音源 ${fallbackFrom} 不支持播放，已改用 ${provider.label}`)

      const songs = await provider.search(keyword, { limit: candidateCount() })
      if (!songs.length) return e.reply(`没有找到与「${keyword}」相关的歌曲`)

      return await playFirstPlayable(e, provider, songs)
    })
  }

  async showPlaylist(e) {
    return await guard(e, async () => {
      const list = await playlist.list(e.user_id)
      if (!list.length) return e.reply('你的歌单还是空的，发送 #新增歌单 <歌名> 添加')

      const pageSize = Number(ctx.cfg.list?.playlistPageSize || 20)
      const shown = list.slice(0, pageSize)
      const lines = shown.map((name, index) => `${index + 1}. ${name}`)
      const more = list.length > shown.length ? `\n…… 共 ${list.length} 首` : ''
      return e.reply(
        `你的歌单：\n${lines.join('\n')}${more}\n#播歌单 <序号> 播放，#顺序播放 / #下一首 / #上一首 切换`,
      )
    })
  }

  async addPlaylist(e) {
    return await guard(e, async () => {
      const name = e.msg.replace(/^#?新增歌单\s*/, '').trim()
      const result = await playlist.add(e.user_id, name)
      if (!result.ok) return e.reply(result.reason)
      return e.reply(`已加入歌单：${result.song}（共 ${result.size} 首）`)
    })
  }

  async removePlaylist(e) {
    return await guard(e, async () => {
      const index = Number.parseInt(e.msg.replace(/^#?去除歌单\s*/, ''), 10)
      const result = await playlist.remove(e.user_id, index)
      if (!result.ok) return e.reply(result.reason)
      return e.reply(`已从歌单移除：${result.song}（剩余 ${result.size} 首）`)
    })
  }

  async playPlaylist(e) {
    return await run(e, async () => {
      const action = e.msg.replace(/^#?/, '')
      const list = await playlist.list(e.user_id)
      if (!list.length) return e.reply('你的歌单还是空的，发送 #新增歌单 <歌名> 添加')

      let cursor = Math.min(await playlist.cursor(e.user_id), list.length - 1)
      if (action === '下一首') cursor = (cursor + 1) % list.length
      else if (action === '上一首') cursor = (cursor - 1 + list.length) % list.length

      await playlist.setCursor(e.user_id, cursor)
      return await playByKeyword(e, list[cursor], cursor, list.length)
    })
  }

  async playPlaylistAt(e) {
    return await run(e, async () => {
      const index = Number.parseInt(e.msg.replace(/^#?播歌单\s*/, ''), 10)
      const list = await playlist.list(e.user_id)
      if (!list.length) return e.reply('你的歌单还是空的，发送 #新增歌单 <歌名> 添加')
      if (!Number.isInteger(index) || index < 1 || index > list.length) {
        return e.reply(`序号超出范围（1~${list.length}）`)
      }

      await playlist.setCursor(e.user_id, index - 1)
      return await playByKeyword(e, list[index - 1], index - 1, list.length)
    })
  }

  /**
   * 已废弃：云崽会在鉴权前把消息正文写进日志（lib/plugins/loader.js:310），
   * 在聊天里发 cookie 必然泄漏，所以这里只提示，不保存、不回显、不记日志。
   */
  async cookieDeprecated(e) {
    return e.reply(
      [
        '出于安全考虑，#填写网易ck 已取消：聊天内容会进入机器人日志，cookie 必然泄漏。',
        '请改用环境变量 EKN_MUSIC_NETEASE_COOKIE（写入后重启生效）。',
        '如果你刚才发送了真实 cookie，请尽快在网易云退出登录并重新登录，使其失效。',
      ].join('\n'),
      true,
    )
  }
}
