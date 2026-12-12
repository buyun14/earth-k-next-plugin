/**
 * QQ 音乐音源：仅搜索
 *
 * 后端的播放地址接口（?n=1&q=7）当前固定返回
 *   {"code":-4,"text":"1、Cookie可能失效了…"}
 * 各种 q / br 参数都一样，因此这里只保留搜索能力，播放时给出明确说明，
 * 不再像旧版那样直接读 data.data.song 抛出 TypeError。
 */
import { request, HttpError } from '../../lib/http.js'
import { MusicError } from './errors.js'

export class QQProvider {
  id = 'qq'
  label = 'QQ音乐'
  canPlay = false

  constructor({ searchApi, limit = 10, timeout = 15000 } = {}) {
    this.searchApi = searchApi
    this.limit = limit
    this.timeout = timeout
  }

  async search(keyword, { limit = this.limit } = {}) {
    const url = `${this.searchApi}?msg=${encodeURIComponent(keyword)}&limit=${limit}`
    const res = await request(url, { timeout: this.timeout, retry: 1 })
    if (!res.ok) throw new HttpError(`QQ 音乐搜索失败（HTTP ${res.status}）`, { status: res.status })

    const data = res.json()
    if (!Array.isArray(data?.data)) throw new MusicError(data?.text || 'QQ 音乐搜索返回格式异常')

    return data.data.map(song => ({
      source: this.id,
      id: String(song.songid),
      name: song.song,
      artist: Array.isArray(song.singers) ? song.singers.join('、') : song.singer || '',
      album: song.album ?? '',
      link: song.mid ? `https://y.qq.com/n/ryqq/songDetail/${song.mid}` : 'https://y.qq.com/',
    }))
  }

  async play() {
    throw new MusicError('QQ 音源的播放接口已失效（后端返回 Cookie 失效），请改用网易云：#点歌 <歌名>')
  }
}
