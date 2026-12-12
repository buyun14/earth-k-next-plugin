/**
 * 发送辅助：语音与图片段（多个功能共用）
 *
 * 与点歌功能保持同样的兜底思路：
 *   - 只用适配器通用的 segment.record / segment.image，不依赖 oicq 的 uploadRecord、
 *     也不发 sendOidb 分享卡片（在 OneBot / Milky 等适配器下并不存在）
 *   - 云崽的 e.reply 会把适配器异常包成 { error: [...] } 返回而不是抛出，
 *     所以要靠返回值判断是否真的发出去
 */

export function toRecord(file) {
  const segment = globalThis.segment
  return typeof segment?.record === 'function' ? segment.record(file) : { type: 'record', data: { file } }
}

export function toImage(buffer) {
  const segment = globalThis.segment
  return typeof segment?.image === 'function' ? segment.image(buffer) : { type: 'image', file: buffer }
}

/** 云崽把适配器发送异常转成 { error: [...] } 返回；消息为空时返回 false */
export function isSendError(result) {
  if (result === false) return true
  return Boolean(result && typeof result === 'object' && result.error)
}
