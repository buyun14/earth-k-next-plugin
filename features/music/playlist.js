/**
 * 歌单：按用户存储歌曲名列表与播放游标
 *
 * 歌曲与游标保存在同一个 Redis 值里。旧版分开的歌曲数组和游标在首次修改时合并。
 * 增删和选曲共用每用户队列，适用于 PM2 fork 单实例。多实例部署需要 Redis 原子读改写（Lua / WATCH）。
 */
import { store } from '../../lib/store.js'

const MAX_SONGS = 100

const listKey = userId => store.key('music', 'playlist', String(userId))
const legacyCursorKey = userId => store.key('music', 'cursor', String(userId))

function songsOf(data) {
  const list = Array.isArray(data) ? data : data?.songs
  if (!Array.isArray(list)) return []
  return list.map(item => String(item ?? '').trim()).filter(Boolean)
}

async function loadState(userId) {
  const data = await store.getJSON(listKey(userId))
  const songs = songsOf(data)
  const betweenSongs = songs.length > 0 && data?.betweenSongs === true
  const savedCursor = Array.isArray(data)
    ? Number.parseInt(await store.get(legacyCursorKey(userId)), 10)
    : data?.cursor
  const cursor = Number.isInteger(savedCursor) && savedCursor >= 0 ? savedCursor : 0
  const lastPosition = betweenSongs ? songs.length : Math.max(0, songs.length - 1)
  return { songs, cursor: Math.min(cursor, lastPosition), betweenSongs }
}

/** 同一用户的写操作排队执行，前一个结束后才跑下一个 */
const locks = new Map()

function withLock(userId, fn) {
  const key = String(userId)
  const prev = locks.get(key) ?? Promise.resolve()
  const run = prev.then(fn)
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
    return songsOf(await store.getJSON(listKey(userId)))
  },

  async add(userId, name) {
    const song = String(name ?? '').trim()
    if (!song) return { ok: false, reason: '歌名不能为空' }

    return await withLock(userId, async () => {
      const state = await loadState(userId)
      const { songs } = state
      if (songs.includes(song)) return { ok: false, reason: `「${song}」已经在歌单里了` }
      if (songs.length >= MAX_SONGS) return { ok: false, reason: `歌单最多 ${MAX_SONGS} 首` }

      songs.push(song)
      await store.setJSON(listKey(userId), state)
      return { ok: true, song, size: songs.length }
    })
  },

  /** @param {number} index 从 1 开始的序号 */
  async remove(userId, index) {
    return await withLock(userId, async () => {
      const { songs, cursor, betweenSongs } = await loadState(userId)
      const at = Number(index) - 1
      if (!Number.isInteger(at) || at < 0 || at >= songs.length) {
        return { ok: false, reason: `序号超出范围（1~${songs.length}）` }
      }

      const [song] = songs.splice(at, 1)
      // 删除当前曲目后，游标停在两首歌之间，左右分别是上一首和下一首。
      await store.setJSON(listKey(userId), {
        songs,
        cursor: at < cursor ? cursor - 1 : cursor,
        betweenSongs: songs.length > 0 && (betweenSongs || at === cursor),
      })
      return { ok: true, song, size: songs.length }
    })
  },

  /** @param {number|'顺序播放'|'下一首'|'上一首'} selection 数字为从 1 开始的序号 */
  async select(userId, selection) {
    return await withLock(userId, async () => {
      const { songs, cursor, betweenSongs } = await loadState(userId)
      const total = songs.length
      if (!total) return { ok: false, reason: '你的歌单还是空的，发送 #新增歌单 <歌名> 添加' }

      let position
      if (typeof selection === 'number') {
        if (!Number.isInteger(selection) || selection < 1 || selection > total) {
          return { ok: false, reason: `序号超出范围（1~${total}）` }
        }
        position = selection - 1
      } else {
        let offset = 0
        if (selection === '上一首') offset = -1
        else if (selection === '下一首' && !betweenSongs) offset = 1
        position = (cursor + offset + total) % total
      }

      await store.setJSON(listKey(userId), { songs, cursor: position, betweenSongs: false })
      return { ok: true, song: songs[position], position, total }
    })
  },
}
