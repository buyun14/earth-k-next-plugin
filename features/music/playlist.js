/**
 * 歌单：按用户存储歌曲名列表与播放游标
 *
 * 旧版存在两个问题：
 *   1. 歌单写在 Yunzai 根目录 resources/<QQ>.txt，用逗号分隔，歌名里带逗号就坏
 *   2. 播放游标 n 是模块级全局变量，所有用户共用同一个位置
 * 这里改为 Redis JSON 存储 + 每用户独立游标。
 *
 * 并发：增删都是「读整份 → 改 → 写回」，并发时会丢更新（两次 add 都成功却只剩一首），
 * 所以同一用户的写操作在进程内串行执行。机器人是 PM2 fork 单实例，这已足够；
 * 若将来多实例部署，需要把这里换成 Redis 原子操作（Lua / WATCH）。
 */
import { store } from '../../lib/store.js'

const MAX_SONGS = 100

const listKey = userId => store.key('music', 'playlist', String(userId))
const cursorKey = userId => store.key('music', 'cursor', String(userId))

function normalize(list) {
  if (!Array.isArray(list)) return []
  return list.map(item => String(item ?? '').trim()).filter(Boolean)
}

/** 同一用户的写操作排队执行，前一个结束后才跑下一个 */
const locks = new Map()

function withLock(userId, fn) {
  const key = String(userId)
  const prev = locks.get(key) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  // tail 永不 reject，保证队列不会因某次失败而中断
  const tail = run.then(
    () => {},
    () => {},
  )
  locks.set(key, tail)
  tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key)
  })
  return run
}

export const playlist = {
  max: MAX_SONGS,

  async list(userId) {
    return normalize(await store.getJSON(listKey(userId), []))
  },

  async add(userId, name) {
    const song = String(name ?? '').trim()
    if (!song) return { ok: false, reason: '歌名不能为空' }

    return await withLock(userId, async () => {
      const list = await this.list(userId)
      if (list.includes(song)) return { ok: false, reason: `「${song}」已经在歌单里了` }
      if (list.length >= MAX_SONGS) return { ok: false, reason: `歌单最多 ${MAX_SONGS} 首` }

      list.push(song)
      await store.setJSON(listKey(userId), list)
      return { ok: true, song, size: list.length }
    })
  },

  /** @param {number} index 从 1 开始的序号 */
  async remove(userId, index) {
    return await withLock(userId, async () => {
      const list = await this.list(userId)
      const at = Number(index) - 1
      if (!Number.isInteger(at) || at < 0 || at >= list.length) {
        return { ok: false, reason: `序号超出范围（1~${list.length}）` }
      }

      const [song] = list.splice(at, 1)
      await store.setJSON(listKey(userId), list)

      // 游标跟随歌曲位置：删掉前面的歌要前移（否则「下一首」会跳歌），
      // 删掉当前正在播的歌则停在原位，此时该位置指向原来的下一首
      const cursor = await this.cursor(userId)
      const next = at < cursor ? cursor - 1 : Math.min(cursor, Math.max(0, list.length - 1))
      if (next !== cursor) await this.setCursor(userId, next)

      return { ok: true, song, size: list.length }
    })
  },

  async cursor(userId) {
    const value = Number.parseInt(await store.get(cursorKey(userId)), 10)
    return Number.isInteger(value) && value >= 0 ? value : 0
  },

  async setCursor(userId, index) {
    await store.set(cursorKey(userId), String(Math.max(0, Number(index) || 0)))
  },
}
