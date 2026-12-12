/**
 * 网易云音源：搜索 + 播放地址
 *
 * - 搜索默认走网易官方接口（/api/search/get/web，不需要 cookie，相关性正常）
 * - 第三方 NeteaseCloudMusicApi 实例（?keywords=）实测会把「稻香」搜成 Coldplay 的「42」，
 *   所以不再作为默认，只留作可配置的备用接口 searchFallbackApi
 * - 播放地址走网易官方接口，需要 MUSIC_U cookie；
 *   没有 cookie 时只能搜索，播放会给出明确提示（旧的免 cookie 外链已 302 到 404）
 */
import { request, HttpError } from '../../lib/http.js'
import { MusicError } from './errors.js'

const APP_UA = 'Dalvik/2.1.0 (Linux; U; Android 12; MI Build/SKQ1.211230.001)'
const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

/** 官方接口用 s= 参数并要求 Referer，第三方实例用 keywords= */
const isOfficial = api => /music\.163\.com/.test(api)

export class NeteaseProvider {
  id = 'netease'
  label = '网易云'
  canPlay = true

  constructor({ searchApi, searchFallbackApi, playApi, limit = 10, timeout = 15000 } = {}) {
    this.searchApi = searchApi
    this.searchFallbackApi = searchFallbackApi
    this.playApi = playApi
    this.limit = limit
    this.timeout = timeout
  }

  /**
   * 主接口失败（网络 / HTTP / 格式异常）时才尝试备用接口；
   * 主接口正常返回空结果视为「没搜到」，不再兜底，避免拿到无关结果。
   */
  async search(keyword, { limit = this.limit } = {}) {
    const apis = [this.searchApi, this.searchFallbackApi].filter(Boolean)
    if (!apis.length) throw new MusicError('未配置网易云搜索接口')

    let lastError
    for (const api of apis) {
      try {
        return await this.searchVia(api, keyword, limit)
      } catch (err) {
        lastError = err
      }
    }
    throw lastError
  }

  async searchVia(api, keyword, limit) {
    const official = isOfficial(api)
    const query = official
      ? `s=${encodeURIComponent(keyword)}&type=1&limit=${limit}`
      : `keywords=${encodeURIComponent(keyword)}&limit=${limit}`
    const res = await request(`${api}?${query}`, {
      timeout: this.timeout,
      retry: 1,
      headers: official ? { Referer: 'https://music.163.com/', 'User-Agent': WEB_UA } : undefined,
    })
    if (!res.ok) throw new HttpError(`网易云搜索失败（HTTP ${res.status}）`, { status: res.status })

    const body = res.json()
    const result = body?.result
    if (!result || typeof result !== 'object') {
      throw new MusicError(body?.msg || '网易云搜索返回格式异常')
    }
    // 官方接口零结果时只返回 songCount、省略 songs：这是正常空结果，不是接口故障，
    // 不能因此触发备用接口（备用源可能返回完全无关的歌）
    const songs = Array.isArray(result.songs) ? result.songs : []

    return songs.map(song => ({
      source: this.id,
      id: String(song.id),
      name: song.name,
      artist: (song.artists ?? []).map(artist => artist.name).join('、'),
      album: song.album?.name ?? '',
      duration: song.duration ?? 0,
      // 0 免费，1 / 4 / 8 为会员或付费相关；仅保留字段，播放时由官方接口裁决
      fee: song.fee ?? 0,
      link: `https://music.163.com/#/song?id=${song.id}`,
    }))
  }

  /**
   * @param {{id:string}} song
   * @param {{cookie:string}} auth
   * @returns {Promise<{url:string,size:number,br:number}>}
   */
  async play(song, { cookie } = {}) {
    if (!cookie) {
      throw new MusicError('未配置网易云 cookie，无法获取播放地址（请设置环境变量 EKN_MUSIC_NETEASE_COOKIE 后重启）')
    }

    // ids 为纯数字数组，按已验证的原始格式提交
    const body = `ids=${JSON.stringify([String(song.id)])}&level=standard&encodeType=mp3`
    const res = await request(this.playApi, {
      method: 'POST',
      timeout: this.timeout,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': APP_UA,
        Cookie: `versioncode=8008070; os=android; channel=xiaomi; appver=8.8.70; MUSIC_U=${cookie}`,
      },
      body,
    })
    if (!res.ok) throw new HttpError(`获取播放地址失败（HTTP ${res.status}）`, { status: res.status })

    const item = res.json()?.data?.[0]
    if (!item?.url) {
      const noCopyright = item?.code === 404
      const err = new MusicError(noCopyright ? '这首歌没有版权或需要会员，换一首试试' : '获取播放地址失败')
      // 无版权 / 会员歌曲：调用方可以跳过它换下一首候选
      err.skip = noCopyright
      throw err
    }
    return { url: item.url, size: Number(item.size) || 0, br: Number(item.br) || 0 }
  }
}
