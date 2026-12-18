import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

let definition
const fakeWindow = { __ModuleLoader__: { load(d) { definition = d } } }
new Function('window', source)(fakeWindow)
class FakeReactComponent { constructor(props) { this.props = props } }
const plugin = definition.factory(() => ({ Component: FakeReactComponent }))
const {
  SpeechSegmenter, encodeWave16k, toTargetRate, bytesToBase64, createAudioActivity, DictationController,
  isLikelyComplete, carryIncompleteText, inferTextAnger, resolveEmotion,
  concatFloat32, float32ToPcm16Base64, utteranceBudgetFromCatalog,
} = plugin.__test

function tone(seconds, rate = 16000, amplitude = 0.12, freq = 220) {
  const out = new Float32Array(Math.round(seconds * rate))
  for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin(2 * Math.PI * freq * i / rate)
  return out
}

function silence(seconds, rate = 16000) {
  return new Float32Array(Math.round(seconds * rate))
}

function concat(...arrays) {
  const out = new Float32Array(arrays.reduce((n, a) => n + a.length, 0))
  let at = 0
  for (const a of arrays) { out.set(a, at); at += a.length }
  return out
}

function makeSegmenter(segments, extra = {}) {
  return new SpeechSegmenter({
    sampleRate: 16000, pauseMs: 1000, preRollMs: 300, minSpeechMs: 300, maxSeconds: 45,
    onSegment: (samples, rate) => segments.push({ samples, rate }),
    ...extra,
  })
}

test('two utterances separated by >1s silence become two segments', () => {
  const segments = []
  const seg = makeSegmenter(segments)
  const audio = concat(tone(1.0), silence(1.4), tone(0.8), silence(1.3))
  // Push at deliberately irregular sizes to mimic ScriptProcessor callbacks.
  let at = 0
  const sizes = [2048, 777, 4096, 100, 3000]
  let k = 0
  while (at < audio.length) {
    const n = Math.min(sizes[k++ % sizes.length], audio.length - at)
    seg.push(audio.subarray(at, at + n))
    at += n
  }
  assert.equal(segments.length, 2, 'expected exactly two utterance segments')
  const d1 = segments[0].samples.length / 16000
  const d2 = segments[1].samples.length / 16000
  assert.ok(d1 > 0.9 && d1 < 1.5, `first segment duration ${d1}`)
  assert.ok(d2 > 0.75 && d2 < 1.5, `second segment duration ${d2}`)
  assert.equal(segments[0].rate, 16000)
})

test('an explicitly configured 2.5s pause option holds a 1.8s mid-sentence gap (generic segmenter)', () => {
  const segments = []
  const seg = makeSegmenter(segments, { pauseMs: 2500 })
  seg.push(concat(tone(1.0), silence(1.8), tone(0.8), silence(0.5)))
  assert.equal(segments.length, 0, 'a 1.8s pause must not cut the utterance when the setting is 2.5s')
  seg.push(silence(2.6))
  assert.equal(segments.length, 1)
  assert.ok(segments[0].samples.length / 16000 > 2.5, 'keeps the whole sentence including the pause')
})

test('silence alone never produces a segment', () => {
  const segments = []
  const seg = makeSegmenter(segments)
  seg.push(silence(4.0))
  assert.equal(segments.length, 0)
})

test('a 100ms blip is rejected as too short', () => {
  const segments = []
  const seg = makeSegmenter(segments)
  seg.push(concat(tone(0.1), silence(1.5)))
  assert.equal(segments.length, 0)
})

test('a 60ms blip after leading silence is still rejected (voiced duration, not pre-roll)', () => {
  for (const lead of [0.2, 0.3, 0.5]) {
    const segments = []
    const seg = makeSegmenter(segments)
    seg.push(concat(silence(lead), tone(0.06), silence(1.5)))
    assert.equal(segments.length, 0, `leading silence ${lead}s must not make a 60ms blip pass`)
  }
})

test('after leading silence, 300ms of actual speech is accepted', () => {
  const segments = []
  const seg = makeSegmenter(segments)
  seg.push(concat(silence(0.3), tone(0.3), silence(1.3)))
  assert.equal(segments.length, 1)
  assert.ok(segments[0].samples.length >= 300 * 16)
})

test('continuous speech is force-cut at maxSeconds', () => {
  const segments = []
  const seg = makeSegmenter(segments, { maxSeconds: 2 })
  seg.push(tone(3.2))
  assert.ok(segments.length >= 1, 'at least one forced segment')
  assert.ok(segments[0].samples.length <= 2 * 16000, 'does not exceed maxSeconds')
  assert.ok(segments[0].samples.length >= 1.8 * 16000, 'keeps nearly the whole window')
})

test('WAV header is canonical 16 kHz mono PCM16', () => {
  const samples = tone(0.25)
  const wav = encodeWave16k(samples)
  assert.equal(wav.length, 44 + samples.length * 2)
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
  const tag = (off) => String.fromCharCode(...wav.subarray(off, off + 4))
  assert.equal(tag(0), 'RIFF')
  assert.equal(tag(8), 'WAVE')
  assert.equal(tag(12), 'fmt ')
  assert.equal(tag(36), 'data')
  assert.equal(view.getUint16(20, true), 1)
  assert.equal(view.getUint16(22, true), 1)
  assert.equal(view.getUint32(24, true), 16000)
  assert.equal(view.getUint16(34, true), 16)
  assert.equal(view.getUint32(40, true), samples.length * 2)
  assert.equal(view.getInt16(44, true), 0)
})

test('48 kHz input is resampled to 16 kHz', () => {
  const high = tone(0.5, 48000)
  const low = toTargetRate(high, 48000)
  assert.equal(low.length, 8000)
})

test('base64 round trip matches byte length', () => {
  const bytes = encodeWave16k(tone(0.05))
  const text = bytesToBase64(bytes)
  const back = Buffer.from(text, 'base64')
  assert.equal(back.length, bytes.length)
  assert.equal(back[0], 0x52)
})

test('audio activity detects detached Audio via play() and ignores muted video', () => {
  const savedDocument = globalThis.document
  const savedMedia = globalThis.HTMLMediaElement
  class FakeMedia extends EventTarget {
    constructor() { super(); this.paused = true; this.ended = false; this.muted = false; this.volume = 1 }
    play() { this.paused = false; this.dispatchEvent(new Event('playing')); return Promise.resolve() }
    pause() { this.paused = true; this.dispatchEvent(new Event('pause')) }
  }
  globalThis.HTMLMediaElement = FakeMedia
  const originalPlay = FakeMedia.prototype.play
  globalThis.document = {
    addEventListener() {}, removeEventListener() {},
  }
  const store = createAudioActivity()
  try {
    // A muted/silent video must not count as speech.
    const muted = new FakeMedia()
    muted.muted = true
    muted.play()
    assert.equal(store.getSnapshot().active, false, 'muted video must be ignored')

    // `new Audio()` is detached from the document: its events never reach document listeners.
    const detached = new FakeMedia()
    let added = 0
    let removed = 0
    const rawAdd = detached.addEventListener.bind(detached)
    const rawRemove = detached.removeEventListener.bind(detached)
    detached.addEventListener = (type, fn) => { added += 1; rawAdd(type, fn) }
    detached.removeEventListener = (type, fn) => { removed += 1; rawRemove(type, fn) }
    detached.play()
    assert.equal(store.getSnapshot().active, true, 'detached audio play() must be detected')
    detached.pause()
    assert.equal(store.getSnapshot().active, false, 'pause must clear audio activity')
    assert.notEqual(FakeMedia.prototype.play, originalPlay, 'play() must be intercepted while active')
    store.dispose()
    assert.equal(FakeMedia.prototype.play, originalPlay, 'dispose restores the original play()')
    assert.ok(added > 0)
    assert.equal(removed, added, 'dispose removes the direct media listeners it added')
  } finally {
    try { store.dispose() } catch (_) {}
    globalThis.document = savedDocument
    globalThis.HTMLMediaElement = savedMedia
  }
})

test('thrown transcription sets a localized message through this.t and clears busy', async () => {
  const env = { current: { input: { phase: 'plain', draft: '', draftRev: 1 }, running: false, audio: { active: false }, inputActions: {} } }
  const ctrl = new DictationController(env, {
    voiceprint: { verify: async () => ({ match: true, score: 0.9, threshold: 0.62 }) },
    transcribe: async () => { throw new Error('network boom') },
  })
  ctrl.t = (key, vars) => key + ':' + (vars && vars.message)
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.epoch = 5
  ctrl.catalog = { selection: { providerId: 'p', language: 'auto' } }
  ctrl.busy = 1
  let threw = false
  try { await ctrl.transcribeOne('eA==', 5) } catch (_) { threw = true }
  assert.equal(threw, false, 'transcribeOne must not reject from its catch handler')
  assert.equal(ctrl.snapshot.busy, 0)
  assert.equal(ctrl.snapshot.message, 'failed:network boom')
})

test('tryInsert uses the host captureInsertion span (detect coordinates), and waits on a selection', () => {
  const captured = { start: 2, end: 2, draftRev: 7 }
  const calls = []
  let submitted = 0
  const env = { current: {
    input: { phase: 'plain', draft: 'abcd', draftRev: 7 },
    running: false, audio: { active: false },
    inputActions: {
      captureInsertion: () => captured,
      insertText: (text, span) => { calls.push([text, span]); return true },
      submit: () => { submitted += 1 },
    },
  } }
  const ctrl = new DictationController(env, {})
  ctrl.t = (key, vars) => key + ':' + (vars && vars.n)
  assert.equal(ctrl.tryInsert('新'), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], '\n新')
  assert.equal(calls[0][1], captured, 'must pass the host span unchanged, not a draft.length-derived span')
  assert.equal(submitted, 1, 'insertText must be followed by submit()')
  assert.equal(ctrl.snapshot.message, 'inserted:1')

  const selected = { start: 1, end: 2, draftRev: 7 }
  env.current.inputActions.captureInsertion = () => selected
  assert.equal(ctrl.tryInsert('字'), false)
  assert.equal(calls.length, 1, 'a non-collapsed selection must not be overwritten')
  assert.equal(submitted, 1, 'a pending selection must not trigger submit()')
})

test('voiceprint rejection never calls ASR and never touches draft or submit', async () => {
  const events = []
  const env = { current: {
    input: { phase: 'plain', draft: 'keep me', draftRev: 1 }, running: false, audio: { active: false },
    inputActions: {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
      insertText: () => { events.push('insert'); return true },
      submit: () => { events.push('submit') },
    },
  } }
  const ctrl = new DictationController(env, {
    voiceprint: { verify: async () => { events.push('verify'); return { match: false, score: 0.23, threshold: 0.62 } } },
    transcribe: async () => { events.push('transcribe'); return { ok: true, value: { text: '不该出现' } } },
  })
  ctrl.t = (key) => key
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.epoch = 3
  ctrl.busy = 1
  await ctrl.transcribeOne('eA==', 3)
  assert.deepEqual(events, ['verify'])
  assert.equal(ctrl.snapshot.busy, 0)
  assert.equal(ctrl.snapshot.message, 'voiceIgnoredOther')
  assert.equal(ctrl.pendingTexts.length, 0)
})

test('low-confidence voiceprint is ignored without ASR, draft text or submit', async () => {
  const events = []
  const env = { current: {
    input: { phase: 'plain', draft: '', draftRev: 1 }, running: false, audio: { active: false }, inputActions: {},
  } }
  const ctrl = new DictationController(env, {
    voiceprint: { verify: async () => { events.push('verify'); return { match: false, score: 0.58, threshold: 0.62 } } },
    transcribe: async () => { events.push('transcribe'); return { ok: true, value: { text: 'x' } } },
  })
  ctrl.t = (key) => key
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.busy = 1
  await ctrl.transcribeOne('eA==', 0)
  assert.deepEqual(events, ['verify'])
  assert.equal(ctrl.snapshot.message, 'voiceIgnoredLow')
  assert.equal(ctrl.snapshot.busy, 0)
})

test('matched voiceprint calls ASR, inserts, then auto-submits exactly once', async () => {
  const events = []
  const env = { current: {
    input: { phase: 'plain', draft: '', draftRev: 1 }, running: false, audio: { active: false },
    inputActions: {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
      insertText: (text, span) => { events.push('insert'); return text === '打开设置' && span.draftRev === 1 },
      submit: () => { events.push('submit') },
    },
  } }
  const ctrl = new DictationController(env, {
    voiceprint: { verify: async () => { events.push('verify'); return { match: true, score: 0.83, threshold: 0.62 } } },
    transcribe: async () => { events.push('transcribe'); return { ok: true, value: { text: '打开设置' } } },
  })
  ctrl.t = (key, vars) => key + ':' + (vars && (vars.n ?? vars.message))
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.catalog = { selection: { providerId: 'p', language: 'zh' } }
  ctrl.busy = 1
  await ctrl.transcribeOne('eA==', 0)
  assert.deepEqual(events, ['verify', 'transcribe', 'insert', 'submit'])
  assert.equal(ctrl.snapshot.busy, 0)
  assert.equal(ctrl.snapshot.lastText, '打开设置')
  assert.equal(ctrl.snapshot.message, 'inserted:4')
})

test('enrollment collects exactly three samples and then becomes ready', async () => {
  const env = { current: { input: { phase: 'plain', draft: '' }, running: false, audio: { active: false }, inputActions: {} } }
  let received = null
  const ctrl = new DictationController(env, {
    voiceprint: { enroll: async (samples) => { received = samples; return { exists: true } } },
  })
  ctrl.t = (key) => key
  ctrl.on = true
  ctrl.mode = 'enroll'
  ctrl.epoch = 1
  ctrl.set({ enabled: true, enrolling: true, enrollIndex: 0 })
  ctrl.handleEnrollSegment('p1')
  assert.equal(ctrl.snapshot.enrollIndex, 1)
  assert.equal(ctrl.snapshot.message, 'enrollPrompt')
  ctrl.handleEnrollSegment('p2')
  assert.equal(ctrl.snapshot.enrollIndex, 2)
  ctrl.handleEnrollSegment('p3')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(received, ['p1', 'p2', 'p3'])
  assert.equal(ctrl.on, false)
  assert.equal(ctrl.snapshot.enrolling, false)
  assert.equal(ctrl.snapshot.voiceprint, 'ready')
  assert.equal(ctrl.snapshot.message, 'enrollSaved')
})

test('assistant running no longer cancels or pauses an always-on voice command', () => {
  const env = { current: { input: { phase: 'plain' }, running: true, audio: { active: false }, inputActions: {} } }
  const ctrl = new DictationController(env, { catalog: async () => ({ ok: false }) })
  ctrl.t = (key) => key
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.set({ phase: 'listening' })
  let stopped = false
  ctrl.capture = { stop() { stopped = true } }
  ctrl.prevRunning = false
  ctrl.prevAudio = false
  ctrl.poke()
  assert.equal(stopped, false, 'running must not stop/cancel the capture')
  assert.equal(ctrl.snapshot.phase, 'listening', 'running must not flip the UI to reply-paused')
  assert.equal(ctrl.prevRunning, true)
  env.current.running = false
  ctrl.prevRunning = true
  ctrl.poke()
  assert.equal(ctrl.notBefore, 0, 'reply end must not inject the old 6s wait')
  assert.equal(ctrl.snapshot.phase, 'listening')
})

test('semantic endpoint holds a clause that stops on a connector, not just on any silence', () => {
  for (const text of ['帮我查一下明天的天气。', '打开设置。', '好的。', '你能帮我看看这个文件吗？', '然后呢？']) {
    assert.equal(isLikelyComplete(text), true, `should end: ${text}`)
  }
  for (const text of ['帮我查一下明天的', '我觉得', '因为', '然后', '那个', '嗯', '我想', '今天天气真不错，', '把那个']) {
    assert.equal(isLikelyComplete(text), false, `should continue: ${text}`)
  }
  assert.equal(isLikelyComplete(''), false)
  assert.equal(carryIncompleteText('因为我想。'), '因为我想')
  assert.equal(carryIncompleteText('今天天气真不错，'), '今天天气真不错，')
})

test('incomplete ASR candidate is held and re-transcribed as a whole before insert+submit', async () => {
  const events = []
  const inserted = []
  const env = { current: {
    input: { phase: 'plain', draft: '', draftRev: 1 }, running: false, audio: { active: false },
    inputActions: {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
      insertText: (text) => { events.push('insert'); inserted.push(text); return true },
      submit: () => { events.push('submit') },
    },
  } }
  // Each call carries the WHOLE accumulated utterance audio, so the provider returns
  // the whole sentence both times (second response naturally includes the first half).
  const replies = ['因为我想', '因为我想查一下天气。']
  const ctrl = new DictationController(env, {
    voiceprint: { verify: async () => { events.push('verify'); return { match: true, score: 0.83, threshold: 0.55 } } },
    transcribe: async () => { events.push('transcribe'); return { ok: true, value: { text: replies.shift() } } },
  })
  ctrl.t = (key, vars) => key + ':' + (vars && (vars.n ?? vars.message ?? ''))
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.catalog = { selection: { providerId: 'p', language: 'zh' } }
  ctrl.utteranceAudio = [new Float32Array(1600)]
  ctrl.busy = 1
  await ctrl.transcribeOne('eA==', 0)
  assert.deepEqual(events, ['verify', 'transcribe'])
  assert.equal(ctrl.snapshot.heldText, '因为我想')
  assert.equal(ctrl.utteranceText, '因为我想')
  assert.equal(ctrl.snapshot.busy, 0)
  // The next candidate arrives after a pause and its ASR text is appended.
  ctrl.utteranceAudio.push(new Float32Array(3200))
  ctrl.busy = 1
  await ctrl.transcribeOne('eA==', 0)
  assert.deepEqual(events, ['verify', 'transcribe', 'verify', 'transcribe', 'insert', 'submit'])
  assert.deepEqual(inserted, ['因为我想查一下天气。'])
  assert.equal(ctrl.snapshot.lastText, '因为我想查一下天气。')
  assert.equal(ctrl.snapshot.heldText, '')
  assert.equal(ctrl.utteranceText, '')
})

test('an in-flight candidate is judged by its own snapshot, not audio captured later', async () => {
  const inserted = []
  let release
  let transcribeCalls = 0
  const gate = new Promise((resolve) => { release = resolve })
  const env = { current: {
    input: { phase: 'plain', draft: '', draftRev: 1 }, running: false, audio: { active: false },
    inputActions: {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
      insertText: (text) => { inserted.push(text); return true },
      submit: () => {},
    },
  } }
  const ctrl = new DictationController(env, {
    voiceprint: { verify: async () => ({ match: true, score: 0.9, threshold: 0.55 }) },
    transcribe: async () => {
      transcribeCalls += 1
      await gate
      return { ok: true, value: { text: '因为我想' } }
    },
  })
  ctrl.t = (key, vars) => key + ':' + (vars && (vars.message ?? ''))
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.epoch = 7
  ctrl.catalog = { selection: { providerId: 'p', language: 'zh' } }
  ctrl.handleSegment(new Float32Array(16000), 16000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(transcribeCalls, 1)
  // More speech arrives while the provider is still answering the first snapshot.
  ctrl.utteranceAudio.push(new Float32Array(28 * 16000))
  release()
  await ctrl.chain
  assert.equal(inserted.length, 0, 'later audio must not promote an earlier incomplete snapshot to a complete command')
  assert.equal(ctrl.snapshot.heldText, '因为我想')
  assert.equal(ctrl.busy, 0)
})

test('successful auto-send leaves streaming ready for the next utterance', async () => {
  let feeds = 0
  let resets = 0
  const env = { current: {
    input: { phase: 'plain', draft: '', draftRev: 1 }, running: false, audio: { active: false },
    inputActions: {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
      insertText: () => true,
      submit: () => {},
    },
  } }
  const ctrl = new DictationController(env, {
    voiceprint: { verify: async () => ({ match: true, score: 0.9, threshold: 0.55 }) },
    transcribe: async () => ({ ok: true, value: { text: '打开设置。' } }),
    streaming: {
      start: async () => ({ started: true }),
      feed: async () => { feeds += 1; return { text: '下一句' } },
      reset: async () => { resets += 1; return { reset: true } },
    },
  })
  ctrl.t = (key, vars) => key + ':' + (vars && (vars.n ?? vars.message ?? ''))
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.epoch = 2
  ctrl.catalog = { selection: { providerId: 'p', language: 'zh' } }
  ctrl.capture = {}
  ctrl.streamReady = true
  ctrl.busy = 1
  await ctrl.transcribeOne('eA==', 2)
  assert.equal(ctrl.on, true, 'sending one command must not turn continuous listening off')
  assert.equal(ctrl.streamReady, true, 'the next utterance must still be streamable without restarting the microphone')
  ctrl.handleAudioChunk(new Float32Array(1600), 16000)
  await ctrl.streamChain
  assert.ok(resets >= 1, 'the Host stream is reset between utterances')
  assert.equal(feeds, 1, 'audio from the next utterance must reach the reset stream')
})

test('a candidate over the provider-safe utterance budget is discarded before ASR', async () => {
  let transcribeCalls = 0
  const env = { current: { input: { phase: 'plain', draft: '', draftRev: 1 }, inputActions: {} } }
  const ctrl = new DictationController(env, {
    voiceprint: { verify: async () => ({ match: true }) },
    transcribe: async () => { transcribeCalls += 1; return { ok: true, value: { text: '不应发送' } } },
  })
  ctrl.t = (key) => key
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.epoch = 3
  ctrl.catalog = { selection: { providerId: 'p', language: 'zh' } }
  ctrl.utteranceBudget = { maxSeconds: 1, maxSamples: 16000 }
  ctrl.utteranceAudio = [new Float32Array(9000)]
  ctrl.handleSegment(new Float32Array(8000), 16000)
  await ctrl.chain
  assert.equal(transcribeCalls, 0, 'over-budget accumulated audio must never be sent to voiceprint/ASR')
  assert.equal(ctrl.utteranceAudio.length, 0, 'over-budget audio is cleared instead of accumulating to a guaranteed provider rejection')
  assert.equal(ctrl.snapshot.message, 'tooLong')
  assert.equal(ctrl.busy, 0)
})

test('utterance budget keeps a 45s capture segment but honors provider duration and byte ceilings', () => {
  const normal = utteranceBudgetFromCatalog({ maxDurationSeconds: 120, maxAudioBytes: 4 * 1024 * 1024 })
  assert.equal(normal.captureSeconds, 45, 'continuous speech is force-cut into 45s capture segments')
  assert.equal(normal.maxSeconds, 120, 'the whole utterance may legitimately exceed one 45s segment across held candidates')
  assert.ok(normal.maxSamples * 2 + 44 <= 4 * 1024 * 1024)
  const short = utteranceBudgetFromCatalog({ maxDurationSeconds: 20, maxAudioBytes: 4 * 1024 * 1024 })
  assert.equal(short.captureSeconds, 20)
  assert.equal(short.maxSeconds, 20)
  const tinyBytes = utteranceBudgetFromCatalog({ maxDurationSeconds: 120, maxAudioBytes: 32044 })
  assert.ok(tinyBytes.maxSamples * 2 + 44 <= 32044)
})

test('float PCM16 helper for the streaming feed matches round-trip values', () => {
  const bytes = float32ToPcm16Base64(new Float32Array([0.25, -0.25, 0]))
  const raw = Buffer.from(bytes, 'base64')
  assert.equal(raw.length, 6)
  assert.equal(raw.readInt16LE(0), 8192)
  assert.equal(raw.readInt16LE(2), -8192)
  assert.equal(raw.readInt16LE(4), 0)
  assert.equal(concatFloat32([new Float32Array([1, 2]), new Float32Array([3])]).join(','), '1,2,3')
})

test('live streaming text stays hidden until voiceprint confirms this utterance', async () => {
  const feeds = []
  const env = { current: { input: { phase: 'plain' }, running: false, audio: { active: false }, inputActions: {} } }
  const ctrl = new DictationController(env, {
    streaming: {
      start: async () => ({ started: true }),
      feed: async (pcm16Base64) => { feeds.push(pcm16Base64); return { text: '帮我查一下' } },
      reset: async () => ({ reset: true }),
    },
  })
  ctrl.t = (key) => key
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.streamReady = true
  ctrl.handleAudioChunk(new Float32Array(1600), 16000)
  await ctrl.streamChain
  assert.equal(feeds.length, 1)
  assert.equal(ctrl.streamText, '帮我查一下')
  assert.equal(ctrl.snapshot.interimText, '')
  ctrl.voiceConfirmed = true
  ctrl.set({ interimText: ctrl.streamText })
  assert.equal(ctrl.snapshot.interimText, '帮我查一下')
})

test('early voiceprint check reveals live partial text before any pause candidate', async () => {
  let verified = 0
  const env = { current: { input: { phase: 'plain' }, running: false, audio: { active: false }, inputActions: {} } }
  const ctrl = new DictationController(env, {
    streaming: {
      start: async () => ({ started: true }),
      feed: async () => ({ text: '帮我查一下' }),
      reset: async () => ({ reset: true }),
    },
    voiceprint: {
      verify: async () => { verified += 1; return { match: true, score: 0.82, threshold: 0.55 } },
    },
  })
  ctrl.t = (key) => key
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.streamReady = true
  ctrl.handleAudioChunk(new Float32Array(16000), 16000)
  await ctrl.streamChain
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(verified >= 1)
  assert.equal(ctrl.voiceConfirmed, true)
  assert.equal(ctrl.snapshot.interimText, '帮我查一下')
})

test('previewAudio is a bounded rolling window and is cleared after confirmation', async () => {
  const env = { current: { input: { phase: 'plain' }, running: false, audio: { active: false }, inputActions: {} } }
  const ctrl = new DictationController(env, {
    streaming: { start: async () => ({}), feed: async () => ({ text: '' }), reset: async () => ({}) },
  })
  ctrl.t = (key) => key
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.streamReady = true
  for (let i = 0; i < 20; i += 1) ctrl.handleAudioChunk(new Float32Array(16000), 16000)
  await ctrl.streamChain
  assert.ok(ctrl.previewSamples <= 96000, 'preview buffer must not grow without bound')
  assert.equal(ctrl.previewSamples, 96000)
  assert.equal(ctrl.previewTotalSamples, 320000)
  ctrl.markVoiceConfirmed()
  assert.equal(ctrl.previewSamples, 0)
  assert.equal(ctrl.previewAudio.length, 0)
})

test('a stale queued candidate with the old utterance sequence cannot insert after a send', async () => {
  const events = []
  const inserted = []
  const env = { current: {
    input: { phase: 'plain', draft: '', draftRev: 1 }, running: false, audio: { active: false },
    inputActions: {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
      insertText: (text) => { events.push('insert'); inserted.push(text); return true },
      submit: () => { events.push('submit') },
    },
  } }
  const ctrl = new DictationController(env, {
    voiceprint: { verify: async () => { events.push('verify'); return { match: true, score: 0.83, threshold: 0.55 } } },
    transcribe: async () => { events.push('transcribe'); return { ok: true, value: { text: '打开设置。' } } },
  })
  ctrl.t = (key, vars) => key + ':' + (vars && (vars.n ?? vars.message ?? ''))
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.catalog = { selection: { providerId: 'p', language: 'zh' } }
  const oldSeq = ctrl.utteranceSeq
  // Two candidates were queued: each handleSegment increments busy.
  ctrl.busy = 2
  await ctrl.transcribeOne('eA==', 0, oldSeq)
  assert.deepEqual(events, ['verify', 'transcribe', 'insert', 'submit'])
  assert.equal(inserted.length, 1)
  assert.equal(ctrl.snapshot.busy, 1, 'one busy slot remains for the queued stale candidate')
  // A candidate already queued from this same utterance now carries an invalid seq.
  await ctrl.transcribeOne('eA==', 0, oldSeq)
  assert.deepEqual(events, ['verify', 'transcribe', 'insert', 'submit'])
  assert.equal(inserted.length, 1)
  assert.equal(ctrl.snapshot.busy, 0, 'the stale candidate must still release its busy slot')
})

test('clear text anger overrides a neutral acoustic label instead of calling it 平静', () => {
  const syntheticAngry = '这个处理结果让我非常生气！实在太离谱了！'
  assert.equal(inferTextAnger(syntheticAngry), 'angry')
  assert.equal(inferTextAnger('我有点生气'), 'angry')
  for (const angryText of ['我真的很生气', '我现在很生气', '我非常生气', '我有一点生气']) {
    assert.equal(inferTextAnger(angryText), 'angry', angryText)
  }
  assert.equal(inferTextAnger('今天帮我查一下明天的天气。'), null)
  assert.equal(inferTextAnger('能不能帮我看一下这个？'), null)
  for (const neutralQuestion of [
    '为什么还没完成？', '为什么还没好？', '你为什么还没回复？', '这东西怎么又涨价了？', '怎么又错了？',
  ]) {
    assert.equal(inferTextAnger(neutralQuestion), null, neutralQuestion)
  }
  const neutral = { label: 'neutral', zh: '平静' }
  assert.equal(resolveEmotion(neutral, syntheticAngry).zh, '愤怒')
  assert.equal(resolveEmotion(null, '我非常生气').zh, '愤怒')
  assert.equal(resolveEmotion(neutral, syntheticAngry).source, 'text')
  // A real non-neutral acoustic reading is not overridden by the text hint.
  assert.equal(resolveEmotion({ label: 'happy', zh: '开心' }, syntheticAngry).zh, '开心')
})

test('transcribeOne applies the text-anger override when the audio emotion result is neutral', async () => {
  const inserted = []
  const remembered = []
  const env = { sessionId: 'sess-1', current: {
    input: { phase: 'plain', draft: '', draftRev: 1 }, running: false, audio: { active: false },
    inputActions: {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
      insertText: (text) => { inserted.push(text); return true },
      submit: () => {},
    },
  } }
  const ctrl = new DictationController(env, {
    voiceprint: { verify: async () => ({ match: true, score: 0.8, threshold: 0.55 }) },
    transcribe: async () => ({ ok: true, value: { text: '这个处理结果让我非常生气！' } }),
    emotion: {
      analyze: async () => ({ label: 'neutral', zh: '平静' }),
      remember: async (sessionId, tone) => { remembered.push([sessionId, tone]); return { stored: true } },
    },
  })
  ctrl.t = (key) => key
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.catalog = { selection: { providerId: 'p', language: 'zh' } }
  ctrl.busy = 1
  await ctrl.transcribeOne('eA==', 0)
  assert.deepEqual(inserted, ['这个处理结果让我非常生气！'])
  assert.deepEqual(remembered.map(([sid]) => sid), ['sess-1'])
  assert.equal(remembered[0][1].label, 'angry')
  assert.equal(remembered[0][1].zh, '愤怒')
  assert.equal(remembered[0][1].source, 'text')
})

test('transcribeOne sends the original text and passes the tone only through hidden remember', async () => {
  const events = []
  const inserted = []
  const remembered = []
  const env = { sessionId: 'sess-1', current: {
    input: { phase: 'plain', draft: '', draftRev: 1 }, running: false, audio: { active: false },
    inputActions: {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
      insertText: (text) => { events.push('insert'); inserted.push(text); return true },
      submit: () => { events.push('submit') },
    },
  } }
  const ctrl = new DictationController(env, {
    voiceprint: { verify: async () => ({ match: true, score: 0.8, threshold: 0.55 }) },
    transcribe: async () => ({ ok: true, value: { text: '打开设置。' } }),
    emotion: {
      analyze: async () => { events.push('emotion'); return { label: 'angry', zh: '愤怒' } },
      remember: async (sessionId, tone) => { events.push('remember'); remembered.push([sessionId, tone]); return { stored: true } },
    },
  })
  ctrl.t = (key, vars) => key + ':' + (vars && (vars.n ?? vars.message ?? ''))
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.catalog = { selection: { providerId: 'p', language: 'zh' } }
  ctrl.busy = 1
  await ctrl.transcribeOne('eA==', 0)
  assert.deepEqual(inserted, ['打开设置。'])
  assert.deepEqual(remembered, [['sess-1', { label: 'angry', zh: '愤怒', source: 'audio', text: '打开设置。' }]])
  assert.ok(events.includes('emotion'))
  assert.ok(events.includes('remember'))
  assert.ok(events.includes('submit'))
  assert.ok(!inserted[0].includes('语气'))
})

test('an emotion service error does not block or alter the auto-sent text', async () => {
  const inserted = []
  const env = { current: {
    input: { phase: 'plain', draft: '', draftRev: 1 }, running: false, audio: { active: false },
    inputActions: {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
      insertText: (text) => { inserted.push(text); return true },
      submit: () => {},
    },
  } }
  const ctrl = new DictationController(env, {
    voiceprint: { verify: async () => ({ match: true, score: 0.8, threshold: 0.55 }) },
    transcribe: async () => ({ ok: true, value: { text: '打开设置。' } }),
    emotion: { analyze: async () => { throw new Error('emotion down') } },
  })
  ctrl.t = (key) => key
  ctrl.on = true
  ctrl.mode = 'listen'
  ctrl.catalog = { selection: { providerId: 'p', language: 'zh' } }
  ctrl.busy = 1
  await ctrl.transcribeOne('eA==', 0)
  assert.deepEqual(inserted, ['打开设置。'])
})
