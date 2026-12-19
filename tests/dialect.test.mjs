import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createDialectService, DIALECT_ENGINE } from '../dialect-asr.js'

const here = dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(join(here, '..', 'client.js'), 'utf8')
let pluginDefinition
new Function('window', source)({ __ModuleLoader__: { load(definition) { pluginDefinition = definition } } })
const plugin = pluginDefinition.factory(() => ({ Component: class {} }))
const { createDialectAwareTranscriber, createVoiceRpc } = plugin.__test

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dialect-test-'))
  const runtimeDir = path.join(dir, 'runtime')
  const modelDir = path.join(dir, 'models')
  fs.mkdirSync(runtimeDir, { recursive: true })
  fs.mkdirSync(modelDir, { recursive: true })
  fs.writeFileSync(path.join(runtimeDir, process.platform === 'win32' ? 'llama-funasr-cli.exe' : 'llama-funasr-cli'), 'placeholder')
  for (const name of ['funasr-encoder-f16.gguf', 'qwen3-0.6b-q5km.gguf']) fs.writeFileSync(path.join(modelDir, name), 'placeholder')
  const configPath = path.join(dir, 'dialect.json')
  fs.writeFileSync(configPath, JSON.stringify({ enabled: true }))
  return { dir, runtimeDir, modelDir, configPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

function wavBase64() {
  const bytes = Buffer.alloc(64)
  bytes.write('RIFF', 0, 'ascii')
  bytes.write('WAVE', 8, 'ascii')
  return bytes.toString('base64')
}

function fakeSpawn(options = {}) {
  const closeDelayMs = options.closeDelayMs ?? 30
  const behaviors = Array.isArray(options.behaviors) ? options.behaviors : [options]
  const calls = []
  let callIndex = 0
  const spawnImpl = (file, args, options) => {
    const behavior = behaviors[Math.min(callIndex++, behaviors.length - 1)] || {}
    const {
      text = '  勾稽差异。\n', code = 0, stderr = '', hang = false, error = null,
      killError = null, closeOnKill = true,
    } = behavior
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    const childCloseDelayMs = behavior.closeDelayMs ?? closeDelayMs
    child.killCount = 0
    let closeScheduled = false
    child.kill = () => {
      child.killedByTest = true
      child.killCount += 1
      if (hang && !closeScheduled) {
        closeScheduled = true
        if (closeOnKill) setTimeout(() => child.emit('close', null), childCloseDelayMs)
        if (killError) setTimeout(() => child.emit('error', new Error(killError)), Math.min(10, Math.max(0, childCloseDelayMs - 1)))
      }
    }
    const audioAt = args.indexOf('-a') + 1
    calls.push({ file, args, options, audioPath: args[audioAt], audioExisted: fs.existsSync(args[audioAt]), child })
    if (!hang) process.nextTick(() => {
      if (error) { child.emit('error', error); return }
      if (text) child.stdout.emit('data', Buffer.from(text))
      if (stderr) child.stderr.emit('data', Buffer.from(stderr))
      child.emit('close', code)
    })
    return child
  }
  return { spawnImpl, calls }
}

test('opt-in dialect ASR status and local CLI path', async () => {
  const fx = fixture()
  try {
    const fake = fakeSpawn()
    const service = createDialectService({ configPath: fx.configPath, runtimeDir: fx.runtimeDir, modelDir: fx.modelDir, spawnImpl: fake.spawnImpl })
    const status = await service.rpc('dialect/status', {})
    assert.equal(status.ok, true)
    assert.equal(status.value.enabled, true)
    assert.equal(status.value.available, true)
    assert.equal(status.value.engine, DIALECT_ENGINE)
    assert.deepEqual(status.value.missing, [])
    const result = await service.rpc('dialect/transcribe', { audioBase64: wavBase64() }, new AbortController().signal)
    assert.equal(result.ok, true)
    assert.equal(result.value.enabled, true)
    assert.equal(result.value.text, '勾稽差异。')
    assert.equal(fake.calls.length, 1)
    assert.equal(fake.calls[0].audioExisted, true)
    assert.ok(fake.calls[0].file.startsWith(fx.runtimeDir), 'the executable path is from the configured runtime dir')
    assert.ok(!fake.calls[0].args.includes('--vad'), 'no second VAD: short isolated words must reach the recognizer')
    assert.ok(fake.calls[0].args.includes(path.join(fx.modelDir, 'qwen3-0.6b-q5km.gguf')))
    assert.equal(fs.existsSync(fake.calls[0].audioPath), false, 'temporary WAV is deleted after inference')
  } finally { fx.cleanup() }
})

test('dialect ASR stays disabled by default and refuses missing files', async () => {
  const fx = fixture()
  try {
    const fake = fakeSpawn()
    fs.writeFileSync(fx.configPath, JSON.stringify({ enabled: false }))
    const service = createDialectService({ configPath: fx.configPath, runtimeDir: fx.runtimeDir, modelDir: fx.modelDir, spawnImpl: fake.spawnImpl })
    assert.equal((await service.rpc('dialect/transcribe', { audioBase64: 'not-even-audio' })).value.enabled, false)
    assert.equal(fake.calls.length, 0)
    fs.writeFileSync(fx.configPath, JSON.stringify({ enabled: true }))
    fs.rmSync(path.join(fx.modelDir, 'qwen3-0.6b-q5km.gguf'))
    const missing = await service.rpc('dialect/status', {})
    assert.equal(missing.value.available, false)
    assert.deepEqual(missing.value.missing, ['model'])
    const rpc = await service.rpc('dialect/transcribe', { audioBase64: wavBase64() })
    assert.equal(rpc.ok, false)
    assert.equal(rpc.error.code, 'dialect/model-missing')
    assert.equal(fake.calls.length, 0)
  } finally { fx.cleanup() }
})

test('dialect CLI failures, empty output and timeouts are safe errors', async () => {
  const fx = fixture()
  try {
    const args = { configPath: fx.configPath, runtimeDir: fx.runtimeDir, modelDir: fx.modelDir }
    const failed = createDialectService({ ...args, spawnImpl: fakeSpawn({ code: 1, stderr: 'model failed' }).spawnImpl })
    await assert.rejects(failed.transcribeBase64(wavBase64()), error => error.code === 'dialect/failed' && /exit 1/.test(error.message))
    const empty = createDialectService({ ...args, spawnImpl: fakeSpawn({ text: '   ' }).spawnImpl })
    await assert.rejects(empty.transcribeBase64(wavBase64()), error => error.code === 'dialect/empty')
    const hanging = fakeSpawn({ hang: true })
    const timed = createDialectService({ ...args, timeoutMs: 1000, spawnImpl: hanging.spawnImpl })
    await assert.rejects(timed.transcribeBase64(wavBase64()), error => error.code === 'dialect/timeout')
    assert.equal(hanging.calls.length, 1)
  } finally { fx.cleanup() }
})

test('dialect ASR waits for the killed child to close before rejecting or deleting its WAV', async () => {
  const fx = fixture()
  try {
    const fake = fakeSpawn({ hang: true, closeDelayMs: 50 })
    const service = createDialectService({ configPath: fx.configPath, runtimeDir: fx.runtimeDir, modelDir: fx.modelDir, spawnImpl: fake.spawnImpl })
    const controller = new AbortController()
    const pending = service.transcribeBase64(wavBase64(), controller.signal)
    let settled = false
    pending.then(() => { settled = true }, () => { settled = true })
    await new Promise(resolve => setImmediate(resolve))
    controller.abort()
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(settled, false, 'abort must not settle before the child closes')
    assert.equal(fake.calls[0].child.killCount, 1)
    assert.equal(fs.existsSync(fake.calls[0].audioPath), true, 'WAV stays until the child exits')
    await assert.rejects(pending, error => error.code === 'dialect/aborted')
    assert.equal(fs.existsSync(fake.calls[0].audioPath), false, 'WAV is removed after close')
    await assert.rejects(service.transcribeBase64(Buffer.from('not a wav').toString('base64')), error => error.code === 'dialect/bad-audio')
    service.dispose()
  } finally { fx.cleanup() }
})

test('dialect queue is bounded and never overlaps a draining child', async () => {
  const fx = fixture()
  try {
    const fake = fakeSpawn({ behaviors: [{ hang: true, closeDelayMs: 60 }, { text: '第二句。\n' }] })
    const service = createDialectService({ configPath: fx.configPath, runtimeDir: fx.runtimeDir, modelDir: fx.modelDir, maxPending: 2, spawnImpl: fake.spawnImpl })
    const controller = new AbortController()
    const first = service.transcribeBase64(wavBase64(), controller.signal)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(fake.calls.length, 1)
    const second = service.transcribeBase64(wavBase64())
    await assert.rejects(service.transcribeBase64(wavBase64()), error => error.code === 'dialect/busy')
    assert.equal(fake.calls.length, 1, 'only the active child exists while the queued call waits')
    controller.abort()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(fake.calls.length, 1, 'the queued call must not spawn before the killed child closes')
    await assert.rejects(first, error => error.code === 'dialect/aborted')
    assert.equal((await second).text, '第二句。')
    assert.equal(fake.calls.length, 2)
  } finally { fx.cleanup() }
})

test('a kill error while draining must not release the queue before close', async () => {
  const fx = fixture()
  try {
    const fake = fakeSpawn({ behaviors: [{ hang: true, closeDelayMs: 80, killError: 'process could not be killed' }, { text: '第二句。\n' }] })
    const service = createDialectService({ configPath: fx.configPath, runtimeDir: fx.runtimeDir, modelDir: fx.modelDir, maxPending: 2, spawnImpl: fake.spawnImpl })
    const controller = new AbortController()
    const first = service.transcribeBase64(wavBase64(), controller.signal)
    let settled = false
    first.then(() => { settled = true }, () => { settled = true })
    await new Promise(resolve => setImmediate(resolve))
    const second = service.transcribeBase64(wavBase64())
    controller.abort()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(settled, false, 'the kill error must not short-circuit draining')
    assert.equal(fake.calls.length, 1, 'the queued request must still wait for close')
    await assert.rejects(first, error => error.code === 'dialect/aborted')
    assert.equal((await second).text, '第二句。')
    assert.equal(fake.calls.length, 2)
  } finally { fx.cleanup() }
})

test('the stop grace bound and dispose both settle through the child stop path', async () => {
  const fx = fixture()
  try {
    const args = { configPath: fx.configPath, runtimeDir: fx.runtimeDir, modelDir: fx.modelDir }
    const fake = fakeSpawn({ hang: true, closeOnKill: false, closeDelayMs: 30 })
    const service = createDialectService({ ...args, stopGraceMs: 30, spawnImpl: fake.spawnImpl })
    const controller = new AbortController()
    const pending = service.transcribeBase64(wavBase64(), controller.signal)
    await new Promise(resolve => setImmediate(resolve))
    controller.abort()
    await assert.rejects(pending, error => error.code === 'dialect/aborted')
    assert.ok(fake.calls[0].child.killCount >= 2, 'grace fallback sends a second kill when close never arrives')

    const disposing = fakeSpawn({ hang: true, closeDelayMs: 30 })
    const second = createDialectService({ ...args, spawnImpl: disposing.spawnImpl })
    const blocked = second.transcribeBase64(wavBase64())
    await new Promise(resolve => setImmediate(resolve))
    second.dispose()
    await assert.rejects(blocked, error => error.code === 'dialect/disposed')
    assert.equal(disposing.calls[0].child.killCount, 1)
  } finally { fx.cleanup() }
})

test('the global transcription wrapper forwards only when dialect is enabled and falls back safely', async () => {
  const request = { audioBase64: 'AAAA', language: 'auto' }
  const signal = new AbortController().signal
  let defaultCalls = 0
  let fallbackNotified = 0
  const fallback = async (gotRequest, gotSignal) => {
    defaultCalls += 1
    assert.equal(gotRequest, request)
    assert.equal(gotSignal, signal)
    return { ok: true, value: { text: 'fallback' } }
  }
  const prefer = createDialectAwareTranscriber({
    defaultTranscribe: fallback,
    dialectStatus: async () => ({ enabled: true, available: true }),
    dialectTranscribe: async () => ({ enabled: true, text: '勾稽差异。' }),
  })
  assert.deepEqual(await prefer(request, signal), { ok: true, value: { text: '勾稽差异。' } })
  assert.equal(defaultCalls, 0)

  const disabled = createDialectAwareTranscriber({
    defaultTranscribe: fallback,
    dialectStatus: async () => ({ enabled: false, available: false }),
    dialectTranscribe: async () => { throw new Error('must not be called') },
  })
  assert.equal((await disabled(request, signal)).value.text, 'fallback')
  assert.equal(defaultCalls, 1)

  const failed = createDialectAwareTranscriber({
    defaultTranscribe: fallback,
    dialectStatus: async () => ({ enabled: true, available: true }),
    dialectTranscribe: async () => { throw new Error('local CLI failed') },
    onDialectFallback: () => { fallbackNotified += 1 },
  })
  assert.equal((await failed(request, signal)).value.text, 'fallback')
  assert.equal(defaultCalls, 2)
  assert.equal(fallbackNotified, 1)
})

test('the wrapper passes AbortSignal through the dialect RPC chain and never falls back after cancellation', async () => {
  const request = { audioBase64: 'AAAA' }
  const controller = new AbortController()
  let statusSignal
  let transcribeSignal
  let defaultCalls = 0
  let fallbackNotified = 0
  let usedNotified = 0
  const transcriber = createDialectAwareTranscriber({
    defaultTranscribe: async () => { defaultCalls += 1; return { ok: true, value: { text: '不该回退' } } },
    dialectStatus: async (signal) => { statusSignal = signal; return { enabled: true, available: true } },
    dialectTranscribe: async (audioBase64, signal) => {
      transcribeSignal = signal
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
    onDialectFallback: () => { fallbackNotified += 1 },
    onDialectUsed: () => { usedNotified += 1 },
  })
  const pending = transcriber(request, controller.signal)
  for (let i = 0; i < 20 && transcribeSignal === undefined; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(statusSignal, controller.signal)
  assert.equal(transcribeSignal, controller.signal)
  controller.abort()
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'dialect/aborted')
  assert.equal(defaultCalls, 0, 'an aborted local request must not fall back to a potentially cloud provider')
  assert.equal(fallbackNotified, 0)
  assert.equal(usedNotified, 0)
})

test('voiceRpc forwards the optional AbortSignal as the connection RPC fourth argument', async () => {
  const signal = new AbortController().signal
  let seen
  const rpc = createVoiceRpc({
    rpc: { call: async (...args) => { seen = args; return { ok: true, value: { fine: true } } } },
  })
  assert.deepEqual(await rpc('dialect/status', {}, signal), { fine: true })
  assert.equal(seen[0], '/dsh-continuous-dictation')
  assert.equal(seen[1], 'dialect/status')
  assert.deepEqual(seen[2], {})
  assert.equal(seen[3], signal)
})

test('the npm files whitelist includes the optional dialect Host module', () => {
  const pkg = JSON.parse(fs.readFileSync(join(here, '..', 'package.json'), 'utf8'))
  assert.ok(pkg.files.includes('dialect-asr.js'))
  assert.ok(pkg.files.includes('index.js'))
})
