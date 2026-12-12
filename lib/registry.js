/**
 * 功能注册表：按需加载 + 启用判定
 *
 * 新增功能只需：
 *   1. 在 features/ 下写一个模块，默认导出插件类
 *   2. 在 FEATURES 里登记
 *   3. 在 default_config.yaml 的 features 下加开关
 * 未启用的功能不会被 import，不占启动时间；单个功能加载失败不影响其他功能。
 */
import { config } from './config.js'
import { logger } from './logger.js'
import { store } from './store.js'

const log = logger.child('registry')

/** 功能清单（登记顺序即加载顺序） */
export const FEATURES = {
  emoticon: {
    title: '表情包',
    dsc: '关键词触发 meme-generator 表情渲染',
    module: '../features/emoticon/index.js',
  },
  music: {
    title: '点歌',
    dsc: '搜索 / 播放歌曲与个人歌单',
    module: '../features/music/index.js',
  },
  piano: {
    title: '弹琴',
    dsc: '把简谱合成为语音',
    module: '../features/piano/index.js',
  },
  fortune: {
    title: '今日运势',
    dsc: '查询今日运势',
    module: '../features/fortune/index.js',
  },
  emojimix: {
    title: '表情合成',
    dsc: '两个表情合成一张图',
    module: '../features/emojimix/index.js',
  },
  marry: {
    title: '娶群友',
    dsc: '随机娶群友 / 强娶 / 抢群友 / 离婚 / 群对象列表',
    module: '../features/marry/index.js',
  },
}

/** 群维度开关的内存缓存，避免每条消息都打 Redis */
const gateCache = new Map()
const GATE_TTL = 30_000

function staticEnabled(name, scope) {
  if (config.get(`features.${name}.enable`, true) === false) return false
  if (scope.startsWith('group:')) {
    const value = config.get(`features.${name}.groups.${scope.slice(6)}.enable`)
    if (typeof value === 'boolean') return value
  }
  return true
}

/**
 * 判断功能在某个作用域是否启用
 * 优先级：Redis 运行时开关 > config.yaml 静态配置 > 全局开关
 * @param {string} name 功能名
 * @param {string} scope 'global' | 'group:<群号>' | 'user:<QQ号>'
 */
export async function isFeatureEnabled(name, scope = 'global') {
  if (config.get(`features.${name}.enable`, true) === false) return false

  const cacheKey = `${name}:${scope}`
  const cached = gateCache.get(cacheKey)
  if (cached && cached.expire > Date.now()) return cached.value

  // 全局运行时开关优先于任何作用域；作用域自身没有开关时回落到静态配置
  const globalRuntime = await store.get(store.key('feature', name, 'global'))
  const runtime =
    scope === 'global' ? globalRuntime : await store.get(store.key('feature', name, scope))
  const value =
    globalRuntime === '0' || runtime === '0'
      ? false
      : runtime === '1'
        ? true
        : staticEnabled(name, scope)

  gateCache.set(cacheKey, { value, expire: Date.now() + GATE_TTL })
  return value
}

/** 写入运行时开关（持久化到 Redis，内存缓存立即失效） */
export async function setFeatureEnabled(name, scope, value) {
  await store.set(store.key('feature', name, scope), value ? '1' : '0')
  if (scope === 'global') {
    // 全局开关影响所有作用域，需要清掉该功能的全部缓存
    for (const key of gateCache.keys()) if (key.startsWith(`${name}:`)) gateCache.delete(key)
  } else {
    gateCache.delete(`${name}:${scope}`)
  }
  log.info(`功能 ${name} 在 ${scope} 已${value ? '开启' : '关闭'}`)
}

/** 清空开关缓存（配置热重载后调用） */
export function clearGateCache() {
  gateCache.clear()
}

/**
 * 按配置加载已启用的功能
 * @returns {Promise<{apps: Record<string, Function>, report: Array<{name:string,title:string,status:string,error?:Error}>}>}
 */
export async function loadFeatures() {
  const apps = {}
  const report = []

  for (const [name, meta] of Object.entries(FEATURES)) {
    const enabled = config.get(`features.${name}.enable`, true) !== false
    if (!enabled) {
      report.push({ name, title: meta.title, status: 'disabled' })
      continue
    }
    try {
      const module = await import(meta.module)
      const PluginClass = module.default
      if (typeof PluginClass !== 'function' || !PluginClass.prototype) {
        throw new Error('模块未默认导出插件类')
      }
      apps[name] = PluginClass
      report.push({ name, title: meta.title, status: 'enabled' })
    } catch (err) {
      report.push({ name, title: meta.title, status: 'failed', error: err })
      log.error(`功能 ${name}（${meta.title}）加载失败，已跳过`, err)
    }
  }

  const enabled = report.filter(i => i.status === 'enabled').map(i => i.title)
  const disabled = report.filter(i => i.status === 'disabled').map(i => i.title)
  const failed = report.filter(i => i.status === 'failed').map(i => i.title)
  log.info(
    [
      `已启用[${enabled.length}]：${enabled.join('、') || '无'}`,
      disabled.length ? `未启用[${disabled.length}]：${disabled.join('、')}` : '',
      failed.length ? `加载失败[${failed.length}]：${failed.join('、')}` : '',
    ]
      .filter(Boolean)
      .join('  '),
  )

  return { apps, report }
}
