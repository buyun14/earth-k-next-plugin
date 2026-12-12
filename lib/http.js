/**
 * HTTP 底座：统一超时、重试、体积上限与错误分类
 *
 * 所有响应都会完整读入内存（表情渲染的图片本身就要进内存），
 * 因此超时覆盖「连接 + 读取」全过程，不会出现「头回来了但 body 卡住」。
 */
import fetch, { Blob, FormData } from 'node-fetch'

export { Blob, FormData }

export class HttpError extends Error {
  /**
   * @param message 面向日志的说明
   * @param kind timeout | network | http | too-large
   */
  constructor(message, { kind = 'http', status, url, detail } = {}) {
    super(message)
    this.name = 'HttpError'
    this.kind = kind
    this.status = status
    this.url = url
    this.detail = detail
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function normalizeError(err, url, timeout) {
  if (err instanceof HttpError) return err
  if (err?.name === 'AbortError') {
    return new HttpError(`请求超时（${timeout}ms）`, { kind: 'timeout', url })
  }
  return new HttpError(`请求失败：${err?.message || err}`, { kind: 'network', url })
}

/**
 * 发起请求并读入响应体
 * @param {string} url
 * @param {object} [opts]
 * @param {string} [opts.method=GET]
 * @param {number} [opts.timeout=15000] 毫秒
 * @param {number} [opts.retry=0] 仅对网络错误/超时重试，调用方需保证幂等
 * @param {number} [opts.maxBytes=33554432] 响应体积上限
 * @returns {Promise<{ok:boolean,status:number,headers:Headers,buffer:Buffer,text:()=>string,json:()=>any}>}
 */
export async function request(url, opts = {}) {
  const { method = 'GET', timeout = 15000, retry = 0, maxBytes = 32 * 1024 * 1024, headers, body } = opts

  let lastError
  for (let attempt = 0; attempt <= retry; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    try {
      const res = await fetch(url, { method, headers, body, signal: controller.signal })
      const declared = Number(res.headers.get('content-length') || 0)
      if (declared && declared > maxBytes) {
        throw new HttpError(`响应体积超出上限（${declared} > ${maxBytes}）`, {
          kind: 'too-large',
          status: res.status,
          url,
        })
      }
      const buffer = Buffer.from(await res.arrayBuffer())
      if (buffer.length > maxBytes) {
        throw new HttpError(`响应体积超出上限（${buffer.length} > ${maxBytes}）`, {
          kind: 'too-large',
          status: res.status,
          url,
        })
      }
      return {
        ok: res.ok,
        status: res.status,
        headers: res.headers,
        buffer,
        text: () => buffer.toString('utf8'),
        json: () => JSON.parse(buffer.toString('utf8')),
      }
    } catch (err) {
      lastError = normalizeError(err, url, timeout)
      const retryable = lastError.kind === 'network' || lastError.kind === 'timeout'
      if (attempt < retry && retryable) await sleep(300 * (attempt + 1))
      else throw lastError
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastError
}

/**
 * 依次尝试候选地址，返回第一张有效图片
 * @param {Array<string|undefined|null>} candidates
 * @returns {Promise<{buffer:Buffer,contentType:string}|null>}
 */
export async function fetchFirstImage(candidates, { timeout = 8000, maxBytes = 10 * 1024 * 1024 } = {}) {
  for (const url of candidates) {
    if (!url) continue
    try {
      const res = await request(url, { timeout, maxBytes })
      if (!res.ok) continue
      const contentType = res.headers.get('content-type') || ''
      if (!contentType.startsWith('image/')) continue
      if (!res.buffer.length) continue
      return { buffer: res.buffer, contentType }
    } catch {
      /* 换下一个候选 */
    }
  }
  return null
}
