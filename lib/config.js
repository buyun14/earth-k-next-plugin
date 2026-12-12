/**
 * 配置底座
 *
 * - default_config.yaml 描述全部可配置项与默认值（入库）
 * - config.yaml 只写需要覆盖的项（不入库，首次加载自动生成）
 * - 环境变量 EKN_<路径> 优先级最高，用于放内网地址、密钥等不想落盘的项
 * - config.yaml 变更后防抖热重载，并通过 onChange 通知订阅者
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

function coerce(raw, sample) {
  if (typeof sample === 'number') {
    const num = Number(raw)
    return Number.isFinite(num) ? num : sample
  }
  if (typeof sample === 'boolean') return /^(1|true|yes|on)$/i.test(raw)
  return raw
}

function readYaml(file) {
  if (!fs.existsSync(file)) return {}
  const text = fs.readFileSync(file, 'utf8')
  const data = YAML.parse(text)
  return isPlainObject(data) ? data : {}
}

function ensureUserFile() {
  if (fs.existsSync(paths.userFile)) return
  fs.mkdirSync(paths.dir, { recursive: true })
  fs.writeFileSync(paths.userFile, USER_HEADER, 'utf8')
  log.info(`已生成用户配置 ${path.relative(paths.root, paths.userFile)}`)
}

class Config {
  data = {}
  issues = { unknown: [], typeErrors: [], env: [] }
  listeners = new Set()
  watcher = null

  constructor() {
    this.reload(true)
    this.watch()
  }

  reload(silent = false) {
    ensureUserFile()
    const defaults = readYaml(paths.defaultFile)
    const user = readYaml(paths.userFile)
    const issues = { unknown: [], typeErrors: [], env: [] }
    const merged = merge(defaults, user, '', issues)

    for (const [configPath, sample] of leaves(defaults)) {
      const envKey = envKeyOf(configPath)
      if (!(envKey in process.env)) continue
      const value = coerce(process.env[envKey], sample)
      setPath(merged, configPath, value)
      issues.env.push(`${envKey} -> ${configPath}`)
    }

    this.data = merged
    this.issues = issues

    if (!silent) log.info('配置已重新加载')
    for (const item of issues.unknown) log.warn(`config.yaml 含未知配置项 ${item}，已忽略（拼写错误？）`)
    for (const item of issues.typeErrors) log.warn(`config.yaml ${item}`)
    for (const item of issues.env) log.debug(`环境变量覆盖 ${item}`)

    for (const listener of this.listeners) {
      try {
        listener(this.data)
      } catch (err) {
        log.error('配置变更回调出错', err)
      }
    }
  }

  watch() {
    if (this.watcher) return
    try {
      let timer
      this.watcher = chokidar.watch(paths.userFile)
      this.watcher.on('change', () => {
        clearTimeout(timer)
        timer = setTimeout(() => this.reload(), 2000)
      })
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
    await watcher?.close?.()
  }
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

export const config = new Config()
export default config
