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
globalThis.segment = { image: buffer => ({ type: 'image', file: buffer }) }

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

console.log(process.exitCode ? '== 冒烟测试未通过 ==' : '== 冒烟测试通过 ==')

// 配置监听器会保持事件循环存活，测试结束需显式退出
await config.close()
process.exit(process.exitCode ?? 0)
