/**
 * 表情包功能
 *
 * 触发方式：消息以某个表情的关键词开头（目录来自后端，运行时拉取）。
 * 命令：
 *   #表情开启 / #表情关闭           当前群（或私聊）维度，需群管
 *   #表情全局开启 / #表情全局关闭   全局，需主人
 *   #表情列表 [关键词]              渲染列表图
 *   #表情搜索 <关键词>              文本列出匹配项
 *   #表情状态                       服务、目录与开关状态
 *   #表情刷新                       强制重拉目录，需主人
 *
 * 消息钩子的三条约定：
 *   1. 先做纯内存关键词匹配，命中后才读存储；不命中的消息不碰 Redis。
 *   2. 整体 try/catch，任何异常都只记日志并返回 false——
 *      云崽的 accept 循环没有 try/catch，抛错会中断后续插件的消息处理。
 *   3. 目录为空时按退避间隔重试（30s → 5min），目录过期时后台刷新，
 *      两者都不阻塞当前消息，也不依赖「只试一次」的开关。
 */
import plugin from '../../lib/plugin.js'
import { config } from '../../lib/config.js'
import { logger } from '../../lib/logger.js'
import { store } from '../../lib/store.js'
import { isFeatureEnabled, setFeatureEnabled, clearGateCache } from '../../lib/registry.js'
import { MemeClient, fetchFirstImage } from './client.js'
import { Catalog } from './catalog.js'
import { buildArgs } from './args.js'

const log = logger.child('emoticon')

const qlogo = uin => `https://q2.qlogo.cn/headimg_dl?dst_uin=${uin}&spec=5`

/** 目录拉取失败后的重试退避：30s 起，翻倍，上限 5 分钟（内部常量，不进配置文件） */
const RETRY_BASE_MS = 30_000
const RETRY_MAX_MS = 300_000
/** ignorePrefix 配置非法时的兜底 */
const DEFAULT_IGNORE_PREFIX = ['#', '/']

/**
 * 模块级单例：云崽会为每条消息新建插件实例，共享状态必须放在这里。
 * 这里只有对象构造，没有网络请求，不会拖慢启动。
 */
const ctx = {
  client: null,
  catalog: null,
  cfg: {},
  ignorePrefix: DEFAULT_IGNORE_PREFIX,
  inflight: 0,
  cooldown: { group: new Map(), user: new Map() },
  /** 目录为空 / 已过期时的后台拉取：退避间隔、下次允许时间、是否进行中 */
  retry: { delay: RETRY_BASE_MS, at: 0, running: false },
}

/** ignorePrefix 必须是字符串数组，否则回退默认值（避免对字符串调用 .some 抛 TypeError） */
export function ignorePrefixOf(match) {
  const list = match?.ignorePrefix
  if (Array.isArray(list)) return list.filter(item => typeof item === 'string' && item)
  if (list !== undefined) {
    log.warn(
      `emoticon.match.ignorePrefix 应为字符串数组（当前 ${typeof list}），已按默认 ${JSON.stringify(DEFAULT_IGNORE_PREFIX)} 处理`,
    )
  }
  return DEFAULT_IGNORE_PREFIX
}

function setup() {
  const cfg = config.get('emoticon', {}) ?? {}
  ctx.cfg = cfg
  ctx.client = new MemeClient(cfg.api)
  ctx.catalog = new Catalog({ client: ctx.client, ...(cfg.catalog ?? {}) })
  ctx.ignorePrefix = ignorePrefixOf(cfg.match)
  ctx.retry = { delay: RETRY_BASE_MS, at: 0, running: false }
  clearGateCache()
}

setup()
config.onChange(() => {
  setup()
  // 新建的目录实例内存索引是空的，后台重新拉一次（命中缓存时很快）
  kickCatalog()
})

/**
 * 取一份运行时快照：单次请求内始终用同一份目录、客户端与配置。
 *
 * accept / render 中间要 await（读开关、取头像、下载图片），期间若发生配置热重载，
 * 直接读 ctx 会把「旧目录匹配出的 key」发给「新后端」，目录与渲染端就错配了。
 */
function snapshot() {
  return { catalog: ctx.catalog, client: ctx.client, cfg: ctx.cfg, ignorePrefix: ctx.ignorePrefix }
}

function scopeOf(e) {
  if (e.group_id) return `group:${e.group_id}`
  if (e.user_id) return `user:${e.user_id}`
  return 'global'
}

function toImage(buffer) {
  const segment = globalThis.segment
  return typeof segment?.image === 'function' ? segment.image(buffer) : { type: 'image', file: buffer }
}

/** 冷却判定：命中则返回 false，并顺手清理过期条目 */
function hitCooldown(e, limit) {
  const now = Date.now()
  const groupCooldown = Number(limit.groupCooldown || 0) * 1000
  const userCooldown = Number(limit.userCooldown || 0) * 1000

  if (groupCooldown > 0 && e.group_id) {
    if ((ctx.cooldown.group.get(e.group_id) ?? 0) > now) return false
    ctx.cooldown.group.set(e.group_id, now + groupCooldown)
  }
  if (userCooldown > 0 && e.user_id) {
    const key = `${e.group_id ?? 0}:${e.user_id}`
    if ((ctx.cooldown.user.get(key) ?? 0) > now) return false
    ctx.cooldown.user.set(key, now + userCooldown)
  }

  if (ctx.cooldown.group.size > 500) {
    for (const [key, until] of ctx.cooldown.group) if (until <= now) ctx.cooldown.group.delete(key)
  }
  if (ctx.cooldown.user.size > 2000) {
    for (const [key, until] of ctx.cooldown.user) if (until <= now) ctx.cooldown.user.delete(key)
  }
  return true
}

async function safeUrl(getter) {
  try {
    const value = await getter()
    return typeof value === 'string' && value ? value : null
  } catch {
    return null
  }
}

function segmentImageUrls(message, { allowFile = false } = {}) {
  const out = []
  for (const item of message ?? []) {
    if (item?.type !== 'image' && !(allowFile && item?.type === 'file')) continue
    const url = item.url ?? item.file
    if (typeof url === 'string' && url) out.push(url)
  }
  return out
}

/** 被引用消息里的全部图片 */
async function replyImageUrls(e) {
  let reply
  try {
    if (e.getReply) reply = await e.getReply()
    else if (e.source) {
      if (e.group?.getChatHistory) reply = (await e.group.getChatHistory(e.source.seq, 1))?.pop()
      else if (e.friend?.getChatHistory) reply = (await e.friend.getChatHistory(e.source.time, 1))?.pop()
    }
  } catch {
    return []
  }
  return segmentImageUrls(reply?.message, { allowFile: true })
}

/** 当前消息带的图片（e.img 优先，再补 message 段） */
function messageImageUrls(e) {
  const out = []
  for (const item of e.img ?? []) {
    const url = typeof item === 'string' ? item : item?.url ?? item?.file
    if (typeof url === 'string' && url && !out.includes(url)) out.push(url)
  }
  for (const url of segmentImageUrls(e.message)) if (!out.includes(url)) out.push(url)
  return out
}

/**
 * 按模板要求收集图片
 *
 * 优先级：引用消息的图 > 当前消息附图 > 目标头像 > qlogo
 * 双图 / 多图模板沿用旧版语义：发送者头像在前
 * 额外槽位只用用户自己提供的图（引用 + 附图），不用头像凑数
 *
 * 用户提供的图放进候选池逐张尝试：某张取不到（404 / 超时 / 非图片）就换下一张，
 * 全部取不到才回退到头像；用掉的图会从池里移除，后续槽位不会重复使用。
 *
 * @param {object} e 事件
 * @param {object} [opts]
 * @param {object} [opts.params] 后端 params_type
 * @param {string|number} [opts.targetId] 目标 QQ
 * @param {object} [opts.pick] 目标成员 / 好友
 * @param {object} [opts.imageOpts] fetchFirstImage 的超时与体积上限
 * @returns {Promise<Array<{buffer:Buffer,contentType:string,url:string}>>}
 */
export async function collectImages(e, { params = {}, targetId, pick, imageOpts = {} } = {}) {
  const min = Math.max(0, Number(params.min_images || 0))
  const max = Math.max(min, Number(params.max_images || 0))
  if (max === 0) return []

  const pool = [...new Set([...(await replyImageUrls(e)), ...messageImageUrls(e)].filter(Boolean))]
  const slots = []

  /** 按候选顺序取一张；成功时把它从候选池里移除 */
  const take = async candidates => {
    const image = await fetchFirstImage(candidates, imageOpts)
    if (image?.url) {
      const index = pool.indexOf(image.url)
      if (index >= 0) pool.splice(index, 1)
    }
    return image
  }

  // 双图 / 多图：发送者头像在前
  if (min >= 2) {
    slots.push(
      await take([
        await safeUrl(() => e.member?.getAvatarUrl?.()),
        await safeUrl(() => e.friend?.getAvatarUrl?.()),
        e.user_id ? qlogo(e.user_id) : null,
      ]),
    )
  }

  // 目标槽：先把用户提供的图按顺序试完，再回退到目标头像
  if (min >= 1 && slots.length < max) {
    slots.push(
      await take([...pool, await safeUrl(() => pick?.getAvatarUrl?.()), targetId ? qlogo(targetId) : null]),
    )
  }

  // 额外槽位：只用用户提供的图，不拿头像凑数
  while (slots.length < max && pool.length) {
    const before = pool.length
    const image = await take([...pool])
    if (image) slots.push(image)
    if (pool.length === before) break // 剩下的候选都取不到，停止
  }

  return slots.filter(Boolean)
}

/**
 * 目录为空（退避重试）或已过期（后台刷新）时触发一次拉取。
 * 不阻塞当前消息：命中关键词时仍用内存里的旧目录渲染。
 */
function kickCatalog(catalog = ctx.catalog) {
  const retry = ctx.retry
  if (!catalog) return
  if (catalog.size && catalog.fresh) return

  const now = Date.now()
  if (retry.running || now < retry.at) return

  retry.running = true

  // 失败后按当前间隔等待，再把间隔翻倍：30s → 60s → 120s → 240s → 300s
  const done = ok => {
    retry.running = false
    if (ok) {
      retry.delay = RETRY_BASE_MS
      retry.at = 0
      return
    }
    retry.at = Date.now() + retry.delay
    retry.delay = Math.min(retry.delay * 2, RETRY_MAX_MS)
  }

  catalog
    .ensure()
    .then(() => done(catalog.last.ok))
    .catch(err => {
      log.warn('后台拉取表情目录失败', err)
      done(false)
    })
}

function friendlyError(err, meme, keyword) {
  const params = meme?.params_type ?? {}
  if (err?.status === 400 || err?.status === 422) {
    const detail = err.detail || ''
    if (/至少需要|at least/i.test(detail)) {
      return `「${keyword}」至少需要 ${params.min_images || 0} 张图片、${params.min_texts || 0} 段文字`
    }
    return `「${keyword}」渲染失败：${detail || `HTTP ${err.status}`}`
  }
  if (err?.kind === 'timeout') return '表情服务响应超时，请稍后再试'
  if (err?.kind === 'network') return '表情服务连接失败，请确认后端已启动'
  if (err?.kind === 'too-large') return '表情结果过大，已放弃发送'
  return '表情渲染失败，请稍后再试'
}

export default class Emoticon extends plugin {
  constructor() {
    super({
      name: '[土块Next]表情包',
      dsc: '关键词触发 meme-generator 表情渲染',
      event: 'message',
      priority: 9000,
      rule: [
        { reg: '^#?表情开启$', fnc: 'enable', permission: 'admin' },
        { reg: '^#?表情关闭$', fnc: 'disable', permission: 'admin' },
        { reg: '^#?表情全局开启$', fnc: 'enableAll', permission: 'master' },
        { reg: '^#?表情全局关闭$', fnc: 'disableAll', permission: 'master' },
        { reg: '^#?表情列表(?:\\s+(.*))?$', fnc: 'list' },
        { reg: '^#?表情搜索\\s+(.+)$', fnc: 'search' },
        { reg: '^#?表情状态$', fnc: 'status' },
        { reg: '^#?表情刷新$', fnc: 'refresh', permission: 'master' },
      ],
    })
  }

  /** 云崽加载时调用一次：后台预热目录，不阻塞加载 */
  async init() {
    if (ctx.cfg.catalog?.warmup === false) return
    ctx.catalog.ensure().catch(err => log.warn('目录预热失败', err))
  }

  async accept(e) {
    try {
      if (!e.msg) return false
      const snap = snapshot()
      const match = snap.cfg.match ?? {}
      if (snap.ignorePrefix.some(prefix => e.msg.startsWith(prefix))) return false
      if (e.isPrivate && match.allowPrivate === false) return false

      // 目录为空（退避重试）或已过期（后台刷新）时尝试拉取，不阻塞本次匹配
      kickCatalog(snap.catalog)

      // 先做纯内存匹配：不命中就不碰存储，存储故障也不会影响其它插件
      const hit = snap.catalog?.match(e.msg)
      if (!hit) return false

      if (!(await isFeatureEnabled('emoticon', scopeOf(e)))) return false
      if (!hitCooldown(e, snap.cfg.limit ?? {})) return false
      return await this.render(e, hit, snap)
    } catch (err) {
      // 云崽的 accept 循环没有 try/catch，抛错会中断后续插件的消息处理
      log.warn('表情消息处理出错，已跳过', err)
      return false
    }
  }

  async render(e, { meme, keyword }, snap = snapshot()) {
    const limit = snap.cfg.limit ?? {}
    const params = meme.params_type ?? {}

    const tokens = e.msg.trim().split(/\s+/)
    const firstRest = tokens[0].slice(keyword.length)
    if (snap.cfg.match?.strictFirstToken !== false && firstRest && !/^[\x00-\x7e]+$/.test(firstRest)) return

    if (Number(limit.maxConcurrent || 0) > 0 && ctx.inflight >= Number(limit.maxConcurrent)) {
      return e.reply('表情渲染中，请稍后再试~', true)
    }

    ctx.inflight++
    try {
      const targetId = firstRest || e.at || e.user_id
      const texts = tokens.slice(1)

      let pick
      try {
        pick = (await e.group?.pickMember?.(targetId)) || (await e.bot?.pickFriend?.(targetId))
      } catch {
        pick = null
      }
      const info = (await pick?.getInfo?.().catch?.(() => null)) || pick?.info || pick
      const name = info?.card || info?.nickname || String(targetId)

      const imageOpts = { timeout: snap.client.timeout, maxBytes: Number(limit.maxImageBytes || 0) || undefined }
      const images = await collectImages(e, { params, targetId, pick, imageOpts })

      const min = Math.max(0, Number(params.min_images || 0))
      if (images.length < min) {
        return e.reply(
          `「${keyword}」需要 ${min} 张图片，当前只有 ${images.length} 张（可引用消息或随消息发送图片）`,
          true,
        )
      }

      const maxTexts = Number(params.max_texts || 0)
      const sendTexts = maxTexts > 0 ? texts.slice(0, maxTexts) : []
      // 与旧版一致：只有不需要文字参数的表情，才把第一个词当作 args
      const argsToken = Number(params.min_texts || 0) === 0 ? texts[0] ?? '' : ''
      const args = buildArgs(meme, { token: argsToken, userInfos: [{ name, gender: 'unknown' }] })

      const buffer = await snap.client.render(meme.key, {
        images,
        texts: sendTexts,
        args,
        maxBytes: Number(limit.maxResultBytes || 0) || undefined,
      })
      return e.reply(toImage(buffer))
    } catch (err) {
      log.warn(`渲染 ${meme.key} 失败`, err)
      return e.reply(friendlyError(err, meme, keyword), true)
    } finally {
      ctx.inflight--
    }
  }

  /** 命令入口用：始终走一次 ensure（过期就刷新，失败就沿用旧目录） */
  async ensureCatalog(snap = snapshot()) {
    await snap.catalog.ensure()
    return snap.catalog
  }

  async enable(e) {
    return await this.toggle(e, true)
  }

  async disable(e) {
    return await this.toggle(e, false)
  }

  async toggle(e, value) {
    const scope = scopeOf(e)
    await setFeatureEnabled('emoticon', scope, value)
    const where = scope.startsWith('group:') ? '本群' : '当前会话'
    return e.reply(`表情功能已${value ? '开启' : '关闭'}（${where}）`)
  }

  async enableAll(e) {
    await setFeatureEnabled('emoticon', 'global', true)
    return e.reply('表情功能已全局开启')
  }

  async disableAll(e) {
    await setFeatureEnabled('emoticon', 'global', false)
    return e.reply('表情功能已全局关闭')
  }

  async list(e) {
    const snap = snapshot()
    const term = e.msg.replace(/^#?表情列表/, '').trim()
    const catalog = await this.ensureCatalog(snap)
    if (!catalog.size) {
      return e.reply(`表情目录不可用：${catalog.last.error?.message || '请确认表情服务已启动'}`, true)
    }

    let keys
    if (term) {
      keys = catalog.filterKeys(term)
      if (!keys.length) return e.reply(`没有找到与「${term}」相关的表情`)
    } else {
      const max = Number(snap.cfg.list?.maxItems || 0)
      keys = max > 0 ? [...catalog.memes.keys()].slice(0, max) : undefined
    }

    try {
      const buffer = await snap.client.renderList(keys, {
        maxBytes: Number(snap.cfg.limit?.maxResultBytes || 0) || undefined,
      })
      return e.reply(toImage(buffer))
    } catch (err) {
      log.warn('渲染表情列表失败', err)
      return e.reply(friendlyError(err, null, '表情列表'), true)
    }
  }

  async search(e) {
    const snap = snapshot()
    const term = e.msg.replace(/^#?表情搜索\s+/, '').trim()
    const catalog = await this.ensureCatalog(snap)
    if (!catalog.size) {
      return e.reply(`表情目录不可用：${catalog.last.error?.message || '请确认表情服务已启动'}`, true)
    }
    const found = catalog.search(term, Number(snap.cfg.list?.searchLimit || 20))
    if (!found.length) return e.reply(`没有找到与「${term}」相关的表情`)

    const lines = found.map(meme => {
      const [first, ...rest] = meme.keywords ?? []
      const extra = rest.length ? `（${rest.slice(0, 3).join('、')}）` : ''
      return `· ${first || meme.key}${extra}`
    })
    return e.reply(`找到 ${found.length} 个与「${term}」相关的表情：\n${lines.join('\n')}`)
  }

  async status(e) {
    const snap = snapshot()
    const scope = scopeOf(e)
    const enabled = await isFeatureEnabled('emoticon', scope)
    const catalog = snap.catalog

    let version
    try {
      version = await snap.client.version()
    } catch (err) {
      version = `不可用（${err.message}）`
    }
    const age = catalog.updatedAt
      ? `${Math.round((Date.now() - catalog.updatedAt) / 1000)} 秒前`
      : '未加载'
    const state = catalog.last.ok ? '正常' : catalog.size ? '保留旧目录（最近一次刷新失败）' : '不可用'

    const lines = [
      `表情服务：${version}`,
      `目录：${catalog.size} 个表情 / ${catalog.keywordCount} 个关键词（来源 ${catalog.source}，更新于 ${age}，${state}）`,
      `当前作用域 ${scope}：${enabled ? '已启用' : '已关闭'}`,
      `存储：${store.describe()}`,
    ]
    if (!catalog.last.ok && catalog.last.error) {
      lines.push(`最近一次目录错误：${catalog.last.error.message}`)
    }
    return e.reply(lines.join('\n'))
  }

  /** 强制重拉目录：区分「刷新成功 / 保留旧目录 / 目录不可用」 */
  async refresh(e) {
    const snap = snapshot()
    const catalog = snap.catalog
    await catalog.ensure({ force: true })

    // 只有真正完成了一次后端拉取（source=remote）才算刷新成功，
    // 不能因为复用了在途的普通加载、命中 Redis 缓存就回复「已刷新」
    const pulled = catalog.last.ok && catalog.last.source === 'remote'
    if (pulled) {
      ctx.retry.delay = RETRY_BASE_MS
      ctx.retry.at = 0
      return e.reply(`表情目录已刷新：${catalog.size} 个表情 / ${catalog.keywordCount} 个关键词`)
    }

    ctx.retry.delay = RETRY_BASE_MS
    ctx.retry.at = Date.now() + RETRY_BASE_MS
    const reason = catalog.last.error?.message || '未完成后端拉取'
    if (catalog.size) {
      return e.reply(`表情目录刷新失败，已保留旧目录（${catalog.size} 个表情）：${reason}`, true)
    }
    return e.reply(`表情目录不可用：${reason}`, true)
  }
}
