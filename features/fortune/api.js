/**
 * 今日运势：依次尝试配置的接口，第一个返回完整字段的胜出
 *
 * 旧版把「主接口 + 兜底接口」写死在 catch 里，兜底接口自身失败时异常会直接冒到
 * 云崽的事件循环（日志里能看到 LittleTool.js:214 的报错）。这里统一走 HTTP 底座，
 * 带超时与字段校验，任何一个接口不达标都只是换下一个。
 */
import { request } from '../../lib/http.js'
import { FriendlyError } from '../../lib/errors.js'

const FIELDS = ['fortuneSummary', 'luckyStar', 'signText', 'unSignText']

function safeJson(res) {
  try {
    return res.json()
  } catch {
    return null
  }
}

/**
 * 主接口把字段放在顶层，兜底接口放在 data 下，两种都认
 * @returns {{fortuneSummary:string,luckyStar:string,signText:string,unSignText:string}|null}
 */
export function normalizeFortune(payload) {
  const body = payload?.data ?? payload
  if (!body || typeof body !== 'object') return null

  const result = {}
  for (const field of FIELDS) {
    const value = body[field]
    if (typeof value !== 'string' || !value.trim()) return null
    result[field] = value.trim()
  }
  return result
}

/**
 * @param {string|number} uin
 * @param {{endpoints?:Array<{name?:string,url:string}>,timeout?:number}} [cfg]
 * @returns {Promise<{fortuneSummary:string,luckyStar:string,signText:string,unSignText:string,source:string}>}
 */
export async function fetchFortune(uin, cfg = {}) {
  const endpoints = Array.isArray(cfg.endpoints) ? cfg.endpoints : []
  if (!endpoints.length) throw new FriendlyError('未配置运势接口')

  let lastError
  for (const endpoint of endpoints) {
    const template = String(endpoint?.url ?? '')
    if (!template) continue
    const url = template.replaceAll('{uin}', encodeURIComponent(String(uin)))
    try {
      const res = await request(url, {
        timeout: Number(cfg.timeout || 12000),
        maxBytes: 1024 * 1024,
      })
      if (!res.ok) {
        lastError = new FriendlyError(`运势接口返回 HTTP ${res.status}`)
        continue
      }
      const data = normalizeFortune(safeJson(res))
      if (!data) {
        lastError = new FriendlyError('运势接口返回格式异常')
        continue
      }
      return { ...data, source: endpoint.name || url }
    } catch (err) {
      lastError = err
    }
  }

  throw lastError ?? new FriendlyError('运势接口不可用')
}

/** 拼成给用户看的文案 */
export function formatFortune({ fortuneSummary, luckyStar, signText, unSignText }) {
  return [`运势：${fortuneSummary}`, `星级：${luckyStar}`, `点评：${signText}`, `解读：${unSignText}`].join('\n')
}
