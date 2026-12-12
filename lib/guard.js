/**
 * 功能级运行守卫：开关判定 + 用户冷却 + 并发上限 + 异常兜底
 *
 * 每个功能用 createGuard 各自创建一份状态（冷却表、并发计数），功能之间互不影响。
 * 冷却与并发上限按 <name>.limit 读取，配置热重载后立即生效，不需要重新 setup。
 */
import { config } from './config.js'
import { isFeatureEnabled, setFeatureEnabled } from './registry.js'
import { FriendlyError, toUserMessage } from './errors.js'

/** 群聊按群、私聊按人，都没有则落到全局 */
export function scopeOf(e) {
  if (e.group_id) return `group:${e.group_id}`
  if (e.user_id) return `user:${e.user_id}`
  return 'global'
}

/**
 * @param {{name:string, log:ReturnType<import('./logger.js').logger.child>}} options
 *        name 同时是功能开关名与配置段名
 */
export function createGuard({ name, log }) {
  const cooldown = new Map()
  let inflight = 0

  const limits = () => config.get(`${name}.limit`, {}) ?? {}

  /** 业务错误是预期内的提示，只记 debug；其余异常记 warn 便于排查 */
  function reportError(err) {
    if (err instanceof FriendlyError) {
      log.debug(`${name} 提示：${err.message}${err.detail ? `（${err.detail}）` : ''}`)
    } else {
      log.warn(`${name} 执行失败`, err)
    }
  }

  /** 冷却判定：命中则返回 false，并顺手清理过期条目 */
  function hitCooldown(e) {
    const seconds = Number(limits().userCooldown || 0)
    if (seconds <= 0 || !e.user_id) return true

    const now = Date.now()
    const key = String(e.user_id)
    if ((cooldown.get(key) ?? 0) > now) return false
    cooldown.set(key, now + seconds * 1000)

    if (cooldown.size > 2000) {
      for (const [id, until] of cooldown) if (until <= now) cooldown.delete(id)
    }
    return true
  }

  /** 只做功能开关与异常兜底，用于帮助、状态这类轻量命令 */
  async function guard(e, fn) {
    if (!(await isFeatureEnabled(name, scopeOf(e)))) return
    try {
      return await fn()
    } catch (err) {
      reportError(err)
      return e.reply(toUserMessage(err), true)
    }
  }

  /** 开关 + 冷却 + 并发上限 + 异常兜底 */
  async function run(e, fn) {
    if (!(await isFeatureEnabled(name, scopeOf(e)))) return
    if (!hitCooldown(e)) return

    const maxConcurrent = Number(limits().maxConcurrent || 0)
    if (maxConcurrent > 0 && inflight >= maxConcurrent) {
      return e.reply('正在处理上一条，请稍等~', true)
    }

    inflight++
    try {
      return await fn()
    } catch (err) {
      reportError(err)
      return e.reply(toUserMessage(err), true)
    } finally {
      inflight--
    }
  }

  return { run, guard }
}

/** #开启 / #关闭 这类命令的统一实现 */
export async function applyToggle(e, { name, label, value, scope }) {
  await setFeatureEnabled(name, scope, value)
  const where = scope === 'global' ? '全局' : scope.startsWith('group:') ? '本群' : '当前会话'
  return e.reply(`${label}已${value ? '开启' : '关闭'}（${where}）`)
}
