/**
 * 今日运势
 *
 * 命令：
 *   #今日运势
 *   #开启今日运势 / #关闭今日运势               当前群（或私聊），需群管
 *   #全局开启今日运势 / #全局关闭今日运势       全局，需主人
 *
 * 接口按 fortune.endpoints 依次尝试，第一个返回完整字段的胜出（见 api.js）。
 * 开关在 features.fortune，冷却与并发在 fortune.limit。
 */
import plugin from '../../lib/plugin.js'
import { config } from '../../lib/config.js'
import { logger } from '../../lib/logger.js'
import { clearGateCache } from '../../lib/registry.js'
import { createGuard, scopeOf, applyToggle } from '../../lib/guard.js'
import { fetchFortune, formatFortune } from './api.js'

const NAME = 'fortune'
const LABEL = '今日运势'
const log = logger.child(NAME)

const FORTUNE_RE = /^#今日运势$/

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

export default class Fortune extends plugin {
  constructor() {
    super({
      name: '[土块Next]今日运势',
      dsc: '查询今日运势',
      event: 'message',
      priority: 9000,
      rule: [
        { reg: '^#今日运势$', fnc: 'fortune' },
        { reg: '^#(开启|关闭)今日运势$', fnc: 'toggle', permission: 'admin' },
        { reg: '^#全局(开启|关闭)今日运势$', fnc: 'toggleAll', permission: 'master' },
      ],
    })
  }

  async fortune(e) {
    return await run(e, async () => {
      if (!FORTUNE_RE.test(e.msg)) return
      const data = await fetchFortune(e.user_id, ctx.cfg)
      const parts = []
      const at = globalThis.segment?.at?.(e.user_id)
      if (at) parts.push(at, '\n')
      parts.push(formatFortune(data))
      return e.reply(parts)
    })
  }

  async toggle(e) {
    return await applyToggle(e, { name: NAME, label: LABEL, value: e.msg.includes('开启'), scope: scopeOf(e) })
  }

  async toggleAll(e) {
    return await applyToggle(e, { name: NAME, label: LABEL, value: e.msg.includes('开启'), scope: 'global' })
  }
}
