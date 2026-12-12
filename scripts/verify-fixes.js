#!/usr/bin/env node
/**
 * 回归验证：逐条复现两轮审查指出的 12 个问题（8 + 4），确认修复生效
 *
 * 用法（在插件目录或任意位置执行均可）：
 *   node scripts/verify-fixes.js              跑全部用例（不含 30s 退避等待）
 *   node scripts/verify-fixes.js --slow       额外等待 31s，验证「首次失败后自动恢复」
 *   node scripts/verify-fixes.js --case store 只跑单个用例
 *   node scripts/verify-fixes.js --list       列出用例
 *
 * 每个用例都在独立子进程里跑（模块级单例与 process.env 需要干净状态），
 * 不启动机器人；需要后端的用例会自己起一个本地假后端。
 * 「双偷三图」会尝试连接本机 meme-generator（127.0.0.1:2233），连不上则跳过。
 * 用户配置只在临时插件副本内读写。--offline 跳过真实 meme-generator 校验。
 */
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isolateTestRun } from './test-workspace.js'

isolateTestRun(import.meta.url)

const SELF = fileURLToPath(import.meta.url)
const ROOT = path.resolve(path.dirname(SELF), '..')
const TMP_BASE = path.join(ROOT, '.verify-tmp')

const argv = process.argv.slice(2)
const flag = name => argv.includes(name)
const valueOf = name => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// ---------------------------------------------------------------- 测试图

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

/** 后端对 1×1 这类极小图会直接 500，所以用 64×64 */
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

// ---------------------------------------------------------------- 用例清单

const CASES = [
  { name: 'store', title: 'P1-1 Redis 断线不影响消息分发' },
  { name: 'backoff', title: 'P1-2 目录为空按退避重试（不刷屏）' },
  { name: 'stale', title: 'P1-2 目录过期后台刷新且不阻塞当前消息' },
  { name: 'images', title: 'P2-3 按模板收集图片（含双偷三图）' },
  {
    name: 'env-csv',
    title: 'P2-4 环境变量数组（逗号分隔）',
    env: { EKN_EMOTICON_MATCH_IGNORE_PREFIX: '#,/' },
  },
  {
    name: 'env-json',
    title: 'P2-4 环境变量数组（JSON）',
    env: { EKN_EMOTICON_MATCH_IGNORE_PREFIX: '["#","/","!"]' },
  },
  {
    name: 'env-invalid',
    title: 'P2-4 环境变量非法值被忽略并记录',
    env: {
      EKN_EMOTICON_MATCH_IGNORE_PREFIX: '{"a":1}',
      EKN_EMOTICON_MATCH_ALLOW_PRIVATE: 'maybe',
      EKN_EMOTICON_API_TIMEOUT: 'abc',
    },
  },
  {
    name: 'env-scalars',
    title: 'P2-4 环境变量布尔 / 数字',
    env: {
      EKN_EMOTICON_MATCH_ALLOW_PRIVATE: 'off',
      EKN_EMOTICON_API_TIMEOUT: '8000',
      EKN_EMOTICON_CATALOG_TTL: '60',
    },
  },
  { name: 'http', title: 'P2-5 流式体积上限（超限即中止）' },
  { name: 'catalog', title: 'P2-6 目录缓存按后端指纹隔离 + 失败可恢复' },
  { name: 'yaml', title: 'P2-7 坏 YAML 保留上一次有效配置' },
  { name: 'yaml-boot', title: 'P2-7 坏 YAML 不使模块导入失败' },
  { name: 'guoba', title: '锅巴表单字段、配置保存与热重载' },
  { name: 'refresh', title: 'P3-8 #表情刷新 区分三态' },
  { name: 'gate', title: 'P1-1 Redis 断线不回退开关（写穿 + 回灌）' },
  { name: 'hotswap', title: 'P2-2 热切换后端时在途消息不串用目录' },
  { name: 'reply-fallback', title: 'P2-3 引用图失效时依次尝试其余用户提供的图' },
  { name: 'force-refresh', title: 'P2-4 强制刷新必须真正拉后端' },
]

// ---------------------------------------------------------------- 子进程侧

function stubGlobals() {
  globalThis.logger = {
    trace: (...a) => console.debug(...a),
    debug: (...a) => console.debug(...a),
    info: (...a) => console.log(...a),
    warn: (...a) => console.warn(...a),
    error: (...a) => console.error(...a),
    mark: (...a) => console.log(...a),
  }
  globalThis.segment = { image: buffer => ({ type: 'image', file: buffer }) }
}

function startServer(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({ server, url: `http://127.0.0.1:${port}` })
    })
  })
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(body)
}

/** 本地假 meme-generator 后端：state.healthy 控制是否可用 */
function memeBackendHandler(state) {
  return (req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1')
    if (pathname === '/memes/keys') {
      state.keyHits++
      if (!state.healthy) return sendJson(res, 503, { detail: 'backend down' })
      return sendJson(res, 200, ['noop'])
    }
    if (pathname === '/meme/version') return sendJson(res, 200, '0.1.14-fake')
    if (pathname.endsWith('/info')) {
      state.infoHits++
      if (!state.healthy) return sendJson(res, 503, { detail: 'backend down' })
      return sendJson(res, 200, {
        key: 'noop',
        keywords: ['摸头'],
        params_type: { min_images: 0, max_images: 0, min_texts: 0, max_texts: 0 },
      })
    }
    if (pathname.startsWith('/memes/') && req.method === 'POST') {
      state.renderHits++
      if (!state.healthy) return sendJson(res, 503, { detail: 'backend down' })
      res.writeHead(200, { 'Content-Type': 'image/png' })
      return res.end(SAMPLE_PNG)
    }
    return sendJson(res, 404, { detail: 'not found' })
  }
}

const NO_IMAGE_MEME = {
  key: 'noop',
  keywords: ['摸头'],
  params_type: { min_images: 0, max_images: 0, min_texts: 0, max_texts: 0 },
}

/** 复制一份插件（只需要 lib 与默认配置），用于验证坏 YAML 不影响模块导入 */
function makePluginCopy(tag) {
  fs.mkdirSync(TMP_BASE, { recursive: true })
  const dir = fs.mkdtempSync(path.join(TMP_BASE, `${tag}-`))
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true })
  fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true })
  fs.cpSync(path.join(ROOT, 'config/default_config.yaml'), path.join(dir, 'config/default_config.yaml'))
  return dir
}

const BAD_YAML = ['emoticon:', '  api:', '    baseUrl: "http://x"', '  list: [1, 2', ''].join('\n')

// ---- 用例实现 ----

async function caseStore(check) {
  const { url } = await startServer((_req, res) => sendJson(res, 503, { detail: 'backend down' }))
  process.env.EKN_EMOTICON_API_BASE_URL = `${url}/memes/`

  const calls = { get: 0, set: 0, del: 0 }
  const boom = () => {
    throw new Error('ClientClosedError: The client is closed')
  }
  globalThis.redis = {
    get: async () => {
      calls.get++
      boom()
    },
    set: async () => {
      calls.set++
      boom()
    },
    del: async () => {
      calls.del++
      boom()
    },
  }

  const { store } = await import('../lib/store.js')
  const { config } = await import('../lib/config.js')
  const { MemeClient } = await import('../features/emoticon/client.js')
  const { Catalog } = await import('../features/emoticon/catalog.js')
  const Emoticon = (await import('../features/emoticon/index.js')).default

  let threw = null
  try {
    await store.get('ekn:probe')
    await store.set('ekn:probe', '1', 60)
    await store.getJSON('ekn:probe')
    await store.setJSON('ekn:probe', { a: 1 }, 60)
    await store.del('ekn:probe')
  } catch (err) {
    threw = err
  }
  check('store 读写删在 Redis 抛错时不向上抛', !threw, threw?.message)

  await store.set('ekn:probe', '1', 60)
  check('写入降级到内存兜底并能读回', (await store.get('ekn:probe')) === '1')
  await store.del('ekn:probe')
  check('删除后内存兜底同步清空', (await store.get('ekn:probe')) === null)
  check('degraded 标记为 true', store.degraded === true)
  check('describe 提示正在降级', store.describe().includes('降级'), store.describe())

  // 让目录里有一个关键词，验证「命中关键词后读存储」这条路径也不抛
  const client = new MemeClient(config.get('emoticon.api'))
  const probe = new Catalog({ client, ...config.get('emoticon.catalog') })
  await store.setJSON(probe.cacheKey, { updatedAt: Date.now(), memes: [NO_IMAGE_MEME] })

  const replies = []
  const e = { msg: '摸头', user_id: 1, group_id: 2, reply: async msg => (replies.push(msg), true) }
  const inst = new Emoticon()
  await inst.ensureCatalog() // 先把目录加载进内存（走内存兜底），再验证命中后的存储读取
  let result
  let err
  try {
    result = await inst.accept(e)
  } catch (caught) {
    err = caught
  }
  check('关键词命中 + Redis 断线时 accept 不抛错', !err, err?.message)
  check('渲染失败时给出友好回复而不是异常', replies.length === 1 && typeof replies[0] === 'string', String(replies[0]).slice(0, 60))
  check('accept 返回真值（已回复）', result === true, String(result))

  const before = calls.get
  const miss = await inst.accept({ msg: '你好世界', user_id: 1, group_id: 2, reply: async () => true })
  check('未命中关键词的消息完全不读 Redis', miss === false && calls.get === before, `get 调用 ${before} -> ${calls.get}`)

  globalThis.redis = { get: async () => null, set: async () => 'OK', del: async () => 1 }
  await store.get('ekn:probe')
  check('Redis 恢复后 degraded 复位', store.degraded === false, store.describe())
}

async function caseBackoff(check) {
  const state = { healthy: false, keyHits: 0, infoHits: 0, renderHits: 0 }
  const { url } = await startServer(memeBackendHandler(state))
  process.env.EKN_EMOTICON_API_BASE_URL = `${url}/memes/`

  const Emoticon = (await import('../features/emoticon/index.js')).default
  const inst = new Emoticon()
  const e = { msg: '随便什么消息', user_id: 1, group_id: 2, reply: async () => true }

  for (let i = 0; i < 20; i++) await inst.accept(e)
  await sleep(1000)
  const first = state.keyHits
  check('目录为空时会触发一次拉取', first >= 1, `${first} 次 /memes/keys`)
  check(
    '20 条消息只触发一次拉取（退避生效，不刷屏）',
    first <= 2,
    `20 条消息共触发 ${first} 次 /memes/keys（retry=1 时单次拉取最多 2 次请求）`,
  )

  for (let i = 0; i < 20; i++) await inst.accept(e)
  await sleep(1000)
  check('退避窗口内不再重试', state.keyHits === first, `/memes/keys ${first} -> ${state.keyHits}`)

  if (!flag('--slow')) {
    console.log('    （加 --slow 才会等待 31s 验证「后端恢复后自动重试」）')
    return
  }

  state.healthy = true
  console.log('    等待 31s 让退避窗口过去…')
  await sleep(31_000)
  const hitsBefore = state.keyHits
  await inst.accept(e)
  await sleep(1500) // 后台拉取是异步的，等它跑完再查状态
  check('退避窗口过后会再次尝试拉取', state.keyHits > hitsBefore, `/memes/keys ${hitsBefore} -> ${state.keyHits}`)

  const lines = []
  await inst.status({ ...e, reply: async msg => (lines.push(String(msg)), true) })
  const text = lines.join('\n')
  check(
    '后端恢复后自动重试成功（无需重启或手动刷新）',
    text.includes('1 个表情'),
    (text.split('\n')[1] ?? text).slice(0, 120),
  )
}

async function caseStale(check) {
  const state = { healthy: true, keyHits: 0, infoHits: 0, renderHits: 0 }
  const { url } = await startServer(memeBackendHandler(state))
  process.env.EKN_EMOTICON_API_BASE_URL = `${url}/memes/`
  process.env.EKN_EMOTICON_CATALOG_TTL = '1'

  const { config } = await import('../lib/config.js')
  const { store } = await import('../lib/store.js')
  const { MemeClient } = await import('../features/emoticon/client.js')
  const { Catalog } = await import('../features/emoticon/catalog.js')
  const Emoticon = (await import('../features/emoticon/index.js')).default

  const client = new MemeClient(config.get('emoticon.api'))
  const probe = new Catalog({ client, ...config.get('emoticon.catalog') })
  await store.setJSON(probe.cacheKey, { updatedAt: Date.now(), memes: [NO_IMAGE_MEME] })

  const inst = new Emoticon()
  const catalog = await inst.ensureCatalog()
  check('首次加载命中缓存', catalog.size === 1 && catalog.source === 'redis', `${catalog.size} 个 / ${catalog.source}`)

  await sleep(1300)
  check('TTL 到期后目录变为过期状态', catalog.stale === true)

  const replies = []
  const e = { msg: '摸头', user_id: 1, group_id: 2, reply: async msg => (replies.push(msg), true) }
  const hitsBefore = state.keyHits
  await inst.accept(e)
  check('过期时仍用旧目录立即响应（不阻塞当前消息）', replies.length === 1, `回复 ${replies.length} 条`)

  await sleep(1500)
  check('过期后触发后台刷新', state.keyHits > hitsBefore, `/memes/keys ${hitsBefore} -> ${state.keyHits}`)

  const lines = []
  await inst.status({ ...e, reply: async msg => (lines.push(String(msg)), true) })
  const text = lines.join('\n')
  check('刷新后目录来源变为 remote', text.includes('remote'), (text.split('\n')[1] ?? text).slice(0, 120))
}

async function caseImages(check) {
  const { url } = await startServer((req, res) => {
    if (req.url.endsWith('.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      return res.end(SAMPLE_PNG)
    }
    res.writeHead(404)
    res.end()
  })

  const { collectImages } = await import('../features/emoticon/index.js')
  const sender = { getAvatarUrl: async () => `${url}/sender.png` }
  const target = { getAvatarUrl: async () => `${url}/target.png` }
  const imageOpts = { timeout: 5000 }
  const urlsOf = list => list.map(item => item.url.replace(url, ''))

  const e = {
    user_id: 1,
    img: [`${url}/a.png`, `${url}/b.png`],
    member: sender,
  }
  const three = await collectImages(e, {
    params: { min_images: 3, max_images: 3 },
    targetId: 2,
    pick: target,
    imageOpts,
  })
  check(
    '三图模板：发送者头像在前，其余用用户提供的图',
    urlsOf(three).join(',') === '/sender.png,/a.png,/b.png',
    urlsOf(three).join(','),
  )

  const one = await collectImages(e, { params: { min_images: 1, max_images: 1 }, targetId: 2, pick: target, imageOpts })
  check('单图模板：优先用当前消息附图', urlsOf(one).join(',') === '/a.png', urlsOf(one).join(','))

  const two = await collectImages(
    { user_id: 1, member: sender },
    { params: { min_images: 2, max_images: 2 }, targetId: 2, pick: target, imageOpts },
  )
  check('双图模板无附图：发送者头像 + 目标头像', urlsOf(two).join(',') === '/sender.png,/target.png', urlsOf(two).join(','))

  const none = await collectImages(e, { params: { min_images: 0, max_images: 0 }, targetId: 2, pick: target, imageOpts })
  check('不需要图片的模板不塞头像', none.length === 0, `${none.length} 张`)

  const optional = await collectImages(e, { params: { min_images: 1, max_images: 2 }, targetId: 2, pick: target, imageOpts })
  check('1~2 图模板：两张附图都用上', urlsOf(optional).join(',') === '/a.png,/b.png', urlsOf(optional).join(','))

  const withReply = await collectImages(
    {
      user_id: 1,
      img: [`${url}/a.png`],
      member: sender,
      getReply: async () => ({ message: [{ type: 'image', url: `${url}/reply.png` }] }),
    },
    { params: { min_images: 3, max_images: 3 }, targetId: 2, pick: target, imageOpts },
  )
  check(
    '引用消息的图优先于当前消息附图',
    urlsOf(withReply).join(',') === '/sender.png,/reply.png,/a.png',
    urlsOf(withReply).join(','),
  )

  if (flag('--offline')) return

  // ---- 真实后端：双偷必须三张图 ----
  const base = process.env.EKN_EMOTICON_API_BASE_URL || 'http://127.0.0.1:2233/memes/'
  const { MemeClient } = await import('../features/emoticon/client.js')
  const { buildArgs } = await import('../features/emoticon/args.js')
  const client = new MemeClient({ baseUrl: base, timeout: 20000 })
  let info
  try {
    info = await client.info('steal_two')
  } catch (err) {
    console.log(`    （跳过真实后端校验：${err.message}）`)
    return
  }
  const params = info.params_type ?? {}
  const images = await collectImages(
    { user_id: 1, img: [`${url}/a.png`, `${url}/b.png`], member: sender },
    { params, targetId: 2, pick: target, imageOpts },
  )
  check(
    `真实后端 steal_two（min=${params.min_images} max=${params.max_images}）收集到 ${params.min_images} 张图`,
    images.length === Number(params.min_images),
    `${images.length} 张`,
  )
  try {
    const buffer = await client.render('steal_two', {
      images,
      texts: [],
      args: buildArgs(info, { token: '', userInfos: [{ name: '验证', gender: 'unknown' }] }),
    })
    check('steal_two 三图渲染成功（旧实现只给两张会 HTTP 541）', buffer.length > 0, `${buffer.length} 字节`)
  } catch (err) {
    check('steal_two 三图渲染成功（旧实现只给两张会 HTTP 541）', false, `${err.message}${err.detail ? `（${err.detail}）` : ''}`)
  }
}

async function caseEnvCsv(check) {
  const { config } = await import('../lib/config.js')
  const list = config.get('emoticon.match.ignorePrefix')
  check('逗号分隔字符串被解析为数组', Array.isArray(list) && list.join(',') === '#,/', JSON.stringify(list))
  check('issues.env 记录了覆盖', config.issues.env.some(item => item.includes('EKN_EMOTICON_MATCH_IGNORE_PREFIX')))
  check('没有 envInvalid', config.issues.envInvalid.length === 0, config.issues.envInvalid.join(' | '))

  const Emoticon = (await import('../features/emoticon/index.js')).default
  const inst = new Emoticon()
  let err
  let result
  try {
    result = await inst.accept({ msg: '#表情列表', user_id: 1, group_id: 2, reply: async () => true })
  } catch (caught) {
    err = caught
  }
  check('消息钩子不再对 ignorePrefix 抛 TypeError', !err, err?.message)
  check('前缀消息仍被忽略', result === false, String(result))
}

async function caseEnvJson(check) {
  const { config } = await import('../lib/config.js')
  const list = config.get('emoticon.match.ignorePrefix')
  check('JSON 数组被解析为数组', JSON.stringify(list) === JSON.stringify(['#', '/', '!']), JSON.stringify(list))
  check('没有 envInvalid', config.issues.envInvalid.length === 0, config.issues.envInvalid.join(' | '))
}

async function caseEnvInvalid(check) {
  const { config } = await import('../lib/config.js')
  check(
    '非法数组被忽略并保留默认值',
    JSON.stringify(config.get('emoticon.match.ignorePrefix')) === JSON.stringify(['#', '/']),
    JSON.stringify(config.get('emoticon.match.ignorePrefix')),
  )
  check('非法布尔被忽略并保留默认值', config.get('emoticon.match.allowPrivate') === true)
  check('非法数字被忽略并保留默认值', config.get('emoticon.api.timeout') === 15000)
  check('issues.envInvalid 记录三项', config.issues.envInvalid.length === 3, config.issues.envInvalid.join(' | '))
  check('issues.env 不含被忽略的项', config.issues.env.length === 0, config.issues.env.join(' | '))

  const { ignorePrefixOf } = await import('../features/emoticon/index.js')
  check(
    '防御：配置里真塞了字符串也回退默认值',
    JSON.stringify(ignorePrefixOf({ ignorePrefix: '#,/' })) === JSON.stringify(['#', '/']),
  )
}

async function caseEnvScalars(check) {
  const { config } = await import('../lib/config.js')
  check('off -> false', config.get('emoticon.match.allowPrivate') === false)
  check('8000 -> 8000', config.get('emoticon.api.timeout') === 8000)
  check('60 -> 60', config.get('emoticon.catalog.ttl') === 60)
  check('没有 envInvalid', config.issues.envInvalid.length === 0, config.issues.envInvalid.join(' | '))

  const Emoticon = (await import('../features/emoticon/index.js')).default
  const inst = new Emoticon()
  const result = await inst.accept({ msg: '摸头', isPrivate: true, user_id: 1, reply: async () => true })
  check('私聊关闭后不触发', result === false, String(result))
}

async function caseHttp(check) {
  const state = { written: 0 }
  const chunk = Buffer.alloc(64 * 1024, 1)
  const { url } = await startServer((req, res) => {
    if (req.url === '/small') return sendJson(res, 200, { ok: 1 })
    if (req.url === '/img.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      return res.end(SAMPLE_PNG)
    }
    if (req.url === '/declared' || req.url === '/chunked') {
      const headers = { 'Content-Type': 'application/octet-stream' }
      if (req.url === '/declared') headers['Content-Length'] = String(8 * 1024 * 1024)
      res.writeHead(200, headers)
      let sent = 0
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) return clearInterval(timer)
        sent += chunk.length
        state.written += chunk.length
        res.write(chunk)
        if (sent >= 8 * 1024 * 1024) {
          clearInterval(timer)
          res.end()
        }
      }, 5)
      res.on('close', () => clearInterval(timer))
      return
    }
    res.writeHead(404)
    res.end()
  })

  const { request, fetchFirstImage } = await import('../lib/http.js')

  const small = await request(`${url}/small`)
  check('小响应仍可读 buffer / text() / json()', small.ok && small.buffer.length > 0 && small.json().ok === 1)
  check('响应对象带 url', small.url === `${url}/small`, String(small.url))

  state.written = 0
  let err
  try {
    await request(`${url}/chunked`, { maxBytes: 1024 * 1024, timeout: 20000 })
  } catch (caught) {
    err = caught
  }
  check('分块响应超限时抛 too-large', err?.kind === 'too-large', err?.message)
  check(
    '超限后立即中止，没有把 8MB 全部读完',
    state.written < 4 * 1024 * 1024,
    `服务端写出 ${(state.written / 1048576).toFixed(2)}MB / 8.00MB`,
  )

  state.written = 0
  err = null
  try {
    await request(`${url}/declared`, { maxBytes: 1024 * 1024, timeout: 20000 })
  } catch (caught) {
    err = caught
  }
  check('声明体积超限时直接拒绝', err?.kind === 'too-large', err?.message)
  check('声明超限时几乎不读 body', state.written < 1024 * 1024, `服务端写出 ${(state.written / 1048576).toFixed(2)}MB`)

  const image = await fetchFirstImage([`${url}/nope.png`, `${url}/small`, `${url}/img.png`])
  check('fetchFirstImage 跳过无效候选并返回命中的 url', image?.url === `${url}/img.png`, String(image?.url))
}

async function caseCatalog(check) {
  const { store } = await import('../lib/store.js')
  const { Catalog } = await import('../features/emoticon/catalog.js')

  const fake = (baseUrl, keyMap = {}) => ({
    baseUrl,
    keyMap,
    keys: async () => ['a'],
    info: async key => ({ key, keywords: [`关键词${baseUrl}`], params_type: {} }),
  })

  const a = new Catalog({ client: fake('http://127.0.0.1:1/a/') })
  const a2 = new Catalog({ client: fake('http://127.0.0.1:1/a/') })
  const b = new Catalog({ client: fake('http://127.0.0.1:1/b/') })
  const aKeyMap = new Catalog({ client: fake('http://127.0.0.1:1/a/', { old: 'new' }) })

  check('不同后端地址的缓存键不同', a.cacheKey !== b.cacheKey, `${a.cacheKey} vs ${b.cacheKey}`)
  check('相同后端地址的缓存键相同', a.cacheKey === a2.cacheKey, a.cacheKey)
  check('keyMap 不同则缓存键不同', a.cacheKey !== aKeyMap.cacheKey, `${a.cacheKey} vs ${aKeyMap.cacheKey}`)

  await store.setJSON(a.cacheKey, { updatedAt: Date.now(), memes: [{ key: 'a', keywords: ['摸头'], params_type: {} }] })
  await a.ensure()
  check('A 读到自己的缓存', a.size === 1 && a.source === 'redis' && a.last.ok === true, `${a.size} 个 / ${a.source}`)

  const bDead = new Catalog({
    client: {
      baseUrl: 'http://127.0.0.1:1/b/',
      keyMap: {},
      keys: async () => {
        throw new Error('connect ECONNREFUSED')
      },
      info: async () => ({}),
    },
  })
  await bDead.ensure()
  check(
    'B 不会复用 A 的目录（热切换后端不再错配）',
    bDead.size === 0 && bDead.last.ok === false,
    `size=${bDead.size} source=${bDead.source}`,
  )

  const flaky = {
    baseUrl: 'http://x/',
    keyMap: {},
    fail: true,
    keys: async () => {
      if (flaky.fail) throw new Error('boom')
      return ['k']
    },
    info: async key => ({ key, keywords: ['测试'], params_type: {} }),
  }
  const c = new Catalog({ client: flaky })
  await c.ensure()
  check('首次失败：目录为空且 last.ok=false', c.size === 0 && c.last.ok === false && !!c.last.error, c.last.error?.message)
  flaky.fail = false
  await c.ensure()
  check('后端恢复后再次 ensure 成功（没有一次性闩锁）', c.size === 1 && c.last.ok === true && c.source === 'remote')

  const d = new Catalog({ client: flaky, ttl: 1 })
  await store.setJSON(d.cacheKey, { updatedAt: Date.now() - 5000, memes: [{ key: 'old', keywords: ['旧'], params_type: {} }] })
  await d.ensure()
  check('过期缓存会触发后端刷新', d.source === 'remote' && d.match('旧') === null && d.match('测试') !== null, d.source)
}

async function caseYaml(check) {
  const dir = makePluginCopy('yaml')
  const { config } = await import(pathToFileURL(path.join(dir, 'lib/config.js')).href)
  const before = JSON.stringify(config.data)

  let notified = 0
  config.onChange(() => notified++)

  const file = path.join(dir, 'config/config.yaml')
  fs.writeFileSync(file, BAD_YAML, 'utf8')
  const ok = config.reload()
  check('坏 YAML 时 reload 返回 false', ok === false)
  check('保留上一次有效配置', JSON.stringify(config.data) === before)
  check('不通知监听者', notified === 0, `通知 ${notified} 次`)
  check(
    '记录文件与出错行列',
    config.parseError?.file === 'config/config.yaml' && Number(config.parseError.line) > 0,
    config.parseError?.text,
  )
  check('healthy 为 false', config.healthy === false)

  fs.writeFileSync(file, 'emoticon:\n  api:\n    baseUrl: "http://y"\n', 'utf8')
  const ok2 = config.reload()
  check(
    '改回合法配置后 reload 成功并通知监听者',
    ok2 === true && notified === 1 && config.get('emoticon.api.baseUrl') === 'http://y' && config.healthy === true,
    `ok=${ok2} notified=${notified}`,
  )
  await config.close()
}

async function caseYamlBoot(check) {
  const dir = makePluginCopy('yaml-boot')
  fs.writeFileSync(path.join(dir, 'config/config.yaml'), BAD_YAML, 'utf8')

  let mod
  let err
  try {
    mod = await import(pathToFileURL(path.join(dir, 'lib/config.js')).href)
  } catch (caught) {
    err = caught
  }
  check('启动时配置就是坏的，模块导入也不抛错', !err && !!mod, err?.message)
  if (!mod) return
  const { config } = mod
  check('healthy 为 false 且记录了位置', config.healthy === false && Number(config.parseError?.line) > 0, config.parseError?.text)
  check('仍能读到默认值', typeof config.get('emoticon.api.baseUrl') === 'string', String(config.get('emoticon.api.baseUrl')))
  await config.close()
}

async function caseGuoba(check) {
  const file = path.join(ROOT, 'config/config.yaml')
  const original = fs.existsSync(file) ? fs.readFileSync(file) : null
  const originalMode = original === null ? null : fs.statSync(file).mode & 0o777
  const fixture = [
    '# 保留用户注释',
    'music:',
    '  netease:',
    '    cookie: guoba-test-secret',
    'features:',
    '  piano:',
    '    groups:',
    '      "500": { enable: false }',
    'piano:',
    '  minBpm: 60',
    '  maxBpm: 240',
    '  defaultBpm: 110 # 保留速度注释',
    'marry:',
    '  listMax: 7',
    '',
  ].join('\n')
  fs.writeFileSync(file, fixture)
  fs.chmodSync(file, 0o600)
  process.env.EKN_FEATURES_EMOJIMIX_ENABLE = 'false'

  const { config } = await import('../lib/config.js')
  await config.close()
  config.watch()

  try {
    await once(config.watcher, 'ready')
    const { supportGuoba } = await import('../guoba.support.js')
    const { pluginInfo, configInfo } = supportGuoba()
    const { schemas, getConfigData, setConfigData } = configInfo
    const Result = { ok: (_data, message) => ({ ok: true, message }), error: message => ({ ok: false, message }) }
    const save = data => setConfigData(data, { Result })
    const visible = getConfigData()
    const schema = field => schemas.find(item => item.field === field)
    check('锅巴发现名与安装名一致，表单包含 8 个可读取字段', pluginInfo.name === 'earth-k-next-plugin' && schemas.filter(item => item.field).length === 8)
    check('表单读取有效值并排除敏感配置', visible.piano.defaultBpm === 110 && visible.marry.listImage === true && !JSON.stringify(visible).includes('guoba-test-secret') && !visible.music)
    check('环境变量接管的开关置灰并显示实际值', schema('features.emojimix.enable').componentProps.disabled && visible.features.emojimix.enable === false)
    check('表单使用当前 BPM 范围', schema('piano.defaultBpm').componentProps.min === 60 && schema('piano.defaultBpm').componentProps.max === 240)

    const unchanged = save({ 'piano.defaultBpm': 110, 'features.emojimix.enable': false })
    check('原样提交不重写配置', unchanged.ok && fs.readFileSync(file, 'utf8') === fixture)
    const invalid = [
      save({ 'piano.defaultBpm': 111, 'music.netease.cookie': 'other' }),
      save({ 'piano.defaultBpm': 59 }),
      save({ 'marry.listImage': 'false' }),
      save({ 'features.emojimix.enable': true }),
    ]
    check('拒绝未开放字段、错误类型、越界 BPM 和环境变量覆盖', invalid.every(item => !item.ok) && fs.readFileSync(file, 'utf8') === fixture)

    const reloaded = new Promise(resolve => config.onChange(data => resolve(data)))
    const saved = save({ 'piano.defaultBpm': 160, 'features.piano.enable': false, 'marry.listImage': false })
    const written = fs.readFileSync(file, 'utf8')
    check('保存保留配置注释、私密值、群规则和文件权限', saved.ok && written.includes('# 保留用户注释') && written.includes('# 保留速度注释') && written.includes('guoba-test-secret') && written.includes('"500"') && (fs.statSync(file).mode & 0o777) === 0o600)
    const data = await Promise.race([reloaded, sleep(6500)])
    check('原子写入触发热重载且其他配置保留', data?.piano.defaultBpm === 160 && data.features.piano.enable === false && data.features.piano.groups['500'].enable === false && data.marry.listImage === false && data.marry.listMax === 7)

    fs.writeFileSync(file, BAD_YAML)
    check('损坏的 YAML 不会被表单覆盖', !save({ 'piano.defaultBpm': 180 }).ok && fs.readFileSync(file, 'utf8') === BAD_YAML)
  } finally {
    await config.close()
    if (original === null) fs.rmSync(file, { force: true })
    else {
      fs.writeFileSync(file, original)
      fs.chmodSync(file, originalMode)
    }
  }
}

async function caseRefresh(check) {
  const state = { healthy: false, keyHits: 0, infoHits: 0, renderHits: 0 }
  const { url } = await startServer(memeBackendHandler(state))
  process.env.EKN_EMOTICON_API_BASE_URL = `${url}/memes/`

  const { config } = await import('../lib/config.js')
  const { store } = await import('../lib/store.js')
  const { MemeClient } = await import('../features/emoticon/client.js')
  const { Catalog } = await import('../features/emoticon/catalog.js')
  const Emoticon = (await import('../features/emoticon/index.js')).default

  const inst = new Emoticon()
  const replies = []
  const e = { msg: '#表情刷新', user_id: 1, group_id: 2, reply: async msg => (replies.push(String(msg)), true) }
  const last = () => replies.at(-1) ?? ''

  await inst.refresh(e)
  check('后端不可用时不再回复「已刷新」', !last().includes('已刷新'), last())
  check('明确提示目录不可用', last().includes('不可用'), last())

  const client = new MemeClient(config.get('emoticon.api'))
  const probe = new Catalog({ client, ...config.get('emoticon.catalog') })
  await store.setJSON(probe.cacheKey, { updatedAt: Date.now(), memes: [NO_IMAGE_MEME] })
  await inst.ensureCatalog()
  await inst.refresh(e)
  check('刷新失败但有旧目录时提示「保留旧目录」', last().includes('保留旧目录'), last())

  state.healthy = true
  await inst.refresh(e)
  check('后端恢复后刷新成功', last().includes('已刷新'), last())
}

async function caseGate(check) {
  const data = new Map()
  const healthy = {
    get: async k => (data.has(k) ? data.get(k) : null),
    set: async (k, v) => (data.set(k, String(v)), 'OK'),
    del: async k => (data.delete(k), 1),
  }
  const broken = {
    get: async () => {
      throw new Error('ClientClosedError: The client is closed')
    },
    set: async () => {
      throw new Error('ClientClosedError: The client is closed')
    },
    del: async () => {
      throw new Error('ClientClosedError: The client is closed')
    },
  }
  globalThis.redis = healthy

  const { store } = await import('../lib/store.js')
  const { setFeatureEnabled, isFeatureEnabled, clearGateCache } = await import('../lib/registry.js')
  const gateKey = store.key('feature', 'emoticon', 'global')

  // A：正常写入的全局关闭，断线后对未缓存的群仍然生效
  await setFeatureEnabled('emoticon', 'global', false)
  check('正常时全局关闭生效', (await isFeatureEnabled('emoticon', 'group:111')) === false)
  globalThis.redis = broken
  clearGateCache()
  check(
    '断线后未缓存的群不会回落到默认开启',
    (await isFeatureEnabled('emoticon', 'group:222')) === false,
    `group:222 = ${await isFeatureEnabled('emoticon', 'group:222')}`,
  )
  check('断线期间标记为降级', store.degraded === true, store.describe())

  // B：降级期间执行的关闭，Redis 恢复后不能被旧值覆盖
  store.reset()
  data.clear()
  globalThis.redis = healthy
  await setFeatureEnabled('emoticon', 'global', true)
  globalThis.redis = broken
  await setFeatureEnabled('emoticon', 'global', false)
  clearGateCache()
  check('降级期间关闭立即生效', (await isFeatureEnabled('emoticon', 'global')) === false)
  check('降级写入进入待回灌队列', store.pendingWrites > 0, `${store.pendingWrites} 项`)
  globalThis.redis = healthy
  clearGateCache()
  check(
    'Redis 恢复后关闭仍然生效（不被旧值覆盖）',
    (await isFeatureEnabled('emoticon', 'global')) === false,
    `Redis 中的值 = ${data.get(gateKey)}`,
  )
  check('回灌把新值写进了 Redis', data.get(gateKey) === '0', String(data.get(gateKey)))
  check('回灌后积压清空', store.pendingWrites === 0, `${store.pendingWrites} 项`)

  // C：降级期间的删除也要回灌
  store.reset()
  data.clear()
  globalThis.redis = healthy
  await store.set('ekn:probe', 'x')
  globalThis.redis = broken
  await store.del('ekn:probe')
  globalThis.redis = healthy
  await store.get('ekn:probe') // 触发回灌
  check('降级期间的删除在恢复后同步到 Redis', data.has('ekn:probe') === false)
}

async function caseHotswap(check) {
  const hits = { A: [], B: [] }
  const make = (name, key, keyword) => (req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1')
    if (pathname === '/memes/keys') return sendJson(res, 200, [key])
    if (pathname.endsWith('/info')) {
      return sendJson(res, 200, {
        key,
        keywords: [keyword],
        params_type: { min_images: 0, max_images: 0, min_texts: 0, max_texts: 0 },
      })
    }
    if (req.method === 'POST') {
      hits[name].push(pathname)
      res.writeHead(200, { 'Content-Type': 'image/png' })
      return res.end(SAMPLE_PNG)
    }
    return sendJson(res, 404, { detail: 'not found' })
  }

  const { url: urlA } = await startServer(make('A', 'old_key', '摸头'))
  const { url: urlB } = await startServer(make('B', 'new_key', '其它'))

  const cfgFile = path.join(ROOT, 'config/config.yaml')
  const backup = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : null
  const write = base => fs.writeFileSync(cfgFile, `emoticon:\n  api:\n    baseUrl: "${base}/memes/"\n`, 'utf8')

  try {
    write(urlA)
    const { config } = await import('../lib/config.js')
    const Emoticon = (await import('../features/emoticon/index.js')).default
    const inst = new Emoticon()
    await inst.ensureCatalog() // 目录来自后端 A：old_key / 关键词「摸头」

    // 慢 Redis：让 accept 停在「已匹配、正在读开关」之间
    globalThis.redis = {
      get: async () => (await sleep(400), null),
      set: async () => 'OK',
      del: async () => 1,
    }
    const replies = []
    const e = { msg: '摸头', user_id: 1, group_id: 2, reply: async msg => (replies.push(msg), true) }
    const pending = inst.accept(e)
    await sleep(50)

    write(urlB)
    config.reload() // 热切换到后端 B
    await pending

    check('在途消息仍发给原后端', hits.A.some(p => p.includes('old_key')), `A=${JSON.stringify(hits.A)}`)
    check('新后端没有收到旧目录的 key', !hits.B.some(p => p.includes('old_key')), `B=${JSON.stringify(hits.B)}`)
    await config.close()
  } finally {
    if (backup === null) fs.rmSync(cfgFile, { force: true })
    else fs.writeFileSync(cfgFile, backup, 'utf8')
  }
}

async function caseReplyFallback(check) {
  const { url } = await startServer((req, res) => {
    if (['/a.png', '/b.png', '/sender.png', '/avatar.png'].includes(req.url)) {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      return res.end(SAMPLE_PNG)
    }
    res.writeHead(404)
    res.end('not found')
  })

  const { collectImages } = await import('../features/emoticon/index.js')
  const pick = { getAvatarUrl: async () => `${url}/avatar.png` }
  const sender = { getAvatarUrl: async () => `${url}/sender.png` }
  const imageOpts = { timeout: 5000 }
  const urlsOf = list => list.map(item => item.url.replace(url, ''))
  const reply404 = async () => ({ message: [{ type: 'image', url: `${url}/reply.png` }] })

  const one = await collectImages(
    { user_id: 1, img: [`${url}/a.png`], getReply: reply404 },
    { params: { min_images: 1, max_images: 1 }, targetId: 2, pick, imageOpts },
  )
  check('引用图失效时改用有效附图，而不是头像', urlsOf(one).join(',') === '/a.png', urlsOf(one).join(','))

  const allBad = await collectImages(
    { user_id: 1, img: [`${url}/missing1.png`], getReply: async () => ({ message: [{ type: 'image', url: `${url}/missing2.png` }] }) },
    { params: { min_images: 1, max_images: 1 }, targetId: 2, pick, imageOpts },
  )
  check('用户提供的图全部失效才回退头像', urlsOf(allBad).join(',') === '/avatar.png', urlsOf(allBad).join(','))

  const many = await collectImages(
    { user_id: 1, img: [`${url}/a.png`, `${url}/b.png`], getReply: reply404 },
    { params: { min_images: 1, max_images: 3 }, targetId: 2, pick, imageOpts },
  )
  check(
    '跳过失效的引用图，且用过的图不重复',
    urlsOf(many).join(',') === '/a.png,/b.png',
    urlsOf(many).join(','),
  )

  const two = await collectImages(
    { user_id: 1, img: [`${url}/a.png`], member: sender, getReply: reply404 },
    { params: { min_images: 2, max_images: 2 }, targetId: 2, pick, imageOpts },
  )
  check(
    '双图模板：发送者头像 + 跳过失效引用图后的附图',
    urlsOf(two).join(',') === '/sender.png,/a.png',
    urlsOf(two).join(','),
  )

  const optional = await collectImages(
    { user_id: 1, img: [`${url}/a.png`], getReply: reply404 },
    { params: { min_images: 0, max_images: 1 }, targetId: 2, pick, imageOpts },
  )
  check('允许 0 张的模板仍不塞头像', urlsOf(optional).join(',') === '/a.png', urlsOf(optional).join(','))
}

async function caseForceRefresh(check) {
  const state = { healthy: true, keyHits: 0, infoHits: 0, renderHits: 0 }
  const { url } = await startServer(memeBackendHandler(state))
  process.env.EKN_EMOTICON_API_BASE_URL = `${url}/memes/`

  // 慢 Redis：让预热的普通加载停在读缓存的途中
  const payload = JSON.stringify({ updatedAt: Date.now(), memes: [NO_IMAGE_MEME] })
  globalThis.redis = {
    get: async k => (await sleep(500), k.includes('catalog') ? payload : null),
    set: async () => 'OK',
    del: async () => 1,
  }

  const Emoticon = (await import('../features/emoticon/index.js')).default
  const inst = new Emoticon()
  const replies = []
  const e = { msg: '#表情刷新', user_id: 1, group_id: 2, reply: async msg => (replies.push(String(msg)), true) }
  const last = () => replies.at(-1) ?? ''

  inst.init() // 预热：普通加载在途，会从 Redis 命中
  await sleep(50)
  await inst.refresh(e) // 强制刷新：不能复用那次普通加载

  check('与预热并发时强制刷新仍会请求后端', state.keyHits >= 1, `${state.keyHits} 次 /memes/keys`)
  check('后端拉取成功才回复「已刷新」', last().includes('已刷新'), last())

  state.healthy = false
  await inst.refresh(e)
  check('后端不可用时不再回复「已刷新」', !last().includes('已刷新'), last())
  check('保留旧目录并说明原因', last().includes('保留旧目录'), last())
}

const RUNNERS = {
  store: caseStore,
  backoff: caseBackoff,
  stale: caseStale,
  images: caseImages,
  'env-csv': caseEnvCsv,
  'env-json': caseEnvJson,
  'env-invalid': caseEnvInvalid,
  'env-scalars': caseEnvScalars,
  http: caseHttp,
  catalog: caseCatalog,
  yaml: caseYaml,
  'yaml-boot': caseYamlBoot,
  guoba: caseGuoba,
  refresh: caseRefresh,
  gate: caseGate,
  hotswap: caseHotswap,
  'reply-fallback': caseReplyFallback,
  'force-refresh': caseForceRefresh,
}

async function runChild(caseName) {
  stubGlobals()
  Object.assign(process.env, CASES.find(item => item.name === caseName)?.env)
  let failed = 0
  const check = (name, ok, detail = '') => {
    if (!ok) failed++
    console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? `  —— ${detail}` : ''}`)
  }
  process.on('unhandledRejection', err => {
    failed++
    console.log(`  ✗ 未处理的 Promise 拒绝：${err?.stack || err}`)
  })

  const runner = RUNNERS[caseName]
  if (!runner) {
    console.log(`未知用例 ${caseName}`)
    process.exit(2)
  }
  try {
    await runner(check)
  } catch (err) {
    failed++
    console.log(`  ✗ 用例执行异常：${err?.stack || err}`)
  }
  process.exit(failed ? 1 : 0)
}

// ---------------------------------------------------------------- 父进程侧

function cleanup() {
  fs.rmSync(TMP_BASE, { recursive: true, force: true })
}

async function runParent() {
  if (flag('--list')) {
    for (const item of CASES) console.log(`${item.name.padEnd(12)} ${item.title}`)
    return 0
  }

  const only = valueOf('--case')
  const cases = only ? CASES.filter(item => item.name === only) : CASES
  if (!cases.length) {
    console.error(`未知用例 ${only}`)
    return 2
  }

  let failed = 0
  for (const item of cases) {
    console.log(`\n== ${item.title} ==`)
    const args = [SELF, '--case', item.name]
    if (flag('--slow')) args.push('--slow')
    if (flag('--offline')) args.push('--offline')
    const child = spawnSync(process.execPath, args, {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
    })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    process.stdout.write(out)
    if (child.status !== 0) {
      failed++
      if (child.error) console.log(`  ✗ 子进程异常：${child.error.message}`)
      else if (!out.includes('✗')) console.log(`  ✗ 子进程退出码 ${child.status}`)
    }
  }

  cleanup()
  console.log(`\n${failed ? `== 有 ${failed} 个用例未通过 ==` : '== 全部用例通过 =='}`)
  return failed ? 1 : 0
}

const caseName = valueOf('--case')
if (caseName) await runChild(caseName)
else process.exit(await runParent())
