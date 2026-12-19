import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { matchSessionTitle } from '../asr-glossary.js'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')
let definition
const fakeWindow = { __ModuleLoader__: { load(d) { definition = d } } }
new Function('window', source)(fakeWindow)
const plugin = definition.factory(() => ({ Component: class {} }))
const { interpretGlobalVoiceCommand, createGlobalVoiceRouter, DictationController, createVoiceRpc } = plugin.__test

test('global voice commands parse into explicit UI intents, otherwise remain ordinary prompts', () => {
  assert.deepEqual(interpretGlobalVoiceCommand('新建会话'), { kind: 'new-session' })
  assert.deepEqual(interpretGlobalVoiceCommand('新建会话，帮我核对今天的账。'), { kind: 'new-session', prompt: '帮我核对今天的账。' })
  assert.deepEqual(interpretGlobalVoiceCommand('打开插件市场'), { kind: 'panel', panel: 'plugins' })
  assert.deepEqual(interpretGlobalVoiceCommand('打开自动化任务'), { kind: 'panel', panel: 'schedules' })
  assert.deepEqual(interpretGlobalVoiceCommand('回到会话'), { kind: 'panel', panel: null })
  assert.deepEqual(interpretGlobalVoiceCommand('切换到财务复核'), { kind: 'switch-session', query: '财务复核' })
  assert.deepEqual(interpretGlobalVoiceCommand('切到上一个会话'), { kind: 'switch-session', relative: true, direction: -1 })
  assert.deepEqual(interpretGlobalVoiceCommand('停止语音命令'), { kind: 'stop' })
  assert.deepEqual(interpretGlobalVoiceCommand('帮我把这笔收入的分录说明写清楚。'), { kind: 'prompt', text: '帮我把这笔收入的分录说明写清楚。' })
  assert.deepEqual(interpretGlobalVoiceCommand('看看合同里有没有需要改的条款'), { kind: 'prompt', text: '看看合同里有没有需要改的条款' })
  // Broad verbs must not steal ordinary follow-up prompts as session switches.
  assert.deepEqual(interpretGlobalVoiceCommand('回到刚才的问题继续分析'), { kind: 'prompt', text: '回到刚才的问题继续分析' })
  assert.deepEqual(interpretGlobalVoiceCommand('帮我回到项目里的收入确认那段'), { kind: 'prompt', text: '帮我回到项目里的收入确认那段' })
  assert.deepEqual(interpretGlobalVoiceCommand('去查一下今天的日历'), { kind: 'prompt', text: '去查一下今天的日历' })
  assert.deepEqual(interpretGlobalVoiceCommand('返回上一个版本看看'), { kind: 'prompt', text: '返回上一个版本看看' })
  for (const phrase of ['回到我们刚才的对话', '打开并总结今天的会话', '去查一下今天的会话']) {
    const command = interpretGlobalVoiceCommand(phrase)
    assert.equal(command.kind, 'switch-session')
    assert.equal(command.fallbackPrompt, true)
  }
  // English commands advertised by the English HUD are real commands.
  assert.deepEqual(interpretGlobalVoiceCommand('new session'), { kind: 'new-session' })
  assert.deepEqual(interpretGlobalVoiceCommand('new session, check the numbers'), { kind: 'new-session', prompt: 'check the numbers' })
  assert.deepEqual(interpretGlobalVoiceCommand('open plugin market'), { kind: 'panel', panel: 'plugins' })
  assert.deepEqual(interpretGlobalVoiceCommand('open scheduled tasks'), { kind: 'panel', panel: 'schedules' })
  assert.deepEqual(interpretGlobalVoiceCommand('switch to next session'), { kind: 'switch-session', relative: true, direction: 1 })
  // Preamble sentence, spoken lead-in, then an object-first switch command.
  assert.deepEqual(
    interpretGlobalVoiceCommand('前面是在闲聊。呃，现在把绘画窗口切换到季度项目里成碑报。'),
    { kind: 'switch-session', query: '季度项目里成碑报', sessionContext: true },
  )
  assert.deepEqual(interpretGlobalVoiceCommand('现在把会话窗口切换到季度项目里程碑报告'), { kind: 'switch-session', query: '季度项目里程碑报告', sessionContext: true })
  assert.deepEqual(interpretGlobalVoiceCommand('帮我把当前会话切到财务复核'), { kind: 'switch-session', query: '财务复核', sessionContext: true })
  assert.deepEqual(interpretGlobalVoiceCommand('把绘画窗口切换到上一个会话'), { kind: 'switch-session', relative: true, direction: -1 })
  assert.deepEqual(interpretGlobalVoiceCommand('切换会话到财务复核'), { kind: 'switch-session', query: '财务复核', sessionContext: true })
  // Broad editing verbs are ordinary prompts, including in a final sentence.
  for (const phrase of [
    '请帮我润色这句英文。改成过去式。',
    '把绘画改成水彩风格',
    '把页面改成深色模式',
    '帮我写一封邮件。改成正式语气。',
    '总结今天的会议。改为按时间排序。',
    '请帮我改一下这个设置。切换到静音模式。',
    '帮我写个自动化脚本。切换到后台运行。',
    '把窗口切到全屏',
    '把页面切换到深色模式',
    '把页面换到下一页',
    '把屏幕切到横屏',
    '把面板换到右边',
    '把界面切到中文',
    '把绘画换到水彩风格',
  ]) assert.deepEqual(interpretGlobalVoiceCommand(phrase), { kind: 'prompt', text: phrase })
})

function makeRouterHarness() {
  const calls = []
  const statuses = []
  const rows = {
    s1: { id: 's1', displayTitle: '财务复核', updatedAt: 100, retainedBy: { mainView: 1 } },
    s2: { id: 's2', displayTitle: '产品发布准备', updatedAt: 200, retainedBy: { mainView: 0 } },
    s3: { id: 's3', displayTitle: '自动化巡检', updatedAt: 50, retainedBy: { mainView: 0 } },
    s4: { id: 's4', displayTitle: '子代理记录', origin: 'subagent', updatedAt: 999, retainedBy: { mainView: 0 } },
    s5: { id: 's5', displayTitle: '侧边聊天', origin: 'side', updatedAt: 998, retainedBy: { mainView: 0 } },
    s6: { id: 's6', displayTitle: '归档旧会话', updatedAt: 997, retainedBy: { mainView: 0 } },
    s7: { id: 's7', displayTitle: '空白会话', blank: true, updatedAt: 996, retainedBy: { mainView: 0 } },
  }
  const snapshot = { ids: Object.keys(rows), byId: rows }
  let created = 0
  const sessions = {
    list: { getSnapshot: () => snapshot },
    create: async (opts) => {
      calls.push(['create', opts])
      const id = 'new-' + (++created)
      rows[id] = { id, displayTitle: '新会话' + created, updatedAt: 300 + created, retainedBy: { mainView: 0 } }
      snapshot.ids.push(id)
      return id
    },
    using: async (id, opts, fn) => fn({
      ready: Promise.resolve({ session: { prompt: async (content, mode) => { calls.push(['prompt', id, content, mode]); return { ok: true } } } }),
    }),
  }
  const uiWorkspace = { openSession: (id) => {
    calls.push(['open', id])
    for (const row of Object.values(rows)) row.retainedBy = { mainView: row.id === id ? 1 : 0 }
  } }
  const layout = { selectPanel: (id) => calls.push(['panel', id]) }
  const workspaces = { list: { getSnapshot: () => ({
    items: [{ workspaceId: 'w1', sessionIds: snapshot.ids }],
    archivedSessionIds: new Set(['s6']),
  }) } }
  const openedPluginNavigation = []
  const options = {
    t: (key, vars) => key + (vars ? ':' + JSON.stringify(vars) : ''),
    sessions, uiWorkspace, workspaces, layout,
    matchSession: async (query, titles) => ({ match: await matchSessionTitle(query, titles) }),
    getPluginNavigation: () => ({ openList: () => openedPluginNavigation.push('openList') }),
    onStatus: (text, tone) => statuses.push([text, tone || 'info']),
    onStop: () => calls.push(['stop']),
  }
  return { router: createGlobalVoiceRouter(options), calls, statuses, options, openedPluginNavigation, rows, snapshot }
}

test('global router sends ordinary speech to the current session and explicit new-session speech to a new one', async () => {
  const { router, calls } = makeRouterHarness()
  let result = await router.handle('帮我把这笔收入的分录说明写清楚。')
  assert.equal(result.ok, true)
  assert.deepEqual(calls.shift(), ['open', 's1'])
  assert.deepEqual(calls.shift(), ['prompt', 's1', [{ type: 'text', text: '帮我把这笔收入的分录说明写清楚。' }], 'queue'])
  result = await router.handle('新建会话，帮我核对今天的账。')
  assert.equal(result.ok, true)
  assert.deepEqual(calls.shift(), ['create', { workspaceId: 'w1' }])
  assert.deepEqual(calls.shift(), ['open', 'new-1'])
  assert.deepEqual(calls.shift(), ['prompt', 'new-1', [{ type: 'text', text: '帮我核对今天的账。' }], 'queue'])
  result = await router.handle('新建会话')
  assert.equal(result.ok, true)
  assert.deepEqual(calls.shift(), ['create', { workspaceId: 'w1' }])
  assert.deepEqual(calls.shift(), ['open', 'new-2'])
})

test('global router switches by title, by relative position, opens panels and stops by voice', async () => {
  const { router, calls, openedPluginNavigation } = makeRouterHarness()
  assert.equal((await router.handle('切换到产品发布准备')).sessionId, 's2')
  assert.deepEqual(calls.shift(), ['open', 's2'])
  assert.equal((await router.handle('切到上一个会话')).ok, true)
  assert.deepEqual(calls.shift(), ['open', 's1'], 'current is the newest row s2; previous is the next-older row s1')
  assert.equal((await router.handle('打开插件市场')).ok, true)
  assert.deepEqual(openedPluginNavigation, ['openList'])
  assert.equal((await router.handle('打开自动化任务')).ok, true)
  assert.deepEqual(calls.shift(), ['panel', 'schedules'])
  assert.equal((await router.handle('回到会话')).ok, true)
  assert.deepEqual(calls.shift(), ['panel', null])
  assert.equal((await router.handle('停止语音命令')).action, 'stop')
  assert.deepEqual(calls.shift(), ['stop'])
})

test('global router reports a clear miss instead of sending an unknown switch target as a prompt', async () => {
  const { router, calls, statuses } = makeRouterHarness()
  const result = await router.handle('切换到不存在的客户会议')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'not-found')
  assert.equal(calls.length, 0)
  assert.match(statuses.at(-1)[0], /globalSessionNotFound/)
  assert.equal(statuses.at(-1)[1], 'error')
})

test('global router switches only among sidebar-visible sessions and filters subagent, side and archived rows', async () => {
  const { router, calls } = makeRouterHarness()
  let result = await router.handle('切到上一个会话')
  assert.equal(result.ok, true)
  assert.equal(result.sessionId, 's3', 'hidden rows with newer timestamps must not enter relative switching')
  assert.deepEqual(calls.shift(), ['open', 's3'])
  for (const hidden of ['子代理记录', '侧边聊天', '归档旧会话', '空白会话']) {
    result = await router.handle('切换到' + hidden)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'not-found')
  }
  assert.equal(calls.length, 0)
})

test('natural object-first switch command with a misheard session title uses pinyin fuzzy matching', async () => {
  const h = makeRouterHarness()
  h.rows.s8 = { id: 's8', displayTitle: '季度项目里程碑报告', updatedAt: 60, retainedBy: { mainView: 0 } }
  h.snapshot.ids.push('s8')
  const spoken = '前面是在闲聊。呃，现在把绘画窗口切换到季度项目里成碑报。'
  const result = await h.router.handle(spoken)
  assert.equal(result.ok, true)
  assert.equal(result.action, 'switch-session')
  assert.equal(result.sessionId, 's8')
  assert.deepEqual(h.calls.shift(), ['open', 's8'])
  assert.match(h.statuses.at(-1)[0], /globalSwitched:.*季度项目里程碑报告/)
  // Exact title path uses the same natural object-first pattern.
  const second = await h.router.handle('现在把会话窗口切换到季度项目里程碑报告')
  assert.equal(second.sessionId, 's8')
  // Fuzzy must not turn a nonsense title into a real one.
  const miss = await h.router.handle('切换到不存在的客户会议')
  assert.equal(miss.ok, false)
  assert.equal(miss.reason, 'not-found')
  // Weak "open/summarize ... 会话" must never use fuzzy matching: exact
  // containment may open, but otherwise the original sentence is a prompt.
  h.rows.s9 = { id: 's9', displayTitle: '项目复盘', updatedAt: 59, retainedBy: { mainView: 0 } }
  h.snapshot.ids.push('s9')
  const task = '打开并总结今天的项目复盘会话'
  const prompt = await h.router.handle(task)
  assert.equal(prompt.action, 'prompt')
  assert.equal(prompt.sessionId, 's8')
  const last = h.calls.pop()
  assert.deepEqual(last, ['prompt', 's8', [{ type: 'text', text: task }], 'queue'])
})

test('voice can address an existing session directly without a separate switch command', () => {
  assert.deepEqual(
    interpretGlobalVoiceCommand('给财务复核发：把上个月银行流水再核一下。'),
    { kind: 'send-to-session', query: '财务复核', prompt: '把上个月银行流水再核一下。' },
  )
  assert.deepEqual(
    interpretGlobalVoiceCommand('在财务复核里问：这个版本什么时候上线？'),
    { kind: 'send-to-session', query: '财务复核', prompt: '这个版本什么时候上线？', explicitSession: true },
  )
  assert.deepEqual(
    interpretGlobalVoiceCommand('帮我跟产品发布准备那个会话说：请把发布单发我'),
    { kind: 'send-to-session', query: '产品发布准备', prompt: '请把发布单发我', explicitSession: true },
  )
  assert.deepEqual(
    interpretGlobalVoiceCommand('对上次说的财务复核发，把结果交出来'),
    { kind: 'send-to-session', query: '财务复核', prompt: '把结果交出来' },
  )
  assert.deepEqual(
    interpretGlobalVoiceCommand('给财务复核发消息说：你好'),
    { kind: 'send-to-session', query: '财务复核', prompt: '你好' },
  )
  assert.deepEqual(
    interpretGlobalVoiceCommand('找一下财务复核问：你好'),
    { kind: 'send-to-session', query: '财务复核', prompt: '你好' },
  )
  assert.deepEqual(
    interpretGlobalVoiceCommand('给到北京出差发：请把行程发我。'),
    { kind: 'send-to-session', query: '到北京出差', prompt: '请把行程发我。' },
  )
  assert.deepEqual(
    interpretGlobalVoiceCommand('给一下科技发：你好'),
    { kind: 'send-to-session', query: '一下科技', prompt: '你好' },
  )
  for (const phrase of [
    '给我说说今天的事', '跟我说：今天的事', '他告诉：不行', '我们在群里说：明天见', '给我发：一条消息', '对财务复核说：',
    '给我自己发：你好', '对我们自己发：你好', '给我们俩发：你好', '给本人发：你好', '给各位发：你好',
    '给所有人发：你好', '给每个人发：你好', '跟所有人说：明天开会', '向我团队发：问候',
  ]) {
    assert.deepEqual(interpretGlobalVoiceCommand(phrase), { kind: 'prompt', text: phrase })
  }
})

test('send-to-session opens and prompts only the resolved existing target', async () => {
  const h = makeRouterHarness()
  const sent = await h.router.handle('给财务复核发：把上个月银行流水再核一下。')
  assert.equal(sent.ok, true)
  assert.equal(sent.action, 'send-to-session')
  assert.equal(sent.sessionId, 's1')
  assert.deepEqual(h.calls.shift(), ['open', 's1'])
  assert.deepEqual(h.calls.shift(), ['prompt', 's1', [{ type: 'text', text: '把上个月银行流水再核一下。' }], 'queue'])
  assert.match(h.statuses.at(-1)[0], /globalSent:.*财务复核/)

  const asked = await h.router.handle('在产品发布准备里问：这个版本什么时候上线？')
  assert.equal(asked.ok, true)
  assert.equal(asked.sessionId, 's2')
  assert.deepEqual(h.calls.shift(), ['open', 's2'])
  assert.deepEqual(h.calls.shift(), ['prompt', 's2', [{ type: 'text', text: '这个版本什么时候上线？' }], 'queue'])

  const callCount = h.calls.length
  const miss = await h.router.handle('给不存在的客户会议这个会话发：帮我处理一下')
  assert.equal(miss.ok, false)
  assert.equal(miss.action, 'send-to-session')
  assert.equal(miss.reason, 'not-found')
  assert.equal(h.calls.length, callCount, 'unknown target must not open or prompt anything')
  assert.equal(h.statuses.at(-1)[1], 'error')

  h.rows.s8 = { id: 's8', displayTitle: '季度项目里程碑报告', updatedAt: 60, retainedBy: { mainView: 0 } }
  h.snapshot.ids.push('s8')
  const fuzzy = await h.router.handle('给季度项目里成碑报发：第四条请写得更清楚')
  assert.equal(fuzzy.ok, true)
  assert.equal(fuzzy.action, 'send-to-session')
  assert.equal(fuzzy.sessionId, 's8')
  assert.deepEqual(h.calls.shift(), ['open', 's8'])
  assert.deepEqual(h.calls.shift(), ['prompt', 's8', [{ type: 'text', text: '第四条请写得更清楚' }], 'queue'])
})

test('send-to-session uses exact-title priority and refuses ambiguous visible matches', async () => {
  const h = makeRouterHarness()
  h.rows.long = { id: 'long', displayTitle: '财务复核报告', updatedAt: 500, retainedBy: { mainView: 0 } }
  h.snapshot.ids.push('long')
  h.options.uiWorkspace.openSession('s2')
  h.calls.length = 0
  const exact = await h.router.handle('给财务复核发：把上个月流水再核一下。')
  assert.equal(exact.ok, true)
  assert.equal(exact.sessionId, 's1', 'the exact title must beat the newer, longer title that contains it')
  assert.deepEqual(h.calls.shift(), ['open', 's1'])
  assert.deepEqual(h.calls.shift(), ['prompt', 's1', [{ type: 'text', text: '把上个月流水再核一下。' }], 'queue'])

  h.rows.dup = { id: 'dup', displayTitle: '财务复核', updatedAt: 600, retainedBy: { mainView: 0 } }
  h.snapshot.ids.push('dup')
  const callCount = h.calls.length
  const statusCount = h.statuses.length
  const duplicate = await h.router.handle('在财务复核会话里问：哪一份是最终稿？')
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.action, 'send-to-session')
  assert.equal(duplicate.reason, 'ambiguous')
  assert.equal(h.calls.length, callCount, 'duplicate exact titles must not open or prompt anything')
  assert.equal(h.statuses.length, statusCount + 1)
  assert.equal(h.statuses.at(-1)[1], 'error')
  assert.match(h.statuses.at(-1)[0], /globalSessionAmbiguous:.*财务复核/)

  const h2 = makeRouterHarness()
  h2.rows.s1.displayTitle = '预算复核'
  h2.rows.a = { id: 'a', displayTitle: '财务复核报告', updatedAt: 500, retainedBy: { mainView: 0 } }
  h2.rows.b = { id: 'b', displayTitle: '财务复核摘要', updatedAt: 400, retainedBy: { mainView: 0 } }
  h2.snapshot.ids.push('a', 'b')
  h2.options.uiWorkspace.openSession('s2')
  h2.calls.length = 0
  const multiple = await h2.router.handle('给财务复核发：把上个月流水再核一下。')
  assert.equal(multiple.ok, false)
  assert.equal(multiple.reason, 'ambiguous')
  assert.equal(h2.calls.length, 0, 'multiple substring matches must not open or prompt anything')
})

test('unmarked natural sentences that happen to look like targeted sends fall back to the current assistant', async () => {
  const h = makeRouterHarness()
  const text = '给妈妈发消息，说我晚点回家'
  const result = await h.router.handle(text)
  assert.equal(result.ok, true)
  assert.equal(result.action, 'prompt')
  assert.equal(result.sessionId, 's1')
  assert.deepEqual(h.calls.shift(), ['open', 's1'])
  assert.deepEqual(h.calls.shift(), ['prompt', 's1', [{ type: 'text', text }], 'queue'])
})

test('only the 找 lead removes 到/一下; real titles beginning with those words still match exactly', async () => {
  const h = makeRouterHarness()
  h.rows.dao = { id: 'dao', displayTitle: '到北京出差', updatedAt: 100, retainedBy: { mainView: 0 } }
  h.rows.bj = { id: 'bj', displayTitle: '北京出差', updatedAt: 90, retainedBy: { mainView: 0 } }
  h.rows.yixia = { id: 'yixia', displayTitle: '一下科技', updatedAt: 80, retainedBy: { mainView: 0 } }
  h.rows.keji = { id: 'keji', displayTitle: '科技', updatedAt: 70, retainedBy: { mainView: 0 } }
  h.snapshot.ids.push('dao', 'bj', 'yixia', 'keji')
  h.options.uiWorkspace.openSession('s2')
  h.calls.length = 0
  const trip = await h.router.handle('给到北京出差发：请把行程发我。')
  assert.equal(trip.ok, true)
  assert.equal(trip.sessionId, 'dao', '给到的“到” belongs to the title')
  assert.deepEqual(h.calls.shift(), ['open', 'dao'])
  assert.deepEqual(h.calls.shift(), ['prompt', 'dao', [{ type: 'text', text: '请把行程发我。' }], 'queue'])
  const tech = await h.router.handle('给一下科技发：你好')
  assert.equal(tech.ok, true)
  assert.equal(tech.sessionId, 'yixia', '给一下的“一下” belongs to the title')
  assert.deepEqual(h.calls.shift(), ['open', 'yixia'])
  assert.deepEqual(h.calls.shift(), ['prompt', 'yixia', [{ type: 'text', text: '你好' }], 'queue'])
})

test('a clear session-name prefix routes the text to that session without saying switch first', async () => {
  const h = makeRouterHarness()
  const sent = await h.router.handle('财务复核，把上个月流水再核一下。')
  assert.equal(sent.ok, true)
  assert.equal(sent.action, 'send-to-session')
  assert.equal(sent.sessionId, 's1')
  assert.deepEqual(h.calls.shift(), ['open', 's1'])
  assert.deepEqual(h.calls.shift(), ['prompt', 's1', [{ type: 'text', text: '把上个月流水再核一下。' }], 'queue'])
  assert.match(h.statuses.at(-1)[0], /globalSent:.*财务复核/)

  h.rows.s8 = { id: 's8', displayTitle: '季度项目里程碑报告', updatedAt: 60, retainedBy: { mainView: 0 } }
  h.snapshot.ids.push('s8')
  const fuzzy = await h.router.handle('季度项目里成碑报，第四条请写得更清楚')
  assert.equal(fuzzy.ok, true)
  assert.equal(fuzzy.sessionId, 's8')
  assert.deepEqual(h.calls.shift(), ['open', 's8'])
  assert.deepEqual(h.calls.shift(), ['prompt', 's8', [{ type: 'text', text: '第四条请写得更清楚' }], 'queue'])
})

test('a title mentioned only in the middle asks for confirmation before sending anywhere', async () => {
  const h = makeRouterHarness()
  const text = '请把财务复核上个月的数据整理成表格'
  const asked = await h.router.handle(text)
  assert.equal(asked.ok, true)
  assert.equal(asked.action, 'await-target-confirm')
  assert.equal(asked.candidate, 's1')
  assert.equal(h.calls.length, 0, 'nothing may be sent before confirmation')
  assert.match(h.statuses.at(-1)[0], /globalConfirmTarget:.*财务复核/)

  const confirmed = await h.router.handle('确认')
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.action, 'send-to-session')
  assert.equal(confirmed.sessionId, 's1')
  assert.deepEqual(h.calls.shift(), ['open', 's1'])
  assert.deepEqual(h.calls.shift(), ['prompt', 's1', [{ type: 'text', text }], 'queue'])
})

test('multiple mentioned sessions and cancellation stay held instead of guessing or sending to current', async () => {
  const h = makeRouterHarness()
  const text = '请把财务复核和产品发布准备的资料整理到一起'
  const asked = await h.router.handle(text)
  assert.equal(asked.action, 'await-target-confirm')
  assert.deepEqual([...asked.candidates].sort(), ['s1', 's2'])
  assert.equal(h.calls.length, 0)
  assert.match(h.statuses.at(-1)[0], /globalTargetAmbiguous:/)
  assert.ok(h.statuses.at(-1)[0].includes('财务复核') && h.statuses.at(-1)[0].includes('产品发布准备'))
  const stillAsked = await h.router.handle('确认')
  assert.equal(stillAsked.action, 'await-target-confirm')
  assert.equal(stillAsked.reason, 'need-selection')
  assert.equal(h.calls.length, 0)
  const chosen = await h.router.handle('财务复核')
  assert.equal(chosen.ok, true)
  assert.equal(chosen.action, 'send-to-session')
  assert.equal(chosen.sessionId, 's1')
  assert.deepEqual(h.calls.shift(), ['open', 's1'])
  assert.deepEqual(h.calls.shift(), ['prompt', 's1', [{ type: 'text', text }], 'queue'])

  const h2 = makeRouterHarness()
  const question = await h2.router.handle('请把财务复核上个月的数据整理成表格')
  assert.equal(question.action, 'await-target-confirm')
  const cancelled = await h2.router.handle('取消')
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.action, 'cancel-target')
  assert.equal(h2.calls.length, 0, 'cancel must not send to current or target')
  assert.match(h2.statuses.at(-1)[0], /globalTargetCancelled/)
})

test('a new sentence mentioning the same title replaces pending instead of confirming the old prompt', async () => {
  const h = makeRouterHarness()
  await h.router.handle('请把财务复核上个月的数据整理成表格')
  assert.equal(h.calls.length, 0)
  const fresh = await h.router.handle('请让财务复核把新的报表发我')
  assert.equal(fresh.action, 'await-target-confirm')
  assert.equal(fresh.candidate, 's1')
  assert.equal(h.calls.length, 0)
  const newest = await h.router.handle('确认')
  assert.equal(newest.action, 'send-to-session')
  assert.equal(newest.sessionId, 's1')
  assert.deepEqual(h.calls.shift(), ['open', 's1'])
  assert.deepEqual(h.calls.shift(), ['prompt', 's1', [{ type: 'text', text: '请让财务复核把新的报表发我' }], 'queue'])

  const h2 = makeRouterHarness()
  await h2.router.handle('请把财务复核上个月的数据整理成表格')
  const prefix = await h2.router.handle('财务复核，把新的报表发我')
  assert.equal(prefix.action, 'send-to-session')
  assert.equal(prefix.sessionId, 's1')
  assert.deepEqual(h2.calls.shift(), ['open', 's1'])
  assert.deepEqual(h2.calls.shift(), ['prompt', 's1', [{ type: 'text', text: '把新的报表发我' }], 'queue'])
})

test('auto prefix routing never guesses when exact or literal title matches are not unique', async () => {
  const h = makeRouterHarness()
  h.rows.dup = { id: 'dup', displayTitle: '财务复核', updatedAt: 600, retainedBy: { mainView: 0 } }
  h.snapshot.ids.push('dup')
  const duplicate = await h.router.handle('财务复核，把上个月流水再核一下。')
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.reason, 'ambiguous')
  assert.equal(h.calls.length, 0)

  const h2 = makeRouterHarness()
  h2.rows.s1.displayTitle = '预算复核'
  h2.rows.a = { id: 'a', displayTitle: '财务复核报告', updatedAt: 500, retainedBy: { mainView: 0 } }
  h2.rows.b = { id: 'b', displayTitle: '财务复核摘要', updatedAt: 400, retainedBy: { mainView: 0 } }
  h2.snapshot.ids.push('a', 'b')
  const multiple = await h2.router.handle('财务复核，把上个月流水再核一下。')
  assert.equal(multiple.action, 'await-target-confirm')
  assert.deepEqual([...multiple.candidates].sort(), ['a', 'b'])
  assert.equal(h2.calls.length, 0)
  const chosen = await h2.router.handle('财务复核报告')
  assert.equal(chosen.action, 'send-to-session')
  assert.equal(chosen.sessionId, 'a')
  assert.deepEqual(h2.calls.shift(), ['open', 'a'])
  assert.deepEqual(h2.calls.shift(), ['prompt', 'a', [{ type: 'text', text: '把上个月流水再核一下。' }], 'queue'])
})

test('confirmation rechecks visibility; archived targets are refused and expired confirmations are not prompts', async () => {
  const h = makeRouterHarness()
  await h.router.handle('请把财务复核上个月的数据整理成表格')
  const original = h.options.workspaces.list.getSnapshot
  h.options.workspaces.list.getSnapshot = () => {
    const snapshot = original()
    snapshot.archivedSessionIds.add('s1')
    return snapshot
  }
  const archived = await h.router.handle('确认')
  assert.equal(archived.ok, false)
  assert.equal(archived.reason, 'not-visible')
  assert.equal(h.calls.length, 0)
  assert.match(h.statuses.at(-1)[0], /globalTargetUnavailable/)

  const h2 = makeRouterHarness()
  h2.options.pendingTargetTtlMs = 30
  await h2.router.handle('请把财务复核上个月的数据整理成表格')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.match(h2.statuses.at(-1)[0], /globalTargetExpired/)
  const late = await h2.router.handle('确认')
  assert.equal(late.action, 'target-expired')
  assert.equal(h2.calls.length, 0)
})

test('prefix uniqueness uses the matcher’s punctuation-insensitive key, not only raw includes', async () => {
  const h = makeRouterHarness()
  h.rows.a = { id: 'a', displayTitle: '财务复核：报告A', updatedAt: 100, retainedBy: { mainView: 0 } }
  h.rows.b = { id: 'b', displayTitle: '财务复核-报告B', updatedAt: 500, retainedBy: { mainView: 0 } }
  h.snapshot.ids.push('a', 'b')
  const ambiguousContains = await h.router.handle('财务复核报告，把上个月流水再核一下。')
  assert.equal(ambiguousContains.action, 'await-target-confirm')
  assert.deepEqual([...ambiguousContains.candidates].sort(), ['a', 'b'])
  assert.equal(h.calls.length, 0)
  const picked = await h.router.handle('财务复核报告B')
  assert.equal(picked.action, 'send-to-session')
  assert.equal(picked.sessionId, 'b')
  assert.deepEqual(h.calls.shift(), ['open', 'b'])
  assert.deepEqual(h.calls.shift(), ['prompt', 'b', [{ type: 'text', text: '把上个月流水再核一下。' }], 'queue'])

  const h2 = makeRouterHarness()
  h2.rows.oldA = { id: 'oldA', displayTitle: '财务复核（旧）', updatedAt: 100, retainedBy: { mainView: 0 } }
  h2.rows.oldB = { id: 'oldB', displayTitle: '财务复核·旧', updatedAt: 500, retainedBy: { mainView: 0 } }
  h2.snapshot.ids.push('oldA', 'oldB')
  const ambiguousExact = await h2.router.handle('财务复核旧，请整理。')
  assert.equal(ambiguousExact.ok, false)
  assert.equal(ambiguousExact.reason, 'ambiguous')
  assert.equal(h2.calls.length, 0)
})

test('soft “open/return to … conversation” phrasing falls back to an ordinary prompt when no title matches', async () => {
  const { router, calls } = makeRouterHarness()
  const text = '打开并总结今天的会话'
  const result = await router.handle(text)
  assert.equal(result.ok, true)
  assert.equal(result.action, 'prompt')
  assert.deepEqual(calls.shift(), ['open', 's1'])
  assert.deepEqual(calls.shift(), ['prompt', 's1', [{ type: 'text', text }], 'queue'])
})

test('global mode hands recognized text to the root sink without touching a Session draft', async () => {
  const received = []
  const requests = []
  const glossaryCalls = []
  let inserts = 0
  const env = { current: { input: { phase: 'plain', draft: '', draftRev: 1 }, inputActions: { insertText() { inserts += 1; return true } }, running: false, audio: { active: false } } }
  const ctrl = new DictationController(env, {
    voiceprint: { verify: async () => ({ match: true, score: 0.9, threshold: 0.55 }) },
    transcribe: async (request) => { requests.push(request); return { ok: true, value: { text: '打开插件试场' } } },
    glossary: async (text) => {
      glossaryCalls.push(text)
      // This mirrors the unwrapped value returned by createVoiceRpc (the Host
      // wire envelope is removed by that helper and failures throw).
      return { text: '打开插件市场', corrections: [{ from: '打开插件试场', to: '打开插件市场' }] }
    },
  })
  ctrl.t = (key) => key
  ctrl.resultSink = (text) => { received.push(text); return Promise.resolve() }
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.catalog = {
    selection: { providerId: 'p', language: 'auto' },
    providers: [{ id: 'p', name: 'SenseVoice', location: 'local', languages: ['auto', 'zh'] }],
  }
  ctrl.busy = 1
  await ctrl.transcribeOne('eA==', 0)
  assert.deepEqual(received, ['打开插件市场'])
  assert.deepEqual(glossaryCalls, ['打开插件试场'])
  assert.equal(requests[0].language, 'auto', 'auto must stay auto so non-Mandarin languages are still detected')
  assert.deepEqual(ctrl.getSnapshot().lastCorrections, [{ from: '打开插件试场', to: '打开插件市场' }])
  assert.equal(inserts, 0, 'global mode must not write into the old per-session composer')
  // A dismissed startup/enrollment error and the last command result must not
  // stick across an explicit stop/start cycle.
  ctrl.set({ voiceError: 'enroll failed', globalStatus: 'old result' })
  let turnOffCalls = 0
  ctrl.onTurnOff = () => { turnOffCalls += 1 }
  ctrl.turnOff('dismissed')
  assert.equal(turnOffCalls, 1, 'controller turnOff must notify the pending-target cleanup hook')
  assert.equal(ctrl.getSnapshot().voiceError, '')
  assert.equal(ctrl.getSnapshot().globalStatus, '')
  assert.equal(ctrl.getSnapshot().enabled, false)
})

test('an explicit DSH language selection is forwarded unchanged', async () => {
  const requests = []
  const env = { current: { input: { phase: 'plain', draft: '', draftRev: 1 }, inputActions: {}, running: false, audio: { active: false } } }
  const ctrl = new DictationController(env, {
    voiceprint: { verify: async () => ({ match: true, score: 0.9, threshold: 0.55 }) },
    transcribe: async (request) => { requests.push(request); return { ok: true, value: { text: '打开插件市场' } } },
  })
  ctrl.t = (key) => key
  ctrl.resultSink = () => Promise.resolve()
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.catalog = {
    selection: { providerId: 'p', language: 'en' },
    providers: [{ id: 'p', name: 'SenseVoice', location: 'local', languages: ['auto', 'zh', 'en', 'yue', 'ja', 'ko'] }],
  }
  ctrl.busy = 1
  await ctrl.transcribeOne('eA==', 0)
  assert.equal(requests[0].language, 'en')
})

test('voiceRpc unwraps the Host envelope and throws on failures before the controller consumes it', async () => {
  const value = { text: '钩机差异', corrections: [{ from: '钩机', to: '勾稽' }] }
  let failing = false
  const rpc = createVoiceRpc({
    rpc: {
      call: async () => failing
        ? { ok: false, error: { code: 'glossary/bad-input', message: 'bad input', details: {} } }
        : { ok: true, value },
    },
  })
  assert.equal(await rpc('glossary/refine', { text: '钩机差异' }), value)
  assert.equal((await rpc('glossary/refine', { text: '钩机差异' })).value, undefined)
  failing = true
  await assert.rejects(() => rpc('glossary/refine', { text: 'x' }), (error) => error.code === 'glossary/bad-input')
})
