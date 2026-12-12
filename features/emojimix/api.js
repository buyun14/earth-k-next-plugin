/**
 * 表情合成：两个表情 -> 一张合成图
 *
 * 旧版用 /^\p{Emoji_Presentation}{2}$/gum 匹配：
 *   - 带 g 标志，云崽用 reg.test() 匹配时会带 lastIndex，同一条规则隔一次就失效
 *   - 按码点计数，遇到变体选择符 / ZWJ 序列 / 国旗就匹配不上
 * 这里改用 Intl.Segmenter 按字素切分，再判断是不是恰好两个表情。
 */
import { request, fetchFirstImage } from '../../lib/http.js'
import { FriendlyError } from '../../lib/errors.js'

const segmenter =
  typeof Intl?.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null

const EMOJI_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}{2}/u
/** 含字母或数字的字素不是表情（避免把「12」「ab」当成表情） */
const TEXT_RE = /[\p{L}\p{N}]/u
const MAX_LENGTH = 32

function safeJson(res) {
  try {
    return res.json()
  } catch {
    return null
  }
}

export function splitGraphemes(text) {
  const raw = String(text ?? '')
  if (segmenter) return [...segmenter.segment(raw)].map(item => item.segment)
  return [...raw]
}

export function isEmoji(grapheme) {
  if (!grapheme) return false
  if (TEXT_RE.test(grapheme)) return false
  return EMOJI_RE.test(grapheme)
}

/**
 * 恰好两个表情时返回它们，否则返回 null
 * @returns {[string, string]|null}
 */
export function matchTwoEmojis(text) {
  const raw = String(text ?? '').trim()
  if (!raw || raw.length > MAX_LENGTH) return null

  const graphemes = splitGraphemes(raw)
  if (graphemes.length !== 2) return null
  if (!graphemes.every(isEmoji)) return null
  return [graphemes[0], graphemes[1]]
}

/**
 * @param {[string, string]} pair
 * @param {{api?:string,timeout?:number,maxBytes?:number}} [cfg]
 * @returns {Promise<{unsupported:true,reason:string}|{buffer:Buffer,contentType:string}>}
 */
export async function fetchEmojiMix([first, second], cfg = {}) {
  const base = String(cfg.api ?? '').trim()
  if (!base) throw new FriendlyError('未配置表情合成接口')

  const url = `${base}${base.includes('?') ? '&' : '?'}emoji1=${encodeURIComponent(first)}&emoji2=${encodeURIComponent(second)}`
  const timeout = Number(cfg.timeout || 12000)

  const res = await request(url, { timeout, maxBytes: 1024 * 1024 })
  if (!res.ok) throw new FriendlyError(`表情合成服务异常（HTTP ${res.status}）`)

  const payload = safeJson(res)
  const text = typeof payload?.text === 'string' ? payload.text : ''
  if (/不支持|请输入正确的\s*emoji/i.test(text)) return { unsupported: true, reason: text }

  const imageUrl = payload?.data?.url
  if (!imageUrl) throw new FriendlyError('表情合成服务返回异常', { detail: text })

  const image = await fetchFirstImage([imageUrl], {
    timeout,
    maxBytes: Number(cfg.maxBytes || 10 * 1024 * 1024),
  })
  if (!image) throw new FriendlyError('合成结果获取失败')
  return { buffer: image.buffer, contentType: image.contentType }
}
