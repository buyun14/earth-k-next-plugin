/**
 * 统一日志：优先走云崽全局 logger，没有时退回 console（便于脱离机器人做冒烟测试）
 */

const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50 }
const PREFIX = '土块Next'

let current = 'info'

function emit(level, tag, args) {
  if ((LEVELS[level] ?? LEVELS.info) < (LEVELS[current] ?? LEVELS.info)) return
  const head = tag ? `[${PREFIX}][${tag}]` : `[${PREFIX}]`
  const logger = globalThis.logger
  const fn = logger?.[level]
  if (typeof fn === 'function') return fn.call(logger, head, ...args)
  if (level === 'error') console.error(head, ...args)
  else if (level === 'warn') console.warn(head, ...args)
  else console.log(head, ...args)
}

function make(tag) {
  return {
    trace: (...args) => emit('trace', tag, args),
    debug: (...args) => emit('debug', tag, args),
    info: (...args) => emit('info', tag, args),
    warn: (...args) => emit('warn', tag, args),
    error: (...args) => emit('error', tag, args),
  }
}

export const logger = {
  ...make(''),
  child: tag => make(tag),
  get level() {
    return current
  },
  setLevel(level) {
    if (level in LEVELS) current = level
    else console.warn(`[${PREFIX}] 未知日志级别 ${level}，保持 ${current}`)
  },
}
