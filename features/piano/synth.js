/**
 * 弹琴：把简谱解析成音符序列，再用 ffmpeg 合成一段音频
 *
 * 乐谱语法（与旧版保持一致）：
 *   音调  -1 ~ -7、0（休止）、1 ~ 7、+1 ~ +7（钢琴额外支持 ++1 ~ ++7）
 *   时值  音符后加 _ 时值减半，__ 四分之一，___ 八分之一
 *   分隔  空格或逗号（也接受不加分隔）
 *   倍速  末尾加 |BPM，例如 #钢琴1 2 3|200，默认 100
 *
 * 合成方式（第一版：逐采样对齐起音 + 按时值淡出 + 限幅后发 MP3）：
 *   1. 每个音符映射到一个预录采样文件（休止符不占输入）
 *   2. silenceremove 去掉采样开头的静音，保留 preRollMs 的余量，避免把起音切掉
 *   3. atrim 截到该音符的时值，afade 做短淡出，adelay 放到谱面起点
 *   4. amix 叠加（不归一），alimiter 兜底限幅（关闭自动增益）
 *   5. apad + -t 把输出补齐到谱面时长，末尾休止完整保留
 *   6. 固定编码参数输出 MP3
 *
 * 为什么必须对齐起音：钢琴采样的起音在 160ms 左右，而 `1___|300` 这类快音每个只有 25ms，
 * 从 0 截断会整段落在静音里，实测 24 个快音会得到完全静音的输出。
 *
 * 为什么不能直接用钢琴目录里带 _ 的短采样：它们时长不单调（1_ 1.52s < 1__ 2.25s < 1___ 2.93s），
 * 不是「同一音的短版本」，所以时值一律用 atrim 截断实现。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { FriendlyError } from '../../lib/errors.js'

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
const REST = '0'

/**
 * 解析乐谱
 * @param {string} text 去掉命令前缀后的乐谱
 * @param {{defaultBpm?:number,minBpm?:number,maxBpm?:number,maxNotes?:number,tailBeats?:number}} [limits]
 * @returns {{bpm:number,beatMs:number,totalMs:number,notes:Array<{token:string,name:string,factor:number,isRest:boolean,delayMs:number,durMs:number}>}}
 */
export function parseScore(
  text,
  { defaultBpm = 100, minBpm = 30, maxBpm = 300, maxNotes = 120, tailBeats = 1 } = {},
) {
  const raw = String(text ?? '').trim()
  if (!raw) throw new FriendlyError('请输入乐谱，例如：#钢琴1 2 3 1 1 2 3 1')

  const parts = raw.split('|')
  if (parts.length > 2) throw new FriendlyError('倍速写法不对，示例：#钢琴1 2 3|200')

  let bpm = defaultBpm
  if (parts.length === 2) {
    const value = parts[1].trim()
    if (!/^\d+$/.test(value)) throw new FriendlyError('倍速必须是正整数，示例：#钢琴1 2 3|200')
    bpm = Number(value)
    if (bpm < minBpm || bpm > maxBpm) throw new FriendlyError(`倍速需在 ${minBpm}~${maxBpm} 之间`)
  }

  // 每次调用新建正则：带 g 标志的正则复用会带 lastIndex
  const tokens = parts[0].match(/[+-]*\d_*/g) ?? []
  if (!tokens.length) throw new FriendlyError('没有识别到音符，示例：#钢琴1 2 3 1 1 2 3 1')
  if (tokens.length > maxNotes) throw new FriendlyError(`音符太多（${tokens.length} 个），上限 ${maxNotes} 个`)

  const beatMs = 60000 / bpm
  const notes = tokens.map(token => {
    const name = token.replace(/_/g, '')
    const underscores = Math.min(token.length - name.length, MAX_UNDERSCORES)
    return {
      token,
      name,
      factor: 1 / 2 ** underscores,
      isRest: name === REST,
      delayMs: 0,
      durMs: 0,
    }
  })

  let cursor = 0
  for (const note of notes) {
    note.delayMs = cursor
    cursor += beatMs * note.factor
  }
  for (const [index, note] of notes.entries()) {
    // 末音没有下一个音符可对齐，按 tailBeats 收尾；tailBeats=1 时总长正好等于谱面时长
    note.durMs =
      index < notes.length - 1 ? notes[index + 1].delayMs - note.delayMs : beatMs * note.factor * tailBeats
  }

  const last = notes.at(-1)
  return { bpm, beatMs, totalMs: last.delayMs + last.durMs, notes }
}

/**
 * 把音符映射到音源文件，缺失的音调一次性报出来；休止符不占文件
 * @param {{notes:Array}} parsed parseScore 的结果
 * @param {{sampleDir:string,instrument:string,label:string}} options
 */
export function resolveNotes(parsed, { sampleDir, instrument, label }) {
  const dir = path.join(sampleDir, instrument)
  if (!fs.existsSync(dir)) throw new FriendlyError(`缺少「${label}」的音源目录，请确认资源已安装`)

  const missing = new Set()
  const notes = parsed.notes.map(note => {
    if (note.isRest) return { ...note, file: null }
    const file = path.join(dir, `${note.name}.mp3`)
    if (!fs.existsSync(file)) {
      missing.add(note.name)
      return null
    }
    return { ...note, file }
  })

  if (missing.size) throw new FriendlyError(`「${label}」不支持这些音调：${[...missing].join('、')}`)
  return notes
}

/** 准备输出文件路径（目录不存在时创建） */
export function prepareOutput(tempDir) {
  fs.mkdirSync(tempDir, { recursive: true })
  return path.join(tempDir, `${randomUUID()}.mp3`)
}

/**
 * 拼 ffmpeg 参数（导出供冒烟测试做浮点峰值分析）
 * @param {object} options
 * @param {Array} options.notes resolveNotes 的结果
 * @param {number} options.totalMs 谱面时长
 * @param {string} options.outFile 输出路径；rawFloat 时应为 '-'
 * @param {number} [options.sampleRate=44100] 统一采样率（源采样有 11025 与 44100 两种）
 * @param {string} [options.bitrate='64k'] MP3 码率
 * @param {number} [options.limit=0.89] 限幅上限（0~1）
 * @param {number} [options.fadeMs=8] 每个音符的淡出时长
 * @param {string|null} [options.onsetThreshold='-45dB'] 起音检测阈值；传 null 表示不对齐起音
 * @param {number} [options.preRollMs=5] 起音前保留的余量
 * @param {boolean} [options.rawFloat=false] 输出裸 f32le（仅分析用）
 */
export function buildFfmpegArgs({
  notes,
  totalMs,
  outFile,
  sampleRate = 44100,
  bitrate = '64k',
  limit = 0.89,
  fadeMs = 8,
  onsetThreshold = '-45dB',
  preRollMs = 5,
  rawFloat = false,
}) {
  const totalSec = (totalMs / 1000).toFixed(3)
  const audible = notes.filter(note => !note.isRest && note.file)
  const args = ['-y', '-threads', '4']

  const encode = rawFloat
    ? ['-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', '-']
    : ['-ac', '1', '-ar', String(sampleRate), '-b:a', bitrate, outFile]

  // 全休止：直接给一段等长静音，不需要走混音
  if (!audible.length) {
    return [...args, '-f', 'lavfi', '-i', `anullsrc=r=${sampleRate}:cl=mono`, '-t', totalSec, ...encode]
  }

  // 同一个采样文件只解码一次，多个音符共用同一个输入标签
  const files = [...new Set(audible.map(note => note.file))]
  const indexOf = new Map(files.map((file, index) => [file, index]))
  for (const file of files) args.push('-i', file)

  const chains = audible.map((note, index) => {
    const dur = note.durMs / 1000
    const fade = Math.min(fadeMs / 1000, dur * 0.3)
    const align = onsetThreshold
      ? `silenceremove=start_periods=1:start_threshold=${onsetThreshold}:start_silence=${(preRollMs / 1000).toFixed(3)},`
      : ''
    return (
      `[${indexOf.get(note.file)}]aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=mono,` +
      `${align}atrim=duration=${dur.toFixed(4)},` +
      `afade=t=out:st=${Math.max(0, dur - fade).toFixed(4)}:d=${fade.toFixed(4)},` +
      `adelay=${Math.round(note.delayMs)}:all=1[a${index}]`
    )
  })

  const mix = audible.map((_, index) => `[a${index}]`).join('')
  const graph =
    `${chains.join(';')};${mix}amix=inputs=${audible.length}:normalize=0,` +
    `alimiter=limit=${limit}:level=0,apad=whole_dur=${totalSec}[a]`

  return [...args, '-filter_complex', graph, '-map', '[a]', '-t', totalSec, ...encode]
}

/**
 * 用 ffmpeg 把音符合成为一段音频
 * @returns {Promise<{file:string,size:number,durationMs:number}>}
 */
export async function renderScore({ notes, totalMs, outFile, ffmpegPath = 'ffmpeg', timeout = 60000, ...options }) {
  if (!notes?.length) throw new FriendlyError('没有可合成的音符')

  const args = buildFfmpegArgs({ notes, totalMs, outFile, ...options })
  await runFfmpeg(ffmpegPath, args, timeout)

  let size = 0
  try {
    size = fs.statSync(outFile).size
  } catch {
    throw new FriendlyError('合成结果没有生成，请稍后再试')
  }
  if (!size) throw new FriendlyError('合成结果为空，请检查音符是否有效')
  return { file: outFile, size, durationMs: totalMs }
}

function runFfmpeg(ffmpegPath, args, timeout) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (err) {
      reject(new FriendlyError(`无法启动 ffmpeg：${err.message}`))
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
        reject(new FriendlyError('未检测到 ffmpeg，请先安装并配置环境变量'))
        return
      }
      reject(new FriendlyError(`ffmpeg 启动失败：${err.message}`))
    })
    child.on('close', code => {
      clearTimeout(timer)
      if (timedOut) {
        reject(new FriendlyError(`合成超时（${timeout}ms），请减少音符或提高倍速`))
        return
      }
      if (code === 0) {
        resolve()
        return
      }
      reject(new FriendlyError(`ffmpeg 合成失败（退出码 ${code}）`, { detail: stderr.slice(-500) }))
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
