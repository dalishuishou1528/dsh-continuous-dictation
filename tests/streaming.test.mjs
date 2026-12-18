import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createStreamingService,
  float32ToPcm16Base64,
  pcm16Base64ToFloat32,
} from '../streaming.js'

const here = path.dirname(fileURLToPath(import.meta.url))

function testModelDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stream-model-'))
  for (const name of [
    'encoder-epoch-99-avg-1.int8.onnx', 'decoder-epoch-99-avg-1.onnx',
    'joiner-epoch-99-avg-1.int8.onnx', 'tokens.txt',
  ]) fs.writeFileSync(path.join(dir, name), '')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

class FakeOnlineStream {
  constructor() { this.text = ''; this.ready = false; this.accepted = 0; this.rate = 0 }
  acceptWaveform({ samples, sampleRate }) { this.ready = true; this.accepted += samples.length; this.rate = sampleRate }
  inputFinished() {}
}

class FakeOnlineRecognizer {
  constructor(config) { this.config = config; this.streams = [] }
  createStream() { const stream = new FakeOnlineStream(); this.streams.push(stream); return stream }
  reset(stream) { stream.text = ''; stream.ready = false; stream.accepted = 0 }
  isReady(stream) { return stream.ready }
  decode(stream) { stream.ready = false; stream.text += '字' }
  getResult(stream) { return { text: stream.text } }
}

const fakeRuntime = () => ({ OnlineRecognizer: FakeOnlineRecognizer })

test('PCM16 base64 round-trips into normalized float samples', () => {
  const source = new Float32Array([0, 0.5, -0.5, 1, -1])
  const decoded = pcm16Base64ToFloat32(float32ToPcm16Base64(source))
  assert.equal(decoded.length, 5)
  assert.ok(Math.abs(decoded[1] - 0.5) < 0.001)
  assert.ok(Math.abs(decoded[2] + 0.5) < 0.001)
  assert.equal(decoded[0], 0)
})

test('streaming service starts, feeds one chunk, returns partial text and can reset', async (t) => {
  const service = createStreamingService({ modelDir: testModelDir(t), loadRuntime: fakeRuntime })
  const before = await service.rpc('stream/feed', { pcm16Base64: float32ToPcm16Base64(new Float32Array([0.1, 0.2])) })
  assert.equal(before.ok, false)
  assert.equal(before.error.code, 'streaming/not-started')
  assert.equal(typeof before.error.details, 'object')
  const started = await service.rpc('stream/start', {})
  assert.equal(started.ok, true)
  const fed = await service.rpc('stream/feed', { pcm16Base64: float32ToPcm16Base64(new Float32Array([0.1, 0.2])) })
  assert.equal(fed.ok, true)
  assert.equal(fed.value.text, '字')
  const reset = await service.rpc('stream/reset', {})
  assert.equal(reset.ok, true)
  assert.equal(reset.value.text, '')
  const fed2 = await service.rpc('stream/feed', { pcm16Base64: float32ToPcm16Base64(new Float32Array([0.1])) })
  assert.equal(fed2.value.text, '字')
})

test('two clients with distinct stream ids never share partial transcripts', async (t) => {
  const service = createStreamingService({ modelDir: testModelDir(t), loadRuntime: fakeRuntime })
  const chunk = (value) => ({ pcm16Base64: float32ToPcm16Base64(new Float32Array([value])) })
  assert.equal((await service.rpc('stream/start', { streamId: 'window-a' })).ok, true)
  assert.equal((await service.rpc('stream/start', { streamId: 'window-b' })).ok, true)
  assert.equal((await service.rpc('stream/feed', { streamId: 'window-a', ...chunk(0.1) })).value.text, '字')
  assert.equal((await service.rpc('stream/feed', { streamId: 'window-b', ...chunk(0.2) })).value.text, '字',
    'window B must start from an empty transcript, not inherit window A')
  assert.equal((await service.rpc('stream/feed', { streamId: 'window-a', ...chunk(0.1) })).value.text, '字字')
  assert.equal((await service.rpc('stream/reset', { streamId: 'window-a' })).ok, true)
  assert.equal((await service.rpc('stream/feed', { streamId: 'window-b', ...chunk(0.2) })).value.text, '字字',
    'resetting window A must not erase window B')
})

test('an unknown stream id fails closed and cannot read another client stream', async (t) => {
  const service = createStreamingService({ modelDir: testModelDir(t), loadRuntime: fakeRuntime })
  await service.rpc('stream/start', { streamId: 'window-a' })
  const fed = await service.rpc('stream/feed', {
    streamId: 'window-b', pcm16Base64: float32ToPcm16Base64(new Float32Array([0.1])),
  })
  assert.equal(fed.ok, false)
  assert.equal(fed.error.code, 'streaming/not-started')
  const reset = await service.rpc('stream/reset', { streamId: 'window-b' })
  assert.equal(reset.ok, false)
  assert.equal(reset.error.code, 'streaming/not-started')
})

test('the online recognizer is configured for the local 14M int8 Chinese model', async (t) => {
  let captured = null
  class PeekRecognizer extends FakeOnlineRecognizer {
    constructor(config) { super(config); captured = config }
  }
  const service = createStreamingService({
    modelDir: testModelDir(t),
    loadRuntime: () => ({ OnlineRecognizer: PeekRecognizer }),
  })
  await service.rpc('stream/start', {})
  assert.equal(captured.featConfig.sampleRate, 16000)
  assert.equal(captured.modelConfig.transducer.encoder.endsWith('encoder-epoch-99-avg-1.int8.onnx'), true)
  assert.equal(captured.modelConfig.transducer.decoder.endsWith('decoder-epoch-99-avg-1.onnx'), true)
  assert.equal(captured.modelConfig.transducer.joiner.endsWith('joiner-epoch-99-avg-1.int8.onnx'), true)
  assert.equal(captured.modelConfig.tokens.endsWith('tokens.txt'), true)
  assert.equal(captured.modelConfig.numThreads, 1)
  assert.equal(captured.modelConfig.provider, 'cpu')
  assert.equal(captured.enableEndpoint, false)
})

test('missing streaming model fails closed with a classified error', async () => {
  const service = createStreamingService({ modelDir: path.join(here, 'no-such-model'), loadRuntime: fakeRuntime })
  const result = await service.rpc('stream/start', {})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'streaming/model-missing')
  assert.equal(typeof result.error.details, 'object')
})

test('malformed streaming audio is rejected instead of silently decoded', async (t) => {
  const service = createStreamingService({ modelDir: testModelDir(t), loadRuntime: fakeRuntime })
  await service.rpc('stream/start', {})
  const bad = await service.rpc('stream/feed', { pcm16Base64: '!!!not-base64!!!' })
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'streaming/bad-audio')
})
