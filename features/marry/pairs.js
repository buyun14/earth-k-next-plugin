/**
 * 配对存储：按群隔离，落在 Redis（不可用时退回内存）
 *
 * 旧版把配对放在模块级数组里：跨群串在一起、进程重启就丢，
 * QQ 号与昵称还是两个平行数组（ren / renmin），增删不同步就会错位。
 * 这里一条配对就是一条完整记录，昵称只是快照，展示时会尽量用群成员的最新名字。
 */
import { store } from '../../lib/store.js'

const keyOf = groupId => store.key('marry', 'pairs', String(groupId))
const groupUpdates = new Map()

/**
 * @typedef {{uin:string,name:string}} Person
 * @typedef {{man:Person,woman:Person,at:number}} Pair
 */

/** 容忍旧结构 / 脏数据：缺 QQ 号的记录直接丢掉 */
function normalize(raw) {
  const man = raw?.man
  const woman = raw?.woman
  const manUin = String(man?.uin ?? man?.user_id ?? '')
  const womanUin = String(woman?.uin ?? woman?.user_id ?? '')
  if (!manUin || !womanUin) return null
  return {
    man: { uin: manUin, name: man?.name || manUin },
    woman: { uin: womanUin, name: woman?.name || womanUin },
    at: Number(raw?.at) || 0,
  }
}

export const pairs = {
  /** @returns {Promise<Pair[]>} */
  async load(groupId) {
    const data = await store.getJSON(keyOf(groupId), null)
    const list = Array.isArray(data?.pairs) ? data.pairs : []
    return list.map(normalize).filter(Boolean)
  },

  /** @param {Pair[]} list @param {number} [ttl] 秒，0 表示不过期 */
  async save(groupId, list, ttl = 0) {
    await store.setJSON(keyOf(groupId), { pairs: list }, ttl > 0 ? ttl : undefined)
  },

  /** 单进程内按群排队，从读取最新配对到写回都在同一次更新内完成。 */
  async withGroupUpdate(groupId, change) {
    const key = String(groupId)
    const previous = groupUpdates.get(key) ?? Promise.resolve()
    const update = previous.then(async () => change(await pairs.load(key)))
    const tail = update.catch(() => {})
    groupUpdates.set(key, tail)
    try {
      return await update
    } finally {
      if (groupUpdates.get(key) === tail) groupUpdates.delete(key)
    }
  },

  /**
   * 某个人当前的配对
   * @returns {{pair:Pair,index:number,role:'man'|'woman',partner:Person}|null}
   */
  find(list, uin) {
    const id = String(uin)
    const index = list.findIndex(pair => pair.man.uin === id || pair.woman.uin === id)
    if (index < 0) return null
    const pair = list[index]
    const role = pair.man.uin === id ? 'man' : 'woman'
    return { pair, index, role, partner: role === 'man' ? pair.woman : pair.man }
  },

  /** 移除某个人参与的所有配对（正常只有一条，这里防脏数据） */
  remove(list, uin) {
    const id = String(uin)
    return list.filter(pair => pair.man.uin !== id && pair.woman.uin !== id)
  },
}

export default pairs
