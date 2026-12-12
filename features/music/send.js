/**
 * 发送歌曲：语音 + 歌曲信息
 *
 * 旧版先试 oicq 的 uploadRecord，失败再退回 segment.record，并且用 sendOidb 发音乐分享卡片。
 * 在 OneBot / Milky 等适配器下 e.bot.sendOidb 并不存在，分享卡片从来没生效过，
 * 这里只保留适配器通用的 segment.record，并做好体积与失败兜底。
 *
 * 兜底要点：
 *   - 云崽的 e.reply 会把适配器异常包成 { error: [...] } 返回而不是抛出（loader.js:494），
 *     所以不能只靠 try/catch 判断发送是否失败
 *   - 只要语音没发出去，回复里就必须真的带上链接（即使 withInfo 关闭）；
 *     没有链接可给时，说明里也不能承诺「已改为发送链接」
 */

function toRecord(url) {
  const segment = globalThis.segment
  return typeof segment?.record === 'function' ? segment.record(url) : { type: 'record', data: { file: url } }
}

/** 云崽把适配器发送异常转成 { error: [...] } 返回；消息为空时返回 false */
function isSendError(result) {
  if (result === false) return true
  return Boolean(result && typeof result === 'object' && result.error)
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
  const hasLink = Boolean(song?.link)
  const failNote = reason => (hasLink ? `（${reason}，已改为发送链接）` : `（${reason}）`)
  let sent = false

  if (audio?.url) {
    if (maxBytes && audio.size && audio.size > maxBytes) {
      notes.push(failNote(`音频 ${(audio.size / 1048576).toFixed(1)}MB 超出上限`))
    } else {
      try {
        const result = await e.reply(toRecord(audio.url))
        if (isSendError(result)) notes.push(failNote('语音发送失败'))
        else sent = true
      } catch {
        notes.push(failNote('语音发送失败'))
      }
    }
  }

  const title = `♪ ${song.name}${song.artist ? ` - ${song.artist}` : ''}`
  if (withInfo) {
    notes.push(hasLink ? `${title}\n${song.link}` : title)
  } else if (!sent && hasLink) {
    // withInfo 关闭时，兜底说明里承诺的链接必须真的给出来
    notes.push(song.link)
  }

  if (notes.length) await e.reply(notes.join('\n'))
}

export { toRecord, isSendError }
