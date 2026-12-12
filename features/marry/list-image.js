/**
 * #群对象列表 的图片渲染
 *
 * 走云崽核心渲染器（renderers/puppeteer），模板在 resources/html/marry/list.html：
 *   - 模板自带样式，不引用任何字体文件，字形取决于部署环境的系统字体
 *   - 头像先在 Node 侧下载成 base64 再塞进模板，截图不依赖浏览器联网
 *   - 渲染器按需 import，且整段包在超时里：后端不可用 / 超时都返回 null，由调用方退回文本
 */
import { fileURLToPath } from 'node:url'
import { fetchFirstImage } from '../../lib/http.js'
import { logger } from '../../lib/logger.js'

const log = logger.child('marry')

const TPL_FILE = fileURLToPath(new URL('../../resources/html/marry/list.html', import.meta.url))

/** 模板名：同时决定核心渲染器写临时 HTML 的位置（temp/html/<name>/） */
const TPL_NAME = 'marryList'

const qlogo = uin => `https://q2.qlogo.cn/headimg_dl?dst_uin=${uin}&spec=5`

/** 同一批任务最多并发几个，列表里几十个头像也别把对面接口打爆 */
async function mapLimit(items, limit, worker) {
  const out = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      out[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return out
}

async function avatarDataUri(uin, { timeout, maxBytes }) {
  const image = await fetchFirstImage([qlogo(uin)], { timeout, maxBytes })
  if (!image?.buffer?.length) return ''
  const type = String(image.contentType || '').startsWith('image/') ? image.contentType : 'image/jpeg'
  return `data:${type};base64,${image.buffer.toString('base64')}`
}

/** 占位头像里显示的字：取名字第一个非空白字符 */
function initialOf(name) {
  const text = String(name ?? '').trim()
  return text ? [...text][0].toUpperCase() : '?'
}

function withTimeout(promise, ms) {
  if (!(ms > 0)) return promise
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`渲染超时（${ms}ms）`)), ms)
      timer.unref?.()
    }),
  ])
}

let rendererPromise = null

/**
 * 渲染器按需加载：加载失败不缓存，下次再试
 * 注意深度：功能模块在 features/<名字>/ 下，比 lib/ 深一级，到仓库根要上四级
 */
function getRenderer() {
  if (!rendererPromise) {
    rendererPromise = import('../../../../lib/renderer/loader.js')
      .then(mod => mod.default.getRenderer())
      .catch(err => {
        rendererPromise = null
        throw err
      })
  }
  return rendererPromise
}

/**
 * 渲染群对象列表
 * @param {object} options
 * @param {Array<{man:{uin:string,name:string},woman:{uin:string,name:string}}>} options.rows
 * @param {number} options.total 配对总数（可能多于 rows）
 * @param {number} options.more  未展示的对数
 * @param {number} options.width 图片宽度（像素）
 * @param {number} options.timeout 渲染超时（毫秒），0 不限制；热渲染约 0.2 秒，冷启动可能几十秒
 * @param {number} options.avatarTimeout 单个头像下载超时（毫秒）
 * @param {number} options.avatarMaxBytes 单个头像体积上限（字节）
 * @param {number} [options.avatarConcurrency] 头像并发数
 * @returns {Promise<Buffer|null>} 渲染失败 / 超时 / 后端不可用时返回 null
 */
export async function renderListImage({
  rows,
  total,
  more = 0,
  width = 720,
  timeout = 60000,
  avatarTimeout = 5000,
  avatarMaxBytes,
  avatarConcurrency = 6,
}) {
  const uins = [...new Set(rows.flatMap(row => [row.man.uin, row.woman.uin]))]
  const avatars = await mapLimit(uins, avatarConcurrency, uin =>
    avatarDataUri(uin, { timeout: avatarTimeout, maxBytes: avatarMaxBytes }).catch(err => {
      log.warn(`头像下载失败 ${uin}`, err)
      return ''
    }),
  )
  const avatarOf = new Map(uins.map((uin, index) => [uin, avatars[index]]))

  const person = ({ uin, name }) => ({
    name,
    avatar: avatarOf.get(uin) ?? '',
    initial: initialOf(name),
  })

  const data = {
    tplFile: TPL_FILE,
    width: Number(width) > 0 ? Number(width) : 720,
    total,
    more,
    rows: rows.map(row => ({ man: person(row.man), woman: person(row.woman) })),
  }

  const renderer = await getRenderer()
  const img = await withTimeout(renderer.render(TPL_NAME, data), Number(timeout) || 0)
  if (!img) return null
  return Buffer.isBuffer(img) ? img : Buffer.from(img)
}

export default renderListImage
