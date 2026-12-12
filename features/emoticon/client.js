/**
 * meme-generator 客户端
 *
 * 协议（后端为 meme-generator 的 FastAPI 服务）：
 *   GET  /memes/keys              全部表情 key
 *   GET  /memes/{key}/info        单个表情的关键词、参数类型与 args schema
 *   POST /memes/{key}/            multipart 渲染：images / texts / args
 *   POST /memes/render_list       渲染表情列表图（JSON body）
 *   GET  /meme/version            后端版本
 */
import { request, fetchFirstImage, Blob, FormData, HttpError } from '../../lib/http.js'

const normalizeBaseUrl = baseUrl => `${String(baseUrl || '').trim().replace(/\/+$/, '')}/`

function extOf(contentType = '') {
  const subtype = contentType.split('/')[1]
  return subtype ? subtype.replace(/[^a-z0-9]/gi, '') : 'jpg'
}

/** 从后端错误响应里提炼可读信息 */
function detailOf(res) {
  const text = res.text().trim()
  if (!text) return ''
  try {
    const data = JSON.parse(text)
    const detail = data?.detail
    if (typeof detail === 'string') return detail
    if (Array.isArray(detail)) return detail.map(i => i?.msg || JSON.stringify(i)).join('; ')
    return text.slice(0, 200)
  } catch {
    return text.slice(0, 200)
  }
}

export class MemeClient {
  constructor({ baseUrl, timeout = 15000, retry = 1, keyMap = {} } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl)
    this.timeout = timeout
    this.retry = retry
    this.keyMap = keyMap || {}
  }

  get origin() {
    try {
      return new URL(this.baseUrl).origin
    } catch {
      return this.baseUrl
    }
  }

  /** 本地 key -> 后端 key */
  resolveKey(key) {
    return this.keyMap[key] || key
  }

  async keys() {
    const res = await request(`${this.baseUrl}keys`, { timeout: this.timeout, retry: this.retry })
    if (!res.ok) throw new HttpError(`获取表情列表失败（HTTP ${res.status}）`, { status: res.status, url: res.url })
    const data = res.json()
    return Array.isArray(data) ? data : []
  }

  async info(key) {
    const res = await request(`${this.baseUrl}${encodeURIComponent(this.resolveKey(key))}/info`, {
      timeout: this.timeout,
      retry: this.retry,
    })
    if (!res.ok) {
      throw new HttpError(`获取表情信息失败（HTTP ${res.status}）`, { status: res.status, detail: detailOf(res) })
    }
    return res.json()
  }

  /**
   * 渲染表情
   * @param {string} key
   * @param {object} payload
   * @param {Array<{buffer:Buffer,contentType:string}>} [payload.images]
   * @param {string[]} [payload.texts]
   * @param {object|string} [payload.args]
   * @param {number} [payload.maxBytes]
   * @returns {Promise<Buffer>} 图片数据
   */
  async render(key, { images = [], texts = [], args, maxBytes = 20 * 1024 * 1024 } = {}) {
    const form = new FormData()
    images.forEach((image, index) => {
      form.append(
        'images',
        new Blob([image.buffer], { type: image.contentType }),
        `image${index}.${extOf(image.contentType)}`,
      )
    })
    for (const text of texts) form.append('texts', String(text))
    if (args !== undefined && args !== null) {
      form.set('args', typeof args === 'string' ? args : JSON.stringify(args))
    }

    const url = `${this.baseUrl}${encodeURIComponent(this.resolveKey(key))}/`
    const res = await request(url, { method: 'POST', body: form, timeout: this.timeout * 2, maxBytes })
    if (!res.ok) {
      throw new HttpError(`渲染失败（HTTP ${res.status}）`, { status: res.status, url, detail: detailOf(res) })
    }
    return res.buffer
  }

  /**
   * 渲染表情列表图
   * @param {string[]} [keys] 只渲染这些表情；不传则交给后端默认
   */
  async renderList(keys, { maxBytes = 20 * 1024 * 1024 } = {}) {
    const body = Array.isArray(keys) && keys.length ? { meme_list: keys.map(key => ({ meme_key: this.resolveKey(key) })) } : {}
    const res = await request(`${this.baseUrl}render_list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeout: this.timeout * 2,
      maxBytes,
    })
    if (!res.ok) {
      throw new HttpError(`渲染列表失败（HTTP ${res.status}）`, { status: res.status, detail: detailOf(res) })
    }
    return res.buffer
  }

  async version() {
    const res = await request(`${this.origin}/meme/version`, { timeout: this.timeout, retry: this.retry })
    if (!res.ok) throw new HttpError(`获取版本失败（HTTP ${res.status}）`, { status: res.status })
    return res.json()
  }
}

export { fetchFirstImage }
