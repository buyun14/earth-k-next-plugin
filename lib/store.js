/**
 * 存储底座：带命名空间的 Redis 封装
 *
 * 全局 redis 不可用时退回进程内存（带过期），保证功能在降级状态下仍可运行，
 * 只是重启后开关与缓存会丢失。
 */

const NAMESPACE = 'ekn:'
const memory = new Map()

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

export const store = {
  /** 拼接带命名空间的键：store.key('feature', 'emoticon', 'group:123') */
  key(...parts) {
    return NAMESPACE + parts.filter(part => part !== undefined && part !== null && part !== '').join(':')
  },

  async get(key) {
    const redis = client()
    if (redis) return await redis.get(key)
    return memoryGet(key)
  },

  async set(key, value, ttl) {
    const redis = client()
    if (redis) return await redis.set(key, value, ttl ? { EX: ttl } : {})
    memory.set(key, { value, expire: ttl ? Date.now() + ttl * 1000 : 0 })
  },

  async del(key) {
    const redis = client()
    if (redis) return await redis.del(key)
    memory.delete(key)
  },

  async getJSON(key, fallback = null) {
    const raw = await this.get(key)
    if (raw === null || raw === undefined) return fallback
    try {
      return JSON.parse(raw)
    } catch {
      return fallback
    }
  },

  async setJSON(key, value, ttl) {
    return await this.set(key, JSON.stringify(value), ttl)
  },

  /** 当前是否落到了内存兜底（用于状态展示） */
  get persistent() {
    return Boolean(client())
  },
}

export default store
