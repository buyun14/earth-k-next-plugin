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
 *
 * 不启动机器人、不写 Redis（全局 redis 未注入时自动走内存兜底）。
 */

import zlib from 'node:zlib'

const argv = process.argv.slice(2)
const flag = name => argv.includes(name)
const valueOf = name => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

const wantMusic = flag('--music') || flag('--music-play')
// 命令级验证要连续触发同一用户的命令，冒烟时关掉用户冷却（顺带验证环境变量覆盖）
if (wantMusic) process.env.EKN_MUSIC_LIMIT_USER_COOLDOWN ??= '0'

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

if (flag('--catalog') || flag('--match') || flag('--render') || flag('--list')) {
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
  const cookie = config.get('music.netease.cookie', '')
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
    await playlist.setCursor(uid, 1)
    const cursor = await playlist.cursor(uid)
    const removed = await playlist.remove(uid, 1)
    const rest = await playlist.list(uid)
    const out = await playlist.remove(uid, 99)
    if (
      first.ok &&
      !dup.ok &&
      second.ok &&
      cursor === 1 &&
      removed.ok &&
      removed.song === '晴天' &&
      rest.length === 1 &&
      rest[0] === '稻香' &&
      !out.ok
    ) {
      ok('歌单增删 / 去重 / 游标 / 越界判定正常')
    } else {
      fail(`歌单逻辑异常：${JSON.stringify({ first, dup, second, cursor, removed, rest, out })}`)
    }
    await playlist.remove(uid, 1)
  } catch (err) {
    fail(`歌单测试出错：${err.message}`)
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

  // ---- 6.3 命令级：按加载器的方式匹配规则并调用插件类 ----
  const rules = new Music().rule.map(rule => ({ ...rule, reg: new RegExp(rule.reg) }))
  const textOf = content =>
    typeof content === 'string'
      ? content
      : content?.type === 'record'
        ? `[record] ${content.file}`
        : JSON.stringify(content)

  const replies = []
  async function runCmd(msg, { user = uid, group = 'smoke-group' } = {}) {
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
    if (joined.includes('未配置网易云 cookie') && !recordOf(sessionPlay) && !recordOf(directPlay)) {
      ok('#听1 / #播放 在无 cookie 时给出明确提示')
    } else {
      fail(`无 cookie 时播放提示不符：${joined || '<无回复>'}`)
    }
  }

  await expect(`#点歌 qq ${keyword}`, '仅提供链接')
  await expect('#点歌 酷狗 晴天', '酷狗音源已下线')
  await expect('#我的歌单', '你的歌单还是空的')
  await expect('#新增歌单 晴天', '已加入歌单')
  await expect('#我的歌单', '1. 晴天')
  await expect('#去除歌单 1', '已从歌单移除')
  await expect('#填写网易ck not-a-cookie', 'cookie 格式不对')
  // 换音源后同一用户的会话应被覆盖，#听1 不再回到网易云结果
  const afterQQ = await runCmd('#听1')
  if (afterQQ.texts.join(' | ').includes('QQ 音源')) ok('后一次 #点歌 覆盖了同一用户的会话')
  else fail(`会话未被覆盖：${afterQQ.texts.join(' | ') || '<无回复>'}`)

  // ---- 6.4 开关：群 / 用户维度 ----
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

  // ---- 6.5 播放地址真实性（可选） ----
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

console.log(process.exitCode ? '== 冒烟测试未通过 ==' : '== 冒烟测试通过 ==')

// 配置监听器会保持事件循环存活，测试结束需显式退出
await config.close()
process.exit(process.exitCode ?? 0)
