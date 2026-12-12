/**
 * 搜索会话：保存「某个用户最近一次 #点歌 的结果」，供 #听<序号> 使用
 *
 * 旧版把搜索结果放在模块级全局变量里，任何人发 #听1 都会用到别人搜的内容，
 * 这里按用户隔离并持久化到 Redis（不可用时退回内存）。
 */
import { store } from '../../lib/store.js'

const keyOf = userId => store.key('music', 'session', String(userId))

export const session = {
  /** @param {{keyword:string,source:string,songs:Array}} data */
  async save(userId, data, ttl = 600) {
    await store.setJSON(keyOf(userId), data, ttl)
  },

  async load(userId) {
    const data = await store.getJSON(keyOf(userId))
    if (!data || !Array.isArray(data.songs)) return null
    return data
  },

  async clear(userId) {
    await store.del(keyOf(userId))
  },
}
