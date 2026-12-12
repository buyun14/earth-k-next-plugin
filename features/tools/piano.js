/**
 * 弹琴：把简谱解析成音符序列，再用 ffmpeg 合成一段音频
 *
 * 乐谱语法（与旧版保持一致）：
 *   音调  -1 ~ -7、0、1 ~ 7、+1 ~ +7（钢琴额外支持 ++1 ~ ++7）
 *   时值  音符后加 _ 间隔减半，__ 四分之一，___ 八分之一
 *   分隔  空格或逗号（也接受不加分隔）
 *   倍速  末尾加 |BPM，例如 #钢琴1 2 3|200，默认 100
 *
 * 与旧版的差异：
 *   - 旧版把所有输出写到仓库根目录的 resources/output2.mp3，并发弹琴会互相覆盖；
 *     这里每次渲染用独立临时文件，发送后延时清理
 *   - 旧版解析失败（GetFfmpegCommand 返回 undefined）会直接抛 TypeError；
 *     这里在渲染前就把「没有音符 / 音调不支持 / 倍速非法」拦下来并给出提示
 *   - 旧版用相对文件名 + cwd 找音源，这里用绝对路径，避免 cwd 变化导致找不到文件
 *   - 时值仍然只影响下一个音符的起始时间（音源本身是整段采样），
 *     钢琴目录里带 _ 的短采样时长并不单调（1_ 比 1__ 短），不能当作短样本使用
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { ToolsError } from './errors.js'

/** 命令名 -> 音源目录名 */
export const INSTRUMENTS = {
  钢琴: 'gangqin',
  八音盒: 'ba',
  古筝: 'gu',
  吉他: 'jita',
  萨克斯: 'sa',
  小提琴: 'ti',
  吹箫: 'xiao',
  西域琴: 'xiyu',
}

export const INSTRUMENT_NAMES = Object.keys(INSTRUMENTS)

const MAX_UNDERSCORES = 3
const STDERR_LIMIT = 4000

/**
 * 解析乐谱
 * @param {string} text 去掉命令前缀后的乐谱
 * @param {{defaultBpm?:number,minBpm?:number,maxBpm?:number,maxNotes?:number}} [limits]
 * @returns {{bpm:number,beatMs:number,totalMs:number,notes:Array<{token:string,name:string,factor:number,delayMs:number}>}}
 */
export function parseScore(text, { defaultBpm = 100, minBpm = 30, maxBpm = 300, maxNotes = 120 } = {}) {
  const raw = String(text ?? '').trim()
  if (!raw) throw new ToolsError('请输入乐谱，例如：#钢琴1 2 3 1 1 2 3 1')

  const parts = raw.split('|')
  if (parts.length > 2) throw new ToolsError('倍速写法不对，示例：#钢琴1 2 3|200')

  let bpm = defaultBpm
  if (parts.length === 2) {
    const value = parts[1].trim()
    if (!/^\d+$/.test(value)) throw new ToolsError('倍速必须是正整数，示例：#钢琴1 2 3|200')
    bpm = Number(value)
    if (bpm < minBpm || bpm > maxBpm) throw new ToolsError(`倍速需在 ${minBpm}~${maxBpm} 之间`)
  }

  // 每次调用新建正则：带 g 标志的正则复用会带 lastIndex
  const tokens = parts[0].match(/[+-]*\d_*/g) ?? []
  if (!tokens.length) throw new ToolsError('没有识别到音符，示例：#钢琴1 2 3 1 1 2 3 1')
  if (tokens.length > maxNotes) throw new ToolsError(`音符太多（${tokens.length} 个），上限 ${maxNotes} 个`)

  const beatMs = 60000 / bpm
  let cursor = 0
  const notes = tokens.map(token => {
    const name = token.replace(/_/g, '')
    const underscores = Math.min(token.length - name.length, MAX_UNDERSCORES)
    const factor = 1 / 2 ** underscores
    const note = { token, name, factor, delayMs: cursor }
    cursor += beatMs * factor
    return note
  })

  return { bpm, beatMs, totalMs: cursor, notes }
}

/**
 * 把音符映射到音源文件，缺失的音调一次性报出来
 * @param {{notes:Array}} parsed parseScore 的结果
 * @param {{sampleDir:string,instrument:string,label:string}} options
 */
export function resolveNotes(parsed, { sampleDir, instrument, label }) {
  const dir = path.join(sampleDir, instrument)
  if (!fs.existsSync(dir)) throw new ToolsError(`缺少「${label}」的音源目录，请确认资源已安装`)

  const missing = new Set()
  const notes = parsed.notes.map(note => {
    const file = path.join(dir, `${note.name}.mp3`)
    if (!fs.existsSync(file)) {
      missing.add(note.name)
      return null
    }
    return { ...note, file }
  })

  if (missing.size) throw new ToolsError(`「${label}」不支持这些音调：${[...missing].join('、')}`)
  return notes
}

/** 准备输出文件路径（目录不存在时创建） */
export function prepareOutput(tempDir) {
  fs.mkdirSync(tempDir, { recursive: true })
  return path.join(tempDir, `${randomUUID()}.mp3`)
}

/**
 * 用 ffmpeg 把音符合成为一段音频
 * @param {{notes:Array<{file:string,delayMs:number}>,outFile:string,ffmpegPath?:string,timeout?:number}} options
 * @returns {Promise<{file:string,size:number}>}
 */
export async function renderScore({ notes, outFile, ffmpegPath = 'ffmpeg', timeout = 60000 }) {
  if (!notes?.length) throw new ToolsError('没有可合成的音符')

  const args = ['-y', '-threads', '4']
  for (const note of notes) args.push('-i', note.file)

  const delays = notes.map((note, i) => `[${i}]adelay=${Math.round(note.delayMs)}:all=1[a${i}]`).join(';')
  const mix = notes.map((_, i) => `[a${i}]`).join('')
  args.push(
    '-filter_complex',
    `${delays};${mix}amix=inputs=${notes.length}:dropout_transition=0:normalize=0[a]`,
    '-map',
    '[a]',
    outFile,
  )

  await runFfmpeg(ffmpegPath, args, timeout)

  let size = 0
  try {
    size = fs.statSync(outFile).size
  } catch {
    throw new ToolsError('合成结果没有生成，请稍后再试')
  }
  if (!size) throw new ToolsError('合成结果为空，请检查音符是否有效')
  return { file: outFile, size }
}

function runFfmpeg(ffmpegPath, args, timeout) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (err) {
      reject(new ToolsError(`无法启动 ffmpeg：${err.message}`))
      return
    }

    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeout)

    child.stderr?.on('data', chunk => {
      if (stderr.length < STDERR_LIMIT) stderr += chunk.toString()
    })
    child.on('error', err => {
      clearTimeout(timer)
      if (err.code === 'ENOENT') {
        reject(new ToolsError('未检测到 ffmpeg，请先安装并配置环境变量'))
        return
      }
      reject(new ToolsError(`ffmpeg 启动失败：${err.message}`))
    })
    child.on('close', code => {
      clearTimeout(timer)
      if (timedOut) {
        reject(new ToolsError(`合成超时（${timeout}ms），请减少音符或提高倍速`))
        return
      }
      if (code === 0) {
        resolve()
        return
      }
      reject(new ToolsError(`ffmpeg 合成失败（退出码 ${code}）`, { detail: stderr.slice(-500) }))
    })
  })
}

/** 延时删除输出文件；定时器不阻止进程退出 */
export function scheduleCleanup(file, delayMs = 60000) {
  const timer = setTimeout(() => removeQuietly(file), delayMs)
  timer.unref?.()
}

/** 清理残留文件（进程崩溃或发送失败时会留下） */
export function sweepTemp(tempDir, maxAgeMs = 10 * 60 * 1000) {
  let entries
  try {
    entries = fs.readdirSync(tempDir)
  } catch {
    return 0
  }
  const now = Date.now()
  let removed = 0
  for (const name of entries) {
    const file = path.join(tempDir, name)
    try {
      if (now - fs.statSync(file).mtimeMs > maxAgeMs) {
        removeQuietly(file)
        removed++
      }
    } catch {
      /* 忽略单个文件的异常 */
    }
  }
  return removed
}

function removeQuietly(file) {
  try {
    fs.rmSync(file, { force: true })
  } catch {
    /* 删除失败不影响功能，下次 sweep 会再试 */
  }
}
