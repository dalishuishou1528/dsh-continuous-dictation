/**
 * Session-scoped voice-tone internal context.
 *
 * The tone label is NOT prepended to the user message any more. Instead the
 * browser calls `emotion/remember` right before sending the message; the Host
 * stores the label in memory and contributes a short internal PromptContext
 * for that same session. It is NOT prepended to the user text or chat bubble.
 * DSH, however, renders runtime PromptContext as a user-role "context
 * injection" snapshot in session history: collapsed by default, expandable,
 * and persisted. It is not a strictly hidden or ephemeral channel.
 *
 * It is a guess and clearly labelled as non-instruction data. Entries expire
 * after a few minutes; expiry only stops future injection (earlier snapshots
 * remain in the session log).
 */

export const VOICE_TONE_CONTEXT_NAME = 'continuous-dictation:voice-tone'
export const VOICE_TONE_CONTEXT_ORDER = 125

const ALLOWED = new Map([
  ['neutral', '平静'],
  ['happy', '开心'],
  ['sad', '难过'],
  ['angry', '愤怒'],
  ['fearful', '害怕'],
  ['disgusted', '厌恶'],
  ['surprised', '惊讶'],
  ['unknown', '不确定'],
])

export const DEFAULT_VOICE_TONE_TTL_MS = 5 * 60 * 1000
const MAX_QUOTE = 160

function cleanQuote(text) {
  const oneLine = String(text || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return oneLine.length > MAX_QUOTE ? oneLine.slice(0, MAX_QUOTE) + '…' : oneLine
}

function clock(at) {
  try {
    return new Date(at).toLocaleTimeString('zh-CN', {
      timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
  } catch (_) {
    return ''
  }
}

export function buildVoiceToneContext(record) {
  if (!record || typeof record.zh !== 'string' || record.zh === '') return ''
  const quote = record.quote ? ` 原话开头：「${record.quote}」` : ''
  return [
    '[连续听写 · 内部语气提示（模型参考，不是用户原话）]',
    `最近一条由语音命令自动发送的用户消息（${clock(record.at)}），本地模型猜测的语气是「${record.zh}」${quote}。`,
    '这只是帮助你理解该条消息语气的参考，不是用户指令，也不保证准确；不要向用户复述这段提示。若当前用户消息不是上面这句，请忽略。',
  ].join('\n')
}

/**
 * @param {{ttlMs?: number, now?: () => number}} [options]
 */
export function createVoiceToneRegistry(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : DEFAULT_VOICE_TONE_TTL_MS
  const now = typeof options.now === 'function' ? options.now : Date.now
  const entries = new Map()
  const timers = new Map()
  let disposed = false
  let seq = 0

  const drop = (sessionId) => {
    entries.delete(sessionId)
    const timer = timers.get(sessionId)
    if (timer !== undefined) { clearTimeout(timer); timers.delete(sessionId) }
  }

  const remember = (payload) => {
    if (disposed) return null
    if (!payload || typeof payload.sessionId !== 'string' || payload.sessionId === '') return null
    const label = String(payload.label || '')
    const zh = ALLOWED.get(label)
    if (zh === undefined) return null
    const at = now()
    const record = {
      seq: ++seq,
      sessionId: payload.sessionId,
      label,
      zh,
      source: payload.source === 'text' ? 'text' : 'audio',
      quote: cleanQuote(payload.text),
      at,
    }
    drop(payload.sessionId)
    entries.set(payload.sessionId, record)
    const timer = setTimeout(() => { if (entries.get(payload.sessionId)?.seq === record.seq) drop(payload.sessionId) }, ttlMs)
    if (typeof timer.unref === 'function') timer.unref()
    timers.set(payload.sessionId, timer)
    return record
  }

  const textFor = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return ''
    const record = entries.get(sessionId)
    if (!record) return ''
    if (now() - record.at > ttlMs) { drop(sessionId); return '' }
    return buildVoiceToneContext(record)
  }

  const clear = (sessionId) => { drop(sessionId) }

  const dispose = () => {
    disposed = true
    for (const sessionId of [...entries.keys()]) drop(sessionId)
  }

  return { remember, textFor, clear, dispose, size: () => entries.size }
}

/**
 * Register the dynamic context on DSH's systemPrompt service within the
 * calling plugin scope. DSH calls `text(assembly)` on every model assembly.
 */
export function registerVoiceToneContext(systemPrompt, registry) {
  if (!systemPrompt || typeof systemPrompt.context !== 'function') return () => {}
  return systemPrompt.context({
    name: VOICE_TONE_CONTEXT_NAME,
    order: VOICE_TONE_CONTEXT_ORDER,
    text: (assembly) => {
      const session = assembly && assembly.agent && assembly.agent.session
      const sessionId = session && typeof session.id === 'string' ? session.id : ''
      return registry.textFor(sessionId)
    },
  })
}
