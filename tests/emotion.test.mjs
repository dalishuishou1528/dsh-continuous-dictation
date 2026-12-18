import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createEmotionService,
  normalizeEmotionLabel,
} from '../emotion.js'

function fakeModelDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-emotion-model-'))
  const dir = path.join(root, 'sensevoice-onnx')
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'model.int8.onnx'), '')
  fs.writeFileSync(path.join(dir, 'tokens.txt'), '')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return dir
}

function wav(samples) {
  const data = Buffer.alloc(samples.length * 2)
  for (let i = 0; i < samples.length; i += 1) {
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), i * 2)
  }
  const out = Buffer.alloc(44 + data.length)
  out.write('RIFF', 0); out.writeUInt32LE(36 + data.length, 4); out.write('WAVE', 8); out.write('fmt ', 12)
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22)
  out.writeUInt32LE(16000, 24); out.writeUInt32LE(32000, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34)
  out.write('data', 36); out.writeUInt32LE(data.length, 40); data.copy(out, 44)
  return out
}

let seenConfig = null
let emotionToReturn = '<|ANGRY|>'
class FakeOfflineRecognizer {
  constructor(config) { seenConfig = config }
  createStream() { return { acceptWaveform() {} } }
  decode() {}
  getResult() { return { emotion: emotionToReturn, lang: '<|zh|>', event: '<|Speech|>', text: '不应参与消息' } }
}

const fakeRuntime = () => ({ OfflineRecognizer: FakeOfflineRecognizer })

test('SenseVoice emotion labels map to stable labels and Chinese tone words', () => {
  assert.deepEqual(normalizeEmotionLabel('<|ANGRY|>'), { label: 'angry', zh: '愤怒' })
  assert.deepEqual(normalizeEmotionLabel('<|NEUTRAL|>'), { label: 'neutral', zh: '平静' })
  assert.deepEqual(normalizeEmotionLabel('<|EMO_UNKNOWN|>'), { label: 'unknown', zh: '不确定' })
  assert.deepEqual(normalizeEmotionLabel('garbage'), { label: 'unknown', zh: '不确定' })
})

test('emotion service loads DSH SenseVoice config and returns only the tone label/metadata', async (t) => {
  const modelDir = fakeModelDir(t)
  assert.ok(modelDir.endsWith('sensevoice-onnx'))
  const service = createEmotionService({ modelDir, loadRuntime: fakeRuntime })
  const loaded = await service.rpc('emotion/load', {})
  assert.equal(loaded.ok, true)
  assert.equal(loaded.value.loaded, true)
  assert.ok(seenConfig.modelConfig.senseVoice.model.endsWith('model.int8.onnx'))
  assert.ok(seenConfig.modelConfig.tokens.endsWith('tokens.txt'))
  assert.equal(seenConfig.modelConfig.senseVoice.language, 'auto')
  assert.equal(seenConfig.modelConfig.numThreads, 1)
  assert.equal(seenConfig.modelConfig.provider, 'cpu')

  emotionToReturn = '<|ANGRY|>'
  const result = await service.rpc('emotion/analyze', { audioBase64: wav(new Float32Array(1600)).toString('base64') })
  assert.equal(result.ok, true)
  assert.equal(result.value.label, 'angry')
  assert.equal(result.value.zh, '愤怒')
  assert.equal(result.value.durationMs, 100)
  assert.equal(result.value.raw, '<|ANGRY|>')
  assert.ok(!('text' in result.value), 'the SenseVoice transcript must not leak into the tone result')
  assert.ok(!JSON.stringify(result).includes('audioBase64'))
})

test('emotion service fails closed when its optional local model is missing', async () => {
  const service = createEmotionService({ modelDir: 'Z:\\no-such-sensevoice-model', loadRuntime: fakeRuntime })
  const result = await service.rpc('emotion/load', {})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'emotion/model-missing')
  assert.equal(typeof result.error.details, 'object')
  const validAudio = wav(new Float32Array(1600)).toString('base64')
  const missing = await service.rpc('emotion/analyze', { audioBase64: validAudio })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'emotion/model-missing')
})

test('emotion service rejects malformed audio with a classified error', async (t) => {
  const service = createEmotionService({ modelDir: fakeModelDir(t), loadRuntime: fakeRuntime })
  const bad = await service.rpc('emotion/analyze', { audioBase64: Buffer.from('not-a-wave').toString('base64') })
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'emotion/bad-audio')
  assert.equal(typeof bad.error.details, 'object')
})
