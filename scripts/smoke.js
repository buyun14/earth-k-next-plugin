#!/usr/bin/env node
/**
 * 冒烟测试：脱离机器人验证「加载 → 目录 → 渲染」链路
 *
 * 用法（在插件目录或任意位置执行均可）：
 *   node scripts/smoke.js                  只验证入口加载与功能开关
 *   node scripts/smoke.js --catalog        额外从后端拉取目录并打印统计
 *   node scripts/smoke.js --match 摸头      验证关键词匹配（最长优先）
 *   node scripts/smoke.js --render 摸       用 64×64 测试图真实渲染一次
 *   node scripts/smoke.js --list           渲染表情列表图
 *   node scripts/smoke.js --music [歌名]    验证点歌搜索、会话、歌单与命令链路
 *   node scripts/smoke.js --music-play [歌名] 额外校验网易云播放地址（需 EKN_MUSIC_NETEASE_COOKIE）
 *   node scripts/smoke.js --piano           验证弹琴（真实 ffmpeg 合成与音频质量）与命令链路
 *   node scripts/smoke.js --fortune         验证今日运势字段校验与命令链路
 *   node scripts/smoke.js --emojimix        验证表情匹配与命令链路
 *   node scripts/smoke.js --tools           以上三项一起跑
 *   node scripts/smoke.js --tools-net       以上三项 + 真实请求今日运势与表情合成接口
 *
 * 不启动机器人、不写 Redis（全局 redis 未注入时自动走内存兜底）。
 */

import zlib from 'node:zlib'
import { EMPTY_MUSIC_QUERY, startSmokeFixture } from './smoke-fixture.js'
import { isolateTestRun } from './test-workspace.js'

isolateTestRun(import.meta.url)

const argv = process.argv.slice(2)
const flag = name => argv.includes(name)
const valueOf = name => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

const wantMusic = flag('--music') || flag('--music-play')
// 命令级验证要连续触发同一用户的命令，冒烟时关掉用户冷却（顺带验证环境变量覆盖）
if (wantMusic) process.env.EKN_MUSIC_LIMIT_USER_COOLDOWN ??= '0'

const wantAll = flag('--tools') || flag('--tools-net')
const wantPiano = wantAll || flag('--piano')
const wantPianoMedia = wantPiano && !flag('--no-media')
const wantFortune = wantAll || flag('--fortune')
const wantEmojiMix = wantAll || flag('--emojimix')
const offline = flag('--offline')
const wantNet = flag('--tools-net') && !offline
const fixture = wantMusic && offline ? await startSmokeFixture() : null
if (wantPiano) process.env.EKN_PIANO_LIMIT_USER_COOLDOWN ??= '0'
if (wantFortune) process.env.EKN_FORTUNE_LIMIT_USER_COOLDOWN ??= '0'
if (wantEmojiMix) process.env.EKN_EMOJIMIX_LIMIT_USER_COOLDOWN ??= '0'

// 模拟云崽运行时全局对象
const consoleLogger = {
  trace: (...a) => console.debug(...a),
  debug: (...a) => console.debug(...a),
  info: (...a) => console.log(...a),
  warn: (...a) => console.warn(...a),
  error: (...a) => console.error(...a),
  mark: (...a) => console.log(...a),
}
globalThis.logger = consoleLogger
globalThis.segment = {
  image: buffer => ({ type: 'image', file: buffer }),
  record: file => ({ type: 'record', file }),
}

// ---- 生成测试用 PNG（后端对 1×1 这类极小图会直接 500，所以用 64×64） ----
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let c = 0xffffffff
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

function makePng(size = 64) {
  const stride = size * 3 + 1
  const raw = Buffer.alloc(stride * size)
  for (let y = 0; y < size; y++) {
    const row = y * stride
    for (let x = 0; x < size; x++) {
      const at = row + 1 + x * 3
      raw[at] = (x * 4) % 256
      raw[at + 1] = (y * 4) % 256
      raw[at + 2] = 128
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

const SAMPLE_PNG = makePng(64)

const ok = message => console.log(`  ✓ ${message}`)
const fail = message => {
  console.error(`  ✗ ${message}`)
  process.exitCode = 1
}

/** 按文件头识别图片格式（后端可能返回 PNG / GIF / JPEG / WEBP） */
function imageType(buffer) {
  if (buffer.length < 4) return ''
  if (buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'PNG'
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'JPEG'
  if (buffer.subarray(0, 3).toString('ascii') === 'GIF') return 'GIF'
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'WEBP'
  }
  return ''
}

console.log('== 1. 入口加载 ==')
const entry = await import('../index.js')
const { config } = await import('../lib/config.js')
const names = Object.keys(entry.apps)
const failed = entry.report.filter(item => item.status === 'failed')
for (const item of entry.report) {
  console.log(`    - ${item.name}（${item.title}）：${item.status}${item.error ? ` -> ${item.error.message}` : ''}`)
}
if (failed.length) fail(`有功能加载失败：${failed.map(i => i.name).join('、')}`)
else if (names.length) ok(`已加载功能：${names.join('、')}`)
else ok('没有功能被启用（全部按配置关闭）')
if (config.issues.unknown.length) fail(`未知配置项：${config.issues.unknown.join(', ')}`)
if (config.issues.typeErrors.length) fail(`配置类型错误：${config.issues.typeErrors.join('; ')}`)
if (config.issues.env.length) ok(`环境变量覆盖：${config.issues.env.join(', ')}`)

if (!offline && (flag('--catalog') || flag('--match') || flag('--render') || flag('--list'))) {
  console.log('== 2. 表情目录 ==')
  const { MemeClient } = await import('../features/emoticon/client.js')
  const { Catalog } = await import('../features/emoticon/catalog.js')
  const client = new MemeClient(config.get('emoticon.api'))
  const catalog = new Catalog({ client, ...config.get('emoticon.catalog') })

  const started = Date.now()
  await catalog.ensure({ force: flag('--catalog') })
  if (catalog.size) {
    ok(`${catalog.size} 个表情 / ${catalog.keywordCount} 个关键词，来源 ${catalog.source}，耗时 ${Date.now() - started}ms`)
    ok(`索引分桶 ${catalog.index.size} 个首字符，最大桶 ${Math.max(...[...catalog.index.values()].map(b => b.length))} 个关键词`)
  } else {
    fail('目录为空，检查后端是否启动')
  }

  const matchText = valueOf('--match')
  if (matchText !== undefined) {
    console.log('== 3. 关键词匹配 ==')
    const hit = catalog.match(matchText)
    if (hit) ok(`「${matchText}」-> ${hit.meme.key}（关键词 ${hit.keyword}）`)
    else fail(`「${matchText}」未命中任何关键词`)
  }

  const renderText = valueOf('--render')
  if (renderText !== undefined) {
    console.log('== 4. 真实渲染 ==')
    const { buildArgs } = await import('../features/emoticon/args.js')
    const hit = catalog.match(renderText)
    if (!hit) {
      fail(`「${renderText}」未命中任何关键词`)
    } else {
      const params = hit.meme.params_type ?? {}
      const images = Array.from({ length: Number(params.min_images || 0) }, () => ({
        buffer: SAMPLE_PNG,
        contentType: 'image/png',
      }))
      const args = buildArgs(hit.meme, { token: '', userInfos: [{ name: '冒烟测试', gender: 'unknown' }] })
      console.log(`    key=${hit.meme.key} images=${images.length} args=${JSON.stringify(args)}`)
      try {
        const buffer = await client.render(hit.meme.key, { images, texts: [], args })
        const type = imageType(buffer)
        if (buffer.length > 0 && type) ok(`渲染成功：${buffer.length} 字节 ${type}`)
        else fail(`渲染结果异常：${buffer.length} 字节，未识别出图片格式`)
      } catch (err) {
        fail(`渲染失败：${err.message}${err.detail ? `（${err.detail}）` : ''}`)
      }
    }
  }

  if (flag('--list')) {
    console.log('== 5. 列表渲染 ==')
    try {
      const buffer = await client.renderList()
      ok(`列表图 ${buffer.length} 字节`)
    } catch (err) {
      fail(`列表渲染失败：${err.message}${err.detail ? `（${err.detail}）` : ''}`)
    }
  }
}

if (wantMusic) {
  console.log('== 6. 点歌 / 歌单 ==')
  const { store } = await import('../lib/store.js')
  const { setFeatureEnabled } = await import('../lib/registry.js')
  const { request } = await import('../lib/http.js')
  const { NeteaseProvider } = await import('../features/music/netease.js')
  const { QQProvider } = await import('../features/music/qq.js')
  const { session } = await import('../features/music/session.js')
  const { playlist } = await import('../features/music/playlist.js')
  const { MusicError, toUserMessage } = await import('../features/music/errors.js')
  const Music = (await import('../features/music/index.js')).default

  const rawKeyword = valueOf('--music') ?? valueOf('--music-play')
  const keyword = rawKeyword && !rawKeyword.startsWith('--') ? rawKeyword : '晴天'
  const musicCfg = config.get('music', {})
  const netease = new NeteaseProvider(musicCfg.netease)
  const qq = new QQProvider(musicCfg.qq)
  const cookieKey = store.key('music', 'netease', 'cookie')
  const savedCookie = await store.get(cookieKey)
  const cookie = savedCookie || config.get('music.netease.cookie', '')
  const uid = 'smoke-user'
  console.log(
    `    关键词「${keyword}」，默认音源 ${musicCfg.defaultSource}，存储 ${store.persistent ? 'Redis' : '内存兜底'}，cookie ${cookie ? `已提供（${cookie.length} 字符）` : '未提供'}`,
  )

  // ---- 6.1 音源 ----
  // 相关性校验：接口失效时会把「稻香」搜成完全无关的歌，这里要求至少有一首命中关键词
  const relevantCount = (list, word) =>
    list.filter(song => song.name.includes(word) || word.includes(song.name)).length

  let songs = []
  try {
    songs = await netease.search(keyword, { limit: 5 })
    if (songs.length) ok(`网易云搜索 ${songs.length} 首，首条：${songs[0].name} - ${songs[0].artist}（id ${songs[0].id}）`)
    else fail('网易云搜索返回空结果')
    if (songs.length && !relevantCount(songs, keyword)) {
      fail(`网易云搜索结果与「${keyword}」无关，搜索接口可能已失效`)
    }
  } catch (err) {
    fail(`网易云搜索失败：${err.message}`)
  }

  try {
    const qqSongs = await qq.search(keyword, { limit: 5 })
    if (qqSongs.length) ok(`QQ 音乐搜索 ${qqSongs.length} 首，首条：${qqSongs[0].name} - ${qqSongs[0].artist}`)
    else fail('QQ 音乐搜索返回空结果')
    if (qqSongs.length && !relevantCount(qqSongs, keyword)) {
      fail(`QQ 音乐搜索结果与「${keyword}」无关，搜索接口可能已失效`)
    }
  } catch (err) {
    fail(`QQ 音乐搜索失败：${err.message}`)
  }

  try {
    await qq.play()
    fail('QQ 音源 play() 应当抛出友好错误')
  } catch (err) {
    if (err instanceof MusicError) ok(`QQ 音源播放按预期拒绝：${err.message}`)
    else fail(`QQ 音源 play() 抛出了非预期错误：${err.message}`)
  }

  // 用固定响应校验 songCount: 0 省略 songs 的解析。线上搜索可能为同一查询返回推荐曲目。
  if (offline) {
    try {
      const empty = await netease.search(EMPTY_MUSIC_QUERY, { limit: 5 })
      if (Array.isArray(empty) && !empty.length) ok('零结果关键词返回空数组')
      else fail('零结果关键词未返回空数组')
    } catch (err) {
      fail(`零结果关键词被当成接口故障：${err.message}`)
    }
  }

  // ---- 6.2 会话与歌单（存储层） ----
  try {
    await session.save(uid, { keyword, source: 'netease', songs }, 60)
    const loaded = await session.load(uid)
    if (loaded?.songs?.length === songs.length && loaded.keyword === keyword) {
      ok(`搜索会话按用户存取正常（${loaded.songs.length} 首）`)
    } else {
      fail('搜索会话存取不一致')
    }
    await session.clear(uid)
    if ((await session.load(uid)) === null) ok('搜索会话可清除')
    else fail('搜索会话清除失败')
  } catch (err) {
    fail(`搜索会话测试出错：${err.message}`)
  }

  try {
    const first = await playlist.add(uid, '晴天')
    const dup = await playlist.add(uid, '晴天')
    const second = await playlist.add(uid, '稻香')
    const selected = await playlist.select(uid, 2)
    const removed = await playlist.remove(uid, 1)
    const rest = await playlist.list(uid)
    const current = await playlist.select(uid, '顺序播放')
    const out = await playlist.remove(uid, 99)
    if (
      first.ok &&
      !dup.ok &&
      second.ok &&
      selected.song === '稻香' &&
      removed.ok &&
      removed.song === '晴天' &&
      rest.length === 1 &&
      rest[0] === '稻香' &&
      current.song === '稻香' &&
      !out.ok
    ) {
      ok('歌单增删 / 去重 / 游标 / 越界判定正常')
    } else {
      fail(`歌单逻辑异常：${JSON.stringify({ first, dup, second, selected, removed, rest, current, out })}`)
    }
    await playlist.remove(uid, 1)
  } catch (err) {
    fail(`歌单测试出错：${err.message}`)
  }

  // 并发：两次 add 同时发起都必须保留，否则就是「读整份 → 改 → 写回」丢更新
  try {
    const concUser = 'smoke-concurrent'
    const results = await Promise.all([playlist.add(concUser, '并发A'), playlist.add(concUser, '并发B')])
    const list = await playlist.list(concUser)
    if (results.every(item => item.ok) && list.length === 2) ok('并发新增两首歌都保留')
    else fail(`并发新增丢更新：${JSON.stringify({ results, list })}`)
  } catch (err) {
    fail(`并发新增测试出错：${err.message}`)
  }

  // 旧版歌单与游标分开保存；选曲和删除交错时仍要以排队顺序更新同一份状态。
  try {
    const curUser = 'smoke-cursor'
    await store.setJSON(store.key('music', 'playlist', curUser), ['A', 'B', 'C', 'D'])
    await store.set(store.key('music', 'cursor', curUser), '1')
    const [selected, removed] = await Promise.all([
      playlist.select(curUser, '顺序播放'),
      playlist.remove(curUser, 1),
    ])
    const next = await playlist.select(curUser, '下一首')
    const removedCurrent = await playlist.remove(curUser, 2)
    const afterCurrent = await playlist.select(curUser, '下一首')
    if (
      selected.song === 'B' && removed.song === 'A' && next.song === 'C' &&
      removedCurrent.song === 'C' && afterCurrent.song === 'D'
    ) {
      ok('兼容旧歌单，选曲与删除串行，删除当前曲目后「下一首」顺序正确')
    } else {
      fail(`歌单选择顺序异常：${JSON.stringify({ selected, removed, next, removedCurrent, afterCurrent })}`)
    }
  } catch (err) {
    fail(`游标测试出错：${err.message}`)
  }

  if (
    toUserMessage(new MusicError('测试文案')) === '测试文案' &&
    /超时/.test(toUserMessage({ kind: 'timeout' })) &&
    /HTTP 502/.test(toUserMessage({ status: 502 }))
  ) {
    ok('异常翻译为用户文案正常')
  } else {
    fail('异常翻译不符合预期')
  }

  // ---- 6.3 发送兜底 ----
  const { sendSong } = await import('../features/music/send.js')
  const fakeSender = recordResult => {
    const out = []
    return {
      out,
      e: {
        reply: async content => {
          out.push(content)
          // 云崽会把适配器异常包成 { error: [...] } 返回，而不是抛出
          return content?.type === 'record' ? recordResult : true
        },
      },
    }
  }
  const textOnly = out => out.filter(item => typeof item === 'string').join('\n')
  const sampleSong = { name: '测试', artist: 'A', link: 'https://example.com/s' }

  try {
    const failed = fakeSender({ error: [new Error('模拟适配器失败')] })
    await sendSong(failed.e, {
      song: sampleSong,
      audio: { url: 'https://example.com/a.mp3', size: 1024 },
      withInfo: false,
    })
    const text = textOnly(failed.out)
    if (text.includes('语音发送失败') && text.includes(sampleSong.link)) {
      ok('适配器返回 { error } 时回退为链接（withInfo 关闭也给出链接）')
    } else {
      fail(`发送失败兜底异常：${JSON.stringify(failed.out)}`)
    }

    const oversize = fakeSender(true)
    await sendSong(oversize.e, {
      song: sampleSong,
      audio: { url: 'https://example.com/a.mp3', size: 50 * 1048576 },
      withInfo: false,
      maxBytes: 1048576,
    })
    const overText = textOnly(oversize.out)
    if (overText.includes('超出上限') && overText.includes(sampleSong.link)) {
      ok('音频超限且关闭 withInfo 时，承诺的链接真的出现在回复里')
    } else {
      fail(`超限兜底异常：${JSON.stringify(oversize.out)}`)
    }

    const success = fakeSender({ message_id: 1 })
    await sendSong(success.e, {
      song: sampleSong,
      audio: { url: 'https://example.com/a.mp3', size: 1024 },
      withInfo: false,
    })
    if (success.out.length === 1 && success.out[0]?.type === 'record') ok('发送成功时不产生多余文本')
    else fail(`发送成功时回复异常：${JSON.stringify(success.out)}`)
  } catch (err) {
    fail(`发送兜底测试出错：${err.message}`)
  }

  // ---- 6.4 命令级：按加载器的方式匹配规则并调用插件类 ----
  const rules = new Music().rule.map(rule => ({ ...rule, reg: new RegExp(rule.reg) }))
  const textOf = content =>
    typeof content === 'string'
      ? content
      : content?.type === 'record'
        ? `[record] ${content.file}`
        : JSON.stringify(content)

  const replies = []
  async function runCmd(msg, { user = uid, group = 'smoke-group', isMaster = false } = {}) {
    const rule = rules.find(item => item.reg.test(msg))
    if (!rule) return { texts: ['<没有规则匹配>'], raw: [] }
    if (rule.permission === 'master' && !isMaster) return { texts: ['暂无权限，只有主人才能操作'], raw: [] }

    const before = replies.length
    const e = {
      msg,
      user_id: user,
      group_id: group,
      isMaster,
      reply: async content => {
        replies.push(content)
        return true
      },
    }
    await new Music()[rule.fnc](e)
    const raw = replies.slice(before)
    return { texts: raw.map(textOf), raw }
  }

  const expect = async (msg, fragment, options) => {
    const { texts } = await runCmd(msg, options)
    const joined = texts.join(' | ')
    if (joined.includes(fragment)) ok(`${msg} -> ${fragment}`)
    else fail(`${msg} 期望包含「${fragment}」，实际：${joined || '<无回复>'}`)
  }

  await expect('#点歌', '请发送 #点歌')
  await expect(`#点歌 ${keyword}`, '找到')
  await expect('#听99', '序号超出范围')

  // 会话按用户保存，后一次 #点歌 会覆盖前一次，所以播放校验必须紧跟网易云搜索
  const recordOf = result => result.raw.find(item => item?.type === 'record')
  const sessionPlay = await runCmd('#听1')
  const directPlay = await runCmd(`#播放 ${keyword}`)
  if (cookie) {
    const record = recordOf(sessionPlay) ?? recordOf(directPlay)
    const how = recordOf(sessionPlay) ? '#听1' : '#播放'
    if (record?.file) ok(`${how} 拿到播放地址并生成语音段：${record.file.slice(0, 60)}…`)
    else fail(`#听1 / #播放 都未生成语音段：${[...sessionPlay.texts, ...directPlay.texts].join(' | ') || '<无回复>'}`)
  } else {
    const joined = [...sessionPlay.texts, ...directPlay.texts].join(' | ')
    if (joined.includes('未配置网易云 Cookie') && !recordOf(sessionPlay) && !recordOf(directPlay)) {
      ok('#听1 / #播放 在无 cookie 时给出明确提示')
    } else {
      fail(`无 cookie 时播放提示不符：${joined || '<无回复>'}`)
    }
  }

  // QQ 只能搜索：列表必须真的给出链接，否则「仅提供链接」就是空话
  const qqList = await runCmd(`#点歌 qq ${keyword}`)
  const qqText = qqList.texts.join(' | ')
  if (qqText.includes('y.qq.com') && qqText.includes('请点击上面的链接试听')) ok('QQ 列表给出了可点击的歌曲链接')
  else fail(`QQ 列表缺少链接：${qqText || '<无回复>'}`)

  await expect('#点歌 酷狗 晴天', '酷狗音源已下线')
  await expect('#我的歌单', '你的歌单还是空的')
  await expect('#新增歌单 晴天', '已加入歌单')
  await expect('#我的歌单', '1. 晴天')
  await expect('#去除歌单 1', '已从歌单移除')

  // 用假 Cookie 验证写入、权限和输入解析，测试后恢复原值。
  try {
    const sampleCookie = '0123456789abcdef'.repeat(4)
    const denied = await runCmd(`#填写网易ck ${sampleCookie}`)
    const deniedValue = await store.get(cookieKey)
    const invalid = await runCmd('#填写网易ck deadbeef', { isMaster: true })
    const invalidValue = await store.get(cookieKey)
    const saved = await runCmd(`#填写网易ck Cookie: MUSIC_U=${sampleCookie}; os=android`, { isMaster: true })
    const reply = saved.texts.join(' | ')
    if (
      denied.texts.some(text => text.includes('只有主人')) && deniedValue === savedCookie &&
      invalid.texts.some(text => text.includes('格式不对')) && invalidValue === savedCookie &&
      reply.includes('已设置') && !reply.includes(sampleCookie) && (await store.get(cookieKey)) === sampleCookie
    ) {
      ok('#填写网易ck 验证主人权限、格式校验和 Cookie 写入')
    } else {
      fail('#填写网易ck 的权限、格式校验或写入行为异常')
    }
  } finally {
    if (savedCookie == null) await store.del(cookieKey)
    else await store.set(cookieKey, savedCookie)
  }

  // 换音源后同一用户的会话应被覆盖，#听1 给出 QQ 的试听链接
  const afterQQ = await runCmd('#听1')
  const afterQQText = afterQQ.texts.join(' | ')
  if (afterQQText.includes('不支持直接播放') && afterQQText.includes('y.qq.com')) {
    ok('后一次 #点歌 覆盖了会话，#听1 给出试听链接')
  } else {
    fail(`会话未被覆盖或缺少链接：${afterQQText || '<无回复>'}`)
  }

  // ---- 6.5 开关：群 / 用户维度 ----
  await setFeatureEnabled('music', 'group:smoke-group', false)
  const gatedGroup = await runCmd(`#点歌 ${keyword}`)
  if (!gatedGroup.raw.length) ok('群维度关闭后命令不响应')
  else fail(`群维度关闭后仍有回复：${gatedGroup.texts.join(' | ')}`)
  await setFeatureEnabled('music', 'group:smoke-group', true)

  await setFeatureEnabled('music', `user:${uid}`, false)
  // group 传 null（不能传 undefined，否则会回落到默认群号）
  const gatedUser = await runCmd(`#点歌 ${keyword}`, { group: null })
  if (!gatedUser.raw.length) ok('用户维度关闭后命令不响应')
  else fail(`用户维度关闭后仍有回复：${gatedUser.texts.join(' | ')}`)
  await setFeatureEnabled('music', `user:${uid}`, true)

  // ---- 6.6 配置热重载：默认音源不可播 / 默认冷却 ----
  const reload = () => config.reload(true)

  // 默认音源设为 QQ（只能搜索）时，#播放 要自动改用可播音源；#网易播放 必须直接走网易云
  process.env.EKN_MUSIC_DEFAULT_SOURCE = 'qq'
  reload()
  const fallbackPlay = await runCmd(`#播放 ${keyword}`, { user: 'smoke-fallback' })
  const explicitPlay = await runCmd(`#网易播放 ${keyword}`, { user: 'smoke-explicit' })
  const fallbackText = fallbackPlay.texts.join(' | ')
  const explicitText = explicitPlay.texts.join(' | ')
  if (fallbackText.includes('默认音源') && fallbackText.includes('网易云') && !explicitText.includes('默认音源')) {
    ok('默认音源为 QQ 时：#播放 自动改用网易云，#网易播放 直接走网易云')
  } else {
    fail(`音源回退异常：#播放 -> ${fallbackText || '<无回复>'}；#网易播放 -> ${explicitText || '<无回复>'}`)
  }
  delete process.env.EKN_MUSIC_DEFAULT_SOURCE
  reload()

  // 恢复默认冷却（3 秒）：搜完立刻 #听 必须有响应，连续搜索仍应被限制
  delete process.env.EKN_MUSIC_LIMIT_USER_COOLDOWN
  reload()
  const cdUser = 'smoke-cooldown'
  const cdSearch = await runCmd(`#点歌 ${keyword}`, { user: cdUser })
  const cdPlay = await runCmd('#听1', { user: cdUser })
  const cdSearchAgain = await runCmd(`#点歌 ${keyword}`, { user: cdUser })
  if (cdSearch.raw.length && cdPlay.raw.length && !cdSearchAgain.raw.length) {
    ok('默认冷却下：搜索后立刻 #听 有响应，连续搜索仍被限制')
  } else {
    fail(
      `默认冷却行为异常：搜索 ${cdSearch.raw.length} 条、#听 ${cdPlay.raw.length} 条、再次搜索 ${cdSearchAgain.raw.length} 条`,
    )
  }

  // ---- 6.7 播放地址真实性（可选） ----
  if (flag('--music-play')) {
    if (!cookie) {
      console.log('    未提供 EKN_MUSIC_NETEASE_COOKIE，跳过播放地址真实性校验')
    } else {
      const url = (recordOf(sessionPlay) ?? recordOf(directPlay))?.file
      if (!url) {
        fail('没有可校验的播放地址')
      } else {
        try {
          const res = await request(url, {
            headers: { Range: 'bytes=0-2047' },
            maxBytes: 8192,
            timeout: 20000,
          })
          const type = res.headers.get('content-type') || '未知类型'
          if (res.status < 400 && res.buffer.length) {
            ok(`播放地址可用：HTTP ${res.status} ${type}，取回前 ${res.buffer.length} 字节`)
          } else {
            fail(`播放地址返回异常：HTTP ${res.status} ${type}`)
          }
        } catch (err) {
          fail(`播放地址请求失败：${err.message}`)
        }
      }
    }
  }
}

// ---- 弹琴 / 今日运势 / 表情合成共用：按加载器的方式匹配规则并调用插件类 ----
const makeRunner = PluginClass => {
  const rules = new PluginClass().rule.map(rule => ({ ...rule, reg: new RegExp(rule.reg) }))
  const textOf = content =>
    typeof content === 'string'
      ? content
      : content?.type === 'record'
        ? `[record] ${content.file}`
        : content?.type === 'image'
          ? '[image]'
          : JSON.stringify(content)

  const replies = []
  async function runCmd(msg, { user = 'smoke-user', group = 'smoke-group' } = {}) {
    const rule = rules.find(item => item.reg.test(msg))
    if (!rule) return { texts: ['<没有规则匹配>'], raw: [] }

    const before = replies.length
    const e = {
      msg,
      user_id: user,
      group_id: group,
      reply: async content => {
        replies.push(content)
        return true
      },
    }
    await new PluginClass()[rule.fnc](e)
    const raw = replies.slice(before)
    return { texts: raw.map(textOf), raw }
  }

  const expect = async (msg, fragment, options) => {
    const { texts } = await runCmd(msg, options)
    const joined = texts.join(' | ')
    if (joined.includes(fragment)) ok(`${msg} -> ${fragment}`)
    else fail(`${msg} 期望包含「${fragment}」，实际：${joined || '<无回复>'}`)
  }

  return { rules, runCmd, expect }
}

if (wantPiano) {
  console.log('== 7. 弹琴 ==')
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { execFileSync } = await import('node:child_process')
  const { paths } = await import('../lib/config.js')
  const { store } = await import('../lib/store.js')
  const { FriendlyError } = await import('../lib/errors.js')
  const { INSTRUMENTS, INSTRUMENT_NAMES, parseScore, resolveNotes, prepareOutput, renderScore, buildFfmpegArgs } =
    await import('../features/piano/synth.js')
  const pianoModule = await import('../features/piano/index.js')
  const Piano = pianoModule.default

  const pianoCfg = config.get('piano', {})
  const tempDir = String(pianoCfg.tempDir || '').trim() || path.join(paths.root, 'temp', 'piano')
  const expectError = (fn, label) => {
    try {
      fn()
      fail(`${label} 应当报错`)
    } catch (err) {
      if (err instanceof FriendlyError) ok(`${label} -> ${err.message}`)
      else fail(`${label} 抛出了非预期错误：${err.message}`)
    }
  }

  // ---- 7.1 乐谱解析 ----
  const basic = parseScore('1 2 3 1 1 2 3 1')
  if (basic.bpm === 100 && basic.notes.length === 8) {
    ok(`默认 100 BPM，8 个音符，跨度 ${Math.round(basic.totalMs)}ms`)
  } else {
    fail(`默认解析异常：${JSON.stringify({ bpm: basic.bpm, count: basic.notes.length })}`)
  }

  const fast = parseScore('1 2 3|200')
  if (fast.bpm === 200 && Math.abs(fast.beatMs - 300) < 1e-9) ok('倍速 200 -> 每拍 300ms')
  else fail('倍速解析异常')

  const timed = parseScore('1_ 2__ 3___ 4')
  const factors = timed.notes.map(note => note.factor).join(',')
  if (factors === '0.5,0.25,0.125,1') {
    ok(`时值系数 ${factors}，起始 ${timed.notes.map(note => Math.round(note.delayMs)).join('/')}ms`)
  } else {
    fail(`时值系数异常：${factors}`)
  }

  if (parseScore('1 2，3,4').notes.length === 4) ok('空格 / 半角逗号 / 全角逗号都能分隔')
  else fail('分隔符解析异常')

  // 休止与时值：总时长等于谱面时长，末音按 tailBeats 收尾
  const withRest = parseScore('1 0 2')
  const lastNote = withRest.notes.at(-1)
  if (withRest.notes[1].isRest && Math.abs(withRest.totalMs - 1800) < 1e-6 && Math.abs(lastNote.durMs - 600) < 1e-6) {
    ok(`休止符按时值占位，总时长 ${withRest.totalMs}ms，末音时值 ${lastNote.durMs}ms`)
  } else {
    fail(`休止 / 时值异常：${JSON.stringify(withRest.notes.map(n => [n.token, n.isRest, n.delayMs, n.durMs]))}`)
  }

  expectError(() => parseScore(''), '空乐谱')
  expectError(() => parseScore('abc'), '没有音符')
  expectError(() => parseScore('1 2|abc'), '倍速非数字')
  expectError(() => parseScore('1 2|5'), '倍速过小')
  expectError(() => parseScore('1 2|999'), '倍速过大')
  expectError(() => parseScore('1 '.repeat(200)), '音符过多')

  // ---- 7.2 音源 ----
  const available = pianoModule.availableInstruments()
  if (available.length === INSTRUMENT_NAMES.length) ok(`${available.length} 种乐器音源齐全`)
  else fail(`音源缺失：仅有 ${available.join('、') || '无'}`)

  const sampleDir = pianoModule.currentSampleDir()
  const pianoNotes = resolveNotes(parseScore('1 2 3'), {
    sampleDir,
    instrument: INSTRUMENTS['钢琴'],
    label: '钢琴',
  })
  expectError(
    () => resolveNotes(parseScore('1 ++1'), { sampleDir, instrument: INSTRUMENTS['八音盒'], label: '八音盒' }),
    '八音盒的 ++ 音调',
  )

  const restNotes = resolveNotes(parseScore('1 0 2'), {
    sampleDir,
    instrument: INSTRUMENTS['钢琴'],
    label: '钢琴',
  })
  if (restNotes[1].isRest && restNotes[1].file === null && restNotes[0].file && restNotes[2].file) {
    ok('休止符不占用音源文件（0.mp3 本身是静音）')
  } else {
    fail('休止符仍被映射到音源文件')
  }

  // ---- 7.3 真实合成与音频质量 ----
  // 只断言时长不够：一段长度正确的静音同样能通过，所以统一解码成浮点 PCM 再量峰值。
  // 峰值必须在浮点域量，volumedetect 会先转成 16 位整数，测不出超过满幅的信号。
  const SR = 44100
  const decodeFloat = args => {
    // ffmpeg 的进度日志走 stderr，冒烟时丢掉，只保留 stdout 的 PCM
    const buf = execFileSync('ffmpeg', args, { maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] })
    const usable = buf.byteLength - (buf.byteLength % 4)
    return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + usable))
  }
  const decodeFile = file => decodeFloat(['-v', 'error', '-i', file, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'])
  const measure = (pcm, fromSec = 0, toSec = Infinity) => {
    const from = Math.max(0, Math.floor(fromSec * SR))
    const to = Math.min(pcm.length, Number.isFinite(toSec) ? Math.floor(toSec * SR) : pcm.length)
    let peak = 0
    let sum = 0
    for (let i = from; i < to; i++) {
      const value = Math.abs(pcm[i])
      if (value > peak) peak = value
      sum += pcm[i] * pcm[i]
    }
    return { peak, rms: Math.sqrt(sum / Math.max(1, to - from)) }
  }
  const dB = value => (value > 0 ? `${(20 * Math.log10(value)).toFixed(1)}dB` : '-inf')
  const probeDuration = file => {
    try {
      return Number(
        execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], {
          stdio: ['ignore', 'pipe', 'ignore'],
        })
          .toString()
          .trim(),
      )
    } catch {
      return Number.NaN
    }
  }
  const renderPiano = async (score, build = {}) => {
    const parsed = parseScore(score)
    const notes = resolveNotes(parsed, { sampleDir, instrument: INSTRUMENTS['钢琴'], label: '钢琴' })
    const outFile = prepareOutput(tempDir)
    const started = Date.now()
    const { size } = await renderScore({ notes, totalMs: parsed.totalMs, outFile, timeout: 30000, ...build })
    return { parsed, notes, outFile, size, costMs: Date.now() - started }
  }
  const audioCase = async (label, fn) => {
    if (!wantPianoMedia) return
    try {
      await fn()
    } catch (err) {
      fail(`${label} 执行失败：${err.message}`)
    }
  }

  // 7.3.0 基本合成：时长对齐谱面
  await audioCase('基本合成', async () => {
    const job = await renderPiano('1 2 3')
    try {
      const duration = probeDuration(job.outFile)
      const expected = job.parsed.totalMs / 1000
      if (job.size > 0 && Math.abs(duration - expected) < 0.05) {
        ok(`ffmpeg 合成 ${job.size} 字节 / ${duration.toFixed(3)}s（谱面 ${expected.toFixed(3)}s），用时 ${job.costMs}ms`)
      } else {
        fail(`合成结果异常：${job.size} 字节 / ${duration}s，谱面 ${expected.toFixed(3)}s`)
      }
    } finally {
      fs.rmSync(job.outFile, { force: true })
    }
  })

  // 7.3.1 最快短音确实有声
  // 钢琴采样起音在 160ms 左右，而 1___|300 每个音只有 25ms；不对齐起音会整段落在静音里
  await audioCase('最快短音', async () => {
    const job = await renderPiano(`${'1___ '.repeat(24)}|300`)
    try {
      const pcm = decodeFile(job.outFile)
      const whole = measure(pcm)
      const first = measure(pcm, 0, job.parsed.notes[0].durMs / 1000)
      if (whole.peak > 0.05 && first.peak > 0.05) {
        ok(
          `最快短音有声：24 个 1___ @300BPM（每音 ${Math.round(job.parsed.notes[0].durMs)}ms）` +
            `峰值 ${whole.peak.toFixed(3)}（${dB(whole.peak)}），首音窗口 ${first.peak.toFixed(3)}，` +
            `总长 ${(pcm.length / SR).toFixed(3)}s，用时 ${job.costMs}ms`,
        )
      } else {
        fail(`最快短音无声：整段峰值 ${whole.peak.toFixed(4)}，首音窗口 ${first.peak.toFixed(4)}`)
      }
    } finally {
      fs.rmSync(job.outFile, { force: true })
    }
  })

  // 7.3.2 末尾休止完整保留：总长等于谱面时长，且休止区是静音
  await audioCase('末尾休止', async () => {
    const job = await renderPiano('1 2 3 0')
    try {
      const pcm = decodeFile(job.outFile)
      const total = job.parsed.totalMs / 1000
      const restStart = job.parsed.notes.at(-1).delayMs / 1000
      const lengthSec = pcm.length / SR
      const body = measure(pcm, 0, restStart)
      // 休止区起点留 20ms 余量，避开上一个音符的淡出尾巴
      const tail = measure(pcm, restStart + 0.02)
      if (Math.abs(lengthSec - total) < 0.05 && tail.peak < 0.005 && body.peak > 0.05) {
        ok(
          `末尾休止完整保留：总长 ${lengthSec.toFixed(3)}s（谱面 ${total.toFixed(3)}s），` +
            `音符区峰值 ${body.peak.toFixed(3)}，休止区峰值 ${tail.peak.toExponential(1)}`,
        )
      } else {
        fail(
          `末尾休止异常：总长 ${lengthSec.toFixed(3)}s（谱面 ${total.toFixed(3)}s），` +
            `音符区峰值 ${body.peak.toFixed(4)}，休止区峰值 ${tail.peak.toExponential(2)}`,
        )
      }
    } finally {
      fs.rmSync(job.outFile, { force: true })
    }
  })

  // 7.3.3 密集重复音编码后仍有峰值余量
  // 编码前在浮点域确认限幅器真的压住了（自动增益会把输出归一回满幅，等于没限幅）
  await audioCase('密集重复音', async () => {
    const job = await renderPiano(`${'1 2 3 4 5 6 7 '.repeat(4)}|300`)
    try {
      const encoded = measure(decodeFile(job.outFile))
      const raw = measure(
        decodeFloat(buildFfmpegArgs({ notes: job.notes, totalMs: job.parsed.totalMs, outFile: '-', rawFloat: true })),
      )
      if (encoded.peak > 0.05 && encoded.peak < 0.99 && raw.peak > 0.05 && raw.peak < 0.95) {
        ok(
          `密集重复音有峰值余量：编码前 ${raw.peak.toFixed(3)}（${dB(raw.peak)}），` +
            `编码后 ${encoded.peak.toFixed(3)}（${dB(encoded.peak)}），用时 ${job.costMs}ms`,
        )
      } else {
        fail(`密集重复音峰值异常：编码前 ${raw.peak.toFixed(4)}，编码后 ${encoded.peak.toFixed(4)}`)
      }
    } finally {
      fs.rmSync(job.outFile, { force: true })
    }
  })

  await audioCase('ffmpeg 缺失', async () => {
    try {
      await renderScore({
        notes: pianoNotes.slice(0, 1),
        totalMs: pianoNotes[0].durMs,
        outFile: prepareOutput(tempDir),
        ffmpegPath: 'ffmpeg-not-installed',
      })
      fail('ffmpeg 缺失时应当报错')
    } catch (err) {
      if (err instanceof FriendlyError) ok(`ffmpeg 缺失 -> ${err.message}`)
      else fail(`ffmpeg 缺失时抛出了非预期错误：${err.message}`)
    }
  })

  // ---- 7.4 命令级 ----
  const { rules, runCmd, expect } = makeRunner(Piano)

  // 回归：旧版规则带 g 标志，同一条消息第二次 test 会因 lastIndex 失效
  const playRule = rules.find(item => item.fnc === 'play')
  if (playRule.reg.test('#钢琴1 2 3') && playRule.reg.test('#钢琴1 2 3')) {
    ok('同一条规则连续匹配两次都命中（无 g 标志状态问题）')
  } else {
    fail('规则匹配带状态，连续匹配失败')
  }

  await expect('#弹琴帮助', '可弹的乐器')
  await expect('#钢琴', '请输入乐谱')
  await expect('#八音盒1 ++1', '不支持这些音调')
  await expect('#钢琴1 2|abc', '倍速必须是正整数')

  if (wantPianoMedia) {
    await expect('#钢琴1 2 3', '[record]')
    const played = await runCmd('#钢琴1 2 3 4')
    const record = played.raw.find(item => item?.type === 'record')
    if (record?.file && fs.existsSync(record.file)) {
      ok(`#钢琴 生成语音文件 ${record.file.split('/').pop()}`)
      fs.rmSync(record.file, { force: true })
    } else {
      fail(`#钢琴 没有生成语音文件：${played.texts.join(' | ') || '<无回复>'}`)
    }
  }

  // ---- 7.5 开关 ----
  await runCmd('#开启弹琴')
  const on = await store.get(store.key('feature', 'piano', 'group:smoke-group'))
  await runCmd('#关闭弹琴')
  const off = await store.get(store.key('feature', 'piano', 'group:smoke-group'))
  if (on === '1' && off === '0') ok('#开启 / #关闭弹琴 写入群维度开关')
  else fail(`弹琴群开关异常：${on} / ${off}`)

  const gated = await runCmd('#弹琴帮助')
  if (!gated.raw.length) ok('群维度关闭后命令不响应')
  else fail(`群维度关闭后仍有回复：${gated.texts.join(' | ')}`)
  await runCmd('#开启弹琴')

  await runCmd('#全局开启弹琴')
  const globalOn = await store.get(store.key('feature', 'piano', 'global'))
  await runCmd('#全局关闭弹琴')
  const globalOff = await store.get(store.key('feature', 'piano', 'global'))
  if (globalOn === '1' && globalOff === '0') ok('#全局开启 / #全局关闭弹琴 写入全局开关')
  else fail(`弹琴全局开关异常：${globalOn} / ${globalOff}`)
  // 全局开关会影响本进程里后续所有弹琴用例，测完立刻恢复
  await runCmd('#全局开启弹琴')
}

if (wantFortune) {
  console.log('== 8. 今日运势 ==')
  const { store } = await import('../lib/store.js')
  const { FriendlyError, toUserMessage } = await import('../lib/errors.js')
  const { normalizeFortune, fetchFortune, formatFortune } = await import('../features/fortune/api.js')
  const Fortune = (await import('../features/fortune/index.js')).default

  // ---- 8.1 字段校验 ----
  const flat = normalizeFortune({ fortuneSummary: '吉', luckyStar: '★★★★', signText: 'a', unSignText: 'b' })
  const nested = normalizeFortune({ data: { fortuneSummary: '吉', luckyStar: '★', signText: 'a', unSignText: 'b' } })
  if (flat && nested && !normalizeFortune({ fortuneSummary: '吉' })) {
    ok('运势字段校验：顶层 / data 两种结构都认，缺字段判失败')
  } else {
    fail('运势字段校验异常')
  }

  // ---- 8.2 共用错误翻译 ----
  if (toUserMessage(new FriendlyError('测试文案')) === '测试文案' && /超时/.test(toUserMessage({ kind: 'timeout' }))) {
    ok('异常翻译为用户文案正常')
  } else {
    fail('异常翻译不符合预期')
  }

  // ---- 8.3 命令级与开关（不联网） ----
  const { runCmd, expect } = makeRunner(Fortune)

  await expect('#开启今日运势', '今日运势已开启（本群）')
  await runCmd('#关闭今日运势')
  const off = await store.get(store.key('feature', 'fortune', 'group:smoke-group'))
  // 开关判定先于请求，所以关闭后不会触网
  const gated = await runCmd('#今日运势')
  if (off === '0' && !gated.raw.length) ok('#关闭今日运势 后命令不响应（且不触网）')
  else fail(`运势开关异常：${off} / ${gated.texts.join(' | ') || '<无回复>'}`)
  await runCmd('#开启今日运势')

  await runCmd('#全局开启今日运势')
  const globalOn = await store.get(store.key('feature', 'fortune', 'global'))
  await runCmd('#全局关闭今日运势')
  const globalOff = await store.get(store.key('feature', 'fortune', 'global'))
  if (globalOn === '1' && globalOff === '0') ok('#全局开启 / #全局关闭今日运势 写入全局开关')
  else fail(`运势全局开关异常：${globalOn} / ${globalOff}`)
  await runCmd('#全局开启今日运势')

  // ---- 8.4 联网校验（可选） ----
  if (wantNet) {
    try {
      const data = await fetchFortune('123456', config.get('fortune', {}))
      ok(`今日运势可用（来源 ${data.source}）：${formatFortune(data).split('\n')[0]}`)
    } catch (err) {
      fail(`今日运势不可用：${err.message}`)
    }
    const real = await runCmd('#今日运势')
    if (real.texts.join(' ').includes('运势：')) ok('#今日运势 命令返回运势文案')
    else fail(`#今日运势 命令异常：${real.texts.join(' | ') || '<无回复>'}`)
  }
}

if (wantEmojiMix) {
  console.log('== 9. 表情合成 ==')
  const { store } = await import('../lib/store.js')
  const { matchTwoEmojis, fetchEmojiMix } = await import('../features/emojimix/api.js')
  const EmojiMix = (await import('../features/emojimix/index.js')).default

  // ---- 9.1 表情匹配 ----
  const emojiCases = [
    ['🥺😂', true],
    ['  🥺😂  ', true],
    ['👨‍👩‍👧‍👦😂', true],
    ['🥺', false],
    ['🥺😂😀', false],
    ['哈哈', false],
    ['12', false],
    ['#钢琴1 2', false],
  ]
  const mismatched = emojiCases.filter(([text, expected]) => Boolean(matchTwoEmojis(text)) !== expected)
  if (!mismatched.length) ok(`表情匹配 ${emojiCases.length} 组用例全部符合预期（含 ZWJ 序列与前后空格）`)
  else fail(`表情匹配异常：${mismatched.map(([text]) => `「${text}」`).join('、')}`)

  // ---- 9.2 accept：非表情消息必须静默且不触网 ----
  const acceptEvent = msg => ({
    msg,
    user_id: 'smoke-user',
    group_id: 'smoke-group',
    reply: async () => true,
  })
  const silent = await new EmojiMix().accept(acceptEvent('哈哈'))
  if (silent === undefined) ok('非表情消息不触发 accept')
  else fail(`非表情消息触发了 accept：${JSON.stringify(silent)}`)

  // ---- 9.3 开关 ----
  const { runCmd, expect } = makeRunner(EmojiMix)

  await runCmd('#开启表情合成')
  const on = await store.get(store.key('feature', 'emojimix', 'group:smoke-group'))
  await runCmd('#关闭表情合成')
  const off = await store.get(store.key('feature', 'emojimix', 'group:smoke-group'))
  if (on === '1' && off === '0') ok('#开启 / #关闭表情合成 写入群维度开关')
  else fail(`表情合成群开关异常：${on} / ${off}`)

  const gated = await new EmojiMix().accept(acceptEvent('🥺😂'))
  if (gated === undefined) ok('群维度关闭后两个表情不触发合成（且不触网）')
  else fail(`群维度关闭后仍触发了合成：${JSON.stringify(gated)}`)
  await runCmd('#开启表情合成')

  await runCmd('#全局开启表情合成')
  const globalOn = await store.get(store.key('feature', 'emojimix', 'global'))
  await runCmd('#全局关闭表情合成')
  const globalOff = await store.get(store.key('feature', 'emojimix', 'global'))
  if (globalOn === '1' && globalOff === '0') ok('#全局开启 / #全局关闭表情合成 写入全局开关')
  else fail(`表情合成全局开关异常：${globalOn} / ${globalOff}`)
  await runCmd('#全局开启表情合成')

  // ---- 9.4 联网校验（可选） ----
  if (wantNet) {
    try {
      const result = await fetchEmojiMix(['🥺', '😂'], config.get('emojimix', {}))
      if (result.unsupported) fail(`表情合成接口返回不支持：${result.reason}`)
      else ok(`表情合成返回 ${result.buffer.length} 字节 ${result.contentType}`)
    } catch (err) {
      fail(`表情合成不可用：${err.message}`)
    }
  }
}

console.log(process.exitCode ? '== 冒烟测试未通过 ==' : '== 冒烟测试通过 ==')

// 配置监听器会保持事件循环存活，测试结束需显式退出
await config.close()
fixture?.close()
process.exit(process.exitCode ?? 0)
