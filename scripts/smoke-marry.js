#!/usr/bin/env node
/**
 * 娶群友冒烟测试：脱离机器人验证命令链路
 *
 * 用法（在插件目录或任意位置执行均可）：
 *   node scripts/smoke-marry.js            跑全部用例
 *   node scripts/smoke-marry.js --case ttl 只跑单个用例
 *   node scripts/smoke-marry.js --list     列出用例
 *
 * 随机率通过环境变量固定（失败率 0、抢成功率 100%、冷却关闭），
 * 随机抽人用 Math.random 桩固定，保证可重复；头像下载失败只影响是否带图，
 * 不影响任何断言（断言只看文字部分）。
 *
 * image 用例会通过云崽渲染后端生成列表图，并验证渲染超时后退回文本。
 * 列表图片保存在测试副本的 temp/ 下，随副本清理。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolateTestRun } from './test-workspace.js'

isolateTestRun(import.meta.url)

const SELF = fileURLToPath(import.meta.url)
const ROOT = path.resolve(path.dirname(SELF), '..')

const argv = process.argv.slice(2)
const flag = name => argv.includes(name)
const valueOf = name => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

if (flag('--offline')) {
  // 头像失败走已有的文本或占位图兜底，普通用例无需请求 QQ。
  globalThis.fetch = async () => new Response(null, { status: 503 })
}

// ---- 模拟云崽运行时全局对象 ----
globalThis.logger = {
  trace: () => {},
  debug: () => {},
  info: (...a) => console.log(...a),
  warn: (...a) => console.warn(...a),
  error: (...a) => console.error(...a),
  mark: (...a) => console.log(...a),
  // 核心渲染器会用到 logger.green(...) 这类高亮函数
  green: s => s,
  red: s => s,
  yellow: s => s,
  blue: s => s,
  cyan: s => s,
  gray: s => s,
}
// 核心配置读取不到 yaml 时会调用 Bot.makeLog，渲染器链路里必须有这个全局对象
globalThis.Bot = { makeLog: () => {} }
globalThis.segment = {
  at: uin => ({ type: 'at', qq: String(uin) }),
  image: buffer => ({ type: 'image', file: buffer }),
}

// ---- 假群：5 个群友 + 机器人 ----
const BOT = 9999
const MEMBERS = new Map([
  ['1001', { user_id: 1001, card: '张三', nickname: 'zhangsan' }],
  ['1002', { user_id: 1002, card: '', nickname: '李四' }],
  ['1003', { user_id: 1003, card: '王五', nickname: 'wangwu' }],
  ['1004', { user_id: 1004, card: '孙七', nickname: 'sunqi' }],
  ['2001', { user_id: 2001, card: '赵六', nickname: 'zhaoliu' }],
  [String(BOT), { user_id: BOT, card: '机器人', nickname: 'bot' }],
])

const allEvents = []

function makeE({ msg = '', user_id = 1001, group_id = 500, at } = {}) {
  const replies = []
  const member = MEMBERS.get(String(user_id))
  const e = {
    msg,
    user_id,
    group_id,
    at,
    self_id: BOT,
    member: member ? { card: member.card, nickname: member.nickname } : undefined,
    sender: { nickname: member?.nickname ?? String(user_id) },
    group: group_id
      ? {
          getMemberMap: async () => MEMBERS,
          pickMember: async uin => MEMBERS.get(String(uin)),
        }
      : undefined,
    reply: async (content, quote) => {
      replies.push({ content, quote })
      return true
    },
    replies,
  }
  allEvents.push(e)
  return e
}

function textOf(content) {
  const parts = Array.isArray(content) ? content : [content]
  return parts
    .map(part => {
      if (typeof part === 'string') return part
      if (part?.type === 'at') return `@${part.qq}`
      if (part?.type === 'image') return '[图片]'
      return JSON.stringify(part)
    })
    .join('')
}

const lastText = e => textOf(e.replies.at(-1)?.content ?? '')

let failed = 0
const ok = message => console.log(`  ✓ ${message}`)
const fail = message => {
  failed++
  console.error(`  ✗ ${message}`)
}
const check = (message, condition, detail = '') =>
  condition ? ok(message) : fail(`${message}${detail ? `  —— ${detail}` : ''}`)

/** 固定 Math.random，让随机抽人可重复 */
async function withRandom(value, fn) {
  const real = Math.random
  Math.random = () => value
  try {
    return await fn()
  } finally {
    Math.random = real
  }
}

// ---- 用例 ----

async function caseMain() {
  process.env.EKN_MARRY_FAIL_RATE = '0'
  process.env.EKN_MARRY_STEAL_RATE = '1'
  process.env.EKN_MARRY_LIMIT_USER_COOLDOWN = '0'
  process.env.EKN_MARRY_AVATAR_TIMEOUT = '1500'
  // 主用例只看文本回复，图片渲染交给 image 用例
  process.env.EKN_MARRY_LIST_IMAGE = '0'

  const { config } = await import('../lib/config.js')
  const { store } = await import('../lib/store.js')
  const { clearGateCache } = await import('../lib/registry.js')
  const { pairs } = await import('../features/marry/pairs.js')
  const Marry = (await import('../features/marry/index.js')).default
  const inst = new Marry()

  // 规则匹配
  const rules = inst.rule ?? []
  const hit = msg => rules.find(rule => new RegExp(rule.reg).test(msg))
  check('规则：娶群友', hit('娶群友')?.fnc === 'marry')
  check('规则：强娶@张三', hit('强娶@张三')?.fnc === 'forceMarry')
  check('规则：抢群友@张三', hit('抢群友@张三')?.fnc === 'steal')
  check('规则：闹离婚', hit('闹离婚')?.fnc === 'divorce')
  check('规则：我对象呢', hit('我对象呢')?.fnc === 'partner')
  check('规则：#群对象列表', hit('#群对象列表')?.fnc === 'list')
  check('规则不误伤「娶群友吧」', !hit('娶群友吧'))

  // 私聊
  let e = makeE({ msg: '娶群友', group_id: 0 })
  await inst.marry(e)
  check('私聊不参与', lastText(e).includes('只能在群里'), lastText(e))

  // 随机娶：4 个候选（排除机器人）里固定抽到第 2 个 → 1002 李四
  e = makeE({ msg: '娶群友', user_id: 1001 })
  await withRandom(0.25, () => inst.marry(e))
  check('随机娶群友成功', lastText(e).includes('你今天的老婆是') && lastText(e).includes('李四'), lastText(e))

  e = makeE({ msg: '娶群友', user_id: 1001 })
  await withRandom(0.25, () => inst.marry(e))
  check('已婚再娶会被提醒', lastText(e).includes('已经有老婆'), lastText(e))

  // 我对象呢（双方视角）
  e = makeE({ msg: '我对象呢', user_id: 1001 })
  await inst.partner(e)
  check('我对象呢：发起方看到老婆', lastText(e).includes('你今天的老婆是') && lastText(e).includes('1002'), lastText(e))
  e = makeE({ msg: '我对象呢', user_id: 1002 })
  await inst.partner(e)
  check('我对象呢：被娶方看到老公', lastText(e).includes('你今天的老公是') && lastText(e).includes('1001'), lastText(e))

  // 强娶的拒绝分支
  e = makeE({ msg: '强娶', user_id: 1003 })
  await inst.forceMarry(e)
  check('强娶不带 @ 会被提醒', lastText(e).includes('你到底想娶谁'), lastText(e))
  e = makeE({ msg: '强娶', user_id: 1003, at: 1003 })
  await inst.forceMarry(e)
  check('不能娶自己', lastText(e).includes('自恋狂'), lastText(e))
  e = makeE({ msg: '强娶', user_id: 1003, at: BOT })
  await inst.forceMarry(e)
  check('不能娶机器人', lastText(e).includes('机器人不参与'), lastText(e))
  e = makeE({ msg: '强娶', user_id: 1003, at: 1002 })
  await inst.forceMarry(e)
  check('不能强娶已婚的人', lastText(e).includes('已经被娶走了'), lastText(e))
  e = makeE({ msg: '强娶', user_id: 1001, at: 1003 })
  await inst.forceMarry(e)
  check('自己已婚时强娶会提醒', lastText(e).includes('已经有老婆'), lastText(e))

  // 强娶成功
  e = makeE({ msg: '强娶', user_id: 1003, at: 2001 })
  await inst.forceMarry(e)
  check('强娶单身成功', lastText(e).includes('你今天的老婆是') && lastText(e).includes('赵六'), lastText(e))

  // 抢群友
  e = makeE({ msg: '抢群友', user_id: 1003, at: 1002 })
  await inst.steal(e)
  check('自己有对象时不能抢', lastText(e).includes('你都已经有对象了'), lastText(e))
  e = makeE({ msg: '抢群友', user_id: 1004, at: 1004 })
  await inst.steal(e)
  check('不能抢自己', lastText(e).includes('自恋狂'), lastText(e))
  e = makeE({ msg: '抢群友', user_id: 1004, at: BOT })
  await inst.steal(e)
  check('不能抢机器人', lastText(e).includes('机器人不参与'), lastText(e))
  // 500 群里 2001 已与 1003 配对，所以「对方单身」这条分支放到没有任何配对的 600 群验证
  e = makeE({ msg: '抢群友', user_id: 1004, at: 2001, group_id: 600 })
  await inst.steal(e)
  check('对方单身时提示直接强娶', lastText(e).includes('直接强娶'), lastText(e))
  e = makeE({ msg: '抢群友', user_id: 1004, at: 1002 })
  await inst.steal(e)
  check('抢群友成功', lastText(e).includes('你成功的抢到了她') && lastText(e).includes('李四'), lastText(e))

  e = makeE({ msg: '我对象呢', user_id: 1001 })
  await inst.partner(e)
  check('被抢走的人恢复单身', lastText(e).includes('你还没对象'), lastText(e))
  e = makeE({ msg: '我对象呢', user_id: 1002 })
  await inst.partner(e)
  check('被抢的人归属新配对', lastText(e).includes('1004'), lastText(e))

  // 离婚
  e = makeE({ msg: '闹离婚', user_id: 1001 })
  await inst.divorce(e)
  check('单身时离婚被拒绝', lastText(e).includes('连对象都没有'), lastText(e))
  e = makeE({ msg: '闹离婚', user_id: 1004 })
  await inst.divorce(e)
  check('离婚成功', lastText(e).includes('走到了这一步'), lastText(e))

  // 列表 / 群隔离 / 持久化
  e = makeE({ msg: '#群对象列表', user_id: 1001 })
  await inst.list(e)
  check(
    '群对象列表列出剩余配对',
    lastText(e).includes('共 1 对') && lastText(e).includes('王五') && lastText(e).includes('赵六'),
    lastText(e),
  )
  e = makeE({ msg: '#群对象列表', user_id: 1001, group_id: 600 })
  await inst.list(e)
  check('配对按群隔离', lastText(e).includes('本群还没有人结婚'), lastText(e))

  const saved = await pairs.load(500)
  check('配对已持久化', saved.length === 1 && saved[0].man.uin === '1003' && saved[0].woman.uin === '2001', JSON.stringify(saved))
  const raw = await store.getJSON(store.key('marry', 'pairs', '500'), null)
  check('存储里是完整记录', Array.isArray(raw?.pairs) && raw.pairs[0]?.woman?.name === '赵六', JSON.stringify(raw))

  // 功能开关
  config.data.features.marry.enable = false
  clearGateCache()
  e = makeE({ msg: '娶群友', user_id: 1004 })
  await withRandom(0.25, () => inst.marry(e))
  check('功能关闭后不响应', e.replies.length === 0, `回复 ${e.replies.length} 条`)
  config.data.features.marry.enable = true
  clearGateCache()

  const sawImage = allEvents.some(event =>
    event.replies.some(reply => Array.isArray(reply.content) && reply.content.some(part => part?.type === 'image')),
  )
  console.log(`    头像下载：${sawImage ? '成功（回复带图）' : '未成功（仅文字，不影响功能）'}`)

  await config.close()
}

async function caseCooldown() {
  process.env.EKN_MARRY_FAIL_RATE = '0'
  process.env.EKN_MARRY_LIMIT_USER_COOLDOWN = '5'
  process.env.EKN_MARRY_AVATAR_TIMEOUT = '1500'

  const { config } = await import('../lib/config.js')
  const Marry = (await import('../features/marry/index.js')).default
  const inst = new Marry()

  const first = makeE({ msg: '我对象呢', user_id: 1001 })
  await inst.partner(first)
  check('第一次操作正常', lastText(first).includes('你还没对象'), lastText(first))

  const second = makeE({ msg: '我对象呢', user_id: 1001 })
  await inst.partner(second)
  check('冷却期内被拦下', lastText(second).includes('慢一点'), lastText(second))

  const other = makeE({ msg: '我对象呢', user_id: 1002 })
  await inst.partner(other)
  check('冷却按用户隔离', lastText(other).includes('你还没对象'), lastText(other))

  await config.close()
}

async function caseConcurrent() {
  process.env.EKN_MARRY_LIMIT_USER_COOLDOWN = '0'

  const { config } = await import('../lib/config.js')
  const { pairs } = await import('../features/marry/pairs.js')
  const Marry = (await import('../features/marry/index.js')).default
  const person = uin => ({ uin, name: uin })
  await pairs.save(500, [
    { man: person('1001'), woman: person('1002'), at: Date.now() },
    { man: person('1003'), woman: person('1004'), at: Date.now() },
  ])
  const first = makeE({ user_id: 1001 })
  const second = makeE({ user_id: 1003 })
  await Promise.all([new Marry().divorce(first), new Marry().divorce(second)])
  check('同群两对并发离婚均回复成功', [first, second].every(e => lastText(e).includes('将来再会')))
  check('同群两对并发离婚均已落盘', (await pairs.load(500)).length === 0)

  const a = makeE({ group_id: 501, user_id: 1001, at: 2001 })
  const b = makeE({ group_id: 501, user_id: 1003, at: 2001 })
  await Promise.all([new Marry().forceMarry(a), new Marry().forceMarry(b)])
  const replies = [lastText(a), lastText(b)]
  const saved = await pairs.load(501)
  check('同群并发强娶同一人只有一条成功回复', replies.filter(text => text.includes('你今天的老婆是')).length === 1)
  check('另一条强娶提示对方已有对象', replies.some(text => text.includes('已经被娶走')))
  check('并发强娶最终只保留一对', saved.length === 1 && saved[0].woman.uin === '2001')
  await config.close()
}

async function caseTtl() {
  process.env.EKN_MARRY_FAIL_RATE = '0'
  process.env.EKN_MARRY_LIMIT_USER_COOLDOWN = '0'
  process.env.EKN_MARRY_PAIR_TTL = '1'
  process.env.EKN_MARRY_AVATAR_TIMEOUT = '1500'

  const { config } = await import('../lib/config.js')
  const Marry = (await import('../features/marry/index.js')).default
  const inst = new Marry()

  const e = makeE({ msg: '娶群友', user_id: 1001 })
  await withRandom(0.25, () => inst.marry(e))
  check('配对成功', lastText(e).includes('你今天的老婆是'), lastText(e))

  await sleep(1300)
  const after = makeE({ msg: '我对象呢', user_id: 1001 })
  await inst.partner(after)
  check('TTL 到期后配对自动失效', lastText(after).includes('你还没对象'), lastText(after))

  await config.close()
}

/** 冒烟的 cwd 是插件目录，读不到核心 bot.yaml 的 chromium_path，这里给 puppeteer 指一个系统 Chromium */
function ensureChromium() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) return
  for (const candidate of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (fs.existsSync(candidate)) {
      process.env.PUPPETEER_EXECUTABLE_PATH = candidate
      return
    }
  }
}

/** 收掉本进程自己拉起的 Chromium，别留下孤儿进程 */
async function closeRenderer() {
  try {
    const loader = (await import('../../../lib/renderer/loader.js')).default
    const renderer = loader.getRenderer()
    const backends = renderer === loader ? [...(loader.renderers?.values?.() ?? [])] : [renderer]
    for (const backend of backends) {
      if (backend?.browser && typeof backend.stop === 'function') await backend.stop(backend.browser)
    }
  } catch {
    /* 没加载过渲染器就算了 */
  }
}

/**
 * 核心渲染器按 cwd 找 config/default_config/ 与 renderers/，给冒烟一个临时工作目录。
 * 不能直接用机器人根目录：核心拉起 Chromium 前会 rm -rf temp/puppeteer，
 * 那会删掉正在运行的机器人自己的浏览器目录。
 */
function prepareRendererCwd() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ekn-marry-render-'))
  fs.mkdirSync(path.join(dir, 'config', 'default_config'), { recursive: true })
  // 目录名要和仓库里的渲染后端一致，核心 loader 靠它拼出 ../../renderers/<名字>/index.js
  for (const name of ['puppeteer', 'shotium']) {
    fs.mkdirSync(path.join(dir, 'renderers', name), { recursive: true })
  }
  process.chdir(dir)
  return dir
}

async function caseImage() {
  process.env.EKN_MARRY_LIMIT_USER_COOLDOWN = '0'
  process.env.EKN_MARRY_AVATAR_TIMEOUT = '5000'
  process.env.EKN_MARRY_LIST_IMAGE = '1'
  process.env.EKN_MARRY_LIST_IMAGE_TIMEOUT = '60000'
  process.env.EKN_MARRY_LIST_MAX = '2'
  ensureChromium()
  const workDir = prepareRendererCwd()

  const { config } = await import('../lib/config.js')
  const { pairs } = await import('../features/marry/pairs.js')
  const Marry = (await import('../features/marry/index.js')).default
  const inst = new Marry()

  // 3 对配对、只显示 2 对：顺带覆盖「还有 N 对」，以及成员列表里查不到的人用昵称快照
  await pairs.save(700, [
    { man: { uin: '1001', name: '张三' }, woman: { uin: '1002', name: '李四' }, at: Date.now() },
    { man: { uin: '1003', name: '王五' }, woman: { uin: '2001', name: '赵六' }, at: Date.now() },
    { man: { uin: '1004', name: '孙七' }, woman: { uin: '1005', name: '周八' }, at: Date.now() },
  ])

  const e = makeE({ msg: '#群对象列表', user_id: 1001, group_id: 700 })
  await inst.list(e)
  const content = e.replies.at(-1)?.content
  const parts = Array.isArray(content) ? content : [content]
  const part = parts.find(item => item?.type === 'image')
  const okImage = !!part && Buffer.isBuffer(part.file) && part.file.length > 1024
  check('群对象列表渲染成图片', okImage, textOf(parts))
  if (okImage) {
    const outFile = path.join(ROOT, 'temp', 'smoke-marry-list.jpg')
    fs.mkdirSync(path.dirname(outFile), { recursive: true })
    fs.writeFileSync(outFile, part.file)
    console.log(`    图片：${(part.file.length / 1024).toFixed(1)}KB -> ${outFile}`)
  }

  // 渲染超时：必须退回文本，而不是卡住或报错
  process.env.EKN_MARRY_LIST_IMAGE_TIMEOUT = '1'
  config.reload(true)
  const after = makeE({ msg: '#群对象列表', user_id: 1001, group_id: 700 })
  await inst.list(after)
  check(
    '渲染超时退回文本',
    lastText(after).includes('共 3 对') && lastText(after).includes('还有 1 对'),
    lastText(after),
  )

  // 头像下载失败：仍然要出图，用名字首字占位
  process.env.EKN_MARRY_LIST_IMAGE_TIMEOUT = '60000'
  process.env.EKN_MARRY_AVATAR_TIMEOUT = '1'
  config.reload(true)
  const noAvatar = makeE({ msg: '#群对象列表', user_id: 1001, group_id: 700 })
  await inst.list(noAvatar)
  const content2 = noAvatar.replies.at(-1)?.content
  const parts2 = Array.isArray(content2) ? content2 : [content2]
  const part2 = parts2.find(item => item?.type === 'image')
  const okPlaceholder = !!part2 && Buffer.isBuffer(part2.file) && part2.file.length > 1024
  check('头像下载失败时仍出图（首字占位）', okPlaceholder, textOf(parts2))
  if (okPlaceholder) {
    const outFile = path.join(ROOT, 'temp', 'smoke-marry-list-placeholder.jpg')
    fs.writeFileSync(outFile, part2.file)
    console.log(`    图片：${(part2.file.length / 1024).toFixed(1)}KB -> ${outFile}`)
  }

  await closeRenderer()
  await config.close()
  fs.rmSync(workDir, { recursive: true, force: true })
}

const CASES = [
  { name: 'main', title: '命令链路（确定性随机）' },
  { name: 'cooldown', title: '冷却按用户生效' },
  { name: 'concurrent', title: '同群配对并发更新' },
  { name: 'ttl', title: '配对 TTL 到期自动失效' },
  { name: 'image', title: '群对象列表渲染成图片' },
]

const RUNNERS = { main: caseMain, cooldown: caseCooldown, concurrent: caseConcurrent, ttl: caseTtl, image: caseImage }

async function runChild(name) {
  process.on('unhandledRejection', err => {
    failed++
    console.log(`  ✗ 未处理的 Promise 拒绝：${err?.stack || err}`)
  })
  const runner = RUNNERS[name]
  if (!runner) {
    console.log(`未知用例 ${name}`)
    process.exit(2)
  }
  try {
    await runner()
  } catch (err) {
    failed++
    console.log(`  ✗ 用例执行异常：${err?.stack || err}`)
  }
  process.exit(failed ? 1 : 0)
}

function runParent() {
  if (flag('--list')) {
    for (const item of CASES) console.log(`${item.name.padEnd(10)} ${item.title}`)
    return 0
  }

  const only = valueOf('--case')
  const cases = only ? CASES.filter(item => item.name === only) : CASES.filter(item => !flag('--no-media') || item.name !== 'image')
  if (!cases.length) {
    console.error(`未知用例 ${only}`)
    return 2
  }

  let bad = 0
  for (const item of cases) {
    console.log(`\n== ${item.title} ==`)
    const args = [SELF, '--case', item.name]
    if (flag('--offline')) args.push('--offline')
    const child = spawnSync(process.execPath, args, {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
    })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    process.stdout.write(out)
    if (child.status !== 0) {
      bad++
      if (!out.includes('✗')) console.log(`  ✗ 子进程退出码 ${child.status}`)
    }
  }

  console.log(`\n${bad ? `== 有 ${bad} 个用例未通过 ==` : '== 全部用例通过 =='}`)
  return bad ? 1 : 0
}

const caseName = valueOf('--case')
if (caseName) await runChild(caseName)
else process.exit(runParent())
