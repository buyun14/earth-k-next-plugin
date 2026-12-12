/**
 * 娶群友
 *
 * 命令（仅群聊）：
 *   娶群友            随机娶一位群友（有一定概率失败）
 *   强娶 @某人        直接娶指定的人（双方都得单身）
 *   抢群友 @某人      把别人已经娶走的人抢过来（成功率较低）
 *   闹离婚            解除自己的配对
 *   我对象呢          查看当前对象
 *   #群对象列表       列出本群所有配对
 *
 * 设计要点：
 *   - 配对按群隔离并持久化到 Redis（不可用时退回内存），重启不丢、不跨群串
 *   - 开关走注册表的 isFeatureEnabled，配置关闭后命令一律不响应
 *   - 头像用底座 fetchFirstImage 下载成 buffer 再发，下载失败就只发文字
 *   - #群对象列表 默认渲染成图片（核心 puppeteer + 自带样式模板，不带字体文件），
 *     渲染后端不可用 / 超时 / 配置关闭时退回文本
 *   - 旧版把配对放模块级数组、跨群共用、还往 resources 写调试文件，这里都没有
 */
import plugin from '../../lib/plugin.js'
import { config } from '../../lib/config.js'
import { logger } from '../../lib/logger.js'
import { isFeatureEnabled, clearGateCache } from '../../lib/registry.js'
import { fetchFirstImage } from '../../lib/http.js'
import { listMembers, memberName } from './members.js'
import { pairs as pairStore } from './pairs.js'
import { renderListImage } from './list-image.js'

const log = logger.child('marry')

const qlogo = uin => `https://q2.qlogo.cn/headimg_dl?dst_uin=${uin}&spec=5`

/** 模块级单例：云崽会为每条消息新建插件实例，共享状态必须放在这里 */
const ctx = { cfg: {}, cooldown: new Map() }

function setup() {
  ctx.cfg = config.get('marry', {}) ?? {}
  clearGateCache()
}

setup()
config.onChange(setup)

/** 概率配置：非法值回落到默认值，并夹在 0~1 */
function rate(value, fallback) {
  const num = Number(value)
  return Number.isFinite(num) ? Math.min(1, Math.max(0, num)) : fallback
}

function at(uin) {
  const segment = globalThis.segment
  return typeof segment?.at === 'function' ? segment.at(uin) : `@${uin}`
}

function toImage(buffer) {
  const segment = globalThis.segment
  return typeof segment?.image === 'function' ? segment.image(buffer) : { type: 'image', file: buffer }
}

function selfName(e) {
  return (
    e.member?.card ||
    e.member?.nickname ||
    e.sender?.card ||
    e.sender?.nickname ||
    String(e.user_id)
  )
}

/** 冷却判定：命中则返回 false，并顺手清理过期条目 */
function hitCooldown(e, seconds) {
  const limit = Number(seconds || 0) * 1000
  if (limit <= 0) return true
  const key = `${e.group_id ?? 0}:${e.user_id}`
  const now = Date.now()
  if ((ctx.cooldown.get(key) ?? 0) > now) return false
  ctx.cooldown.set(key, now + limit)
  if (ctx.cooldown.size > 2000) {
    for (const [item, until] of ctx.cooldown) if (until <= now) ctx.cooldown.delete(item)
  }
  return true
}

/**
 * 统一前置检查：群聊 + 功能开关 + 冷却
 * @returns {Promise<{ok:true}|{silent:true}|{reply:string,quote?:boolean}>}
 */
async function begin(e) {
  if (!e.group_id) return { reply: '娶群友只能在群里玩哦', quote: true }
  if (!(await isFeatureEnabled('marry', `group:${e.group_id}`))) return { silent: true }
  const seconds = Number(ctx.cfg.limit?.userCooldown || 0)
  if (!hitCooldown(e, seconds)) return { reply: `慢一点，${seconds} 秒后再试~`, quote: true }
  return { ok: true }
}

async function avatarOf(uin) {
  return await fetchFirstImage([qlogo(uin)], {
    timeout: Number(ctx.cfg.avatarTimeout || 5000),
    maxBytes: Number(ctx.cfg.avatarMaxBytes || 0) || undefined,
  })
}

/** 「你今天的老婆/老公是」这类带头像的回复 */
async function partnerMessage(e, { partner, headline, tail }) {
  const avatar = await avatarOf(partner.uin)
  const parts = [at(e.user_id), '\n', headline]
  if (avatar) parts.push(toImage(avatar.buffer))
  parts.push(partner.name, `(${partner.uin})`, '\n', tail)
  return e.reply(parts)
}

async function alreadyMarried(e, mine) {
  return await partnerMessage(e, {
    partner: mine.partner,
    headline: mine.role === 'man' ? '你今天已经有老婆啦' : '你今天已经被他娶走啦',
    tail: '别三心二意了！好好珍惜她！',
  })
}

/** 登记配对并落盘（发起者记为 man，被娶的人记为 woman，与旧版一致） */
async function marryTo(e, list, target) {
  list.push({
    man: { uin: String(e.user_id), name: selfName(e) },
    woman: target,
    at: Date.now(),
  })
  await pairStore.save(e.group_id, list, Number(ctx.cfg.pairTtl || 0))
}

/** 统一处理前置检查的失败分支 */
function preflight(e, pre) {
  if (pre.silent) return true
  if (pre.reply) {
    e.reply(pre.reply, pre.quote)
    return true
  }
  return false
}

export default class Marry extends plugin {
  constructor() {
    super({
      name: '[土块Next]娶群友',
      dsc: '随机娶群友 / 强娶 / 抢群友 / 离婚 / 群对象列表',
      event: 'message',
      priority: 5000,
      rule: [
        { reg: '^娶群友$', fnc: 'marry' },
        { reg: '^强娶', fnc: 'forceMarry' },
        { reg: '^抢群友', fnc: 'steal' },
        { reg: '^闹离婚$', fnc: 'divorce' },
        { reg: '^我对象呢$', fnc: 'partner' },
        { reg: '^#群对象列表$', fnc: 'list' },
      ],
    })
  }

  /** 随机娶一位群友 */
  async marry(e) {
    const pre = await begin(e)
    if (preflight(e, pre)) return false

    // 配对写回后再下载头像和发送消息。
    const reply = await pairStore.withGroupUpdate(e.group_id, async list => {
      const mine = pairStore.find(list, e.user_id)
      if (mine) return () => alreadyMarried(e, mine)

      if (Math.random() < rate(ctx.cfg.failRate, 0.3)) {
        return () => e.reply('真可惜，娶老婆失败了，嘤嘤嘤', true)
      }

      let members
      try {
        members = (await listMembers(e)).filter(item => item.uin !== String(e.self_id ?? ''))
      } catch (err) {
        log.warn('获取群成员失败', err)
        return () => e.reply('获取群成员失败，请稍后再试', true)
      }
      if (!members.length) return () => e.reply('群里一个人都没有，我娶谁去？', true)

      const target = members[Math.floor(Math.random() * members.length)]
      if (target.uin === String(e.user_id)) {
        return () => e.reply([at(e.user_id), '你今天是单身贵族哦'], true)
      }
      if (pairStore.find(list, target.uin)) {
        return () => e.reply(['你娶到的人是', at(target.uin), '，但是她已经被娶走了。'], true)
      }

      await marryTo(e, list, target)
      return () =>
        partnerMessage(e, {
          partner: target,
          headline: '你今天的老婆是',
          tail: '看好她哦，别让她被抢走了。',
        })
    })
    return reply()
  }

  /** 强娶指定的人 */
  async forceMarry(e) {
    const pre = await begin(e)
    if (preflight(e, pre)) return false

    const targetId = e.at
    if (!targetId) return e.reply('你到底想娶谁？@一下对方', true)
    if (String(targetId) === String(e.user_id)) {
      return e.reply('你个自恋狂，是想自己和自己结婚吗？真够离谱的', true)
    }
    if (String(targetId) === String(e.self_id ?? '')) {
      return e.reply('机器人不参与这种活动', true)
    }

    const reply = await pairStore.withGroupUpdate(e.group_id, async list => {
      if (pairStore.find(list, targetId)) {
        return () => e.reply('她今天已经被娶走了，你想干嘛呢。', true)
      }
      const mine = pairStore.find(list, e.user_id)
      if (mine) return () => alreadyMarried(e, mine)

      const target = { uin: String(targetId), name: await memberName(e, targetId) }
      await marryTo(e, list, target)
      return () =>
        partnerMessage(e, {
          partner: target,
          headline: '你今天的老婆是',
          tail: '看好她哦，别让她被抢走了。',
        })
    })
    return reply()
  }

  /** 把别人已经娶走的人抢过来 */
  async steal(e) {
    const pre = await begin(e)
    if (preflight(e, pre)) return false

    const targetId = e.at
    if (!targetId) return e.reply('你到底想抢谁？抢空气吗？', true)
    if (String(targetId) === String(e.user_id)) {
      return e.reply('你个自恋狂，是想自己和自己结婚吗？真够离谱的', true)
    }
    if (String(targetId) === String(e.self_id ?? '')) {
      return e.reply('机器人不参与这种活动', true)
    }

    const reply = await pairStore.withGroupUpdate(e.group_id, async list => {
      if (pairStore.find(list, e.user_id)) {
        return () => e.reply('你都已经有对象了，还想抢呢？搞啥呢这是，三妻四妾是吧？爬！', true)
      }
      if (!pairStore.find(list, targetId)) {
        return () => e.reply('她还没有对象呢，你直接强娶就好了呀', true)
      }
      if (Math.random() >= rate(ctx.cfg.stealRate, 0.3)) {
        return () => e.reply('没抢着呢，欸嘿', true)
      }

      const remaining = pairStore.remove(list, targetId)
      const target = { uin: String(targetId), name: await memberName(e, targetId) }
      await marryTo(e, remaining, target)

      return async () => {
        const avatar = await avatarOf(target.uin)
        const parts = [at(e.user_id), '\n你成功的抢到了她']
        if (avatar) parts.push(toImage(avatar.buffer))
        parts.push(target.name, `(${target.uin})`, '\n运气不错嘛')
        return e.reply(parts)
      }
    })
    return reply()
  }

  /** 解除自己的配对 */
  async divorce(e) {
    const pre = await begin(e)
    if (preflight(e, pre)) return false

    const removed = await pairStore.withGroupUpdate(e.group_id, async list => {
      if (!pairStore.find(list, e.user_id)) return false
      await pairStore.save(e.group_id, pairStore.remove(list, e.user_id), Number(ctx.cfg.pairTtl || 0))
      return true
    })
    if (!removed) {
      return e.reply('醒醒吧，你连对象都没有，跟锤子离婚呢。', true)
    }
    return e.reply('没想到你们走到了这一步，那就将来再会吧', true)
  }

  /** 查看当前对象 */
  async partner(e) {
    const pre = await begin(e)
    if (preflight(e, pre)) return false

    const list = await pairStore.load(e.group_id)
    const mine = pairStore.find(list, e.user_id)
    if (!mine) return e.reply('醒醒吧，你还没对象呢', true)

    // 展示时用群成员的最新名字，昵称快照只在查不到时兜底
    const partner = { uin: mine.partner.uin, name: await memberName(e, mine.partner.uin) }
    return await partnerMessage(e, {
      partner,
      headline: mine.role === 'man' ? '你今天的老婆是' : '你今天的老公是',
      tail: '看好她哦，别让她被抢走了。',
    })
  }

  /** 列出本群所有配对 */
  async list(e) {
    const pre = await begin(e)
    if (preflight(e, pre)) return false

    const list = await pairStore.load(e.group_id)
    if (!list.length) return e.reply('本群还没有人结婚，快去娶一个吧', true)

    let members = []
    try {
      members = await listMembers(e)
    } catch (err) {
      log.warn('获取群成员失败，列表使用配对时的昵称快照', err)
    }
    const fresh = uin => members.find(item => item.uin === uin)?.name

    const max = Number(ctx.cfg.listMax || 0)
    const shown = max > 0 ? list.slice(0, max) : list
    const more = list.length - shown.length
    const rows = shown.map(pair => ({
      man: { uin: pair.man.uin, name: fresh(pair.man.uin) ?? pair.man.name },
      woman: { uin: pair.woman.uin, name: fresh(pair.woman.uin) ?? pair.woman.name },
    }))

    // 默认发图片（和旧版一致）；渲染后端不可用、超时或被关掉时退回文本
    if (ctx.cfg.listImage !== false) {
      const img = await renderListImage({
        rows,
        total: list.length,
        more,
        width: Number(ctx.cfg.listImageWidth || 720),
        timeout: Number(ctx.cfg.listImageTimeout || 0),
        avatarTimeout: Number(ctx.cfg.avatarTimeout || 5000),
        avatarMaxBytes: Number(ctx.cfg.avatarMaxBytes || 0) || undefined,
      }).catch(err => {
        log.warn('群对象列表图片渲染失败，改发文本', err)
        return null
      })
      if (img) return e.reply(toImage(img))
    }

    const lines = rows.map(
      (row, index) =>
        `${index + 1}. ${row.man.name}(${row.man.uin}) ❤ ${row.woman.name}(${row.woman.uin})`,
    )
    if (more > 0) lines.push(`…… 还有 ${more} 对`)
    return e.reply([`本群对象列表（共 ${list.length} 对）：`, ...lines].join('\n'))
  }
}
