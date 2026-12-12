/**
 * 渲染参数构建
 *
 * 后端在 /memes/{key}/info 里给出 args_type.args_model（JSON Schema），
 * 这里按 schema 自动推导参数，取代旧版写死的 switch：
 *   - enum：接受枚举值本身，或中文别名（左/右/上/下/两边/循环/套娃…）
 *   - boolean：接受 圆/翻转/开启/是 等口语词
 *   - integer/number：接受数字，否则用 schema 默认值
 *   - string：直接使用用户输入，否则用默认值
 * 个别表情保留旧版的特殊处理（OVERRIDES），其余新增表情无需改代码。
 */

const ENUM_ALIASES = {
  left: ['左', '左边', '左面', '左侧'],
  right: ['右', '右边', '右面', '右侧'],
  top: ['上', '上面', '上方'],
  bottom: ['下', '下面', '下方'],
  both: ['两边', '双', '双向', '两侧'],
  loop: ['循环'],
  circle: ['套娃'],
  normal: ['正常', '默认'],
}

const TRUE_TOKENS = ['圆', '圆形', '翻转', '镜像', '开启', '是', 'true', '1', 'yes', 'on']
const FALSE_TOKENS = ['方', '方形', '不圆', '关闭', '否', 'false', '0', 'no', 'off']

const randomInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min
const trimAt = name => String(name ?? '').replace(/^@+|@+$/g, '')

/** 旧版特殊行为：schema 无法表达的部分 */
const OVERRIDES = {
  // 爬：未指定数量时随机 1~92
  crawl: ({ token }) => {
    const number = Number.parseInt(token, 10)
    return { number: Number.isFinite(number) && number > 0 ? number : randomInt(1, 92) }
  },
  // 我朋友说：未指定名字时用目标昵称
  my_friend: ({ token, userInfos }) => ({ name: token || trimAt(userInfos[0]?.name) }),
}

function resolveValue(schema, token) {
  const text = String(token ?? '').trim()
  const lower = text.toLowerCase()

  if (Array.isArray(schema?.enum) && schema.enum.length) {
    if (text) {
      const direct = schema.enum.find(value => String(value).toLowerCase() === lower)
      if (direct !== undefined) return direct
      for (const value of schema.enum) {
        if ((ENUM_ALIASES[String(value)] ?? []).includes(text)) return value
      }
    }
    return schema.default ?? schema.enum[0]
  }

  if (schema?.type === 'boolean') {
    if (TRUE_TOKENS.includes(lower)) return true
    if (FALSE_TOKENS.includes(lower)) return false
    return schema.default ?? false
  }

  if (schema?.type === 'integer' || schema?.type === 'number') {
    const number = Number(text)
    return text !== '' && Number.isFinite(number) ? number : (schema.default ?? 0)
  }

  return text || (schema?.default ?? '')
}

/**
 * @param {object} meme 后端 info 结构
 * @param {object} input
 * @param {string} [input.token] 关键词后的第一个词
 * @param {Array<{name:string,gender?:string}>} [input.userInfos]
 * @returns {object} 可直接 JSON.stringify 传给后端 args
 */
export function buildArgs(meme, { token = '', userInfos = [] } = {}) {
  const properties = meme?.params_type?.args_type?.args_model?.properties ?? {}
  const override = OVERRIDES[meme?.key]?.({ token, userInfos }) ?? {}

  const args = {}
  for (const [name, schema] of Object.entries(properties)) {
    if (name === 'user_infos') continue
    args[name] = name in override ? override[name] : resolveValue(schema, token)
  }
  for (const [name, value] of Object.entries(override)) {
    if (!(name in args)) args[name] = value
  }

  args.user_infos = userInfos.map(user => ({
    name: trimAt(user.name),
    gender: user.gender || 'unknown',
  }))
  return args
}
