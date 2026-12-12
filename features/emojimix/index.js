/**
 * 表情合成：直接发送两个表情，合成一张图
 *
 * 命令：
 *   直接发送两个表情             合成表情（需开启）
 *   #开启表情合成 / #关闭表情合成               当前群（或私聊），需群管
 *   #全局开启表情合成 / #全局关闭表情合成       全局，需主人
 *
 * 匹配与请求见 api.js：按字素切分判断「恰好两个表情」，再走 HTTP 底座。
 * 开关在 features.emojimix，冷却与并发在 emojimix.limit。
 */
import plugin from '../../lib/plugin.js'
import { config } from '../../lib/config.js'
import { logger } from '../../lib/logger.js'
import { clearGateCache } from '../../lib/registry.js'
import { createGuard, scopeOf, applyToggle } from '../../lib/guard.js'
import { toUserMessage } from '../../lib/errors.js'
import { toImage } from '../../lib/send.js'
import { matchTwoEmojis, fetchEmojiMix } from './api.js'

const NAME = 'emojimix'
const LABEL = '表情合成'
const log = logger.child(NAME)

/** 模块级单例：云崽会为每条消息新建插件实例，共享状态必须放在这里 */
const ctx = {
  cfg: {},
}

const { run } = createGuard({ name: NAME, log })

function setup() {
  ctx.cfg = config.get(NAME, {}) ?? {}
  clearGateCache()
}

setup()
config.onChange(setup)

export default class EmojiMix extends plugin {
  constructor() {
    super({
      name: '[土块Next]表情合成',
      dsc: '两个表情合成一张图',
      event: 'message',
      priority: 9000,
      rule: [
        { reg: '^#(开启|关闭)表情合成$', fnc: 'toggle', permission: 'admin' },
        { reg: '^#全局(开启|关闭)表情合成$', fnc: 'toggleAll', permission: 'master' },
      ],
    })
  }

  /**
   * 两个表情直接触发。云崽对每个插件的每条消息都会调用 accept，
   * 所以这里必须便宜且不能抛异常（loader 不捕获 accept 的错误）。
   */
  async accept(e) {
    try {
      if (!e?.msg) return
      if (e.isPrivate && ctx.cfg.allowPrivate === false) return

      const pair = matchTwoEmojis(e.msg)
      if (!pair) return

      return await run(e, async () => {
        const result = await fetchEmojiMix(pair, ctx.cfg)
        if (result.unsupported) {
          log.debug(`表情合成不支持 ${pair.join('')}：${result.reason}`)
          return
        }
        return e.reply(toImage(result.buffer))
      })
    } catch (err) {
      // run 内部已经兜住业务异常，这里只防开关判定与 reply 本身出错
      log.warn('表情合成执行失败', err)
      return e.reply(toUserMessage(err), true)
    }
  }

  async toggle(e) {
    return await applyToggle(e, { name: NAME, label: LABEL, value: e.msg.includes('开启'), scope: scopeOf(e) })
  }

  async toggleAll(e) {
    return await applyToggle(e, { name: NAME, label: LABEL, value: e.msg.includes('开启'), scope: 'global' })
  }
}
