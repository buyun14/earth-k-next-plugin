import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import { config, envKeyOf, paths } from './lib/config.js'
import { FEATURES } from './lib/registry.js'

const featureFields = Object.entries(FEATURES).map(([name, { title }]) => ({
  field: `features.${name}.enable`,
  label: title,
  component: 'Switch',
  helpMessage: '启动时关闭的功能，开启后需要重启云崽',
}))
const optionFields = [
  { field: 'piano.defaultBpm', label: '默认弹琴 BPM', component: 'InputNumber' },
  { field: 'marry.listImage', label: '群对象列表出图', component: 'Switch' },
]
const fields = new Map([...featureFields, ...optionFields].map(item => [item.field, item]))

function positiveConfig(field, fallback) {
  const value = config.get(`piano.${field}`)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function bpmProps() {
  return { min: Math.ceil(positiveConfig('minBpm', 30)), max: Math.floor(positiveConfig('maxBpm', 300)), precision: 0 }
}

function readField({ field, component }) {
  return component === 'Switch' ? config.get(field) !== false : positiveConfig('defaultBpm', 100)
}

function envOverrides(field) {
  return config.issues.env.includes(`${envKeyOf(field)} -> ${field}`)
}

function schemaFor(item) {
  const overridden = envOverrides(item.field)
  return {
    ...item,
    ...(overridden && { bottomHelpMessage: `当前由 ${envKeyOf(item.field)} 环境变量控制` }),
    componentProps: {
      ...(item.component === 'InputNumber' && bpmProps()),
      ...(overridden && { disabled: true }),
    },
  }
}

function getConfigData() {
  const data = {}
  for (const [field, item] of fields) {
    const keys = field.split('.')
    const last = keys.pop()
    const target = keys.reduce((node, key) => (node[key] ??= {}), data)
    target[last] = readField(item)
  }
  return data
}

function readUserFile() {
  if (!fs.lstatSync(paths.userFile, { throwIfNoEntry: false })) {
    return { file: paths.userFile, text: '', mode: 0o600 }
  }
  const file = fs.realpathSync(paths.userFile)
  return { file, text: fs.readFileSync(file, 'utf8'), mode: fs.statSync(file).mode & 0o777 }
}

function writeUserFile(file, yaml, mode) {
  const dir = fs.mkdtempSync(path.join(path.dirname(file), '.guoba-'))
  try {
    const staged = path.join(dir, 'config.yaml')
    fs.writeFileSync(staged, yaml, { mode })
    fs.chmodSync(staged, mode)
    fs.renameSync(staged, file)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function setConfigData(data, { Result }) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return Result.error('无效的配置数据')

  const changes = []
  for (const [field, value] of Object.entries(data)) {
    const item = fields.get(field)
    if (!item) return Result.error('提交包含未开放的配置项')

    if (envOverrides(field)) {
      if (value !== readField(item)) return Result.error(`${item.label}由环境变量控制`)
      continue
    }

    if (item.component === 'Switch') {
      if (typeof value !== 'boolean') return Result.error(`${item.label}必须是布尔值`)
    } else {
      const { min, max } = bpmProps()
      if (!Number.isInteger(value) || value < min || value > max) {
        return Result.error(`默认弹琴 BPM 必须是 ${min} 到 ${max} 之间的整数`)
      }
    }
    changes.push({ item, value })
  }
  if (!changes.length) return Result.ok({}, '配置未改动')

  try {
    const { file, text, mode } = readUserFile()
    const document = YAML.parseDocument(text)
    if (document.errors.length) return Result.error('请先修复 config/config.yaml 中的 YAML 错误')
    if (YAML.isScalar(document.contents) && document.contents.value === null) {
      const { commentBefore, comment } = document.contents
      document.contents = document.createNode({})
      Object.assign(document.contents, { commentBefore, comment })
    }
    if (document.contents && !YAML.isMap(document.contents)) return Result.error('config/config.yaml 的顶层必须是映射')

    let changed = false
    for (const { item, value } of changes) {
      const keys = item.field.split('.')
      const previous = document.hasIn(keys) ? document.getIn(keys) : readField(item)
      if (previous === value) continue
      document.setIn(keys, value)
      changed = true
    }
    if (!changed) return Result.ok({}, '配置未改动')
    writeUserFile(file, document.toString(), mode)
    return Result.ok({}, '保存成功，配置将自动重载')
  } catch {
    return Result.error('保存失败，请检查 config/config.yaml 的结构和文件权限')
  }
}

export function supportGuoba() {
  return {
    pluginInfo: {
      name: 'earth-k-next-plugin',
      title: '土块 Next',
      description: '表情包、点歌和群聊小工具',
      link: 'https://github.com/buyun14/earth-k-next-plugin',
      isV3: true,
      isV2: false,
      icon: 'mdi:cube-outline',
    },
    configInfo: {
      schemas: [
        { label: '功能开关', component: 'SOFT_GROUP_BEGIN' },
        ...featureFields.map(schemaFor),
        { label: '功能选项', component: 'SOFT_GROUP_BEGIN' },
        ...optionFields.map(schemaFor),
      ],
      getConfigData,
      setConfigData,
    },
  }
}
