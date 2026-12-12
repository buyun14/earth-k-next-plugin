/**
 * 配置底座
 *
 * - default_config.yaml 描述全部可配置项与默认值（入库）
 * - config.yaml 只写需要覆盖的项（不入库，首次加载自动生成）
 * - 环境变量 EKN_<路径> 优先级最高，用于放内网地址、密钥等不想落盘的项
 * - config.yaml 变更后防抖热重载，并通过 onChange 通知订阅者
 *
 * 容错约定：
 * - 任何 YAML 解析失败都不抛错。config.yaml 写坏时保留上一次有效配置、
 *   不通知监听者，只记录文件与出错行列；否则一次手滑就会让整个插件加载失败。
 * - 环境变量按默认值的类型校验（数字 / 布尔 / 数组），无法安全转换时忽略并记录，
 *   避免把字符串塞进数组配置项后在使用处抛 TypeError。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'
import chokidar from 'chokidar'
import { logger } from './logger.js'

const log = logger.child('config')

export const paths = {
  root: fileURLToPath(new URL('..', import.meta.url)),
  dir: fileURLToPath(new URL('../config/', import.meta.url)),
  defaultFile: fileURLToPath(new URL('../config/default_config.yaml', import.meta.url)),
  userFile: fileURLToPath(new URL('../config/config.yaml', import.meta.url)),
}

const USER_HEADER = [
  '# 土块 Next 用户配置',
  '# 只写需要覆盖的项，完整说明与默认值见 default_config.yaml',
  '# 改完保存即可热重载，无需重启',
  '',
].join('\n')

const TRUE_RE = /^(1|true|yes|on)$/i
const FALSE_RE = /^(0|false|no|off)$/i

const isPlainObject = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** 深合并：override 覆盖 base，同时收集未知键与类型不符项 */
function merge(base, override, prefix, issues) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override ?? base
  const out = { ...base }
  for (const [key, value] of Object.entries(override)) {
    const at = prefix ? `${prefix}.${key}` : key
    if (!(key in base)) {
      issues.unknown.push(at)
      out[key] = value
      continue
    }
    const fallback = base[key]
    if (isPlainObject(fallback) && isPlainObject(value)) {
      out[key] = merge(fallback, value, at, issues)
      continue
    }
    const sameShape =
      fallback === null ||
      value === null ||
      Array.isArray(fallback) === Array.isArray(value)
    if (!sameShape || (fallback !== null && value !== null && typeof fallback !== typeof value)) {
      issues.typeErrors.push(`${at}：期望 ${describe(fallback)}，实际 ${describe(value)}，已回退默认值`)
      out[key] = fallback
      continue
    }
    out[key] = value
  }
  return out
}

function describe(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/** 收集叶子路径，用于生成环境变量名 */
function leaves(object, prefix = '', out = []) {
  for (const [key, value] of Object.entries(object)) {
    const at = prefix ? `${prefix}.${key}` : key
    if (isPlainObject(value)) leaves(value, at, out)
    else out.push([at, value])
  }
  return out
}

export function envKeyOf(configPath) {
  return `EKN_${configPath
    .replace(/\./g, '_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()}`
}

/**
 * 把环境变量的字符串转成与默认值同类型的值
 * @returns {{ok:true,value:any}|{ok:false,reason:string}}
 */
function coerce(raw, sample) {
  const text = String(raw ?? '')
  const trimmed = text.trim()

  if (typeof sample === 'number') {
    const num = Number(trimmed)
    if (trimmed === '' || !Number.isFinite(num)) return { ok: false, reason: `「${text}」不是数字` }
    return { ok: true, value: num }
  }

  if (typeof sample === 'boolean') {
    if (TRUE_RE.test(trimmed)) return { ok: true, value: true }
    if (FALSE_RE.test(trimmed)) return { ok: true, value: false }
    return { ok: false, reason: `「${text}」不是布尔值（可用 1/0、true/false、yes/no、on/off）` }
  }

  if (Array.isArray(sample)) return coerceArray(text, sample)

  return { ok: true, value: text }
}

/** 数组：支持 JSON 数组或逗号分隔；元素类型需与默认值一致 */
function coerceArray(raw, sample) {
  const text = String(raw ?? '').trim()

  let list
  if (text.startsWith('[')) {
    try {
      list = JSON.parse(text)
    } catch {
      return { ok: false, reason: '不是合法的 JSON 数组' }
    }
    if (!Array.isArray(list)) return { ok: false, reason: '不是数组' }
  } else if (text.startsWith('{')) {
    return { ok: false, reason: '不是数组（看起来是对象）' }
  } else {
    if (text === '') return { ok: false, reason: '值为空（要清空数组请写 []）' }
    list = text.split(',').map(item => item.trim()).filter(item => item !== '')
  }

  const sampleItem = sample.find(item => item !== null && item !== undefined)
  if (sampleItem === undefined) return { ok: true, value: list }

  const kind = typeof sampleItem
  if (kind === 'string') {
    const bad = list.find(item => typeof item !== 'string')
    if (bad !== undefined) return { ok: false, reason: `元素 ${JSON.stringify(bad)} 不是字符串` }
    return { ok: true, value: list }
  }
  if (kind === 'number') {
    const values = []
    for (const item of list) {
      const num = Number(item)
      if (typeof item === 'boolean' || item === '' || !Number.isFinite(num)) {
        return { ok: false, reason: `元素 ${JSON.stringify(item)} 不是数字` }
      }
      values.push(num)
    }
    return { ok: true, value: values }
  }
  if (kind === 'boolean') {
    const bad = list.find(item => typeof item !== 'boolean')
    if (bad !== undefined) return { ok: false, reason: `元素 ${JSON.stringify(bad)} 不是布尔值` }
    return { ok: true, value: list }
  }
  return { ok: true, value: list }
}

/**
 * 读取 YAML，失败时返回 { data: null, error } 而不是抛错
 * @returns {{data:object|null, error:Error|null}}
 */
function readYaml(file) {
  if (!fs.existsSync(file)) return { data: {}, error: null }
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    return { data: null, error: err }
  }
  try {
    const parsed = YAML.parse(text)
    if (parsed === null || parsed === undefined) return { data: {}, error: null }
    if (!isPlainObject(parsed)) return { data: null, error: new Error('顶层必须是键值对（mapping）') }
    return { data: parsed, error: null }
  } catch (err) {
    return { data: null, error: err }
  }
}

/** 提炼解析错误的位置信息（yaml 包提供 linePos） */
function describeParseError(file, err) {
  const rel = path.relative(paths.root, file) || file
  const pos = Array.isArray(err?.linePos) ? err.linePos[0] : null
  const line = pos?.line ?? err?.line
  const col = pos?.col ?? err?.col
  const where = line ? `第 ${line} 行${col ? `第 ${col} 列` : ''}` : '未知位置'
  const message = String(err?.message ?? err).split('\n')[0]
  return { file: rel, line, col, message, at: Date.now(), text: `${rel} ${where}：${message}` }
}

function ensureUserFile() {
  if (fs.existsSync(paths.userFile)) return
  fs.mkdirSync(paths.dir, { recursive: true })
  fs.writeFileSync(paths.userFile, USER_HEADER, 'utf8')
  log.info(`已生成用户配置 ${path.relative(paths.root, paths.userFile)}`)
}

function setPath(target, configPath, value) {
  const keys = configPath.split('.')
  let node = target
  for (const key of keys.slice(0, -1)) {
    if (!isPlainObject(node[key])) node[key] = {}
    node = node[key]
  }
  node[keys.at(-1)] = value
}

class Config {
  data = {}
  issues = { unknown: [], typeErrors: [], env: [], envInvalid: [] }
  listeners = new Set()
  watcher = null
  timer = null
  /** config.yaml 最近一次解析失败（null 表示正常） */
  parseError = null
  /** 上一次成功解析的默认值与用户配置，解析失败时沿用 */
  defaults = {}
  user = {}
  hasDefaults = false
  hasUser = false

  constructor() {
    this.reload(true)
    this.watch()
  }

  /**
   * 重新加载配置
   * @returns {boolean} 是否成功应用（解析失败时返回 false 并保留上一次有效配置）
   */
  reload(silent = false) {
    try {
      ensureUserFile()
    } catch (err) {
      log.warn(`无法创建用户配置 ${paths.userFile}`, err)
    }

    const defaultsRead = readYaml(paths.defaultFile)
    if (defaultsRead.error) {
      const info = describeParseError(paths.defaultFile, defaultsRead.error)
      log.error(
        `默认配置解析失败，${this.hasDefaults ? '沿用上一次有效默认值' : '本次按空默认值运行'}：${info.text}`,
      )
    } else {
      this.defaults = defaultsRead.data
      this.hasDefaults = true
    }

    const userRead = readYaml(paths.userFile)
    if (userRead.error) {
      this.parseError = describeParseError(paths.userFile, userRead.error)
      if (this.hasUser) {
        // 保留上一次有效配置：不覆盖 data、不通知监听者，本次修改不生效
        log.error(`用户配置解析失败，已保留上一次有效配置（本次修改未生效）：${this.parseError.text}`)
        return false
      }
      // 首次加载就是坏的：没有「上一次」可保留，退回默认配置，保证插件仍能启动
      log.error(`用户配置解析失败，本次按默认配置启动：${this.parseError.text}`)
      this.user = {}
      this.hasUser = true
    } else {
      this.parseError = null
      this.user = userRead.data
      this.hasUser = true
    }

    const issues = { unknown: [], typeErrors: [], env: [], envInvalid: [] }
    const merged = merge(this.defaults, this.user, '', issues)

    for (const [configPath, sample] of leaves(this.defaults)) {
      const envKey = envKeyOf(configPath)
      if (!(envKey in process.env)) continue
      const result = coerce(process.env[envKey], sample)
      if (!result.ok) {
        issues.envInvalid.push(`${envKey}：${result.reason}，已忽略并保留默认值`)
        continue
      }
      setPath(merged, configPath, result.value)
      issues.env.push(`${envKey} -> ${configPath}`)
    }

    this.data = merged
    this.issues = issues

    if (!silent) log.info('配置已重新加载')
    for (const item of issues.unknown) log.warn(`config.yaml 含未知配置项 ${item}，已忽略（拼写错误？）`)
    for (const item of issues.typeErrors) log.warn(`config.yaml ${item}`)
    for (const item of issues.envInvalid) log.warn(`环境变量 ${item}`)
    for (const item of issues.env) log.debug(`环境变量覆盖 ${item}`)

    for (const listener of this.listeners) {
      try {
        listener(this.data)
      } catch (err) {
        log.error('配置变更回调出错', err)
      }
    }
    return true
  }

  watch() {
    if (this.watcher) return
    try {
      // ignoreInitial：chokidar 启动时会对已存在的文件补发一次 add，
      // 不忽略的话每次启动都会多一次无意义的重载（并把功能已加载的内存状态清掉）
      this.watcher = chokidar.watch(paths.userFile, { ignoreInitial: true })
      const schedule = () => {
        clearTimeout(this.timer)
        this.timer = setTimeout(() => {
          this.timer = null
          try {
            this.reload()
          } catch (err) {
            log.error('配置热重载失败，已保留上一次有效配置', err)
          }
        }, 2000)
      }
      this.watcher.on('change', schedule)
      this.watcher.on('add', schedule)
      this.watcher.on('unlink', schedule)
      this.watcher.on('error', err => log.warn('配置监听出错', err))
    } catch (err) {
      log.warn('配置热重载不可用，修改 config.yaml 后需重启', err)
    }
  }

  /** 点路径读取，如 get('emoticon.api.baseUrl')；路径不存在时返回 fallback */
  get(configPath, fallback) {
    let node = this.data
    for (const key of String(configPath).split('.')) {
      if (node === null || typeof node !== 'object' || !(key in node)) return fallback
      node = node[key]
    }
    return node === undefined ? fallback : node
  }

  /** 配置是否处于正常状态（config.yaml 没有解析失败） */
  get healthy() {
    return this.parseError === null
  }

  /** 订阅配置变更，返回取消订阅函数 */
  onChange(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** 停止热重载监听（冒烟测试等短生命周期进程需要调用，否则进程不会退出） */
  async close() {
    const watcher = this.watcher
    this.watcher = null
    this.listeners.clear()
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    await watcher?.close?.()
  }
}

export const config = new Config()
export default config
