/**
 * 发送歌曲：语音 + 歌曲信息
 *
 * 旧版先试 oicq 的 uploadRecord，失败再退回 segment.record，并且用 sendOidb 发音乐分享卡片。
 * 在 OneBot / Milky 等适配器下 e.bot.sendOidb 并不存在，分享卡片从来没生效过，
 * 这里只保留适配器通用的 segment.record，并做好体积与失败兜底。
 */

function toRecord(url) {
  const segment = globalThis.segment
  return typeof segment?.record === 'function' ? segment.record(url) : { type: 'record', data: { file: url } }
}

/**
 * @param {object} e 事件
 * @param {object} payload
 * @param {{name:string,artist?:string,link?:string}} payload.song
 * @param {{url:string,size?:number}} [payload.audio]
 * @param {boolean} [payload.withInfo=true]
 * @param {number} [payload.maxBytes=0] 0 表示不限制
 */
export async function sendSong(e, { song, audio, withInfo = true, maxBytes = 0 } = {}) {
  const notes = []

  if (audio?.url) {
    if (maxBytes && audio.size && audio.size > maxBytes) {
      notes.push(`（音频 ${(audio.size / 1048576).toFixed(1)}MB 超出上限，已改为发送链接）`)
    } else {
      try {
        await e.reply(toRecord(audio.url))
      } catch {
        notes.push('（语音发送失败，已改为发送链接）')
      }
    }
  }

  if (withInfo) {
    const title = `♪ ${song.name}${song.artist ? ` - ${song.artist}` : ''}`
    notes.push(song.link ? `${title}\n${song.link}` : title)
  }

  if (notes.length) await e.reply(notes.join('\n'))
}

export { toRecord }
