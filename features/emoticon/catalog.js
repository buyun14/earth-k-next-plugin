/**
 * 表情目录：后端拉取 → Redis 缓存 → 内存关键词索引
 *
 * 旧版把 955 个表情的关键词写死在 resources/bq.json（512K，且已与后端 860 个不一致），
 * 这里改为运行时从 /memes/keys + /memes/{key}/info 拉取，永远与后端保持一致。
 *
 * 缓存键带后端指纹（baseUrl + keyMap）：热切换后端后不会拿到旧后端的关键词，
 * 再用新后端去渲染，避免「旧关键词 + 新渲染端」的错配。
 */
import { createHash } from 'node:crypto'
import { store } from '../../lib/store.js'
import { logger } from '../../lib/logger.js'

const log = logger.child('emoticon:catalog')

/** 目录内容只取决于后端地址与 key 映射 */
function fingerprintOf(client) {
  const raw = JSON.stringify([client?.baseUrl ?? '', client?.keyMap ?? {}])
  return createHash('sha1').update(raw).digest('hex').slice(0, 12)
}

/** 固定并发地处理数组 */
async function mapPool(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const size = Math.max(1, Math.min(limit, items.length))
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (cursor < items.length) {
        const index = cursor++
        results[index] = await worker(items[index], index)
      }
    }),
  )
  return results
}

export class Catalog {
  constructor({ client, ttl = 21600, concurrency = 12, toleratePartial = true } = {}) {
    this.client = client
    this.ttl = ttl
    this.concurrency = concurrency
    this.toleratePartial = toleratePartial

    /** 按后端指纹隔离的缓存键 */
    this.cacheKey = store.key('emoticon', 'catalog', fingerprintOf(client))

    this.memes = new Map()
    /** 首字符 -> 该字符开头的关键词（按长度降序，保证最长匹配） */
    this.index = new Map()
    this.keywordCount = 0
    this.updatedAt = 0
    this.source = 'empty'
    this.loading = null
    /** 当前在途的加载是否为强制刷新 */
    this.loadingForced = false
    /** 最近一次 ensure() 的结果：{ ok, source, error, at } */
    this.last = { ok: false, source: 'empty', error: null, at: 0 }
  }

  get size() {
    return this.memes.size
  }

  get fresh() {
    return this.size > 0 && Date.now() - this.updatedAt < this.ttl * 1000
  }

  /** 有目录但已过 TTL（可以继续用，同时应在后台刷新） */
  get stale() {
    return this.size > 0 && !this.fresh
  }

  /** 确保目录可用：内存新鲜 → 直接返回；否则走 Redis 缓存或后端 */
  async ensure({ force = false } = {}) {
    if (!force && this.fresh) return this

    if (force) {
      // 强制刷新必须真正拉一次后端：不能复用正在进行的普通加载，
      // 那次加载可能从 Redis 命中就返回，导致「已刷新」但后端一次请求都没发。
      const inflight = this.loading
      if (inflight && !this.loadingForced) {
        try {
          await inflight
        } catch {
          /* 普通加载失败不影响接下来的强制拉取 */
        }
      }
      if (this.loading && this.loadingForced) return await this.loading
      return await this.#start(true)
    }

    if (!this.loading) return await this.#start(false)
    return await this.loading
  }

  #start(force) {
    const promise = this.#load(force)
    this.loading = promise
    this.loadingForced = force
    promise
      .finally(() => {
        // 用引用比对清理，避免并发时把后来者的 loading 置空
        if (this.loading === promise) {
          this.loading = null
          this.loadingForced = false
        }
      })
      .catch(() => {
        /* #load 自身已吞掉异常，这里只是防止 finally 链产生未处理拒绝 */
      })
    return promise
  }

  async #load(force) {
    if (!force) {
      const cached = await store.getJSON(this.cacheKey)
      if (Array.isArray(cached?.memes) && cached.memes.length) {
        this.#apply(cached.memes, cached.updatedAt, 'redis')
        if (this.fresh) {
          this.last = { ok: true, source: 'redis', error: null, at: Date.now() }
          return this
        }
        log.debug('目录缓存已过期，尝试从后端刷新')
      }
    }

    try {
      const keys = await this.client.keys()
      const results = await mapPool(keys, this.concurrency, async key => {
        try {
          return await this.client.info(key)
        } catch (err) {
          return { __error: err }
        }
      })
      const failed = results.filter(item => item?.__error)
      const memes = results.filter(item => item?.key && !item.__error)

      if (failed.length && (!this.toleratePartial || !memes.length)) throw failed[0].__error
      if (failed.length) log.warn(`目录拉取有 ${failed.length}/${keys.length} 个表情失败，已跳过`)

      this.#apply(memes, Date.now(), 'remote')
      // 缓存存两份 TTL：过期后仍可作为后端不可用时的兜底
      await store.setJSON(this.cacheKey, { updatedAt: this.updatedAt, memes }, this.ttl * 2)
      this.last = { ok: true, source: 'remote', error: null, at: Date.now() }
      log.info(`已从后端拉取表情目录：${this.size} 个表情 / ${this.keywordCount} 个关键词`)
    } catch (err) {
      this.last = { ok: false, source: this.source, error: err, at: Date.now() }
      if (this.size) {
        log.warn('拉取表情目录失败，继续使用旧缓存', err)
        return this
      }
      log.error('拉取表情目录失败，表情功能暂不可用', err)
    }
    return this
  }

  #apply(list, updatedAt, source) {
    const memes = new Map()
    for (const meme of list) if (meme?.key) memes.set(meme.key, meme)
    this.memes = memes
    this.updatedAt = Number(updatedAt) || Date.now()
    this.source = source
    this.#buildIndex()
  }

  #buildIndex() {
    const index = new Map()
    let count = 0
    for (const meme of this.memes.values()) {
      for (const keyword of meme.keywords ?? []) {
        if (!keyword) continue
        const first = String.fromCodePoint(keyword.codePointAt(0))
        if (!index.has(first)) index.set(first, [])
        index.get(first).push({ keyword, meme })
        count++
      }
    }
    for (const bucket of index.values()) bucket.sort((a, b) => b.keyword.length - a.keyword.length)
    this.index = index
    this.keywordCount = count
  }

  /**
   * 匹配消息开头的关键词（最长优先）
   * @returns {{meme: object, keyword: string}|null}
   */
  match(message) {
    if (!message || !this.index.size) return null
    const bucket = this.index.get(String.fromCodePoint(message.codePointAt(0)))
    if (!bucket) return null
    for (const item of bucket) if (message.startsWith(item.keyword)) return item
    return null
  }

  /** 模糊搜索：关键词、标签、key 任一命中 */
  search(term, limit = 20) {
    const needle = String(term ?? '').trim().toLowerCase()
    if (!needle) return []
    const found = []
    for (const meme of this.memes.values()) {
      const hit =
        meme.key.toLowerCase().includes(needle) ||
        (meme.keywords ?? []).some(item => item.toLowerCase().includes(needle)) ||
        (meme.tags ?? []).some(item => String(item).toLowerCase().includes(needle))
      if (!hit) continue
      found.push(meme)
      if (found.length >= limit) break
    }
    return found
  }

  /** 返回全部命中的 key，用于渲染列表图 */
  filterKeys(term) {
    return this.search(term, Number.MAX_SAFE_INTEGER).map(meme => meme.key)
  }
}
