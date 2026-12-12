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

/**
 * 模块级单例：云崽会为每条消息新建插件实例，共享状态必须放在这里。
 * 这里只有对象构造，没有网络请求，不会拖慢启动。
 */
const ctx = {
  client: null,
  catalog: null,
  cfg: {},
  inflight: 0,
  cooldown: { group: new Map(), user: new Map() },
  warnedEmpty: false,
}

function setup() {
  const cfg = config.get('emoticon', {}) ?? {}
  ctx.cfg = cfg
  ctx.client = new MemeClient(cfg.api)
  ctx.catalog = new Catalog({ client: ctx.client, ...(cfg.catalog ?? {}) })
  ctx.warnedEmpty = false
  clearGateCache()
}

setup()
config.onChange(setup)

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

/** 取被引用消息里的第一张图片 */
async function replyImageUrl(e) {
  let reply
  try {
    if (e.getReply) reply = await e.getReply()
    else if (e.source) {
      if (e.group?.getChatHistory) reply = (await e.group.getChatHistory(e.source.seq, 1))?.pop()
      else if (e.friend?.getChatHistory) reply = (await e.friend.getChatHistory(e.source.time, 1))?.pop()
    }
  } catch {
    return null
  }
  for (const item of reply?.message ?? []) {
    if (item.type === 'image' || item.type === 'file') return item.url ?? item.file
  }
  return null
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
    if (!e.msg) return
    const match = ctx.cfg.match ?? {}
    if ((match.ignorePrefix ?? []).some(prefix => prefix && e.msg.startsWith(prefix))) return
    if (e.isPrivate && match.allowPrivate === false) return
    if (!(await isFeatureEnabled('emoticon', scopeOf(e)))) return

    const hit = ctx.catalog.match(e.msg)
    if (!hit) {
      // 目录还没加载好时静默触发一次拉取，不打扰用户
      if (!ctx.catalog.size && !ctx.warnedEmpty) {
        ctx.warnedEmpty = true
        ctx.catalog.ensure().catch(() => {})
      }
      return
    }

    if (!hitCooldown(e, ctx.cfg.limit ?? {})) return
    return await this.render(e, hit)
  }

  async render(e, { meme, keyword }) {
    const limit = ctx.cfg.limit ?? {}
    const params = meme.params_type ?? {}

    const tokens = e.msg.trim().split(/\s+/)
    const firstRest = tokens[0].slice(keyword.length)
    if (ctx.cfg.match?.strictFirstToken !== false && firstRest && !/^[\x00-\x7e]+$/.test(firstRest)) return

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

      const imageOpts = { timeout: ctx.client.timeout, maxBytes: Number(limit.maxImageBytes || 0) || undefined }
      const images = []
      const need = Number(params.min_images || 0)
      if (need >= 2) {
        images.push(
          await fetchFirstImage(
            [await e.member?.getAvatarUrl?.(), await e.friend?.getAvatarUrl?.(), qlogo(e.user_id)],
            imageOpts,
          ),
        )
      }
      if (need >= 1) {
        images.push(
          await fetchFirstImage(
            [await replyImageUrl(e), await pick?.getAvatarUrl?.(), qlogo(targetId)],
            imageOpts,
          ),
        )
      }

      const maxTexts = Number(params.max_texts || 0)
      const sendTexts = maxTexts > 0 ? texts.slice(0, maxTexts) : []
      // 与旧版一致：只有不需要文字参数的表情，才把第一个词当作 args
      const argsToken = Number(params.min_texts || 0) === 0 ? texts[0] ?? '' : ''
      const args = buildArgs(meme, { token: argsToken, userInfos: [{ name, gender: 'unknown' }] })

      const buffer = await ctx.client.render(meme.key, {
        images: images.filter(Boolean),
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

  async ensureCatalog() {
    if (!ctx.catalog.size) await ctx.catalog.ensure()
    return ctx.catalog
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
    const term = e.msg.replace(/^#?表情列表/, '').trim()
    const catalog = await this.ensureCatalog()
    if (!catalog.size) return e.reply('表情目录为空，请确认表情服务已启动')

    let keys
    if (term) {
      keys = catalog.filterKeys(term)
      if (!keys.length) return e.reply(`没有找到与「${term}」相关的表情`)
    } else {
      const max = Number(ctx.cfg.list?.maxItems || 0)
      keys = max > 0 ? [...catalog.memes.keys()].slice(0, max) : undefined
    }

    try {
      const buffer = await ctx.client.renderList(keys, {
        maxBytes: Number(ctx.cfg.limit?.maxResultBytes || 0) || undefined,
      })
      return e.reply(toImage(buffer))
    } catch (err) {
      log.warn('渲染表情列表失败', err)
      return e.reply(friendlyError(err, null, '表情列表'), true)
    }
  }

  async search(e) {
    const term = e.msg.replace(/^#?表情搜索\s+/, '').trim()
    const catalog = await this.ensureCatalog()
    const found = catalog.search(term, Number(ctx.cfg.list?.searchLimit || 20))
    if (!found.length) return e.reply(`没有找到与「${term}」相关的表情`)

    const lines = found.map(meme => {
      const [first, ...rest] = meme.keywords ?? []
      const extra = rest.length ? `（${rest.slice(0, 3).join('、')}）` : ''
      return `· ${first || meme.key}${extra}`
    })
    return e.reply(`找到 ${found.length} 个与「${term}」相关的表情：\n${lines.join('\n')}`)
  }

  async status(e) {
    const scope = scopeOf(e)
    const enabled = await isFeatureEnabled('emoticon', scope)
    const catalog = ctx.catalog

    let version
    try {
      version = await ctx.client.version()
    } catch (err) {
      version = `不可用（${err.message}）`
    }
    const age = catalog.updatedAt
      ? `${Math.round((Date.now() - catalog.updatedAt) / 1000)} 秒前`
      : '未加载'

    return e.reply(
      [
        `表情服务：${version}`,
        `目录：${catalog.size} 个表情 / ${catalog.keywordCount} 个关键词（来源 ${catalog.source}，更新于 ${age}）`,
        `当前作用域 ${scope}：${enabled ? '已启用' : '已关闭'}`,
        `存储：${store.persistent ? 'Redis' : '内存兜底（重启后开关与缓存丢失）'}`,
      ].join('\n'),
    )
  }

  async refresh(e) {
    await ctx.catalog.ensure({ force: true })
    return e.reply(`表情目录已刷新：${ctx.catalog.size} 个表情 / ${ctx.catalog.keywordCount} 个关键词`)
  }
}
