import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGlossaryService, DEFAULT_GLOSSARY_TERMS } from '../asr-glossary.js'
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

test('malformed user glossary falls back to defaults and RPC validates its payload', () => {
  const dir = tempDir()
  try {
    const file = join(dir, 'bad.json')
    writeFileSync(file, '{ definitely not json', 'utf8')
    const service = createGlossaryService({ filePath: file })
    assert.match(service.refine('钩机差异').text, /勾稽差异/)
    assert.equal(service.rpc('glossary/refine', { text: 42 }).ok, false)
    assert.deepEqual(service.rpc('glossary/refine', { text: 42 }).error.details, {})
    assert.equal(service.rpc('glossary/refine', { text: '钩机差异' }).value.text, '勾稽差异')
    assert.equal(service.rpc('glossary/not-found', {}).ok, false)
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
})
