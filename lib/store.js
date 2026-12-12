/**
 * 存储底座：带命名空间的 Redis 封装
 *
 * 全局 redis 不可用时退回进程内存（带过期），保证功能在降级状态下仍可运行，
 * 只是重启后开关与缓存会丢失。
 *
 * 断线韧性：客户端对象还在、但连接已关闭时，redis 调用会抛错
 * （ClientClosedError / SocketClosedUnexpectedly 等）。这里的每个方法都自己
 * 吞掉异常并降级到内存，绝不向调用方抛错——云崽的 accept 循环没有 try/catch，
 * 存储层抛错会中断后续插件的消息处理。故障期间按 WARN_INTERVAL 限频告警，
 * 恢复后打印一次「已恢复」，避免每条消息刷屏。
 *
 * 开关一致性（写穿 + 回灌）：
 *   - 写入成功时也镜像一份到内存。断线后 get 读内存，就能读到「本进程确认过的值」，
 *     不会因为 Redis 读不到而回落到默认开启，把用户已经关掉的功能重新打开。
 *   - 降级期间写不进 Redis 的操作记入 pending（每个键只保留最后一次），
 *     Redis 恢复后的下一次操作会先把它们回灌，再读 Redis。
 *     否则降级期间执行的「全局关闭」会在恢复后被 Redis 里的旧值覆盖。
 *   - 内存镜像只包含本进程写入过的键；其它进程写入的值在断线后无从得知，
 *     只能回落到静态配置。
 */
import { logger } from './logger.js'

const log = logger.child('store')

const NAMESPACE = 'ekn:'
/** 内存兜底最多保留多少个键（超出时先清过期项，再淘汰最早的） */
const MEMORY_LIMIT = 500
/** 存储故障告警的最小间隔（毫秒） */
const WARN_INTERVAL = 60_000

const memory = new Map()
/** 降级期间没能写入 Redis 的操作：key -> { op: 'set', value, ttl } | { op: 'del' } */
const pending = new Map()
const state = {
  /** 最近一次 Redis 调用是否失败（仅在存在客户端时有意义） */
  degraded: false,
  lastError: null,
  lastWarnAt: 0,
}

function client() {
  return globalThis.redis
}

function memoryGet(key) {
  const item = memory.get(key)
  if (!item) return null
  if (item.expire && item.expire <= Date.now()) {
    memory.delete(key)
    return null
  }
  return item.value
}

function memorySet(key, value, ttl) {
  if (!memory.has(key) && memory.size >= MEMORY_LIMIT) pruneMemory()
  memory.set(key, { value, expire: ttl ? Date.now() + ttl * 1000 : 0 })
}

function pruneMemory() {
  const now = Date.now()
  for (const [key, item] of memory) if (item.expire && item.expire <= now) memory.delete(key)
  while (memory.size >= MEMORY_LIMIT) {
    const oldest = memory.keys().next()
    if (oldest.done) break
    memory.delete(oldest.value)
  }
}

function noteFailure(op, err) {
  state.degraded = true
  state.lastError = err
  const now = Date.now()
  if (now - state.lastWarnAt >= WARN_INTERVAL) {
    state.lastWarnAt = now
    log.warn(`Redis ${op} 失败，已降级到内存兜底（${err?.message || err}）`)
  }
}

function noteSuccess() {
  if (!state.degraded) return
  state.degraded = false
  log.info('Redis 已恢复，存储回到持久化模式')
}

/** 每个键只保留最后一次写入；重新 set 让它排到队尾，回灌顺序即最后写入顺序 */
function recordPending(key, entry) {
  pending.delete(key)
  pending.set(key, entry)
}

/**
 * 把降级期间积压的写入回灌到 Redis
 * @returns {Promise<boolean>} 是否全部成功（部分成功时保留 pending，下次重试，重复应用是幂等的）
 */
async function flushPending(redis) {
  if (!pending.size) return true
  for (const [key, entry] of pending) {
    try {
      if (entry.op === 'del') await redis.del(key)
      else await redis.set(key, entry.value, entry.ttl ? { EX: entry.ttl } : {})
    } catch (err) {
      noteFailure('回灌', err)
      return false
    }
  }
  pending.clear()
  return true
}

async function get(key) {
  const redis = client()
  if (!redis) return memoryGet(key)
  if (pending.size && !(await flushPending(redis))) return memoryGet(key)
  try {
    const value = await redis.get(key)
    noteSuccess()
    return value ?? null
  } catch (err) {
    noteFailure('get', err)
    return memoryGet(key)
  }
}

async function set(key, value, ttl) {
  memorySet(key, value, ttl) // 写穿：内存始终留一份，断线后仍能读到本进程确认过的值
  const redis = client()
  if (!redis) return
  if (pending.size && !(await flushPending(redis))) {
    recordPending(key, { op: 'set', value, ttl })
    return
  }
  try {
    const result = await redis.set(key, value, ttl ? { EX: ttl } : {})
    noteSuccess()
    return result
  } catch (err) {
    noteFailure('set', err)
    recordPending(key, { op: 'set', value, ttl })
  }
}

async function del(key) {
  memory.delete(key)
  const redis = client()
  if (!redis) return
  if (pending.size && !(await flushPending(redis))) {
    recordPending(key, { op: 'del' })
    return
  }
  try {
    const result = await redis.del(key)
    noteSuccess()
    return result
  } catch (err) {
    noteFailure('del', err)
    recordPending(key, { op: 'del' })
  }
}

async function getJSON(key, fallback = null) {
  const raw = await get(key)
  if (raw === null || raw === undefined) return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

async function setJSON(key, value, ttl) {
  let text
  try {
    text = JSON.stringify(value)
  } catch (err) {
    // 循环引用等序列化错误同样不能抛给消息处理链路
    log.warn(`写入 ${key} 失败：${err?.message || err}`)
    return
  }
  return await set(key, text, ttl)
}

export const store = {
  /** 拼接带命名空间的键：store.key('feature', 'emoticon', 'group:123') */
  key(...parts) {
    return NAMESPACE + parts.filter(part => part !== undefined && part !== null && part !== '').join(':')
  },

  get,
  set,
  del,
  getJSON,
  setJSON,

  /** 是否存在 Redis 客户端（false 表示本来就走内存兜底） */
  get persistent() {
    return Boolean(client())
  },

  /** 存在 Redis 客户端但最近一次调用失败（正在用内存兜底） */
  get degraded() {
    return Boolean(client()) && state.degraded
  },

  /** 降级期间积压、等待回灌的写入条数 */
  get pendingWrites() {
    return pending.size
  },

  /** 最近一次存储异常（用于状态展示） */
  get lastError() {
    return state.lastError
  },

  /** 一句话描述当前存储状态 */
  describe() {
    if (!client()) return '内存兜底（未注入 Redis，重启后开关与缓存丢失）'
    const backlog = pending.size ? `，${pending.size} 项写入待回灌` : ''
    if (state.degraded) {
      return `Redis 降级中（${state.lastError?.message || '未知错误'}），已改用内存兜底${backlog}`
    }
    return `Redis${backlog}`
  },

  /** 清空内存兜底、积压写入与降级状态（测试用） */
  reset() {
    memory.clear()
    pending.clear()
    state.degraded = false
    state.lastError = null
    state.lastWarnAt = 0
  },
}

export default store
