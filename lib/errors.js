/**
 * 功能模块共用的业务错误：消息面向用户，可直接 reply
 *
 * 各功能自己的错误类（如点歌的 MusicError）不受影响，这里只给新功能提供统一实现。
 */
export class FriendlyError extends Error {
  /**
   * @param {string} message 面向用户的文案
   * @param {{detail?: string}} [options] detail 只写日志，不回给用户
   */
  constructor(message, { detail } = {}) {
    super(message)
    this.name = 'FriendlyError'
    /** 是否已经是对用户友好的文案 */
    this.friendly = true
    this.detail = detail
  }
}

/** 把底层异常翻译成给用户看的一句话 */
export function toUserMessage(err, fallback = '操作失败，请稍后再试') {
  if (err instanceof FriendlyError) return err.message
  if (err?.kind === 'timeout') return '服务响应超时，请稍后再试'
  if (err?.kind === 'network') return '服务连接失败，请稍后再试'
  if (err?.kind === 'too-large') return '结果体积过大，已放弃发送'
  if (err?.status) return `服务异常（HTTP ${err.status}）`
  return fallback
}
