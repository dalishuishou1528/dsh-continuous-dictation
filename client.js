/* global window, document, navigator, AudioContext, HTMLMediaElement, btoa */
/**
 * dsh-continuous-dictation — browser half.
 *
 * 首次先登记 3 句本机声纹；之后点「语音命令」：浏览器持续采音 → Host 的 14M
 * 流式 Zipformer 边说边出字 → 0.7 秒 VAD 只做候选；候选时先做 CAM++ 声纹校验
 * → 通过才调用 DSH speech Remote 做最终识别（本地 SenseVoice / DeepSeek 云端）
 * → 用文本完整性启发式决定是否说完：未完就把下一段接上，完整才写入并 submit()。
 * 其他人的声音/低置信/过短音频在声纹校验处丢弃：不显示流式文字、不送当前
 * speech provider、不落草稿、不发送（本机流式模型在声纹通过前只做临时候选）。
 *
 * 点「语音命令」后一直挂着直到手动点「停止语音命令」；助手执行任务时继续听
 * （可继续发下一条命令）。语音朗读（HTMLMediaElement）期间为避免回声暂停，
 * 朗读结束后自动恢复；窗口失焦/页面隐藏不再自动停。
 */
window.__ModuleLoader__.load({
  id: 'dsh-continuous-dictation',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'continuousDictation'
    const TARGET_RATE = 16000
    // Short candidate pause for the VAD. It no longer decides to send by itself:
    // a candidate transcript is only sent after the content completeness check.
    const LISTEN_PAUSE_MS = 700
    // Early preview verification only needs the latest few seconds; never keep this
    // rolling buffer growing while voice commands stay armed in silence.
    const PREVIEW_MAX_SAMPLES = 6 * TARGET_RATE
    const VOICEPRINT_CHANNEL = '/dsh-continuous-dictation'
    const ENROLL_SAMPLE_COUNT = 3
    const MAX_SPEECH_SECONDS = 45

    /** Derive hard limits from the speech controller's advertised duration/byte limits. */
    function utteranceBudgetFromCatalog(catalog) {
      const duration = Number(catalog && catalog.maxDurationSeconds)
      const maxSeconds = Number.isFinite(duration) && duration > 0 ? duration : 120
      let maxSamples = Math.floor(maxSeconds * TARGET_RATE)
      const maxAudioBytes = Number(catalog && catalog.maxAudioBytes)
      if (Number.isFinite(maxAudioBytes) && maxAudioBytes > 44) {
        const samplesByBytes = Math.floor(((maxAudioBytes - 44) / 2) * 0.99)
        maxSamples = Math.min(maxSamples, samplesByBytes)
      }
      return {
        maxSeconds: maxSamples / TARGET_RATE,
        maxSamples,
        captureSeconds: Math.max(0.1, Math.min(MAX_SPEECH_SECONDS, maxSamples / TARGET_RATE)),
      }
    }

    function newStreamId() {
      const crypto = window.crypto
      if (crypto && typeof crypto.randomUUID === 'function') return 'dsh-' + crypto.randomUUID()
      return 'dsh-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12)
    }

    function stripGlobalVoiceLead(value) {
      let text = String(value == null ? '' : value).trim()
      const lead = /^(?:(?:嗯+|呃+|额+|啊+|哦+|噢+|那(?:个|么)?|那么|然后|接着|还有|顺便|另外|现在|好的?|行吧?|对的?|请你?|帮我|麻烦你?|给我)[，,、\s]*)/u
      for (let i = 0; i < 24; i++) {
        const next = text.replace(lead, '').trim()
        if (next === text) break
        text = next
      }
      return text
    }

    /** Normalize polite prefixes and "把会话窗口…" word order before matching a switch. */
    function normalizeGlobalSwitchClause(value) {
      let text = stripGlobalVoiceLead(value)
      text = text.replace(
        /^(?:(?:把|将|给)\s*)?(?:(?:当前|这个|那个|我的|我们的|咱们的?)\s*)*(?:(?:会话|对话|聊天)(?:\s*(?:窗口|页面|面板|界面|屏幕))?|绘画窗口)\s*(?=(?:切换到|切到|换到))/u,
        '',
      )
      text = text.replace(/^(?:把|将|给)\s*(?=(?:切换到|切到|换到))/u, '')
      text = text.replace(
        /^(?:切换|换|转)(?:当前|这个|那个)?(?:会话|对话|聊天|绘画)(?:窗口|页面)?\s*(?:到|为|成|至)\s*(.+)$/u,
        '切换到$1',
      )
      return stripGlobalVoiceLead(text)
    }

    /**
     * Interpret direct speech addressed to an existing session, without first
     * asking for a separate "switch to …" command. A leading preposition and a
     * spoken verb plus a punctuation separator (or spaces) delimit the target
     * and the text so ordinary sentences are not stolen.
     */
    function parseSendToSessionCommand(value) {
      const text = String(value == null ? '' : value).trim()
      const lead = text.match(/^(给|对|跟|向|找|和|在|去)\s*(.+)$/u)
      if (!lead) return null
      let rest = lead[2]
      if (lead[1] === '找') rest = rest.replace(/^(?:一下儿?|到)\s*/u, '')
      const speechVerb = '(?:发送(?:一?条|一?个)?(?:消息|信息|话)?(?:说|问)?|发(?:一?条|一?个)?(?:消息|信息|话)?(?:说|问)?|说(?:一?下|一?声|一?句)?(?:话)?|问(?:问|一?下|一?声)?|告诉(?:一?下)?)'
      const match = rest.match(new RegExp('^(.+?)\\s*(?:(?:(?:这个|那个|我的|我们的|咱们的?)\\s*(?:的)?\\s*)?((?:会话|对话|聊天)(?:\\s*(?:窗口|页面))?))?\\s*(?:(里面|里|中|那里|那儿))?\\s*' + speechVerb + '\\s*[：:，,]\\s*(.+)$', 'u'))
      if (!match) return null
      let query = match[1].trim().replace(/^[«「“"'‘]+|[»」”"'’]+$/gu, '').trim()
      query = query.replace(/^我?(?:之前|刚才|刚刚|上次|上一次|前次|先前)(?:提到|说|用|提|讲)?(?:过|到)?(?:的)?(?:那个|这个)?\s*/u, '').trim()
      query = query.replace(/(?:这个|那个)$/u, '').trim()
      const pronounTarget = /^(?:(?:我|你|您|他|她|它|咱|咱们|我们|你们|他们|她们|它们)(?:们|俩|两个|自己|本人)?(?:的)?(?:团队|公司|单位|部门|朋友|家人|同事|老板|客户|群)?|自己|本人|各位|所有人|每个人|别人|对方|大家)$/u
      if (query === '' || pronounTarget.test(query.replace(/\s+/g, ''))) return null
      const prompt = match[4].trim()
      if (prompt === '') return null
      const explicitSession = Boolean(match[2] || match[3])
      return { query, prompt, explicitSession }
    }

    /**
     * Deterministic local commands for the global voice control surface. Anything
     * that is not recognized as a UI action is sent as a normal prompt.
     */
    function interpretGlobalVoiceCommand(raw) {
      const text = String(raw == null ? '' : raw).trim()
      if (text === '') return { kind: 'none' }
      const plain = text.replace(/[。.!！?？]+$/gu, '').replace(/\s+/g, ' ').trim()
      const core = stripGlobalVoiceLead(plain) || plain
      // A spoken explanation may be followed by the actual command in its last
      // sentence. Only accept a non-prompt tail; otherwise keep the whole task.
      const sentences = plain.split(/[。！？!?；;\n]+/u).map(part => stripGlobalVoiceLead(part)).filter(Boolean)
      if (sentences.length > 1) {
        const tail = sentences[sentences.length - 1]
        const tailIntent = interpretGlobalVoiceCommand(tail)
        // A bare switch verb in a later sentence is also common ordinary prose
        // ("…。切换到静音模式。"). Only accept a tail switch that explicitly
        // names a conversation object (会话/对话/聊天… or 绘画窗口) in that sentence.
        if (tailIntent.kind === 'switch-session') {
          if (tailIntent.sessionContext === true && tailIntent.fallbackPrompt !== true) return tailIntent
        } else if (tailIntent.kind !== 'prompt' && tailIntent.kind !== 'none') {
          return tailIntent
        }
      }
      if (/^(?:停止|关闭|退出|结束|别听了|别说了)(?:全局)?(?:语音(?:命令|控制)?|聆听)?$/u.test(core)
        || /^(?:stop|stop listening|stop voice(?: command)?|stop global voice)$/i.test(core)) return { kind: 'stop' }
      if (/^(?:返回|回到)(?:当前)?(?:会话|对话|聊天)(?:页面)?$/u.test(core)
        || /^(?:back to (?:the )?(?:conversation|chat))$/i.test(core)) return { kind: 'panel', panel: null }
      if (/^(?:请|帮我)?\s*(?:打开|进入|去|看看|切换到?)?\s*(?:插件市场|插件商店|插件管理(?:器|页面|页)?|插件页面|插件列表|插件页|插件)$/u.test(core)
        || /^(?:open|show|go to) (?:the )?(?:plugin market|plugin manager|plugins?)(?: page)?$/i.test(core)) {
        return { kind: 'panel', panel: 'plugins' }
      }
      if (/^(?:请|帮我)?\s*(?:打开|进入|去|看看|切换到?)?\s*(?:自动化任务|自动化|定时任务|计划任务|调度|任务列表)(?:页面|页)?$/u.test(core)
        || /^(?:open|show|go to) (?:the )?(?:scheduled tasks|schedules?|automation tasks?)(?: page)?$/i.test(core)) {
        return { kind: 'panel', panel: 'schedules' }
      }
      const newSession = core.match(/^(?:请|帮我)?\s*(?:新建|创建|新开|开)(?:一个|个)?(?:新(?:的)?)?(?:会话|对话|聊天)(?:[，,：:\s]+(.*))?$/u)
        || core.match(/^(?:please\s+)?(?:(?:create|start|open|make)\s+(?:a\s+)?(?:new\s+)?|new\s+)(?:session|conversation|chat)(?:\s*[,:]\s*(.+))?$/i)
      if (newSession) {
        const prompt = newSession[1] && newSession[1].trim() !== '' ? newSession[1].trim() : ''
        // `plain` strips terminal punctuation for matching; keep the user's
        // original wording/punctuation in the prompt by slicing the raw text.
        return prompt !== '' ? { kind: 'new-session', prompt: text.slice(text.indexOf(prompt)).trim() } : { kind: 'new-session' }
      }
      if (/^(?:新会话|新对话|新聊天)$/u.test(core)) return { kind: 'new-session' }
      const directSend = parseSendToSessionCommand(core) || parseSendToSessionCommand(plain)
      if (directSend) {
        const originalPrompt = text.lastIndexOf(directSend.prompt) >= 0
          ? text.slice(text.lastIndexOf(directSend.prompt)).trim()
          : directSend.prompt
        return {
          kind: 'send-to-session',
          query: directSend.query,
          prompt: originalPrompt,
          ...(directSend.explicitSession ? { explicitSession: true } : {}),
        }
      }
      const normalized = normalizeGlobalSwitchClause(core)
      const hasSessionContext = normalized !== core
      const relative = normalized.match(/^(?:请|帮我)?\s*(?:切换到|切到|换到|转到|回到|返回|去|打开|进入)?\s*(上一个|下一个)(?:会话|对话|聊天)?$/u)
      if (relative) return { kind: 'switch-session', relative: true, direction: relative[1] === '上一个' ? -1 : 1 }
      const relativeEn = core.match(/^(?:please\s+)?(?:switch to|go to|open|take me to)\s+(?:the\s+)?(previous|next)\s+(?:session|conversation|chat)$/i)
      if (relativeEn) return { kind: 'switch-session', relative: true, direction: relativeEn[1].toLowerCase() === 'previous' ? -1 : 1 }
      // Only explicit switch verbs may omit a trailing “会话/对话/聊天”.
      // Broad verbs such as “回到…继续分析/去查一下…” must stay ordinary prompts.
      const switchCommand = normalized.match(/^(?:切换到|切到|换到)\s*(.+)$/u)
        || core.match(/^(?:please\s+)?switch\s+to\s+(.+)$/i)
      const openNamed = switchCommand ? null : normalized.match(/^(?:请|帮我)?\s*(?:回到|返回|去|打开|进入)\s*(.+?)(?:会话|对话|聊天)$/u)
      const queryRaw = switchCommand ? switchCommand[1] : (openNamed ? openNamed[1] : '')
      if (queryRaw !== '') {
        const query = queryRaw.trim().replace(/^[«「“"'']+|[»」”"'']+$/gu, '')
          .replace(/(?:这个|那个)?(?:的)?(?:会话|对话|聊天)$/u, '').replace(/\s+(?:session|conversation|chat)$/i, '').trim()
        if (query !== '' && !/^(?:一下|这个|当前|现在)$/u.test(query)) {
          // “打开/回到…会话” is a weaker cue than “切换到…”: if no title
          // matches, the router falls back to sending it as an ordinary prompt.
          return switchCommand
            ? { kind: 'switch-session', query, ...(hasSessionContext ? { sessionContext: true } : {}) }
            : { kind: 'switch-session', query, fallbackPrompt: true }
        }
      }
      return { kind: 'prompt', text }
    }

    /**
     * Turns recognized text into DSH UI/domain actions for the root-level voice
     * surface. It is deliberately DOM-free so the routing rules are testable.
     */
    function createGlobalVoiceRouter(options) {
      const opts = options || {}
      const t = typeof opts.t === 'function' ? opts.t : (key, vars) => key + (vars ? JSON.stringify(vars) : '')
      let queue = Promise.resolve()

      const notify = (key, vars, tone = 'info') => {
        try { if (typeof opts.onStatus === 'function') opts.onStatus(t(key, vars), tone) } catch (_) {}
      }
      const listState = () => {
        try {
          const state = opts.sessions && opts.sessions.list && opts.sessions.list.getSnapshot()
          if (state && Array.isArray(state.ids) && state.byId) return state
        } catch (_) {}
        return { ids: [], byId: {} }
      }
      const currentSessionId = () => {
        const state = listState()
        for (const id of state.ids) {
          const row = state.byId[id]
          if (row && row.retainedBy && Number(row.retainedBy.mainView) > 0) return id
        }
        return undefined
      }
      const titleOf = (id) => {
        const row = listState().byId[id]
        return row && (row.displayTitle || row.title) ? (row.displayTitle || row.title) : id
      }
      const currentWorkspaceId = (sessionId) => {
        if (!sessionId) return undefined
        try {
          const ws = opts.workspaces && opts.workspaces.list && opts.workspaces.list.getSnapshot()
          const item = ws && Array.isArray(ws.items) ? ws.items.find(entry => Array.isArray(entry.sessionIds) && entry.sessionIds.includes(sessionId)) : undefined
          return item && item.workspaceId
        } catch (_) { return undefined }
      }
      const promptInto = (id, text) => opts.sessions.using(id, { source: 'controllerOperation' }, async (reference) => {
        const binding = await reference.ready
        return binding.session.prompt([{ type: 'text', text }], 'queue')
      })
      const ensureAccepted = (result) => {
        if (!result || result.ok !== true) throw new Error((result && result.error && result.error.message) || '语音指令未被会话接受')
      }
      const createSession = async () => {
        const workspaceId = currentWorkspaceId(currentSessionId())
        return opts.sessions.create(workspaceId === undefined ? {} : { workspaceId })
      }
      const sendNew = async (prompt) => {
        notify('globalNewSending')
        const id = await createSession()
        try { opts.uiWorkspace.openSession(id) } catch (_) {}
        if (prompt) {
          ensureAccepted(await promptInto(id, prompt))
          notify('globalNewSent', { title: titleOf(id) })
        } else {
          notify('globalBlankCreated', { title: titleOf(id) })
        }
        return { ok: true, action: prompt ? 'new-session-prompt' : 'new-session', sessionId: id }
      }
      const normalizeSessionKey = (value) => String(value == null ? '' : value).normalize('NFKC').toLowerCase().replace(/\s+/g, '')
      const normalizeSessionMatchKey = (value) => Array.from(String(value == null ? '' : value).normalize('NFKC').toLowerCase())
        .filter(ch => /[\p{L}\p{N}]/u.test(ch))
        .join('')
      const visibleSessions = () => {
        const state = listState()
        let archived = new Set()
        try {
          const ws = opts.workspaces && opts.workspaces.list && opts.workspaces.list.getSnapshot()
          const raw = ws && ws.archivedSessionIds
          archived = raw instanceof Set ? raw : new Set(Array.isArray(raw) ? raw : [])
        } catch (_) {}
        const current = currentSessionId()
        // Only sidebar-visible ordinary sessions are switch targets. The Host
        // list also carries subagent/side records, archived sessions, and
        // non-current blank placeholders; none may be selected by voice.
        const rows = state.ids.map(id => state.byId[id]).filter(row => row
          && row.origin !== 'subagent' && row.origin !== 'side' && !archived.has(row.id)
          && !(row.blank && row.id !== current))
        const recent = [...rows].sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
        return { recent, current }
      }
      const switchSession = async (cmd, options = {}) => {
        const { recent, current } = visibleSessions()
        let target
        if (cmd.relative) {
          const index = recent.findIndex(row => row.id === current)
          if (cmd.direction < 0) target = index >= 0 ? recent[index + 1] : recent[0]
          else target = index > 0 ? recent[index - 1] : undefined
        } else if (!cmd.query) {
          target = recent.find(row => row.id !== current) || recent[0]
        } else {
          const query = normalizeSessionKey(cmd.query)
          const titles = recent.map(row => normalizeSessionKey(row.displayTitle || row.title || row.id))
          const exactMatches = recent.filter((_, index) => titles[index] === query)
          let matches = recent.filter((_, index) => titles[index].includes(query))
          if (options.strict === true) {
            if (exactMatches.length > 1) return { ok: false, action: 'switch-session', reason: 'ambiguous' }
            if (exactMatches.length === 1) matches = exactMatches
            else if (matches.length > 1) return { ok: false, action: 'switch-session', reason: 'ambiguous' }
          }
          if (matches.length === 0) {
            // Exact/substring failed. The user may have spoken a title with
            // homophones or one missing syllable; ask the local Host for a
            // tone-bearing pinyin match among the same visible rows.
            let fuzzy = null
            try {
              if (typeof opts.matchSession === 'function' && !cmd.fallbackPrompt) {
                const found = await opts.matchSession(String(cmd.query), recent.map(row => String(row.displayTitle || row.title || row.id)))
                if (found && found.match && found.match.ambiguous !== true && Number.isInteger(found.match.index)) {
                  fuzzy = recent[found.match.index] || null
                }
              }
            } catch (_) { /* fuzzy lookup is local and optional; exact misses still report */ }
            if (!fuzzy) return { ok: false, action: 'switch-session', reason: 'not-found' }
            target = fuzzy
          } else {
            target = matches.find(row => row.id !== current) || matches[0]
          }
        }
        if (!target) {
          return { ok: false, action: 'switch-session', reason: 'no-session' }
        }
        opts.uiWorkspace.openSession(target.id)
        notify('globalSwitched', { title: titleOf(target.id) })
        return { ok: true, action: 'switch-session', sessionId: target.id }
      }
      const openPanel = (cmd) => {
        if (cmd.panel === 'plugins') {
          let opened = false
          try {
            const nav = typeof opts.getPluginNavigation === 'function' ? opts.getPluginNavigation() : undefined
            if (nav && typeof nav.openList === 'function') { nav.openList(); opened = true }
          } catch (_) {}
          if (!opened) opts.layout.selectPanel('plugins')
          notify('globalOpened', { label: t('globalPluginsLabel') })
        } else if (cmd.panel === null) {
          opts.layout.selectPanel(null)
          notify('globalOpened', { label: t('globalConversationLabel') })
        } else {
          opts.layout.selectPanel(cmd.panel)
          notify('globalOpened', { label: cmd.panel === 'schedules' ? t('globalSchedulesLabel') : cmd.panel })
        }
        return { ok: true, action: 'panel', panel: cmd.panel }
      }
      const sendCurrent = async (text) => {
        const current = currentSessionId()
        if (!current) return sendNew(text)
        notify('globalSending')
        try { opts.uiWorkspace.openSession(current) } catch (_) {}
        ensureAccepted(await promptInto(current, text))
        notify('globalSent', { title: titleOf(current) })
        return { ok: true, action: 'prompt', sessionId: current }
      }

      let pendingTarget = null
      let pendingExpiryTimer = null
      let pendingExpiredAt = 0
      const clearPending = () => {
        pendingTarget = null
        if (pendingExpiryTimer !== null) { clearTimeout(pendingExpiryTimer); pendingExpiryTimer = null }
      }
      const deliverToTarget = async (target, prompt) => {
        const targetId = typeof target === 'string' ? target : target.id
        const stillVisible = visibleSessions().recent.some(row => row.id === targetId)
        if (!stillVisible) {
          notify('globalTargetUnavailable', null, 'error')
          return { ok: false, action: 'send-to-session', reason: 'not-visible' }
        }
        opts.uiWorkspace.openSession(targetId)
        notify('globalSwitched', { title: titleOf(targetId) })
        notify('globalSending')
        ensureAccepted(await promptInto(targetId, prompt))
        notify('globalSent', { title: titleOf(targetId) })
        return { ok: true, action: 'send-to-session', sessionId: targetId }
      }

      const pendingTtl = () => Number.isFinite(opts.pendingTargetTtlMs) ? Math.max(20, opts.pendingTargetTtlMs) : 60000
      const pendingConfirm = /^(?:确认|确定|确认发送|发送|发吧|是的|是|对的?|好|好的|没错|就这个|就是它)(?:吧|呀|啊)?$/u
      const pendingCancel = /^(?:取消|取消发送|算了|不是|不对|不是的|不发|不要发|别发|不用了|否|不要)(?:吧|了)?$/u
      const schedulePendingExpiry = () => {
        if (pendingExpiryTimer !== null) clearTimeout(pendingExpiryTimer)
        const pending = pendingTarget
        pendingExpiryTimer = setTimeout(() => {
          if (pendingTarget !== pending) return
          pendingTarget = null
          pendingExpiryTimer = null
          pendingExpiredAt = Date.now()
          notify('globalTargetExpired')
        }, pendingTtl())
        if (pendingExpiryTimer && typeof pendingExpiryTimer.unref === 'function') pendingExpiryTimer.unref()
      }
      const setPendingTarget = (prompt, candidates) => {
        clearPending()
        pendingExpiredAt = 0
        pendingTarget = { prompt, candidates, at: Date.now() }
        schedulePendingExpiry()
      }
      const pendingSelection = (reply, candidates) => {
        const compactKey = value => normalizeSessionKey(value).replace(/[\p{P}\p{S}]/gu, '')
        const compactReply = compactKey(reply)
        const direct = candidates.filter(item => compactKey(item.title) === compactReply)
        if (direct.length > 0) return direct
        const core = compactReply.replace(/^(?:确认发给|确认是|就是|发给|发送给|选择|选|是|对|就|要|给)+/u, '').replace(/(?:吧|啊|呀|了)$/u, '')
        return core === '' ? [] : candidates.filter(item => compactKey(item.title) === core)
      }
      const handlePendingReply = async (raw) => {
        const reply = String(raw).trim().replace(/[。.!！?？]+$/gu, '').trim()
        const compact = reply.replace(/\s+/g, '')
        if (!pendingTarget) {
          if (pendingExpiredAt !== 0) {
            const recentExpiry = Date.now() - pendingExpiredAt <= 120000
            const wasAnswer = pendingConfirm.test(compact) || pendingCancel.test(compact)
            pendingExpiredAt = 0
            if (recentExpiry && wasAnswer) {
              notify('globalTargetExpired')
              return { ok: true, action: 'target-expired' }
            }
          }
          return null
        }
        if (Date.now() - pendingTarget.at > pendingTtl()) {
          clearPending()
          pendingExpiredAt = Date.now()
          notify('globalTargetExpired')
          if (pendingConfirm.test(compact) || pendingCancel.test(compact)) return { ok: true, action: 'target-expired' }
          return null
        }
        if (pendingCancel.test(compact) || /^(?:不是|不对|别|不要|不用|取消|不发)/u.test(compact)) {
          clearPending()
          notify('globalTargetCancelled')
          return { ok: true, action: 'cancel-target' }
        }
        if (pendingConfirm.test(compact)) {
          if (pendingTarget.candidates.length === 1) {
            const pending = pendingTarget
            clearPending()
            return await deliverToTarget(pending.candidates[0], pending.prompt)
          }
          notify('globalTargetAmbiguous', { titles: pendingTarget.candidates.map(item => item.title).join('、') })
          return { ok: true, action: 'await-target-confirm', reason: 'need-selection' }
        }
        const hits = pendingSelection(reply, pendingTarget.candidates)
        if (hits.length === 1) {
          const pending = pendingTarget
          clearPending()
          return await deliverToTarget(hits[0], pending.prompt)
        }
        if (hits.length > 1) {
          notify('globalTargetAmbiguous', { titles: hits.map(item => item.title).join('、') })
          return { ok: true, action: 'await-target-confirm', reason: 'need-selection' }
        }
        clearPending()
        pendingExpiredAt = 0
        return null
      }

      /**
       * Before treating a generic prompt as current-session text, look for a
       * visible session title explicitly addressed in it. "标题，正文" (including
       * a fuzzy spelling of the title) is a confident direct send. A title men-
       * tioned elsewhere is less clear: hold the text and ask for confirmation.
       */
      const routePromptByMention = async (text) => {
        const { recent } = visibleSessions()
        if (recent.length === 0) return await sendCurrent(text)
        const titles = recent.map(row => String(row.displayTitle || row.title || row.id))
        const lead = stripGlobalVoiceLead(String(text).trim()) || String(text).trim()
        const boundary = lead.match(/^(.{1,120}?)(?:[，,：:、；;]|\s+)\s*(.+)$/u)
        if (boundary) {
          const address = boundary[1].trim().replace(/^@/u, '').replace(/[，,：:、；;。.\s]+$/u, '').trim()
          // Use exactly the host matcher's punctuation-insensitive key for
          // uniqueness. Punctuation-only variants are still competing titles.
          const addressKey = normalizeSessionMatchKey(address)
          const bodyAfterAddress = boundary[2].trim()
          if (addressKey !== '') {
            const titleKeys = titles.map(normalizeSessionMatchKey)
            const exactMatches = recent.filter((_, i) => titleKeys[i] === addressKey)
            if (exactMatches.length === 1) return await deliverToTarget(exactMatches[0], bodyAfterAddress)
            if (exactMatches.length > 1) {
              notify('globalSessionAmbiguous', { query: address }, 'error')
              return { ok: false, action: 'send-to-session', reason: 'ambiguous' }
            }
            const literalMatches = recent.filter((_, i) => titleKeys[i].includes(addressKey))
            if (literalMatches.length === 1) return await deliverToTarget(literalMatches[0], bodyAfterAddress)
            if (literalMatches.length > 1) {
              setPendingTarget(bodyAfterAddress, literalMatches.map(row => ({ id: row.id, title: titleOf(row.id) })))
              notify('globalTargetAmbiguous', { titles: literalMatches.map(row => titleOf(row.id)).join('、') })
              return { ok: true, action: 'await-target-confirm', candidates: literalMatches.map(row => row.id) }
            }
            if (typeof opts.matchSession === 'function') {
              try {
                const found = await opts.matchSession(address, titles)
                const match = found && found.match
                if (match && match.kind === 'pinyin-edit' && match.ambiguous !== true && Number.isInteger(match.index)
                  && (typeof match.score !== 'number' || match.score >= 0.82)) {
                  return await deliverToTarget(recent[match.index], bodyAfterAddress)
                }
                if (match && match.ambiguous === true) {
                  notify('globalSessionAmbiguous', { query: address }, 'error')
                  return { ok: false, action: 'send-to-session', reason: 'ambiguous' }
                }
              } catch (_) {}
            }
          }
        }
        // Not a confident prefix address. If the text literally mentions a
        // visible title, it could be a prompt *about* that session too: ask.
        const compact = normalizeSessionMatchKey
        const body = compact(text)
        const mentions = recent.filter((_, i) => {
          const title = compact(titles[i])
          return title.length >= 2 && body.includes(title)
        })
        if (mentions.length === 0) return await sendCurrent(text)
        setPendingTarget(text, mentions.map(row => ({ id: row.id, title: titleOf(row.id) })))
        if (mentions.length === 1) {
          notify('globalConfirmTarget', { title: titleOf(mentions[0].id) })
          return { ok: true, action: 'await-target-confirm', candidate: mentions[0].id }
        }
        notify('globalTargetAmbiguous', { titles: mentions.map(row => titleOf(row.id)).join('、') })
        return { ok: true, action: 'await-target-confirm', candidates: mentions.map(row => row.id) }
      }

      const execute = async (raw) => {
        let pendingResult
        try {
          pendingResult = await handlePendingReply(raw)
        } catch (error) {
          notify('globalFailed', { message: error && error.message ? error.message : String(error) }, 'error')
          return { ok: false, action: 'pending-target', error: error && error.message ? error.message : String(error) }
        }
        if (pendingResult) return pendingResult
        const cmd = interpretGlobalVoiceCommand(raw)
        if (cmd.kind === 'none') return { ok: true, action: 'none' }
        if (cmd.kind === 'stop') {
          try { if (typeof opts.onStop === 'function') opts.onStop() } catch (_) {}
          return { ok: true, action: 'stop' }
        }
        try {
          if (cmd.kind === 'panel') return openPanel(cmd)
          if (cmd.kind === 'switch-session') {
            const switched = await switchSession(cmd)
            if (!switched.ok && switched.reason === 'not-found') {
              if (cmd.fallbackPrompt) return await sendCurrent(String(raw).trim())
              notify('globalSessionNotFound', { query: cmd.query }, 'error')
            } else if (!switched.ok && switched.reason === 'no-session') {
              if (cmd.fallbackPrompt) return await sendCurrent(String(raw).trim())
              notify('globalNoSessions', null, 'error')
            }
            return switched
          }
          if (cmd.kind === 'send-to-session') {
            // Resolve the named existing session with the same exact + fuzzy
            // title logic as a switch, but require a unique literal target.
            const switched = await switchSession(cmd, { strict: true })
            if (!switched.ok) {
              const failed = { ...switched, action: 'send-to-session' }
              if (switched.reason === 'ambiguous') {
                notify('globalSessionAmbiguous', { query: cmd.query }, 'error')
                return failed
              }
              if (switched.reason === 'not-found') {
                // Without an explicit "会话/对话/聊天/里面" cue this may be an
                // ordinary sentence such as "给妈妈发消息，说我晚点回家".
                // In that case let the current assistant handle the whole task
                // rather than swallowing it as a failed switch.
                if (cmd.explicitSession !== true) return await sendCurrent(String(raw).trim())
                notify('globalSessionNotFound', { query: cmd.query }, 'error')
                return failed
              }
              if (switched.reason === 'no-session') notify('globalNoSessions', null, 'error')
              return failed
            }
            const targetId = switched.sessionId
            notify('globalSending')
            ensureAccepted(await promptInto(targetId, cmd.prompt))
            notify('globalSent', { title: titleOf(targetId) })
            return { ok: true, action: 'send-to-session', sessionId: targetId }
          }
          if (cmd.kind === 'new-session') return await sendNew(cmd.prompt || '')
          if (cmd.kind === 'prompt') return await routePromptByMention(cmd.text)
          return { ok: true, action: 'none' }
        } catch (error) {
          notify('globalFailed', { message: error && error.message ? error.message : String(error) }, 'error')
          return { ok: false, action: cmd.kind, error: error && error.message ? error.message : String(error) }
        }
      }
      return {
        execute,
        handle(raw) {
          const next = () => execute(raw)
          queue = queue.then(next, next)
          return queue
        },
        clearPending,
      }
    }

    /* ------------------------------------------------------------------ *
     * Localisation
     * ------------------------------------------------------------------ */

    const ZH = {
      trigger: '语音命令',
      startAria: '开始语音命令：只识别已登记的我的声音，实时转写，说完自动发送',
      stopAria: '停止语音命令',
      starting: '正在启动并加载本地模型（首次约几秒）…',
      listeningHint: '在听 · 只认我的声音 · 边说边识别，说完自动发送',
      hearing: '听到：{text}',
      streamingStartFailed: '流式识别启动失败：{message}',
      streamingFeedFailed: '流式识别中断：{message}',
      recognizing: '正在识别并自动发送…',
      waitReply: '正在提交上一条 · 稍候继续聆听',
      waitAudio: '已暂停 · 等语音回复播完后自动恢复',
      inserted: '已插入并提交发送（{n} 字，由 DSH 完成发送）',
      sendFailed: '已填入草稿，但自动发送失败：{message}',
      empty: '没听清（空结果），继续说吧',
      failed: '识别失败：{message}',
      writing: '草稿正在变化，稍后自动插入并发送…',
      notReady: '当前识别器未就绪：{name}（{phase}）',
      noProvider: '没有可用的语音识别器',
      serviceUnavailable: '语音识别服务不可用：{message}',
      micDenied: '麦克风权限被拒绝，请允许使用麦克风后重试',
      micMissing: '找不到可用的麦克风',
      micOpenFailed: '无法打开麦克风：{message}',
      focusLost: '窗口失去焦点，语音命令已停止',
      pageHidden: '页面已隐藏，语音命令已停止',
      cancelled: '已停止语音命令',
      voiceCheck: '正在检查本机声纹…',
      voiceRetry: '重试声纹检查',
      voiceMissing: '先登记你的声纹：独自读 3 句，只识别你的声音',
      voiceNotEnrolled: '声纹尚未登记，已停止语音命令；请先登记声纹',
      enrollButton: '登记我的声纹',
      enrollAria: '开始登记我的声纹：独自读 3 句，只接收并保存你的声纹',
      enrollPrompt: '请独自朗读，停顿后自动收声 · 第 {n}/3 句：{prompt}',
      prompt1: '我是这个账号的唯一使用者，请只识别我一个人的声音。',
      prompt2: '今天由我用语音发送命令，请不要记录其他人的声音。',
      prompt3: '请记住我的声纹，只允许我本人使用语音命令。',
      enrollSubmitting: '正在提取声纹…',
      enrollSaved: '声纹已登记：之后只接收你的声音 · 点「语音命令」开始',
      enrollFailed: '声纹登记失败：{message}',
      enrollInconsistent: '三次录音的声音不一致，可能混入了其他人的声音，请独自重录。',
      cancelEnroll: '取消登记声纹',
      reEnroll: '重录声纹',
      reEnrollAria: '重新登记我的声纹',
      voiceIgnoredOther: '没对上你的声纹（{score}/{threshold}），未送识别；是你请再说一遍',
      voiceIgnoredLow: '声纹分 {score} 略低（门槛 {threshold}），未送识别；再说一遍试试',
      voiceIgnoredShort: '声音太短，已忽略（未送识别）',
      voiceCheckFailed: '声纹校验失败：{message}',
      voiceUnavailable: '声纹服务不可用：{message}',
      tooLong: '这段语音超过安全时长/大小上限，已取消；请分句后再说一次',
      globalTrigger: '全局语音',
      globalStop: '停止全局语音',
      globalAria: '开启全局语音控制：跨会话持续聆听，可用语音新建或切换会话、打开插件市场或自动化任务',
      globalListening: '全局语音 · 在听',
      globalHelp: '可说「新建会话」「切换到…会话」「打开插件市场」「打开自动化任务」',
      globalSending: '正在发送到当前会话…',
      globalSent: '已发送到「{title}」',
      globalNewSending: '正在新建会话并发送…',
      globalNewSent: '已在新会话「{title}」中发送',
      globalBlankCreated: '已新建会话「{title}」',
      globalOpened: '已打开{label}',
      globalSwitched: '已切换到「{title}」',
      globalSessionNotFound: '没找到匹配「{query}」的会话，仍在当前页面',
      globalSessionAmbiguous: '有多个会话匹配「{query}」，没有发送；请把目标名说得更具体',
      globalConfirmTarget: '你是要发给「{title}」吗？说「确认」发送，说「取消」不发',
      globalTargetAmbiguous: '你提到了多个会话：{titles}。请再说一遍要发给哪一个；说「取消」不发',
      globalTargetCancelled: '已取消，没有发送',
      globalTargetExpired: '确认已超时，没有发送',
      globalTargetUnavailable: '目标会话已归档或不可见，没有发送',
      globalNoSessions: '没有可切换的会话',
      globalFailed: '语音操作失败：{message}',
      globalWorking: '正在处理：{text}',
      globalPluginsLabel: '插件页（含插件市场入口）',
      globalSchedulesLabel: '自动化任务页',
      globalConversationLabel: '会话',
      dismiss: '关闭',
      glossaryCorrected: '已按术语表校正：{pairs}',
    }

    const EN = {
      trigger: 'Voice command',
      startAria: 'Start voice commands: only your enrolled voice is accepted; live transcription, sends when the sentence is complete',
      stopAria: 'Stop voice commands',
      starting: 'Starting and loading local models (first time can take a few seconds)…',
      listeningHint: 'Listening · only your voice · live transcription, sends when complete',
      hearing: 'Hearing: {text}',
      streamingStartFailed: 'Streaming recogniser failed to start: {message}',
      streamingFeedFailed: 'Streaming recogniser interrupted: {message}',
      recognizing: 'Recognising and sending…',
      waitReply: 'Sending the previous command · listening resumes right after',
      waitAudio: 'Paused · resumes after the spoken reply ends',
      inserted: 'Inserted and submitted for sending ({n} characters; delivery is handled by DSH)',
      sendFailed: 'Inserted into the draft, but automatic send failed: {message}',
      empty: 'Nothing was recognised; keep speaking',
      failed: 'Transcription failed: {message}',
      writing: 'Draft is changing; it will be inserted and sent automatically…',
      notReady: 'The selected recogniser is not ready: {name} ({phase})',
      noProvider: 'No speech recogniser is available',
      serviceUnavailable: 'Speech recognition is unavailable: {message}',
      micDenied: 'Microphone permission was denied; allow microphone access and retry',
      micMissing: 'No usable microphone was found',
      micOpenFailed: 'Could not open the microphone: {message}',
      focusLost: 'Window lost focus; voice commands stopped',
      pageHidden: 'Page hidden; voice commands stopped',
      cancelled: 'Voice commands stopped',
      voiceCheck: 'Checking the local voiceprint…',
      voiceRetry: 'Retry voiceprint check',
      voiceMissing: 'Enroll your voiceprint first: read 3 sentences alone; only your voice will be accepted',
      voiceNotEnrolled: 'Voiceprint is not enrolled; voice commands stopped. Enroll first.',
      enrollButton: 'Enroll my voice',
      enrollAria: 'Enroll my voiceprint: read 3 sentences alone; only your voiceprint will be saved',
      enrollPrompt: 'Read alone, then pause · sentence {n}/3: {prompt}',
      prompt1: 'I am the only user of this account. Please recognize only my voice.',
      prompt2: 'Today I will send commands with my voice. Do not record other people.',
      prompt3: 'Remember my voiceprint. Only I may use voice commands.',
      enrollSubmitting: 'Extracting voiceprint…',
      enrollSaved: 'Voiceprint enrolled: only your voice will be accepted · click “Voice command” to start',
      enrollFailed: 'Voiceprint enrollment failed: {message}',
      enrollInconsistent: 'The three recordings do not sound like the same person. Re-record alone.',
      cancelEnroll: 'Cancel enrollment',
      reEnroll: 'Re-enroll voiceprint',
      reEnrollAria: 'Re-enroll my voiceprint',
      voiceIgnoredOther: 'Voiceprint miss ({score}/{threshold}); not sent. Repeat if this was you.',
      voiceIgnoredLow: 'Voiceprint score {score} is just below {threshold}; not sent. Try again.',
      voiceIgnoredShort: 'Audio too short; ignored (not sent for recognition)',
      voiceCheckFailed: 'Voiceprint verification failed: {message}',
      voiceUnavailable: 'Voiceprint service unavailable: {message}',
      tooLong: 'Utterance exceeded the safe length/size limit and was discarded; please say it in shorter sentences',
      globalTrigger: 'Global voice',
      globalStop: 'Stop global voice',
      globalAria: 'Start global voice control: stay listening across sessions to create or switch sessions and open plugins, the plugin market, or scheduled tasks',
      globalListening: 'Global voice · listening',
      globalHelp: 'Say “new session”, “switch to …”, “open plugin market”, or “open scheduled tasks”',
      globalSending: 'Sending to the current session…',
      globalSent: 'Sent to “{title}”',
      globalNewSending: 'Creating a new session and sending…',
      globalNewSent: 'Sent in new session “{title}”',
      globalBlankCreated: 'Created new session “{title}”',
      globalOpened: 'Opened {label}',
      globalSwitched: 'Switched to “{title}”',
      globalSessionNotFound: 'No session matched “{query}”; staying on the current page',
      globalSessionAmbiguous: 'Several sessions matched “{query}”; nothing was sent. Please be more specific',
      globalConfirmTarget: 'Send this to “{title}”? Say “confirm” to send or “cancel” not to send',
      globalTargetAmbiguous: 'You mentioned several sessions: {titles}. Say which one to send to, or “cancel”',
      globalTargetCancelled: 'Cancelled; nothing was sent',
      globalTargetExpired: 'Confirmation timed out; nothing was sent',
      globalTargetUnavailable: 'The target session is archived or no longer visible; nothing was sent',
      globalNoSessions: 'There are no sessions to switch to',
      globalFailed: 'Voice action failed: {message}',
      globalWorking: 'Working on: {text}',
      globalPluginsLabel: 'Plugins (includes the plugin market)',
      globalSchedulesLabel: 'Scheduled tasks',
      globalConversationLabel: 'conversation',
      dismiss: 'Dismiss',
      glossaryCorrected: 'Glossary corrections: {pairs}',
    }

    /* ------------------------------------------------------------------ *
     * Small pure helpers (exported as __test so the same code is tested)
     * ------------------------------------------------------------------ */

    function encodeWave16k(samples) {
      const bytes = new Uint8Array(44 + samples.length * 2)
      const view = new DataView(bytes.buffer)
      const text = (at, value) => { for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i) }
      text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE'); text(12, 'fmt ')
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
      view.setUint32(24, TARGET_RATE, true); view.setUint32(28, TARGET_RATE * 2, true)
      view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data')
      view.setUint32(40, samples.length * 2, true)
      for (let i = 0; i < samples.length; i++) {
        const value = Math.max(-1, Math.min(1, samples[i]))
        view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
      }
      return bytes
    }

    function bytesToBase64(bytes) {
      let text = ''
      for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192))
      return btoa(text)
    }

    /** Linear interpolation is adequate for speech; at 16 kHz the input is already exact. */
    function toTargetRate(samples, rate) {
      if (rate === TARGET_RATE) return samples
      const length = Math.max(1, Math.floor(samples.length * TARGET_RATE / rate))
      const out = new Float32Array(length)
      const step = rate / TARGET_RATE
      const last = samples.length - 1
      for (let i = 0; i < length; i++) {
        const pos = i * step
        const i0 = Math.floor(pos)
        const frac = pos - i0
        const a = samples[Math.min(i0, last)]
        const b = samples[Math.min(i0 + 1, last)]
        out[i] = a + (b - a) * frac
      }
      return out
    }

    function concatFloat32(chunks) {
      let total = 0
      for (const chunk of chunks) total += chunk.length
      const out = new Float32Array(total)
      let at = 0
      for (const chunk of chunks) { out.set(chunk, at); at += chunk.length }
      return out
    }

    /** PCM16 little-endian base64 without a WAV header (what the streaming Host API expects). */
    function float32ToPcm16Base64(samples) {
      const bytes = new Uint8Array(samples.length * 2)
      const view = new DataView(bytes.buffer)
      for (let i = 0; i < samples.length; i += 1) {
        const value = Math.max(-1, Math.min(1, samples[i]))
        view.setInt16(i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
      }
      return bytesToBase64(bytes)
    }

    /**
     * Content-based end-of-turn cue, used only after a short VAD candidate pause.
     * We intentionally do NOT send just because N seconds of silence elapsed:
     *  - a trailing comma / connector / function word means "still going", even if ASR
     *    appended a full stop to the clipped audio;
     *  - a sentence-final question particle or ordinary final word reads as complete.
     * The heuristic is deliberately conservative about ending mid-clause; a safety
     * fallback (max utterance duration) still exists in the controller.
     */
    const INCOMPLETE_TAIL = /(?:的|地|得|和|与|及|或|跟|同|而|但|但是|不过|因为|所以|如果|要是|那么|然后|而且|并且|或者|还有|以及|比如|例如|像是|把|被|给|让|向|从|到|在|于|为|是|有|想|要|请|帮|帮我|给我|这个|那个|这些|那些|这样|那样|一个|一种|一些|几个|什么|怎么|为什么|哪|哪里|哪个|谁|多少|几|第|之|的时候|的话|等|等等|呃|嗯|额)$/
    function isLikelyComplete(text) {
      let t = String(text || '').trim()
      if (!t) return false
      if (/[，,、；;：:]$/.test(t)) return false
      t = t.replace(/[。！？!?…\s"'“”‘’]+$/g, '')
      if (t.length < 2) return false
      if (/^(好的|好吧|行吧|是啊|对的|好吧)$/.test(t)) return true
      if (/[吗呢吧嘛么哈呀啊哦哇呐啦]$/.test(t)) return true
      if (INCOMPLETE_TAIL.test(t)) return false
      return true
    }

    /** When an incomplete candidate is carried over, drop an ASR-added full stop; keep commas. */
    function carryIncompleteText(text) {
      return String(text || '').trim().replace(/[。！？!?…]+$/g, '').trim()
    }

    /**
     * The acoustic SER model can answer NEUTRAL for naturalistic anger. Add a
     * conservative generic text-anger cue so clear expressions are not labelled
     * calm. Returns 'angry' or null; this is a rough hint, not a lie detector.
     */
    function inferTextAnger(text) {
      const t = String(text || '')
      let score = 0
      if (/我(?:现在|就是|真的|真|很|好|太|特别|超级|十分|非常|实在|有点|有一点|真他妈的|他妈的|他妈){0,3}(?:生气|愤怒|火大|气炸|气死|恼火|烦死)/.test(t)) score += 4
      if (/(?:气死我了|气死了|太气人|气炸了|无语了|服了|受够了|受不了了|烦死了)/.test(t)) score += 4
      if (/(?:无语|受够|受不了|烦死|烦人|离谱|荒唐|胡扯|瞎搞|乱来|敷衍|搞什么|什么玩意|凭什么|他妈|妈的|tmd|fuck|shit|pissed|furious|angry)/i.test(t)) score += 2
      const excls = (t.match(/[!！]/g) || []).length
      if (excls >= 2) score += 2
      else if (excls === 1) score += 1
      if (/[?？]/.test(t) && /(?:有没有|会不会|是不是|到底)/.test(t)) score += 1
      return score >= 3 ? 'angry' : null
    }

    /** Audio model first; a clear text-anger cue overrides only its neutral/unknown/missing result. */
    function resolveEmotion(audioEmotion, text) {
      const textAnger = inferTextAnger(text)
      if (textAnger === 'angry') {
        if (!audioEmotion || audioEmotion.label === 'neutral' || audioEmotion.label === 'unknown') {
          return { ...(audioEmotion || {}), label: 'angry', zh: '愤怒', source: 'text' }
        }
      }
      return audioEmotion
    }

    function errorMessage(error) {
      if (error === undefined || error === null) return '未知错误'
      if (typeof error === 'string') return error
      if (typeof error.message === 'string' && error.message !== '') return error.message
      if (typeof error.reason === 'string' && error.reason !== '') return error.reason
      try { return JSON.stringify(error).slice(0, 300) } catch (_) { return String(error) }
    }

    function remoteErrorText(error) {
      if (error === undefined || error === null) return '未知错误'
      const details = error.details || {}
      const code = details.code || error.code || ''
      const message = typeof error.message === 'string' && error.message !== '' ? error.message : ''
      return message || String(code) || '未知错误'
    }

    function voiceErrorCode(error) {
      if (!error || typeof error !== 'object') return ''
      return (typeof error.code === 'string' && error.code)
        || (error.details && typeof error.details.code === 'string' && error.details.code)
        || ''
    }

    /** Minimal client for the local voiceprint RPC channel exposed by index.js. */
    function createVoiceRpc(connection) {
      return async (endpoint, payload = {}, signal) => {
        let raw
        try {
          raw = await connection.rpc.call(VOICEPRINT_CHANNEL, endpoint, payload, signal)
        } catch (error) {
          const failure = new Error(errorMessage(error))
          failure.code = 'voiceprint/transport'
          throw failure
        }
        if (!raw || typeof raw !== 'object' || raw.ok !== true) {
          const info = raw && typeof raw === 'object' && raw.error && typeof raw.error === 'object' ? raw.error : {}
          const failure = new Error(
            typeof info.message === 'string' && info.message !== '' ? info.message : '声纹服务返回失败',
          )
          failure.code = typeof info.code === 'string' && info.code !== '' ? info.code : 'voiceprint/rpc'
          throw failure
        }
        return raw.value
      }
    }

    /** Prefer the optional local dialect ASR when explicitly enabled, else use DSH speech. */
    function createDialectAwareTranscriber(options = {}) {
      const abortedResult = () => ({
        ok: false,
        error: { code: 'dialect/aborted', message: '语音识别已取消' },
      })
      return async (request, signal) => {
        if (signal && signal.aborted) return abortedResult()
        const audioBase64 = request && typeof request.audioBase64 === 'string' ? request.audioBase64 : ''
        let attemptedLocal = false
        if (audioBase64 !== '' && typeof options.dialectStatus === 'function' && typeof options.dialectTranscribe === 'function') {
          try {
            const state = await options.dialectStatus(signal)
            if (signal && signal.aborted) return abortedResult()
            attemptedLocal = true
            if (state && state.enabled === true) {
              if (state.available === true) {
                const result = await options.dialectTranscribe(audioBase64, signal)
                if (signal && signal.aborted) return abortedResult()
                if (result && result.enabled !== false && typeof result.text === 'string' && result.text.trim() !== '') {
                  try { if (typeof options.onDialectUsed === 'function') options.onDialectUsed() } catch (_) {}
                  return { ok: true, value: { text: result.text } }
                }
              }
            }
          } catch (_) {
            // A cancelled local request must never start a fallback request
            // (which may be a cloud provider). Otherwise fall back to DSH.
            if (signal && signal.aborted) return abortedResult()
            attemptedLocal = true
          }
        }
        if (signal && signal.aborted) return abortedResult()
        if (attemptedLocal) {
          try { if (typeof options.onDialectFallback === 'function') options.onDialectFallback() } catch (_) {}
        }
        return options.defaultTranscribe(request, signal)
      }
    }

    /* ------------------------------------------------------------------ *
     * Energy VAD segmenter
     * ------------------------------------------------------------------ */

    class SpeechSegmenter {
      constructor(options) {
        this.rate = options.sampleRate
        this.onSegment = options.onSegment
        this.onLevel = options.onLevel || null
        this.frameSize = Math.max(1, Math.round(this.rate * 0.02))
        this.pauseSamples = Math.round(options.pauseMs * this.rate / 1000)
        this.preSamples = Math.round(options.preRollMs * this.rate / 1000)
        this.tailSamples = Math.round(200 * this.rate / 1000)
        this.minVoicedSamples = Math.round(options.minSpeechMs * this.rate / 1000)
        this.minVoicedFrames = Math.max(1, Math.ceil(this.minVoicedSamples / this.frameSize))
        this.maxSamples = Math.round(options.maxSeconds * this.rate)
        this.pending = new Float32Array(this.frameSize)
        this.pendingLength = 0
        this.preBlocks = []
        this.preLength = 0
        this.blocks = []
        this.length = 0
        this.lastVoiceAt = 0
        this.silence = 0
        this.voicedFrames = 0
        this.speechRun = 0
        this.noise = 0.004
        this.lastLevelAt = 0
        this.speaking = false
        this._frame = this._frame.bind(this)
      }

      push(chunk) {
        let offset = 0
        while (offset < chunk.length) {
          const take = Math.min(this.frameSize - this.pendingLength, chunk.length - offset)
          this.pending.set(chunk.subarray(offset, offset + take), this.pendingLength)
          this.pendingLength += take
          offset += take
          if (this.pendingLength === this.frameSize) {
            const frame = this.pending
            this.pending = new Float32Array(this.frameSize)
            this.pendingLength = 0
            this._frame(frame)
          }
        }
      }

      _frame(frame) {
        let sum = 0
        for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i]
        const rms = Math.sqrt(sum / frame.length)
        const now = Date.now()
        if (this.onLevel && now - this.lastLevelAt >= 80) {
          this.lastLevelAt = now
          this.onLevel(rms)
        }
        const threshold = Math.max(0.006, Math.min(0.06, this.noise * 2.5))

        if (!this.speaking) {
          if (rms < threshold) this.noise = Math.max(0.001, this.noise * 0.97 + rms * 0.03)
          this.preBlocks.push(frame.slice())
          this.preLength += frame.length
          while (this.preBlocks.length > 1 && this.preLength > this.preSamples) {
            this.preLength -= this.preBlocks.shift().length
          }
          if (rms > threshold) this.speechRun += 1
          else this.speechRun = 0
          if (this.speechRun >= 3) {
            this.speaking = true
            this.blocks = this.preBlocks.slice()
            this.length = this.preLength
            this.lastVoiceAt = this.length
            this.silence = 0
            this.voicedFrames = 3
            this.preBlocks = []
            this.preLength = 0
            this.speechRun = 0
          }
          return
        }

        this.blocks.push(frame.slice())
        this.length += frame.length
        if (rms > threshold) {
          this.lastVoiceAt = this.length
          this.silence = 0
          this.voicedFrames += 1
        } else {
          this.silence += frame.length
        }
        if (this.silence >= this.pauseSamples) this.finish()
        else if (this.length >= this.maxSamples) this.finish()
      }

      finish() {
        const keep = Math.min(this.length, this.lastVoiceAt + this.tailSamples)
        // Count only genuinely voiced frames: `lastVoiceAt` includes the 300 ms pre-roll and
        // is a position, not a speech-duration counter.
        const enough = this.voicedFrames >= this.minVoicedFrames
        let segment = null
        if (enough && keep > 0) {
          segment = new Float32Array(keep)
          let offset = 0
          for (const block of this.blocks) {
            if (offset >= keep) break
            const take = Math.min(block.length, keep - offset)
            segment.set(block.subarray(0, take), offset)
            offset += take
          }
        }
        this.speaking = false
        this.blocks = []
        this.length = 0
        this.lastVoiceAt = 0
        this.silence = 0
        this.voicedFrames = 0
        this.speechRun = 0
        this.preBlocks = []
        this.preLength = 0
        if (segment !== null) {
          try { this.onSegment(segment, this.rate) } catch (error) {
            console.error('[continuous-dictation] onSegment failed', error)
          }
        }
      }
    }

    /* ------------------------------------------------------------------ *
     * Microphone capture: Web Audio raw samples → segmenter
     * ------------------------------------------------------------------ */

    class ContinuousCapture {
      constructor(options) {
        this.options = options
        this.stopped = false
        this.active = false
        this.stream = null
        this.context = null
        this.source = null
        this.node = null
      }

      async start() {
        if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
          throw new Error('此环境不支持麦克风录音')
        }
        let stream
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
              channelCount: 1,
            },
            video: false,
          })
        } catch (error) {
          if (error && error.name === 'NotAllowedError') throw new Error('DSH_MIC_DENIED')
          if (error && (error.name === 'NotFoundError' || error.name === 'OverconstrainedError')) throw new Error('DSH_MIC_MISSING')
          throw new Error('DSH_MIC_FAILED:' + errorMessage(error))
        }
        if (this.stopped) { stream.getTracks().forEach(track => track.stop()); return }
        this.stream = stream
        try {
          let context
          try { context = new AudioContext({ sampleRate: TARGET_RATE }) }
          catch (_) { context = new AudioContext() }
          this.context = context
          const rate = context.sampleRate || TARGET_RATE
          const segmenter = new SpeechSegmenter({
            sampleRate: rate,
            pauseMs: this.options.pauseMs,
            preRollMs: this.options.preRollMs,
            minSpeechMs: this.options.minSpeechMs,
            maxSeconds: this.options.maxSeconds,
            onSegment: this.options.onSegment,
            onLevel: this.options.onLevel,
          })
          this.segmenter = segmenter
          this.source = context.createMediaStreamSource(stream)
          const node = context.createScriptProcessor(2048, 1, 1)
          this.node = node
          node.onaudioprocess = (event) => {
            if (this.stopped) return
            const chunk = event.inputBuffer.getChannelData(0)
            try {
              if (typeof this.options.onAudio === 'function') this.options.onAudio(chunk, rate)
            } catch (error) {
              console.error('[continuous-dictation] streaming audio callback failed', error)
            }
            try { segmenter.push(chunk) } catch (error) {
              console.error('[continuous-dictation] audio callback failed', error)
            }
          }
          this.source.connect(node)
          node.connect(context.destination)
          try { await context.resume() } catch (_) { /* Electron may already be running */ }
          if (this.stopped) { this.stop(); return }
          this.active = true
        } catch (error) {
          this.stop()
          throw error
        }
      }

      stop() {
        if (this.stopped) return
        this.stopped = true
        this.active = false
        try { if (this.node) { this.node.onaudioprocess = null; this.node.disconnect() } } catch (_) { /* already gone */ }
        try { if (this.source) this.source.disconnect() } catch (_) { /* already gone */ }
        try { if (this.stream) this.stream.getTracks().forEach(track => track.stop()) } catch (_) { /* already gone */ }
        try { if (this.context && this.context.state !== 'closed') void this.context.close().catch(() => {}) } catch (_) { /* already closed */ }
        this.node = null
        this.source = null
        this.stream = null
        this.context = null
        this.segmenter = null
      }
    }

    /* ------------------------------------------------------------------ *
     * Audio activity: is any HTML media element currently playing?
     * Used to pause while assistant reply audio is playing.
     * ------------------------------------------------------------------ */

    function createAudioActivity() {
      let snapshot = { active: false }
      const listeners = new Set()
      const tracked = new Set()
      const hooked = new Set()
      const mediaEvents = ['play', 'playing', 'pause', 'ended', 'emptied', 'error', 'volumechange']

      const compute = () => {
        let active = false
        for (const el of [...tracked]) {
          // Muted or silent HTML media is not speech; do not pause for it.
          if (el.ended || el.paused || el.muted || el.volume === 0) tracked.delete(el)
          else active = true
        }
        if (active !== snapshot.active) {
          snapshot = { active }
          for (const listener of [...listeners]) {
            try { listener() } catch (_) { /* listener isolation */ }
          }
        }
      }

      /** Detached Audio elements may not reach document-level capture listeners,
       *  so play() is also observed directly. */
      const onElementEvent = (event) => {
        const el = event.target
        if (!el || typeof el.paused !== 'boolean' || typeof el.play !== 'function') return
        if ((event.type === 'play' || event.type === 'playing' || event.type === 'volumechange')
          && !el.paused && !el.muted && el.volume > 0) tracked.add(el)
        compute()
      }
      const hook = (el) => {
        if (hooked.has(el)) return
        hooked.add(el)
        for (const type of mediaEvents) el.addEventListener(type, onElementEvent)
      }
      const onDocumentEvent = (event) => {
        const el = event.target
        if (!el || typeof el.paused !== 'boolean' || typeof el.play !== 'function') return
        hook(el)
        if ((event.type === 'play' || event.type === 'playing' || event.type === 'volumechange')
          && !el.paused && !el.muted && el.volume > 0) tracked.add(el)
        compute()
      }

      for (const type of mediaEvents) document.addEventListener(type, onDocumentEvent, true)

      const media = typeof HTMLMediaElement !== 'undefined' ? HTMLMediaElement : null
      const originalPlay = media === null ? null : media.prototype.play
      const patchedPlay = media === null ? null : function (...args) {
        let result
        try {
          hook(this)
          tracked.add(this)
          compute()
        } catch (_) { /* never interfere with playback */ }
        result = originalPlay.apply(this, args)
        try {
          if (!this.paused && !this.muted && this.volume > 0) tracked.add(this)
          compute()
        } catch (_) { /* never interfere with playback */ }
        return result
      }
      if (media !== null) media.prototype.play = patchedPlay

      return {
        getSnapshot: () => snapshot,
        subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
        dispose: () => {
          for (const type of mediaEvents) document.removeEventListener(type, onDocumentEvent, true)
          if (media !== null && media.prototype.play === patchedPlay) media.prototype.play = originalPlay
          for (const el of hooked) for (const type of mediaEvents) el.removeEventListener(type, onElementEvent)
          hooked.clear()
          listeners.clear()
          tracked.clear()
        },
      }
    }

    /* ------------------------------------------------------------------ *
     * Controller: one per session-scope component
     * ------------------------------------------------------------------ */

    class DictationController {
      constructor(env, services) {
        this.env = env
        this.services = services
        this.listeners = new Set()
        this.snapshot = {
          enabled: false, phase: 'off', message: '', error: null,
          busy: 0, level: 0, lastText: '', provider: '',
          voiceprint: 'loading', voiceError: '', enrolling: false,
          enrollIndex: 0, enrollSubmitting: false, interimText: '', heldText: '',
          globalStatus: '', globalTone: 'info', lastCorrections: [],
        }
        this.on = false
        this.mode = null
        this.epoch = 0
        this.capture = null
        this.pendingStart = null
        this.busy = 0
        this.abort = null
        this.chain = Promise.resolve()
        this.pendingTexts = []
        this.timer = null
        this.notBefore = 0
        this.catalog = null
        this.enrollSamples = []
        this.enrollSubmitting = false
        this.voiceInit = false
        this.voiceLoading = false
        this.prevRunning = !!env.current.running
        this.prevAudio = !!(env.current.audio && env.current.audio.active)
        this.utteranceAudio = []
        this.utteranceText = ''
        this.streamReady = false
        this.streamBuffer = []
        this.streamBufferLen = 0
        this.streamChain = Promise.resolve()
        this.streamGen = 0
        this.streamId = ''
        this.utteranceSeq = 0
        this.utteranceBudget = utteranceBudgetFromCatalog({ maxDurationSeconds: 120, maxAudioBytes: 4 * 1024 * 1024 })
        this.voiceConfirmed = false
        this.streamText = ''
        this.previewAudio = []
        this.previewSamples = 0
        this.previewTotalSamples = 0
        this.nextPreviewVerifyAt = 16000
        this.previewVerifyInFlight = false
        this.resultSink = null
        this.subscribe = (listener) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
        this.getSnapshot = () => this.snapshot
      }

      set(patch) {
        let changed = false
        for (const key of Object.keys(patch)) {
          if (this.snapshot[key] !== patch[key]) { changed = true; break }
        }
        if (!changed) return
        this.snapshot = { ...this.snapshot, ...patch }
        for (const listener of [...this.listeners]) {
          try { listener() } catch (_) { /* listener isolation */ }
        }
      }

      hasWork() {
        return this.capture !== null || this.pendingStart !== null || this.busy > 0 || this.pendingTexts.length > 0
      }

      cancelWork() {
        this.epoch += 1
        if (this.abort) { try { this.abort.abort() } catch (_) {} this.abort = null }
        if (this.capture) { try { this.capture.stop() } catch (_) {} this.capture = null }
        this.pendingStart = null
        this.busy = 0
        this.pendingTexts = []
        this.chain = Promise.resolve()
        this.clearUtterance()
      }

      scheduleStreamReset() {
        const streaming = this.services && this.services.streaming
        if (!streaming) return
        const streamId = this.streamId
        const chain = this.streamChain || Promise.resolve()
        this.streamChain = chain
          .then(() => streaming.reset(streamId))
          .catch((error) => { console.error('[continuous-dictation] streaming reset failed', error) })
      }

      /**
       * End the current utterance. `keepStream` is used after a successful send:
       * capture is still running, so the next utterance must remain streamable
       * while the Host recogniser is reset for it.
       */
      clearUtterance(keepStream = false) {
        const streaming = this.streamReady
        this.streamGen += 1
        this.utteranceSeq += 1
        this.utteranceAudio = []
        this.utteranceText = ''
        this.voiceConfirmed = false
        this.streamText = ''
        this.streamBuffer = []
        this.streamBufferLen = 0
        this.previewAudio = []
        this.previewSamples = 0
        this.previewTotalSamples = 0
        this.nextPreviewVerifyAt = 16000
        this.previewVerifyInFlight = false
        this.streamReady = keepStream === true && streaming === true
        this.scheduleStreamReset()
        this.set({ interimText: '', heldText: '' })
      }

      /** Discard this utterance but keep listening/streaming (e.g. voiceprint miss or empty ASR result). */
      discardUtterance() {
        this.streamGen += 1
        this.utteranceSeq += 1
        this.utteranceAudio = []
        this.utteranceText = ''
        this.voiceConfirmed = false
        this.streamText = ''
        this.streamBuffer = []
        this.streamBufferLen = 0
        this.previewAudio = []
        this.previewSamples = 0
        this.previewTotalSamples = 0
        this.nextPreviewVerifyAt = 16000
        this.previewVerifyInFlight = false
        this.scheduleStreamReset()
        this.set({ interimText: '', heldText: '' })
      }

      init() {
        if (this.voiceInit) return
        this.voiceInit = true
        void this.refreshVoiceprint()
      }

      async refreshVoiceprint() {
        if (this.voiceLoading) return this.snapshot.voiceprint
        this.voiceLoading = true
        this.set({ voiceprint: 'loading', voiceError: '' })
        let next = 'error'
        try {
          if (!this.services.voiceprint) throw new Error('host voiceprint channel unavailable')
          const status = await this.services.voiceprint.status()
          next = status && status.exists === true ? 'ready' : 'missing'
        } catch (error) {
          next = 'error'
          this.set({ voiceprint: 'error', voiceError: this.t('voiceUnavailable', { message: errorMessage(error) }) })
        } finally {
          this.voiceLoading = false
        }
        if (next !== 'error') this.set({ voiceprint: next, voiceError: '' })
        return next
      }

      voiceMessage(error) {
        if (voiceErrorCode(error) === 'voiceprint/inconsistent') return this.t('enrollInconsistent')
        if (voiceErrorCode(error) === 'voiceprint/not-enrolled') return this.t('voiceNotEnrolled')
        return errorMessage(error)
      }

      /** One button, four states: enroll / listening / stop / retry. */
      async primary() {
        if (this.on) { this.turnOff(); return }
        if (this.snapshot.voiceprint === 'loading') return
        if (this.snapshot.voiceprint === 'error') {
          const next = await this.refreshVoiceprint()
          if (next === 'ready') { this.turnOn(); return }
          if (next === 'missing') { this.startEnrollment(); return }
          return
        }
        if (this.snapshot.voiceprint === 'ready') { this.turnOn(); return }
        if (this.snapshot.voiceprint === 'missing') { this.startEnrollment(); return }
      }

      turnOn() {
        if (this.on) return
        if (this.snapshot.voiceprint !== 'ready') {
          this.set({ voiceError: this.t('voiceNotEnrolled') })
          return
        }
        this.on = true
        this.mode = 'listen'
        this.epoch += 1
        this.notBefore = 0
        const cur = this.env.current
        this.prevRunning = !!cur.running
        this.prevAudio = !!(cur.audio && cur.audio.active)
        this.catalog = null
        this.enrollSamples = []
        this.enrollSubmitting = false
        this.set({
          enabled: true, phase: 'starting', error: null, message: '', busy: 0, level: 0, provider: '',
          voiceError: '', enrolling: false, enrollIndex: 0, enrollSubmitting: false,
          globalStatus: '', globalTone: 'info', lastCorrections: [],
        })
        if (this.timer === null) this.timer = window.setInterval(() => this.tick(), 200)
        this.tick()
      }

      startEnrollment() {
        if (this.on) this.turnOff()
        this.on = true
        this.mode = 'enroll'
        this.epoch += 1
        this.notBefore = 0
        this.catalog = null
        this.enrollSamples = []
        this.enrollSubmitting = false
        this.prevRunning = !!this.env.current.running
        this.prevAudio = !!(this.env.current.audio && this.env.current.audio.active)
        this.set({
          enabled: true, phase: 'starting', error: null, message: '', busy: 0, level: 0, provider: '',
          voiceError: '', enrolling: true, enrollIndex: 0, enrollSubmitting: false,
          globalStatus: '', globalTone: 'info', lastCorrections: [],
        })
        if (this.timer === null) this.timer = window.setInterval(() => this.tick(), 200)
        this.tick()
      }

      turnOff(message) {
        this.on = false
        this.mode = null
        try { if (typeof this.onTurnOff === 'function') this.onTurnOff() } catch (_) {}
        if (this.timer !== null) { window.clearInterval(this.timer); this.timer = null }
        this.cancelWork()
        this.enrollSamples = []
        this.enrollSubmitting = false
        this.set({
          enabled: false, phase: 'off', message: typeof message === 'string' ? message : '', error: null,
          busy: 0, level: 0, enrolling: false, enrollIndex: 0, enrollSubmitting: false,
          voiceError: '', globalStatus: '', globalTone: 'info', lastCorrections: [],
        })
      }

      enrollPromptText(index) {
        const n = Math.max(0, Math.min(ENROLL_SAMPLE_COUNT - 1, index)) + 1
        return this.t('enrollPrompt', { n, prompt: this.t('prompt' + n) })
      }

      interrupt(message) { if (this.on && !this.enrollSubmitting) this.turnOff(message) }

      /** Called after every React render; detects status edge transitions. */
      poke() {
        const cur = this.env.current
        const running = !!cur.running
        const audio = !!(cur.audio && cur.audio.active)
        if (running !== this.prevRunning) {
          // Assistant running is not a reason to stop listening any more: the user wants
          // to be able to issue the next command while the previous one is being executed.
          if (running) this.notBefore = 0
          this.prevRunning = running
        }
        if (audio !== this.prevAudio) {
          if (audio) {
            if (this.hasWork()) this.cancelWork()
          } else {
            this.notBefore = Math.max(this.notBefore, Date.now() + 600)
          }
          this.prevAudio = audio
        }
        if (this.on) this.tick()
      }

      tick() {
        if (!this.on) return
        if (this.enrollSubmitting) return
        const cur = this.env.current
        // `running` deliberately is NOT part of the block: stay listening while the
        // assistant works. Only a transient submit lock (input.phase) or TTS playback pause us.
        const hard = cur.input.phase !== 'plain'
        const audio = !!(cur.audio && cur.audio.active)
        const blocked = hard || audio || Date.now() < this.notBefore

        if (blocked) {
          const phase = hard ? 'reply' : 'audio'
          if (this.hasWork()) this.cancelWork()
          this.set({ phase, level: 0, busy: 0, message: '' })
          return
        }

        if (this.snapshot.phase !== 'listening' && this.snapshot.phase !== 'starting') this.set({ phase: 'starting' })
        if (this.capture === null && this.pendingStart === null) void this.startCapture()
        if (this.mode === 'listen') this.flushPending()
      }

      async startCapture() {
        if (this.capture !== null || this.pendingStart !== null || !this.on) return
        const attempt = { epoch: this.epoch }
        this.pendingStart = attempt
        try {
          let cap
          let providerLabel = ''
          if (this.mode === 'enroll') {
            cap = new ContinuousCapture({
              pauseMs: 900,
              preRollMs: 200,
              minSpeechMs: 700,
              maxSeconds: 20,
              onSegment: (samples, rate) => this.handleSegment(samples, rate),
              onLevel: (rms) => this.handleLevel(rms),
            })
          } else {
            const result = await this.services.catalog()
            if (this.pendingStart !== attempt || this.epoch !== attempt.epoch || !this.on || this.mode !== 'listen') return
            if (!result || result.ok !== true) throw new Error('DSH_SERVICE:' + remoteErrorText(result && result.error))
            const catalog = result.value
            const provider = (catalog.providers || []).find(p => p.id === catalog.selection.providerId)
            if (!provider) throw new Error('DSH_NO_PROVIDER')
            const prep = provider.preparation && provider.preparation.phase
            if (!(prep === 'ready' || prep === 'standby' || prep === 'waking')) throw new Error('DSH_NOT_READY:' + provider.name + ':' + prep)
            this.catalog = catalog
            providerLabel = (provider.location === 'cloud' ? '云端' : '本地') + ' · ' + provider.name
            this.defaultProviderLabel = providerLabel
            if (typeof this.services.dialectStatus === 'function') {
              try {
                const dialect = await this.services.dialectStatus()
                if (dialect && dialect.enabled === true && dialect.available === true) {
                  providerLabel = '本地 · FunASR-Nano（方言）'
                }
              } catch (_) {}
            }
            this.utteranceBudget = utteranceBudgetFromCatalog(catalog)
            cap = new ContinuousCapture({
              pauseMs: LISTEN_PAUSE_MS,
              preRollMs: 300,
              minSpeechMs: 300,
              maxSeconds: this.utteranceBudget.captureSeconds,
              onSegment: (samples, rate) => this.handleSegment(samples, rate),
              onLevel: (rms) => this.handleLevel(rms),
              onAudio: (samples, rate) => this.handleAudioChunk(samples, rate),
            })
          }
          if (this.pendingStart !== attempt || this.epoch !== attempt.epoch || !this.on || this.capture !== null) {
            try { cap.stop() } catch (_) {}
            return
          }
          if (this.mode === 'listen') {
            // Finish any queued resets from the previous capture before starting a fresh stream.
            await this.streamChain.catch(() => {})
            this.streamGen += 1
            this.streamId = newStreamId()
            this.streamBuffer = []
            this.streamBufferLen = 0
            this.utteranceAudio = []
            this.utteranceText = ''
            this.utteranceSeq += 1
            this.voiceConfirmed = false
            this.streamText = ''
            this.previewAudio = []
            this.previewSamples = 0
            this.previewTotalSamples = 0
            this.nextPreviewVerifyAt = 16000
            this.previewVerifyInFlight = false
            this.streamReady = false
            try {
              await this.services.streaming.start(this.streamId)
            } catch (error) {
              throw new Error('STREAMING:' + errorMessage(error))
            }
            if (this.pendingStart !== attempt || this.epoch !== attempt.epoch || !this.on || this.mode !== 'listen') return
            // Warm the local emotion model BEFORE announcing "listening": its first
            // load is synchronous in the Host for ~2 s and would otherwise hold up
            // early audio feeds while the UI already said it was listening.
            if (this.services.emotion && typeof this.services.emotion.load === 'function') {
              try {
                await Promise.race([
                  this.services.emotion.load().catch(() => null),
                  new Promise((resolve) => setTimeout(resolve, 6000)),
                ])
              } catch (_) { /* emotion is optional; never block voice commands */ }
            }
            if (this.pendingStart !== attempt || this.epoch !== attempt.epoch || !this.on || this.mode !== 'listen') return
            this.streamReady = true
          }
          this.capture = cap
          await cap.start()
          if (this.pendingStart !== attempt || this.epoch !== attempt.epoch || this.capture !== cap) {
            try { cap.stop() } catch (_) {}
            // A stale start settling late must not clobber a newer capture's
            // streamReady flag. Only tear down state still owned by this capture.
            if (this.capture === cap) { this.capture = null; this.streamReady = false }
            return
          }
          this.pendingStart = null
          if (this.mode === 'enroll') {
            this.set({ phase: 'listening', message: this.enrollPromptText(this.enrollSamples.length) })
          } else {
            this.set({ phase: 'listening', provider: providerLabel })
          }
        } catch (error) {
          if (this.pendingStart === attempt) this.pendingStart = null
          if (this.epoch !== attempt.epoch) return
          if (this.capture) { try { this.capture.stop() } catch (_) {} this.capture = null }
          this.streamReady = false
          const text = this.startErrorMessage(error)
          this.on = false
          this.mode = null
          if (this.timer !== null) { window.clearInterval(this.timer); this.timer = null }
          this.epoch += 1
          this.busy = 0
          this.pendingTexts = []
          this.enrollSamples = []
          this.enrollSubmitting = false
          this.set({
            enabled: false, phase: 'off', level: 0, busy: 0, error: text, message: '',
            enrolling: false, enrollIndex: 0, enrollSubmitting: false,
          })
        }
      }

      handleLevel(rms) {
        if (!this.on) return
        const level = Math.round(Math.min(1, rms * 8) * 50) / 50
        if (Math.abs(level - this.snapshot.level) >= 0.04 || (level === 0 && this.snapshot.level !== 0)) this.set({ level })
      }

      handleAudioChunk(samples, rate) {
        if (!this.on || this.mode !== 'listen' || !this.streamReady) return
        const streaming = this.services && this.services.streaming
        if (!streaming) return
        let pcm
        try {
          pcm = toTargetRate(samples, rate)
          // Copy: the ScriptProcessor input buffer must not be retained after the callback.
          pcm = new Float32Array(pcm)
        } catch (error) {
          console.error('[continuous-dictation] streaming resample failed', error)
          return
        }
        if (pcm.length === 0) return
        if (!this.voiceConfirmed) {
          // Keep a preview copy for early speaker verification. Once the speaker is
          // confirmed (usually after ~1 s of speech), live partial text can be shown.
          this.previewAudio.push(pcm)
          this.previewSamples += pcm.length
          this.previewTotalSamples += pcm.length
          while (this.previewSamples > PREVIEW_MAX_SAMPLES && this.previewAudio.length > 0) {
            const excess = this.previewSamples - PREVIEW_MAX_SAMPLES
            const first = this.previewAudio[0]
            if (first.length <= excess) {
              this.previewAudio.shift()
              this.previewSamples -= first.length
            } else {
              this.previewAudio[0] = first.subarray(excess)
              this.previewSamples -= excess
            }
          }
        }
        this.streamBuffer.push(pcm)
        this.streamBufferLen += pcm.length
        while (this.streamBufferLen >= 1600) {
          const piece = new Float32Array(1600)
          let fill = 0
          while (fill < 1600) {
            const cur = this.streamBuffer[0]
            const take = Math.min(cur.length, 1600 - fill)
            piece.set(cur.subarray(0, take), fill)
            fill += take
            if (take === cur.length) this.streamBuffer.shift()
            else this.streamBuffer[0] = cur.subarray(take)
          }
          this.streamBufferLen -= 1600
          const b64 = float32ToPcm16Base64(piece)
          const gen = this.epoch
          const sgen = this.streamGen
          this.streamChain = this.streamChain.then(async () => {
            if (gen !== this.epoch || sgen !== this.streamGen || !this.on || !this.streamReady) return
            const res = await streaming.feed(b64, this.streamId)
            if (gen !== this.epoch || sgen !== this.streamGen || !this.on || !this.streamReady) return
            const text = String((res && res.text) || '').trim()
            this.streamText = text
            // Do not display a candidate until this utterance's speaker is verified.
            if (this.voiceConfirmed) this.set({ interimText: text })
            else this.maybeVerifyPreview()
          }).catch((error) => {
            if (gen === this.epoch && sgen === this.streamGen) {
              console.error('[continuous-dictation] streaming feed failed', error)
              this.set({ message: this.t('streamingFeedFailed', { message: errorMessage(error) }) })
            }
          })
        }
      }

      markVoiceConfirmed() {
        this.voiceConfirmed = true
        this.previewAudio = []
        this.previewSamples = 0
        this.previewTotalSamples = 0
        this.nextPreviewVerifyAt = 16000
        this.set({ interimText: this.streamText || this.snapshot.interimText || '' })
      }

      /** Early voiceprint check so live text can appear while the user is still speaking. */
      maybeVerifyPreview() {
        if (!this.on || this.mode !== 'listen' || this.voiceConfirmed || this.previewVerifyInFlight) return
        if (!this.streamText || this.previewTotalSamples < this.nextPreviewVerifyAt) return
        const voiceprint = this.services && this.services.voiceprint
        if (!voiceprint || typeof voiceprint.verify !== 'function') return
        let wavBase64
        try {
          wavBase64 = bytesToBase64(encodeWave16k(concatFloat32(this.previewAudio)))
        } catch (_) { return }
        const gen = this.epoch
        const sgen = this.streamGen
        const token = {}
        this.previewVerifyInFlight = token
        this.nextPreviewVerifyAt = this.previewTotalSamples + 8000
        voiceprint.verify(wavBase64, 'preview').then((voice) => {
          if (gen !== this.epoch || sgen !== this.streamGen || !this.on) return
          if (voice && voice.match === true && !this.voiceConfirmed) {
            this.markVoiceConfirmed()
          }
        }).catch(() => {
          /* early preview verify is best-effort; candidate verify still gates sending */
        }).finally(() => {
          if (this.previewVerifyInFlight === token) this.previewVerifyInFlight = false
        })
      }

      /** Best-effort local tone label; any failure/timeout simply returns null (no prefix). */
      async analyzeEmotion(base64) {
        const service = this.services && this.services.emotion
        if (!service || typeof service.analyze !== 'function') return null
        let timer = null
        try {
          const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), 6000) })
          const result = await Promise.race([
            Promise.resolve().then(() => service.analyze(base64)).catch(() => null),
            timeout,
          ])
          return result && typeof result.zh === 'string' && result.zh !== '' ? result : null
        } catch (_) {
          return null
        } finally {
          if (timer !== null) clearTimeout(timer)
        }
      }

      startErrorMessage(error) {
        const message = errorMessage(error)
        if (message === 'DSH_MIC_DENIED') return this.t('micDenied')
        if (message === 'DSH_MIC_MISSING') return this.t('micMissing')
        if (message.startsWith('DSH_MIC_FAILED:')) return this.t('micOpenFailed', { message: message.slice('DSH_MIC_FAILED:'.length) })
        if (message === 'DSH_NO_PROVIDER') return this.t('noProvider')
        if (message.startsWith('DSH_NOT_READY:')) {
          const rest = message.slice('DSH_NOT_READY:'.length)
          const cut = rest.lastIndexOf(':')
          const name = cut >= 0 ? rest.slice(0, cut) : rest
          const phase = cut >= 0 ? rest.slice(cut + 1) : 'unknown'
          return this.t('notReady', { name, phase })
        }
        if (message.startsWith('DSH_SERVICE:')) return this.t('serviceUnavailable', { message: message.slice('DSH_SERVICE:'.length) })
        if (message.startsWith('STREAMING:')) return this.t('streamingStartFailed', { message: message.slice('STREAMING:'.length) })
        return message
      }

      handleSegment(samples, rate) {
        if (!this.on) return
        let pcm16
        try { pcm16 = toTargetRate(samples, rate) } catch (error) {
          console.error('[continuous-dictation] resample failed', error)
          return
        }
        if (this.mode === 'enroll') {
          let wav
          try { wav = encodeWave16k(pcm16) } catch (error) { console.error('[continuous-dictation] wave encode failed', error); return }
          this.handleEnrollSegment(bytesToBase64(wav))
          return
        }
        if (this.mode !== 'listen') return
        // A new candidate starts a new turn for the root HUD; do not let the
        // previous command result hide this utterance's live subtitles.
        if (this.snapshot.globalStatus || this.snapshot.globalTone === 'error' || this.snapshot.lastCorrections.length > 0) {
          this.set({ globalStatus: '', globalTone: 'info', lastCorrections: [] })
        }
        // A short silence candidate is only a checkpoint. Keep the candidate audio
        // and the partial text across candidates until the content check says the
        // sentence is complete, so a natural pause no longer cuts the command.
        const nextSamples = this.utteranceAudio.reduce((sum, part) => sum + part.length, 0) + pcm16.length
        if (nextSamples > this.utteranceBudget.maxSamples) {
          this.discardUtterance()
          this.set({ message: this.t('tooLong') })
          return
        }
        this.utteranceAudio.push(new Float32Array(pcm16))
        let wav
        try { wav = encodeWave16k(concatFloat32(this.utteranceAudio)) } catch (error) {
          console.error('[continuous-dictation] wave encode failed', error)
          return
        }
        const base64 = bytesToBase64(wav)
        // A candidate is judged by the audio in its own snapshot. More audio may
        // arrive while voiceprint verification / final ASR is in flight; letting
        // that later audio raise `totalSamples` would promote a short, incomplete
        // snapshot into an automatic send and drop the newly spoken tail.
        const snapshotSamples = this.utteranceAudio.reduce((sum, part) => sum + part.length, 0)
        const gen = this.epoch
        const seq = this.utteranceSeq
        this.busy += 1
        this.set({ busy: this.busy, message: '' })
        this.chain = this.chain
          .then(() => this.transcribeOne(base64, gen, seq, snapshotSamples))
          .catch((error) => { console.error('[continuous-dictation] transcription queue failed', error) })
      }

      handleEnrollSegment(base64) {
        if (!this.on || this.mode !== 'enroll' || this.enrollSubmitting) return
        this.enrollSamples.push(base64)
        const count = this.enrollSamples.length
        this.set({ enrollIndex: count, busy: 0, message: '' })
        if (count < ENROLL_SAMPLE_COUNT) {
          this.set({ message: this.enrollPromptText(count) })
          return
        }
        this.enrollSubmitting = true
        this.set({ enrollSubmitting: true, phase: 'starting', message: '', busy: 0 })
        if (this.capture) { try { this.capture.stop() } catch (_) {} this.capture = null }
        void this.finishEnrollment(this.epoch)
      }

      async finishEnrollment(gen) {
        try {
          await this.services.voiceprint.enroll(this.enrollSamples.slice())
          if (gen !== this.epoch || !this.on || this.mode !== 'enroll') return
          this.on = false
          this.mode = null
          if (this.timer !== null) { window.clearInterval(this.timer); this.timer = null }
          this.epoch += 1
          this.enrollSubmitting = false
          this.enrollSamples = []
          this.set({
            enabled: false, phase: 'off', enrolling: false, enrollIndex: 0, enrollSubmitting: false,
            busy: 0, level: 0, voiceprint: 'ready', voiceError: '', error: null,
            message: this.t('enrollSaved'),
          })
        } catch (error) {
          if (gen !== this.epoch || !this.on || this.mode !== 'enroll') return
          this.on = false
          this.mode = null
          if (this.timer !== null) { window.clearInterval(this.timer); this.timer = null }
          this.epoch += 1
          this.enrollSubmitting = false
          this.enrollSamples = []
          this.set({
            enabled: false, phase: 'off', enrolling: false, enrollIndex: 0, enrollSubmitting: false,
            busy: 0, level: 0, message: '', error: null,
            voiceError: this.t('enrollFailed', { message: this.voiceMessage(error) }),
          })
        }
      }

      async transcribeOne(base64, gen, seq = this.utteranceSeq, audioSamples = null) {
        let controller = null
        try {
          // Keep this guard inside try/finally: handleSegment increments busy before
          // queueing us, so even a stale candidate (sent, cancelled, discarded) must
          // decrement its busy slot when it returns early.
          if (gen !== this.epoch || seq !== this.utteranceSeq || !this.on || this.mode !== 'listen') return
          let voice
          try {
            voice = await this.services.voiceprint.verify(base64)
          } catch (error) {
            if (gen !== this.epoch || seq !== this.utteranceSeq || !this.on) return
            if (voiceErrorCode(error) === 'voiceprint/not-enrolled') {
              this.set({ voiceprint: 'missing' })
              this.turnOff()
              this.set({ voiceError: this.t('voiceNotEnrolled') })
              return
            }
            this.set({ message: this.t('voiceCheckFailed', { message: this.voiceMessage(error) }) })
            return
          }
          if (gen !== this.epoch || seq !== this.utteranceSeq || !this.on || this.mode !== 'listen') return
          if (!voice || voice.match !== true) {
            if (voice && voice.tooShort) {
              this.set({ message: this.t('voiceIgnoredShort') })
            } else if (voice && typeof voice.score === 'number' && typeof voice.threshold === 'number'
              && voice.score >= voice.threshold - 0.12) {
              this.set({ message: this.t('voiceIgnoredLow', { score: voice.score, threshold: voice.threshold }) })
            } else {
              this.set({
                message: this.t('voiceIgnoredOther', {
                  score: voice && voice.score, threshold: voice && voice.threshold,
                }),
              })
            }
            // A genuine non-match (or a fragment that was just noise) must not stick
            // around and contaminate the next command. A too-short candidate is kept
            // so continuing to speak can turn it into a valid utterance.
            if (!(voice && voice.tooShort)) this.discardUtterance()
            return
          }
          this.markVoiceConfirmed()
          // Run the local emotion model in parallel with the final speech-provider call.
          const emotionPromise = this.analyzeEmotion(base64)

          const cat = this.catalog
          if (!cat) return
          controller = new AbortController()
          this.abort = controller
          const request = { audioBase64: base64 }
          if (cat.selection.providerId) request.providerId = cat.selection.providerId
          // Respect DSH's own speech-language selection. In particular, keep
          // `auto` as auto: forcing zh here would stop the provider's built-in
          // English/Cantonese/Japanese/Korean language detection.
          if (cat.selection.language) request.language = cat.selection.language
          const result = await this.services.transcribe(request, controller.signal)
          if (gen !== this.epoch || seq !== this.utteranceSeq || !this.on) return
          if (!result || result.ok !== true) {
            this.set({ message: this.t('failed', { message: remoteErrorText(result && result.error) }) })
            this.discardUtterance()
            return
          }
          const text = String((result.value && result.value.text) || '').trim()
          if (text === '') { this.set({ message: this.t('empty') }); this.discardUtterance(); return }
          // `base64` now contains the WHOLE accumulated utterance, so the speech
          // provider returns the whole transcript (not a delta). A local pinyin
          // glossary pass fixes known domain homophones; failure leaves raw ASR
          // text untouched. On another incomplete candidate we transcribe the
          // accumulated audio again and judge the full text.
          let combined = text
          let corrections = []
          if (typeof this.services.glossary === 'function') {
            try {
              const refined = await this.services.glossary(text)
              if (gen !== this.epoch || seq !== this.utteranceSeq || !this.on) return
              // voiceRpc already unwraps the Host envelope and throws on failure.
              if (refined && typeof refined.text === 'string') {
                const nextText = refined.text.trim()
                if (nextText !== '') combined = nextText
                if (Array.isArray(refined.corrections)) {
                  corrections = refined.corrections
                    .filter(item => item && typeof item.from === 'string' && typeof item.to === 'string' && item.from !== item.to)
                    .slice(0, 10)
                }
              }
            } catch (_) { /* local glossary is optional; raw ASR always wins on failure */ }
          }
          this.set({ lastCorrections: corrections })
          const totalSamples = Number.isFinite(audioSamples)
            ? audioSamples
            : this.utteranceAudio.reduce((sum, part) => sum + part.length, 0)
          // Very long monologues fall back to a send rather than waiting forever for
          // a final punctuation mark; normal turns are decided by content completeness.
          const complete = isLikelyComplete(combined) || combined.length >= 80 || totalSamples >= 28 * TARGET_RATE
          if (!complete) {
            this.utteranceText = carryIncompleteText(combined)
            this.set({ heldText: combined, interimText: this.snapshot.interimText || combined })
            return
          }
          const emotion = await emotionPromise
          if (gen !== this.epoch || seq !== this.utteranceSeq || !this.on) return
          const tone = resolveEmotion(emotion, combined)
          if (tone && this.services.emotion && typeof this.services.emotion.remember === 'function'
            && typeof this.env.sessionId === 'string' && this.env.sessionId !== '') {
            try {
              const remembering = this.services.emotion.remember(this.env.sessionId, {
                label: tone.label,
                zh: tone.zh,
                source: tone.source || (emotion ? 'audio' : 'text'),
                text: combined,
              })
              // If the local Host is slow, still send the original text without metadata.
              await Promise.race([
                Promise.resolve(remembering).catch(() => null),
                new Promise((resolve) => setTimeout(resolve, 1000)),
              ])
            } catch (_) { /* tone hint is optional; never alter or block the message */ }
            if (gen !== this.epoch || seq !== this.utteranceSeq || !this.on) return
          }
          // The command is fully formed. End its audio/streaming state BEFORE
          // handing it to the composer: insertion may defer while the draft is
          // busy, but later speech belongs to the next utterance and must not
          // replenish this already-completed buffer or get cleared with it.
          this.clearUtterance(true)
          this.insertResult(combined)
        } catch (error) {
          if (gen !== this.epoch || seq !== this.utteranceSeq || !this.on) return
          this.set({ message: this.t('failed', { message: errorMessage(error) }) })
          this.discardUtterance()
        } finally {
          if (gen === this.epoch) {
            if (this.abort === controller) this.abort = null
            this.busy = Math.max(0, this.busy - 1)
            this.set({ busy: this.busy })
          }
        }
      }

      insertResult(text) {
        if (typeof this.resultSink === 'function') {
          this.set({ lastText: text })
          try {
            const pending = this.resultSink(text)
            if (pending && typeof pending.catch === 'function') pending.catch(() => {})
          } catch (error) {
            this.set({ message: this.t('failed', { message: errorMessage(error) }) })
          }
          return
        }
        this.pendingTexts.push(text)
        this.flushPending()
        if (this.pendingTexts.length > 0) this.set({ message: this.t('writing') })
      }

      tryInsert(text) {
        const cur = this.env.current
        if (cur.input.phase !== 'plain') return false
        const draft = cur.input.draft || ''
        let captured
        try { captured = cur.inputActions.captureInsertion() } catch (_) { return false }
        if (!captured || captured.start !== captured.end) return false
        // Use the host's own revision-guarded selection span. `InputState.draft` is the
        // clipboard projection; its length is NOT the detect-coordinate length once reference
        // chips or quotes are present. Only a collapsed selection is accepted here.
        const prefix = draft.length > 0 && !draft.endsWith('\n') ? '\n' : ''
        let ok = false
        try { ok = cur.inputActions.insertText(prefix + text, captured) } catch (_) { ok = false }
        if (ok) {
          let sendError = null
          try {
            if (typeof cur.inputActions.submit !== 'function') throw new Error('submit 不可用')
            cur.inputActions.submit()
          } catch (error) {
            sendError = error
          }
          if (sendError) {
            this.set({ lastText: text, message: this.t('sendFailed', { message: errorMessage(sendError) }), error: null })
          } else {
            this.set({ lastText: text, message: this.t('inserted', { n: text.length }), error: null })
          }
        }
        return ok
      }

      flushPending() {
        if (this.pendingTexts.length === 0) return
        if (this.env.current.input.phase !== 'plain') return
        const text = this.pendingTexts[0]
        if (this.tryInsert(text)) this.pendingTexts.shift()
      }

      dispose() {
        this.on = false
        this.mode = null
        this.enrollSamples = []
        this.enrollSubmitting = false
        if (this.timer !== null) { window.clearInterval(this.timer); this.timer = null }
        this.cancelWork()
        this.listeners.clear()
      }
    }

    /* ------------------------------------------------------------------ *
     * Component
     * ------------------------------------------------------------------ */

    function DictationIcon(props) {
      if (props.on) {
        return h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', 'aria-hidden': 'true', style: { display: 'block' } },
          h('rect', { x: 6, y: 6, width: 12, height: 12, rx: 2, fill: 'currentColor' }))
      }
      return h('svg', {
        width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 2, strokeLinecap: 'round', 'aria-hidden': 'true', style: { display: 'block' },
      },
        h('path', { d: 'M4 10v4' }), h('path', { d: 'M8 7v10' }), h('path', { d: 'M12 4v16' }),
        h('path', { d: 'M16 7v10' }), h('path', { d: 'M20 10v4' }))
    }

    function DictationControl(props) {
      const { sessionId, inputActions, useInput, useSessionStatus, t, dictationUi } = props
      const input = useInput(snapshot => snapshot)
      const running = useSessionStatus(snapshot => snapshot.get(sessionId)?.running === true)
      const audio = React.useSyncExternalStore(dictationUi.audio.subscribe, dictationUi.audio.getSnapshot)

      const envRef = React.useRef(null)
      if (envRef.current === null) envRef.current = { sessionId, input, inputActions, running, audio }
      envRef.current.sessionId = sessionId
      envRef.current.input = input
      envRef.current.inputActions = inputActions
      envRef.current.running = running
      envRef.current.audio = audio

      const ctrlRef = React.useRef(null)
      if (ctrlRef.current === null) {
        ctrlRef.current = new DictationController(envRef, dictationUi.services)
        ctrlRef.current.t = t
      }
      const ctrl = ctrlRef.current
      ctrl.t = t
      const state = React.useSyncExternalStore(ctrl.subscribe, ctrl.getSnapshot, ctrl.getSnapshot)

      React.useEffect(() => { ctrl.poke() })
      React.useEffect(() => { ctrl.init() }, [ctrl])
      React.useEffect(() => {
        // "一直挂着，只有我点停止才停": do NOT turn listening off on blur/page hide.
        return () => { ctrl.dispose() }
      }, [ctrl])

      const on = state.enabled
      let note = ''
      let noteIsError = false
      if (state.error) { note = state.error; noteIsError = true }
      else if (state.voiceError) { note = state.voiceError; noteIsError = true }
      else if (state.enrolling) {
        if (state.enrollSubmitting) note = t('enrollSubmitting')
        else if (state.phase === 'reply') note = t('waitReply')
        else if (state.phase === 'audio') note = t('waitAudio')
        else {
          const idx = Math.max(0, Math.min(ENROLL_SAMPLE_COUNT - 1, state.enrollIndex))
          note = t('enrollPrompt', { n: idx + 1, prompt: t('prompt' + (idx + 1)) })
        }
      }
      else if (state.message) note = state.message
      else if (on) {
        if (state.phase === 'starting') note = t('starting')
        else if (state.phase === 'reply') note = t('waitReply')
        else if (state.phase === 'audio') note = t('waitAudio')
        else if (state.busy > 0) note = t('recognizing')
        else if (state.phase === 'listening' && (state.interimText || state.heldText)) {
          const shown = String(state.interimText || state.heldText || '')
          note = t('hearing', { text: shown.length > 36 ? '…' + shown.slice(-36) : shown })
        }
        else if (state.phase === 'listening') note = t('listeningHint')
      }
      else if (state.voiceprint === 'missing') note = t('voiceMissing')
      else if (state.voiceprint === 'loading') note = t('voiceCheck')

      let trigger = t('trigger')
      let aria = t('startAria')
      if (state.enrolling) {
        trigger = state.enrollSubmitting ? t('enrollSubmitting') : t('cancelEnroll')
        aria = trigger
      } else if (on) {
        aria = t('stopAria')
        trigger = t('stopAria')
      } else if (state.voiceprint === 'missing') {
        trigger = t('enrollButton')
        aria = t('enrollAria')
      } else if (state.voiceprint === 'error') {
        trigger = t('voiceRetry')
        aria = t('voiceRetry')
      } else if (state.voiceprint === 'loading') {
        trigger = t('voiceCheck')
        aria = t('voiceCheck')
      }
      const disabled = state.enrollSubmitting || state.voiceprint === 'loading'
      const provider = state.provider ? ' · ' + state.provider : ''
      const canReEnroll = state.voiceprint === 'ready' && !on && !state.enrolling

      return h('span', {
        className: 'dcd-root',
        'data-phase': state.phase,
        'data-enabled': on ? 'true' : 'false',
        'data-voiceprint': state.voiceprint,
        'data-enrolling': state.enrolling ? 'true' : 'false',
      },
        h('button', {
          type: 'button',
          className: 'dcd-btn',
          'data-on': on ? 'true' : 'false',
          'aria-label': aria,
          title: aria + provider,
          disabled,
          onClick: () => { void ctrl.primary() },
        },
          h(DictationIcon, { on }),
          h('span', null, trigger),
          on ? h('span', { className: 'dcd-dot', 'aria-hidden': 'true' }) : null),
        canReEnroll
          ? h('button', {
              type: 'button',
              className: 'dcd-link',
              'aria-label': t('reEnrollAria'),
              title: t('reEnrollAria'),
              onClick: () => ctrl.startEnrollment(),
            }, t('reEnroll'))
          : null,
        on && state.phase === 'listening'
          ? h('span', { className: 'dcd-meter', 'aria-hidden': 'true' },
              h('span', { style: { width: Math.max(4, Math.round(state.level * 100)) + '%' } }))
          : null,
        note !== ''
          ? h('span', {
              className: 'dcd-note',
              'data-error': noteIsError ? 'true' : 'false',
              role: noteIsError ? 'alert' : 'status',
              title: note,
            }, note)
          : null)
    }

    class DictationBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error: errorMessage(error) }
      }

      componentDidCatch(error, info) {
        console.error('[continuous-dictation] UI failed', error, info)
      }

      render() {
        if (this.state.error !== null) {
          return h('span', { className: 'dcd-note', 'data-error': 'true', role: 'alert' },
            '语音命令不可用：' + this.state.error)
        }
        return this.props.children
      }
    }

    function ContinuousDictation(props) {
      return h(DictationBoundary, null, h(DictationControl, props))
    }

    /* ------------------------------------------------------------------ *
     * Root-level voice control surface (Skydive-style, outside any Session)
     * ------------------------------------------------------------------ */

    function GlobalVoiceFooter(props) {
      const { wide, t, dictationUi } = props
      const ctrl = dictationUi.controller
      const state = React.useSyncExternalStore(ctrl.subscribe, ctrl.getSnapshot, ctrl.getSnapshot)
      React.useSyncExternalStore(dictationUi.audio.subscribe, dictationUi.audio.getSnapshot, dictationUi.audio.getSnapshot)
      React.useEffect(() => { ctrl.init() }, [ctrl])
      React.useEffect(() => { ctrl.poke() })
      const on = state.enabled === true
      const label = on ? t('globalStop') : t('globalTrigger')
      const aria = on ? t('stopAria') : t('globalAria')
      return h('button', {
        type: 'button',
        className: 'dcd-gbtn',
        'data-on': on ? 'true' : 'false',
        'aria-pressed': on,
        'aria-label': aria,
        title: aria + (state.provider ? ' · ' + state.provider : ''),
        onClick: () => { void ctrl.primary() },
      },
        h(DictationIcon, { on }),
        wide ? h('span', { className: 'dcd-gbtn-label' }, label) : null,
        on ? h('span', { className: 'dcd-dot', 'aria-hidden': 'true' }) : null)
    }

    function GlobalVoiceHud(props) {
      const { t, dictationUi } = props
      const ctrl = dictationUi.controller
      const state = React.useSyncExternalStore(ctrl.subscribe, ctrl.getSnapshot, ctrl.getSnapshot)
      React.useEffect(() => { ctrl.init() }, [ctrl])
      if (!state.enabled && !state.enrolling && !state.error && !state.voiceError) return null

      let text = ''
      let tone = 'info'
      if (state.error) { text = state.error; tone = 'error' }
      else if (state.voiceError) { text = state.voiceError; tone = 'error' }
      else if (state.enrolling) {
        if (state.enrollSubmitting) text = t('enrollSubmitting')
        else if (state.phase === 'audio') text = t('waitAudio')
        else if (state.phase === 'starting') text = t('starting')
        else {
          const index = Math.max(0, Math.min(ENROLL_SAMPLE_COUNT - 1, state.enrollIndex || 0))
          text = t('enrollPrompt', { n: index + 1, prompt: t('prompt' + (index + 1)) })
        }
      } else if (state.phase === 'starting') text = t('starting')
      else if (state.phase === 'audio') text = t('waitAudio')
      else if (state.phase === 'reply') text = t('waitReply')
      else if (state.busy > 0) text = t('recognizing')
      else if (state.interimText || state.heldText) text = t('hearing', { text: state.interimText || state.heldText })
      else if (state.globalStatus) { text = state.globalStatus; tone = state.globalTone === 'error' ? 'error' : 'info' }
      else if (state.message) { text = state.message; tone = 'error' }
      else text = t('globalListening')

      const transcript = String(state.interimText || state.heldText || '')
      const correctionPairs = Array.isArray(state.lastCorrections) && state.lastCorrections.length > 0
        ? state.lastCorrections.slice(0, 3).map(item => item.from + '→' + item.to).join('、')
          + (state.lastCorrections.length > 3 ? '…' : '')
        : ''
      const showHelp = state.phase === 'listening' && !state.enrolling && state.busy === 0
        && !state.globalStatus && !state.error && !state.voiceError && !state.message
      return h('div', { className: 'dcd-hud-layer' },
        h('section', {
          className: 'dcd-hud',
          'data-on': state.enabled ? 'true' : 'false',
          'data-tone': tone,
          role: 'region',
          'aria-label': t('globalTrigger'),
        },
          h('div', { className: 'dcd-hud-head' },
            h('span', { className: 'dcd-dot', 'aria-hidden': 'true' }),
            h('strong', { className: 'dcd-hud-title' }, state.enabled ? t('globalListening') : t('globalTrigger')),
            state.phase === 'listening'
              ? h('span', { className: 'dcd-hud-meter', 'aria-hidden': 'true' },
                  h('span', { style: { width: Math.max(4, Math.round((state.level || 0) * 100)) + '%' } }))
              : null,
            state.provider ? h('span', { className: 'dcd-hud-provider' }, state.provider) : null,
            state.enabled && state.phase === 'listening' && !state.enrolling && state.voiceprint === 'ready'
              ? h('button', {
                  type: 'button',
                  className: 'dcd-hud-action',
                  title: t('reEnrollAria'),
                  onClick: () => ctrl.startEnrollment(),
                }, t('reEnroll'))
              : null,
            h('button', {
              type: 'button',
              className: 'dcd-hud-stop',
              onClick: () => ctrl.turnOff(t('cancelled')),
            }, state.enrolling ? t('cancelEnroll') : (state.enabled ? t('globalStop') : t('dismiss')))),
          text !== '' ? h('div', { className: 'dcd-hud-status', 'data-error': tone === 'error' ? 'true' : 'false', role: 'status', 'aria-live': 'polite' }, text) : null,
          transcript !== '' && state.busy === 0 && state.interimText && text !== t('hearing', { text: transcript })
            ? h('div', { className: 'dcd-hud-transcript' }, t('hearing', { text: transcript })) : null,
          correctionPairs !== ''
            ? h('div', { className: 'dcd-hud-correction' }, t('glossaryCorrected', { pairs: correctionPairs })) : null,
          showHelp ? h('div', { className: 'dcd-hud-help' }, t('globalHelp')) : null))
    }

    function GlobalVoiceFooterBoundary(props) {
      return h(DictationBoundary, null, h(GlobalVoiceFooter, props))
    }

    function GlobalVoiceHudBoundary(props) {
      return h(DictationBoundary, null, h(GlobalVoiceHud, props))
    }

    /* ------------------------------------------------------------------ *
     * Styles (only theme tokens; no hard-coded app colours)
     * ------------------------------------------------------------------ */

    const CSS_TEXT = `
.dcd-root { display:inline-flex; align-items:center; gap:6px; min-width:0; font-size:12px; }
.dcd-btn { display:inline-flex; align-items:center; gap:4px; height:24px; padding:0 7px; border:none; border-radius:6px; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; cursor:pointer; white-space:nowrap; }
.dcd-btn:hover { color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-2); }
.dcd-btn:disabled { opacity:.55; cursor:default; }
.dcd-btn[data-on="true"] { color:var(--dsw-alias-brand-primary); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); }
.dcd-btn:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.dcd-link { padding:0 2px; border:none; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:11px; text-decoration:underline; cursor:pointer; white-space:nowrap; }
.dcd-link:hover { color:var(--dsw-alias-label-primary); }
.dcd-link:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; border-radius:2px; }
.dcd-dot { width:6px; height:6px; border-radius:50%; background:currentColor; flex:none; }
.dcd-root[data-phase="listening"] .dcd-dot { animation:dcd-pulse 1.2s ease-in-out infinite; }
.dcd-meter { display:inline-block; width:22px; height:4px; border-radius:2px; background:var(--dsw-alias-bg-layer-2); overflow:hidden; flex:none; }
.dcd-meter > span { display:block; height:100%; background:var(--dsw-alias-brand-primary); transition:width 80ms linear; }
.dcd-note { color:var(--dsw-alias-label-secondary); font-size:11px; line-height:1.2; max-width:300px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.dcd-root[data-enrolling="true"] { flex-wrap:wrap; }
.dcd-root[data-enrolling="true"] .dcd-note { white-space:normal; overflow:visible; text-overflow:clip; max-width:560px; }
.dcd-note[data-error="true"] { color:var(--dsw-alias-state-error-primary); max-width:520px; white-space:normal; overflow:visible; text-overflow:clip; }
.dcd-gbtn { display:inline-flex; align-items:center; gap:8px; box-sizing:border-box; width:100%; min-height:32px; padding:4px 8px; border:none; border-radius:7px; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:12px; text-align:left; cursor:pointer; white-space:nowrap; }
.dcd-gbtn:hover { color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-2); }
.dcd-gbtn:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.dcd-gbtn[data-on="true"] { color:var(--dsw-alias-brand-primary); }
.dcd-gbtn[data-on="true"] .dcd-dot { animation:dcd-pulse 1.2s ease-in-out infinite; }
.dcd-gbtn-label { overflow:hidden; text-overflow:ellipsis; }
.dcd-hud-layer { position:fixed; top:10px; left:0; right:0; z-index:2147483000; display:flex; justify-content:center; padding:0 16px; pointer-events:none; }
.dcd-hud { pointer-events:auto; width:min(680px, 100%); box-sizing:border-box; border:1px solid color-mix(in srgb, var(--dsw-alias-label-secondary) 24%, transparent); border-radius:14px; background:var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-layer-2)); box-shadow:0 12px 34px rgba(0,0,0,.26); padding:10px 12px; color:var(--dsw-alias-label-primary); font-size:12px; line-height:1.45; }
.dcd-hud-head { display:flex; align-items:center; gap:8px; min-width:0; }
.dcd-hud-title { white-space:nowrap; font-size:12px; }
.dcd-hud[data-on="true"] .dcd-hud-head .dcd-dot { color:var(--dsw-alias-brand-primary); animation:dcd-pulse 1.2s ease-in-out infinite; }
.dcd-hud-meter { display:inline-block; width:54px; height:4px; flex:none; overflow:hidden; border-radius:2px; background:var(--dsw-alias-bg-layer-2); }
.dcd-hud-meter > span { display:block; height:100%; background:var(--dsw-alias-brand-primary); transition:width 80ms linear; }
.dcd-hud-provider { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--dsw-alias-label-secondary); font-size:11px; }
.dcd-hud-action, .dcd-hud-stop { flex:none; border:none; border-radius:5px; padding:3px 6px; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:11px; cursor:pointer; white-space:nowrap; }
.dcd-hud-stop { margin-left:auto; }
.dcd-hud-action:hover, .dcd-hud-stop:hover { color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-2); }
.dcd-hud-action:focus-visible, .dcd-hud-stop:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.dcd-hud-status { margin-top:5px; color:var(--dsw-alias-label-primary); white-space:pre-wrap; overflow-wrap:anywhere; }
.dcd-hud-status[data-error="true"] { color:var(--dsw-alias-state-error-primary); }
.dcd-hud-transcript { margin-top:3px; color:var(--dsw-alias-label-secondary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.dcd-hud-correction { margin-top:3px; color:var(--dsw-alias-brand-primary); font-size:11px; overflow-wrap:anywhere; }
.dcd-hud-help { margin-top:4px; color:var(--dsw-alias-label-secondary); font-size:11px; opacity:.82; }
@keyframes dcd-pulse { 0%,100% { opacity:.35 } 50% { opacity:1 } }
@media (prefers-reduced-motion: reduce) { .dcd-root[data-phase="listening"] .dcd-dot, .dcd-gbtn[data-on="true"] .dcd-dot, .dcd-hud[data-on="true"] .dcd-hud-head .dcd-dot { animation:none; } }
`

    function installStyles() {
      const style = document.createElement('style')
      style.setAttribute('data-dsh-continuous-dictation', '')
      style.textContent = CSS_TEXT
      document.head.appendChild(style)
      return () => { style.remove() }
    }

    /* ------------------------------------------------------------------ *
     * Plugin export
     * ------------------------------------------------------------------ */

    const inject = [
      'slots', 'locale', 'remote', 'connection', 'uiSession', 'uiSession.sessionStatus',
      'sessions', 'uiWorkspace', 'layout', 'workspaces',
    ]

    function apply(ctx) {
      const audio = createAudioActivity()
      const voiceRpc = createVoiceRpc(ctx.connection)
      const voiceprint = {
        status: () => voiceRpc('voiceprint/status'),
        enroll: samples => voiceRpc('voiceprint/enroll', { samples }),
        verify: (audioBase64, source = 'candidate') => voiceRpc('voiceprint/verify', { audioBase64, source }),
        reset: () => voiceRpc('voiceprint/reset'),
      }
      const streaming = {
        start: streamId => voiceRpc('stream/start', { streamId }),
        feed: (pcm16Base64, streamId) => voiceRpc('stream/feed', { pcm16Base64, streamId }),
        reset: streamId => voiceRpc('stream/reset', { streamId }),
      }
      const emotion = {
        load: () => voiceRpc('emotion/load'),
        analyze: audioBase64 => voiceRpc('emotion/analyze', { audioBase64 }),
        remember: (sessionId, tone) => voiceRpc('emotion/remember', { sessionId, ...tone }),
      }
      ctx.effect(() => () => audio.dispose())
      ctx.effect(() => installStyles())
      ctx.inject(['remote.speech', 'slots', 'locale'], (scope) => {
        scope.effect(() => scope.locale.register(NS, { zh: ZH, en: EN }))
        const translate = scope.locale.bind(NS)
        const dialectStatus = signal => voiceRpc('dialect/status', {}, signal)
        const transcribeWithDialect = createDialectAwareTranscriber({
          defaultTranscribe: (request, signal) => scope.remote.speech.transcribe(request, signal),
          dialectStatus,
          dialectTranscribe: (audioBase64, signal) => voiceRpc('dialect/transcribe', { audioBase64 }, signal),
          onDialectFallback: () => {
            if (controller.snapshot.provider === '本地 · FunASR-Nano（方言）') {
              controller.set({
                provider: controller.defaultProviderLabel || 'DSH 语音',
                globalStatus: '方言引擎不可用，本句已回退 DSH 语音',
                globalTone: 'error',
              })
            }
          },
          onDialectUsed: () => controller.set({
            provider: '本地 · FunASR-Nano（方言）',
            globalStatus: '',
            globalTone: 'info',
          }),
        })
        const globalServices = {
          catalog: () => scope.remote.speech.catalog(),
          transcribe: transcribeWithDialect,
          dialectStatus,
          voiceprint,
          streaming,
          glossary: text => voiceRpc('glossary/refine', { text }),
          matchSession: (query, titles) => voiceRpc('glossary/match-session', { query, titles }),
        }
        // One controller lives for the whole page/profile lifetime. Session-scoped
        // components unmount whenever you switch sessions; a root-scoped voice
        // surface must keep listening and keep its model state across that switch.
        const globalEnv = {
          sessionId: '',
          current: {
            input: { phase: 'plain', draft: '', draftRev: 0 },
            inputActions: {},
            running: false,
            audio,
          },
        }
        const controller = new DictationController(globalEnv, globalServices)
        controller.t = translate
        const router = createGlobalVoiceRouter({
          t: translate,
          sessions: scope.sessions,
          uiWorkspace: scope.uiWorkspace,
          workspaces: scope.workspaces,
          layout: scope.layout,
          matchSession: globalServices.matchSession,
          getPluginNavigation: () => (typeof scope.get === 'function' ? scope.get('pluginNavigation') : undefined),
          onStatus: (text, tone) => controller.set({ globalStatus: text, globalTone: tone || 'info' }),
          onStop: () => {
            try { router.clearPending() } catch (_) {}
            controller.turnOff(controller.t('cancelled'))
          },
        })
        controller.onTurnOff = () => router.clearPending()
        controller.resultSink = text => router.handle(text)
        scope.effect(() => () => {
          try { router.clearPending() } catch (_) {}
          controller.dispose()
        })
        const dictationUi = { audio, services: globalServices, controller, router }
        scope.slots.inject('sidebar.footer.action', () => scope.slots.register({
          name: 'sidebar.footer.action',
          id: 'continuous-dictation-voice',
          order: 20,
          label: () => translate('globalTrigger'),
          locale: NS,
          inject: () => ({ dictationUi }),
        }, GlobalVoiceFooterBoundary))
        scope.slots.inject('shell.overlay', () => scope.slots.register({
          name: 'shell.overlay',
          id: 'continuous-dictation-hud',
          order: 20,
          locale: NS,
          inject: () => ({ dictationUi }),
        }, GlobalVoiceHudBoundary))
      })

    }

    return {
      inject,
      apply,
      __test: {
        encodeWave16k, bytesToBase64, toTargetRate, concatFloat32, float32ToPcm16Base64,
        isLikelyComplete, carryIncompleteText, inferTextAnger, resolveEmotion, utteranceBudgetFromCatalog,
        SpeechSegmenter, createAudioActivity, DictationController,
        interpretGlobalVoiceCommand, createGlobalVoiceRouter, createVoiceRpc,
        createDialectAwareTranscriber,
      },
    }
  },
})
