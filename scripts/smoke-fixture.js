import { once } from 'node:events'
import { createServer } from 'node:http'

export const EMPTY_MUSIC_QUERY = '无匹配测试曲目'

/** 用本地接口覆盖点歌链路，并接收配置重载触发的表情目录刷新。 */
export async function startSmokeFixture() {
  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1')
    let body
    if (pathname === '/netease') {
      const name = searchParams.get('keywords')
      body = name === EMPTY_MUSIC_QUERY
        ? { result: { songCount: 0 } }
        : { result: { songCount: 1, songs: [{ id: 1, name, artists: [{ name: '测试歌手' }] }] } }
    } else if (pathname === '/qq') {
      body = { data: [{ songid: 1, song: searchParams.get('msg'), singer: '测试歌手', mid: 'test-song' }] }
    } else if (pathname === '/memes/keys') {
      body = []
    } else {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  server.unref()
  const url = `http://127.0.0.1:${server.address().port}`
  process.env.EKN_MUSIC_NETEASE_SEARCH_API = `${url}/netease`
  process.env.EKN_MUSIC_NETEASE_SEARCH_FALLBACK_API = ''
  process.env.EKN_MUSIC_NETEASE_PLAY_API = `${url}/play`
  process.env.EKN_MUSIC_NETEASE_COOKIE = ''
  process.env.EKN_MUSIC_QQ_SEARCH_API = `${url}/qq`
  process.env.EKN_EMOTICON_API_BASE_URL = `${url}/memes/`
  return server
}
