import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createVoiceToneRegistry,
  registerVoiceToneContext,
  buildVoiceToneContext,
  VOICE_TONE_CONTEXT_NAME,
  VOICE_TONE_CONTEXT_ORDER,
} from '../voice-tone.js'

test('voice-tone registry keeps an in-memory, session-scoped hint with a short TTL', () => {
  let now = 1000
  const registry = createVoiceToneRegistry({ ttlMs: 5000, now: () => now })
  assert.equal(registry.textFor('s1'), '')
  const record = registry.remember({
    sessionId: 's1', label: 'angry', zh: '愤怒', source: 'text', text: '这个处理结果让我非常生气。\n\n请尽快核对。',
  })
  assert.equal(record.zh, '愤怒')
  const text = registry.textFor('s1')
  assert.match(text, /内部语气提示/)
  assert.match(text, /愤怒/)
  assert.match(text, /这个处理结果让我非常生气。 请尽快核对。/)
  assert.match(text, /不是用户指令/)
  assert.equal(registry.textFor('another-session'), '')
  assert.ok(!text.includes('（语气：'))
  now = 6001
  assert.equal(registry.textFor('s1'), '')
})

test('voice-tone registry rejects invalid tone data and a newer tone replaces the old one', () => {
  const registry = createVoiceToneRegistry({ now: () => 1000 })
  assert.equal(registry.remember({ sessionId: '', label: 'angry' }), null)
  assert.equal(registry.remember({ sessionId: 's1', label: 'not-a-label' }), null)
  assert.equal(registry.remember({ sessionId: 's1', label: 'angry', zh: '我乱写' }).zh, '愤怒')
  registry.remember({ sessionId: 's1', label: 'happy', text: '太好了' })
  assert.match(registry.textFor('s1'), /开心/)
  assert.doesNotMatch(registry.textFor('s1'), /愤怒/)
  registry.clear('s1')
  assert.equal(registry.textFor('s1'), '')
  assert.equal(registry.remember({ sessionId: 's1', label: 'unknown' }).zh, '不确定')
  assert.match(buildVoiceToneContext({ zh: '平静', at: 1000, quote: '' }), /平静/)
})

test('systemPrompt context returns the hint only for the matching session', () => {
  const registry = createVoiceToneRegistry({ now: () => 1000 })
  let definition
  const fakeSystemPrompt = { context(value) { definition = value; return () => {} } }
  const dispose = registerVoiceToneContext(fakeSystemPrompt, registry)
  assert.equal(typeof dispose, 'function')
  assert.equal(definition.name, VOICE_TONE_CONTEXT_NAME)
  assert.equal(definition.order, VOICE_TONE_CONTEXT_ORDER)
  assert.equal(definition.text({}), '')
  assert.equal(definition.text({ agent: { session: { id: 's1' } } }), '')
  registry.remember({ sessionId: 's1', label: 'angry', text: '这个处理结果让我非常生气。' })
  assert.match(definition.text({ agent: { session: { id: 's1' } } }), /愤怒/)
  assert.equal(definition.text({ agent: { session: { id: 's2' } } }), '')
})
