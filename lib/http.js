/**
 * HTTP 底座：统一超时、重试、体积上限与错误分类
 *
 * 响应体按流读取，边读边累计字节数，一旦超过 maxBytes 立即中止请求，
 * 不会像「先 arrayBuffer() 再判断」那样把整个响应拉进内存。
 * 超时覆盖「连接 + 读取」全过程，不会出现「头回来了但 body 卡住」。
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
 * 丢弃未读完的响应体并中止请求，避免连接与内存泄漏。
 * cancel() 返回的 Promise 必须挂 catch：中止后它会以 AbortError 拒绝，
 * 没人处理就会变成 unhandledRejection。
 */
function discard(controller, body) {
  try {
    const pending = body?.cancel?.()
    if (pending && typeof pending.catch === 'function') pending.catch(() => {})
  } catch {
    /* 已被锁定或已结束 */
  }
  try {
    controller?.abort()
  } catch {
    /* 忽略 */
  }
}

/**
 * 流式读入响应体，超过 maxBytes 立即中止
 * @param {Response} res
 * @param {{maxBytes:number, url:string, controller:AbortController}} opts
 * @returns {Promise<Buffer>}
 */
async function readBody(res, { maxBytes, url, controller }) {
  const body = res.body
  if (!body) return Buffer.alloc(0)

  const tooLarge = total =>
    new HttpError(`响应体积超出上限（${total} > ${maxBytes}）`, {
      kind: 'too-large',
      status: res.status,
      url,
    })

  const chunks = []
  let total = 0

  // undici / 浏览器 ReadableStream
  if (typeof body.getReader === 'function') {
    const reader = body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = Buffer.from(value)
        total += chunk.length
        if (total > maxBytes) {
          // 先取消读取再中止请求：顺序反了会让 cancel() 以 AbortError 拒绝
          await reader.cancel().catch(() => {})
          try {
            controller?.abort()
          } catch {
            /* 忽略 */
          }
          throw tooLarge(total)
        }
        chunks.push(chunk)
      }
    } finally {
      try {
        reader.releaseLock?.()
      } catch {
        /* 已释放 */
      }
    }
    return Buffer.concat(chunks, total)
  }

  // Node Readable
  if (typeof body[Symbol.asyncIterator] === 'function') {
    for await (const value of body) {
      const chunk = Buffer.from(value)
      total += chunk.length
      if (total > maxBytes) {
        try {
          body.destroy?.()
        } catch {
          /* 忽略 */
        }
        try {
          controller?.abort()
        } catch {
          /* 忽略 */
        }
        throw tooLarge(total)
      }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, total)
  }

  // 兜底：没有可用的流接口
  const buffer = Buffer.from(await res.arrayBuffer())
  if (buffer.length > maxBytes) throw tooLarge(buffer.length)
  return buffer
}

/**
 * 发起请求并读入响应体
 * @param {string} url
 * @param {object} [opts]
 * @param {string} [opts.method=GET]
 * @param {number} [opts.timeout=15000] 毫秒
 * @param {number} [opts.retry=0] 仅对网络错误/超时重试，调用方需保证幂等
 * @param {number} [opts.maxBytes=33554432] 响应体积上限
 * @returns {Promise<{ok:boolean,status:number,url:string,headers:Headers,buffer:Buffer,text:()=>string,json:()=>any}>}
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
        discard(controller, res.body)
        throw new HttpError(`响应体积超出上限（${declared} > ${maxBytes}）`, {
          kind: 'too-large',
          status: res.status,
          url,
        })
      }
      const buffer = await readBody(res, { maxBytes, url, controller })
      return {
        ok: res.ok,
        status: res.status,
        url,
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
 * @returns {Promise<{buffer:Buffer,contentType:string,url:string}|null>}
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
      return { buffer: res.buffer, contentType, url }
    } catch {
      /* 换下一个候选 */
    }
  }
  return null
}
