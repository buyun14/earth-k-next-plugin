/**
 * 音乐功能的业务错误：消息面向用户，可直接 reply
 */
export class MusicError extends Error {
  constructor(message) {
    super(message)
    this.name = 'MusicError'
    /** 是否已经是对用户友好的文案 */
    this.friendly = true
  }
}

/** 把底层异常翻译成给用户看的一句话 */
export function toUserMessage(err, fallback = '操作失败，请稍后再试') {
  if (err instanceof MusicError) return err.message
  if (err?.kind === 'timeout') return '音乐服务响应超时，请稍后再试'
  if (err?.kind === 'network') return '音乐服务连接失败，请稍后再试'
  if (err?.status) return `音乐服务异常（HTTP ${err.status}）`
  return fallback
}
