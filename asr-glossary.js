/**
 * Local, deterministic Mandarin ASR glossary correction.
 *
 * A pinyin match is a guarded but still heuristic suggestion: this pass changes
 * a phrase only when every syllable (including tone) equals a curated domain
 * term. The default list deliberately avoids high-collision general words, but
 * a valid homophone in another context can still be changed; user terms are
 * user-controlled. It never sends transcript text to another service and never
 * touches audio.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pinyin } from 'pinyin-pro'

/** High-value finance/audit phrases that are commonly miswritten by ASR homophones. */
export const DEFAULT_GLOSSARY_TERMS = [
  '勾稽', '勾稽关系', '审计底稿', '科目余额表', '序时账', '试算平衡', '原始凭证', '记账凭证',
  '研发费用加计扣除', '加计扣除', '辅助账', '研发项目', '费用化', '资本化',
  '递延所得税资产', '递延所得税负债', '递延所得税', '应收账款', '应付账款', '其他应收款', '其他应付款',
  '存货跌价准备', '坏账准备', '固定资产', '累计折旧', '无形资产', '在建工程', '长期待摊费用',
  '资产负债表', '利润表', '现金流量表', '所有者权益变动表', '财务报表附注', '审计报告',
  '重要性水平', '实际执行的重要性', '明显微小错报', '审计调整', '重分类调整', '纳税调整',
  '应纳税所得额', '企业所得税', '增值税', '进项税额', '销项税额', '留抵税额', '印花税',
  '个人所得税', '土地增值税', '汇算清缴', '收入确认', '成本分摊', '工资分摊', '工时记录',
  // Deliberately excluded: high-collision everyday phrases such as 研发支出
  // (研发之初), 普通话 (普通化), 审计意见 (审计一件), and short command words that
  // also name ordinary painting/session actions. User substitutions can still
  // add them explicitly at their own risk.
]

const DEFAULT_REPLACEMENTS = {}

function safeText(value) {
  return typeof value === 'string' ? value : ''
}

function readUserGlossary(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return { terms: [], replace: {}, protect: [] }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { terms: [], replace: {}, protect: [] }
    const terms = Array.isArray(parsed.terms)
      ? parsed.terms.filter(term => typeof term === 'string' && term.trim() !== '').map(term => term.trim())
      : []
    const replace = parsed.replace !== null && typeof parsed.replace === 'object' && !Array.isArray(parsed.replace)
      ? Object.fromEntries(Object.entries(parsed.replace)
        .filter(([from, to]) => typeof from === 'string' && from.length > 0 && typeof to === 'string' && to.length > 0))
      : {}
    const protect = Array.isArray(parsed.protect)
      ? parsed.protect.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
      : []
    return { terms, replace, protect }
  } catch (_) {
    return { terms: [], replace: {}, protect: [] }
  }
}

/** True for a non-empty sequence made only of Han code points (BMP is enough for this glossary). */
function isHanPhrase(chars) {
  return chars.length > 0 && chars.every(ch => ch.codePointAt(0) >= 0x3400 && ch.codePointAt(0) <= 0x9fff)
}

const SESSION_MATCH_LIMITS = Object.freeze({
  query: 256,
  title: 256,
  titles: 500,
  totalChars: 12000,
  dpCells: 2000000,
})

function normalizeTitleForMatch(value) {
  return Array.from(String(value == null ? '' : value).normalize('NFKC').toLowerCase())
    .filter(ch => /[\p{L}\p{N}]/u.test(ch))
    .join('')
}

function sessionMatchInputError(query, titles) {
  if (typeof query !== 'string' || query.length > SESSION_MATCH_LIMITS.query) return 'query'
  if (!Array.isArray(titles) || titles.length > SESSION_MATCH_LIMITS.titles) return 'titles'
  // NFKC can expand one code point into many (e.g. U+FDFA -> 15 letters).
  // Budget the post-normalization code-point count, not raw UTF-16 length.
  const normalizedQueryLength = Array.from(normalizeTitleForMatch(query)).length
  if (normalizedQueryLength > SESSION_MATCH_LIMITS.query) return 'normalized-query'
  let totalChars = 0
  let dpCells = 0
  for (const title of titles) {
    if (typeof title !== 'string' || title.length > SESSION_MATCH_LIMITS.title) return 'title'
    const normalizedTitleLength = Array.from(normalizeTitleForMatch(title)).length
    if (normalizedTitleLength > SESSION_MATCH_LIMITS.title) return 'normalized-title'
    totalChars += normalizedTitleLength
    dpCells += normalizedTitleLength * normalizedQueryLength
    if (totalChars > SESSION_MATCH_LIMITS.totalChars || dpCells > SESSION_MATCH_LIMITS.dpCells) return 'budget'
  }
  return null
}

function pinyinTokens(text) {
  const tokens = pinyin(text, { type: 'array', toneType: 'num' })
  return Array.isArray(tokens) ? tokens.map(String) : []
}

function tokenDistance(left, right) {
  let previous = Array.from({ length: right.length + 1 }, (_, i) => i)
  for (let i = 1; i <= left.length; i++) {
    const current = [i]
    for (let j = 1; j <= right.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1))
    }
    previous = current
  }
  return previous[right.length]
}

/**
 * Fuzzy title matching only for explicit "switch session" commands. Homophone
 * spelling errors use tone-bearing pinyin **tokens**: there is no raw character
 * substring comparison, so a boundary-spanning syllable cannot match. All
 * candidates use the same normalized token edit-distance score (shorter,
 * merely-contained titles do not get an artificially high fixed score).
 * A score below 0.82 or a fuzzy tie within 0.06 is ambiguous and rejected.
 * Work is bounded by character/token/DP budgets and yields periodically so a
 * caller's AbortSignal is honored.
 * @param {unknown} query
 * @param {unknown} titles
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ index: number, title: string, score: number, kind: string, ambiguous: boolean } | null>}
 */
export async function matchSessionTitle(query, titles, signal) {
  if (sessionMatchInputError(query, titles) !== null) return null
  const wanted = normalizeTitleForMatch(query)
  if (wanted === '') return null
  const wantedPinyin = pinyinTokens(wanted)
  const ranked = []
  for (let index = 0; index < titles.length; index++) {
    if (signal && signal.aborted) return null
    const raw = titles[index]
    const title = normalizeTitleForMatch(raw)
    if (title === '') continue
    let score = 0
    let kind = ''
    if (title === wanted) {
      score = 1
      kind = 'exact'
    } else if (wanted.length >= 3 && title.includes(wanted)) {
      score = 0.97
      kind = 'contains'
    } else if (wanted.length >= 3 && title.length >= 3) {
      const titlePinyin = pinyinTokens(title)
      const distance = tokenDistance(titlePinyin, wantedPinyin)
      const length = Math.max(titlePinyin.length, wantedPinyin.length)
      score = length > 0 ? 1 - distance / length : 0
      if (score > 0) kind = 'pinyin-edit'
    }
    if (score > 0) ranked.push({ index, title: raw, score: Number(score.toFixed(4)), kind })
    // Yield after every title so AbortSignal timers run promptly and the Host
    // event loop stays responsive even near the DP budget.
    await new Promise(resolve => setImmediate(resolve))
  }
  if (signal && signal.aborted) return null
  ranked.sort((a, b) => b.score - a.score || a.index - b.index)
  const best = ranked[0]
  if (!best || best.score < 0.82) return null
  const fuzzy = best.kind === 'pinyin-edit'
  const ambiguous = fuzzy && ranked[1] !== undefined && best.score - ranked[1].score < 0.06
  return { ...best, ambiguous }
}

/**
 * @param {object} [options]
 * @param {string} [options.filePath] optional user glossary JSON (`{terms:[],replace:{},protect:[]}`)
 * @param {string[]} [options.terms] additional terms (mostly for tests)
 * @param {Record<string,string>} [options.replace] literal replacements (mostly for tests)
 * @param {string[]} [options.protect] literal spans that must not be pinyin-corrected
 */
export function createGlossaryService(options = {}) {
  const filePath = options.filePath || path.join(os.homedir(), '.dsh', 'continuous-dictation', 'glossary.json')
  const extraTerms = Array.isArray(options.terms) ? options.terms : []
  const extraReplace = options.replace && typeof options.replace === 'object' ? options.replace : {}
  const extraProtect = Array.isArray(options.protect) ? options.protect : []
  const pinyinCache = new Map()
  let cache = null

  const readConfig = () => {
    try {
      const stat = fs.existsSync(filePath) ? fs.statSync(filePath) : null
      const stamp = stat ? stat.mtimeMs + ':' + stat.size : 'missing'
      if (cache && cache.stamp === stamp) return cache
      const user = readUserGlossary(filePath)
      const terms = [...new Set([...DEFAULT_GLOSSARY_TERMS, ...extraTerms, ...user.terms])]
        .filter(term => typeof term === 'string' && term.trim() !== '')
        .map(term => term.trim())
        .filter(term => isHanPhrase(Array.from(term)))
        .sort((a, b) => Array.from(b).length - Array.from(a).length || (a < b ? -1 : a > b ? 1 : 0))
      const replace = { ...DEFAULT_REPLACEMENTS, ...extraReplace, ...user.replace }
      const protect = [...new Set([...extraProtect, ...user.protect])]
        .filter(item => typeof item === 'string' && item !== '')
      cache = {
        stamp, terms, replace, protect, filePath,
        userFileLoaded: user.terms.length > 0 || Object.keys(user.replace).length > 0 || user.protect.length > 0,
      }
      return cache
    } catch (_) {
      return { stamp: 'error', terms: [...DEFAULT_GLOSSARY_TERMS].sort((a, b) => b.length - a.length), replace: {}, protect: [], filePath, userFileLoaded: false }
    }
  }

  const termPinyin = (term) => {
    if (!pinyinCache.has(term)) pinyinCache.set(term, pinyin(term, { type: 'array', toneType: 'num' }))
    return pinyinCache.get(term)
  }

  /**
   * Refine a complete transcript using only the curated/user vocabulary. This
   * is heuristic and can collide with a legitimate homophone outside that
   * vocabulary; any failure returns the original text so transcription never
   * fails because of this optional local pass.
   * @param {unknown} rawText
   * @returns {{ text: string, corrections: Array<{from: string, to: string}>, glossaryVersion: string }}
   */
  function refine(rawText) {
    const source = safeText(rawText)
    if (source === '') return { text: source, corrections: [], glossaryVersion: 'empty' }
    const cfg = readConfig()
    const corrections = []
    const note = (from, to) => {
      if (from === to) return
      if (!corrections.some(item => item.from === from && item.to === to)) corrections.push({ from, to })
    }

    // Explicit user pairs are intentional and final: both inputs they replace
    // and the text they produce are protected from the later pinyin pass.
    let chars = Array.from(source)
    const protectedMask = new Array(chars.length).fill(false)
    const pairs = Object.entries(cfg.replace).sort((a, b) => Array.from(b[0]).length - Array.from(a[0]).length)
    for (const [from, to] of pairs) {
      if (typeof to !== 'string' || to === '') continue
      const needle = Array.from(from)
      if (needle.length === 0) continue
      const replacement = Array.from(to)
      for (let i = 0; i + needle.length <= chars.length;) {
        let busy = false
        for (let j = i; j < i + needle.length; j++) if (protectedMask[j]) { busy = true; break }
        if (busy) { i += 1; continue }
        let matches = true
        for (let j = 0; j < needle.length; j++) if (chars[i + j] !== needle[j]) { matches = false; break }
        if (!matches) { i += 1; continue }
        // A same-to-same pair is a deliberate protection of that spelling.
        if (needle.length === replacement.length && needle.every((ch, j) => ch === replacement[j])) {
          for (let j = 0; j < needle.length; j++) protectedMask[i + j] = true
          i += needle.length
          continue
        }
        note(from, to)
        chars.splice(i, needle.length, ...replacement)
        protectedMask.splice(i, needle.length, ...replacement.map(() => true))
        i += replacement.length
      }
    }
    // Explicit protect entries only mark spans; they never rewrite text.
    for (const phrase of (cfg.protect || [])) {
      const needle = Array.from(phrase)
      if (needle.length === 0) continue
      for (let i = 0; i + needle.length <= chars.length;) {
        let busy = false
        for (let j = i; j < i + needle.length; j++) if (protectedMask[j]) { busy = true; break }
        if (busy) { i += 1; continue }
        let matches = true
        for (let j = 0; j < needle.length; j++) if (chars[i + j] !== needle[j]) { matches = false; break }
        if (!matches) { i += 1; continue }
        for (let j = 0; j < needle.length; j++) protectedMask[i + j] = true
        i += needle.length
      }
    }
    let current = chars.join('')
    // pinyin() returns one item per code point for punctuation/Latin/digits too.
    let sounds = pinyin(current, { type: 'array', toneType: 'num' })
    if (!Array.isArray(sounds) || sounds.length !== chars.length) {
      return { text: current, corrections, glossaryVersion: String(cfg.stamp) }
    }
    const locked = protectedMask.slice()

    // Longest-first prevents "勾稽" from consuming part of "勾稽关系".
    for (const term of cfg.terms) {
      const target = Array.from(term)
      const length = target.length
      if (length < 2 || length > chars.length) continue
      const soundsOfTerm = termPinyin(term)
      if (!Array.isArray(soundsOfTerm) || soundsOfTerm.length !== length) continue
      for (let i = 0; i + length <= chars.length; i++) {
        let busy = false
        for (let j = i; j < i + length; j++) if (locked[j]) { busy = true; break }
        if (busy) continue
        const window = chars.slice(i, i + length)
        if (!isHanPhrase(window)) continue
        let sameSound = true
        for (let j = 0; j < length; j++) if (sounds[i + j] !== soundsOfTerm[j]) { sameSound = false; break }
        if (!sameSound) continue
        const from = window.join('')
        // Even a correctly spelled term locks its span against shorter terms.
        for (let j = i; j < i + length; j++) locked[j] = true
        if (from === term) continue
        for (let j = 0; j < length; j++) chars[i + j] = target[j]
        note(from, term)
      }
    }
    const text = chars.join('')
    if (text !== current) {
      // Replacements have equal pinyin and equal code-point length by
      // construction; `sounds`/`chars` remain aligned for later terms.
      current = text
    }
    return { text: current, corrections, glossaryVersion: String(cfg.stamp) }
  }

  async function rpc(endpoint, payload, signal) {
    try {
      if (endpoint === 'glossary/refine') {
        const text = payload && typeof payload === 'object' ? payload.text : undefined
        if (typeof text !== 'string' || text.length > 20000) {
          return { ok: false, error: { code: 'glossary/bad-input', message: '无效的转写文本', details: {} } }
        }
        return { ok: true, value: refine(text) }
      }
      if (endpoint === 'glossary/match-session') {
        const query = payload && typeof payload === 'object' ? payload.query : undefined
        const titles = payload && typeof payload === 'object' ? payload.titles : undefined
        if (sessionMatchInputError(query, titles) !== null) {
          return { ok: false, error: { code: 'glossary/bad-session-match', message: '无效的会话标题匹配请求', details: {} } }
        }
        const match = await matchSessionTitle(query, titles, signal)
        if (signal && signal.aborted) {
          return { ok: false, error: { code: 'glossary/aborted', message: '会话标题匹配已取消', details: {} } }
        }
        return { ok: true, value: { match } }
      }
      if (endpoint === 'glossary/status') {
        const cfg = readConfig()
        return { ok: true, value: { terms: cfg.terms.length, filePath: cfg.filePath, userFileLoaded: cfg.userFileLoaded } }
      }
      return { ok: false, error: { code: 'glossary/not-found', message: '未知术语表接口', details: {} } }
    } catch (error) {
      return {
        ok: false,
        error: { code: 'glossary/internal', message: error instanceof Error ? error.message : String(error), details: {} },
      }
    }
  }

  return { refine, rpc, filePath, defaultTerms: DEFAULT_GLOSSARY_TERMS }
}
