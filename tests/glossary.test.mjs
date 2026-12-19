import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGlossaryService, DEFAULT_GLOSSARY_TERMS, matchSessionTitle } from '../asr-glossary.js'
import { apply as applyHost } from '../index.js'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-glossary-test-'))
}

test('pinyin+same-tone selection corrects the measured 钩机→勾稽 error and reports it', () => {
  const dir = tempDir()
  try {
    const service = createGlossaryService({ filePath: join(dir, 'missing.json') })
    const input = '请核对这份审计底稿里的应收账款、存货跌价准备和递延所得税资产，并把钩机差异按重要性水平汇总到研发费用加计扣除的辅助账。'
    const result = service.refine(input)
    assert.match(result.text, /勾稽差异/)
    assert.doesNotMatch(result.text, /钩机/)
    assert.deepEqual(result.corrections, [{ from: '钩机', to: '勾稽' }])
    assert.match(result.text, /审计底稿/)
    assert.match(result.text, /研发费用加计扣除/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('all default glossary terms are idempotent when already spelled correctly', () => {
  const dir = tempDir()
  try {
    const service = createGlossaryService({ filePath: join(dir, 'missing.json') })
    const input = DEFAULT_GLOSSARY_TERMS.join('，')
    const result = service.refine(input)
    assert.equal(result.text, input)
    assert.deepEqual(result.corrections, [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('non-glossary homophones are not touched and missing vocabulary never invents corrections', () => {
  const dir = tempDir()
  try {
    const service = createGlossaryService({ filePath: join(dir, 'missing.json') })
    const input = '今天下午我们讨论股价走势和会议安排，也谈到了攻势与公式的区别。'
    const result = service.refine(input)
    assert.equal(result.text, input)
    assert.deepEqual(result.corrections, [])
    assert.equal(result.text.includes('勾稽'), false)
    // These valid sentences collide with terms that were deliberately kept out
    // of the default list (研发支出/普通话/审计意见).
    for (const sentence of ['在研发之初，我们明确了范围。', '这个方法可以进一步普通化处理。', '我今天审计一件小事。']) {
      assert.equal(service.refine(sentence).text, sentence)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('user glossary JSON adds pinyin terms and intentional literal replacements without a restart', () => {
  const dir = tempDir()
  try {
    const file = join(dir, 'glossary.json')
    writeFileSync(file, JSON.stringify({ terms: ['青城交通设计院'], replace: { '语语音': '语音' } }), 'utf8')
    const service = createGlossaryService({ filePath: file })
    let result = service.refine('我们和清城交通设计院的财务部确认，语语音文字也可以改。')
    assert.match(result.text, /青城交通设计院/)
    assert.match(result.text, /语音文字也可以改/)
    assert.deepEqual(result.corrections.map(x => x.to).sort(), ['语音', '青城交通设计院'].sort())
    // Editing the file is picked up on the next call (mtime/size cache stamp).
    writeFileSync(file, JSON.stringify({ terms: ['青城交通设计院'], replace: { '语语音': '语音', '识识别': '识别' } }), 'utf8')
    result = service.refine('识识别准确率')
    assert.equal(result.text, '识别准确率')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('malformed user glossary falls back to defaults and RPC validates its payload', async () => {
  const dir = tempDir()
  try {
    const file = join(dir, 'bad.json')
    writeFileSync(file, '{ definitely not json', 'utf8')
    const service = createGlossaryService({ filePath: file })
    assert.match(service.refine('钩机差异').text, /勾稽差异/)
    assert.equal((await service.rpc('glossary/refine', { text: 42 })).ok, false)
    assert.deepEqual((await service.rpc('glossary/refine', { text: 42 })).error.details, {})
    assert.equal((await service.rpc('glossary/refine', { text: '钩机差异' })).value.text, '勾稽差异')
    assert.equal((await service.rpc('glossary/not-found', {})).ok, false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('explicit replacement outputs and protect entries are final against the pinyin pass', () => {
  const dir = tempDir()
  try {
    const file = join(dir, 'glossary.json')
    writeFileSync(file, JSON.stringify({ replace: { '某某设备': '钩稽设备' } }), 'utf8')
    const service = createGlossaryService({ filePath: file })
    let result = service.refine('检查某某设备清单。')
    assert.equal(result.text, '检查钩稽设备清单。', 'the replacement target must not be corrected again to 勾稽')
    assert.deepEqual(result.corrections, [{ from: '某某设备', to: '钩稽设备' }])

    writeFileSync(file, JSON.stringify({ replace: { '某设备': '钩机' }, protect: ['钩机'] }), 'utf8')
    result = service.refine('检查某设备。')
    assert.equal(result.text, '检查钩机。', 'an explicit replacement output is final even if it matches an ASR-wrong spelling')
    assert.deepEqual(result.corrections, [{ from: '某设备', to: '钩机' }])
    result = service.refine('检查钩机设备。')
    assert.equal(result.text, '检查钩机设备。', 'protect entries keep the chosen spelling and disable the default 钩机→勾稽 correction')
    assert.deepEqual(result.corrections, [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('fuzzy session title matching is token-bounded and length-penalized', async () => {
  const titles = ['财务复核', '产品发布准备', '自动化巡检', '季度项目里程碑报告']
  const match = await matchSessionTitle('季度项目里成碑报', titles)
  assert.equal(match?.index, 3)
  assert.equal(match?.title, '季度项目里程碑报告')
  assert.equal(match?.kind, 'pinyin-edit')
  assert.equal(match?.ambiguous, false)
  assert.equal((await matchSessionTitle('季度项目', titles))?.index, 3)
  assert.equal(await matchSessionTitle('财务复盘', titles), null, 'below-threshold match is rejected')
  assert.equal(await matchSessionTitle('不存在的客户会议', titles), null)
  assert.equal(await matchSessionTitle('', titles), null)
  assert.equal(await matchSessionTitle('季度项目', null), null)
  // A short title that is a prefix of the spoken query must not beat the
  // longer full title with an artificial fixed substring score.
  const long = await matchSessionTitle('财务复核保告', ['财务复核', '财务复核报告'])
  assert.equal(long?.index, 1)
  assert.equal(long?.ambiguous, false)
  // Pinyin is compared as tokens, never as a joined character string.
  assert.equal(await matchSessionTitle('安审底稿', ['班审底稿']), null)
  // A real runner-up within 0.06 makes the fuzzy result ambiguous.
  const tie = await matchSessionTitle('财务复核保告', ['财务复核报告', '财务复核抱告'])
  assert.equal(tie?.ambiguous, true)
})

test('Host connection RPC routes glossary/refine through the authenticated channel', async () => {
  let handler = null
  const ctx = {
    effect(fn) { try { fn() } catch (_) {} },
    inject(names, callback) {
      if (!names.includes('connection')) return
      const child = {
        connection: { rpc: { handle(channel, next) { handler = { channel, next }; return () => {} } } },
        webServer: {},
        effect(fn) { try { fn() } catch (_) {} },
      }
      callback(child)
    },
  }
  applyHost(ctx)
  assert.ok(handler, 'index.js should install its RPC handler')
  assert.equal(handler.channel, '/dsh-continuous-dictation')
  const result = await handler.next('glossary/refine', { text: '钩机差异' }, new AbortController().signal)
  assert.equal(result.ok, true)
  assert.match(result.value.text, /勾稽差异/)
  const bad = await handler.next('glossary/refine', { text: 1 }, new AbortController().signal)
  assert.equal(bad.ok, false)
  assert.deepEqual(bad.error.details, {})
  const matched = await handler.next('glossary/match-session', { query: '季度项目里成碑报', titles: ['财务复核', '季度项目里程碑报告'] }, new AbortController().signal)
  assert.equal(matched.ok, true)
  assert.equal(matched.value.match.title, '季度项目里程碑报告')
  // The title matcher has total input/DP budgets: a maximum-size legacy payload
  // is rejected synchronously instead of blocking the Host event loop.
  const huge = Array.from({ length: 500 }, () => '同'.repeat(256))
  const rejected = await handler.next('glossary/match-session', { query: '同'.repeat(200), titles: huge }, new AbortController().signal)
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error.code, 'glossary/bad-session-match')
  const aborted = new AbortController()
  aborted.abort()
  const cancelled = await handler.next('glossary/match-session', { query: '财务复核', titles: ['财务复核'] }, aborted.signal)
  assert.equal(cancelled.ok, false)
  assert.equal(cancelled.error.code, 'glossary/aborted')
  // NFKC expansion must not bypass the DP budget (U+FDFA raw length 1 → 15
  // normalized letters). This used to accept 30 titles and block for seconds.
  const expanded = await handler.next('glossary/match-session', {
    query: '\uFDFA'.repeat(256),
    titles: Array.from({ length: 30 }, () => '\uFDFA'.repeat(255) + 'ص'),
  }, new AbortController().signal)
  assert.equal(expanded.ok, false)
  assert.equal(expanded.error.code, 'glossary/bad-session-match')
  // A signal aborted while the async matcher is running must be observed
  // promptly after a yield, not only before the call starts.
  const running = new AbortController()
  setTimeout(() => running.abort(), 0)
  const started = Date.now()
  const interrupted = await handler.next('glossary/match-session', {
    query: '周期项目里程碑报告',
    titles: Array.from({ length: 120 }, (_, i) => '季度项目里程碑报告' + i),
  }, running.signal)
  assert.equal(interrupted.ok, false)
  assert.equal(interrupted.error.code, 'glossary/aborted')
  assert.ok(Date.now() - started < 1000, 'in-flight cancellation should stop within one second')
  const dialectStatus = await handler.next('dialect/status', {}, new AbortController().signal)
  assert.equal(dialectStatus.ok, true)
  assert.equal(typeof dialectStatus.value.enabled, 'boolean')
})
