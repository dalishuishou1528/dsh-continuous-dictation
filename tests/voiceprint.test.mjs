import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  cosineSimilarity,
  createVoiceprintService,
  decodeWavBase64,
  normalizeEmbedding,
  parseWav16k,
  VOICEPRINT_MODEL_ID,
  VOICEPRINT_MODEL_SHA256,
  VoiceprintError,
} from '../voiceprint.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const modelStub = path.join(here, '..', 'voiceprint.js')

/** Build a PCM16 WAV with the same 44-byte header shape the client produces. */
function wav(samples, { rate = 16000, channels = 1, bits = 16, encoding = 1 } = {}) {
  const data = Buffer.alloc(samples.length * 2)
  for (let i = 0; i < samples.length; i += 1) data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), i * 2)
  const out = Buffer.alloc(44 + data.length)
  out.write('RIFF', 0)
  out.writeUInt32LE(36 + data.length, 4)
  out.write('WAVE', 8)
  out.write('fmt ', 12)
  out.writeUInt32LE(16, 16)
  out.writeUInt16LE(encoding, 20)
  out.writeUInt16LE(channels, 22)
  out.writeUInt32LE(rate, 24)
  out.writeUInt32LE(rate * channels * 2, 28)
  out.writeUInt16LE(channels * 2, 32)
  out.writeUInt16LE(bits, 34)
  out.write('data', 36)
  out.writeUInt32LE(data.length, 40)
  data.copy(out, 44)
  return out
}

function constant(value, length = 1600) {
  return new Float32Array(length).fill(value)
}

function makeWav(value, length = 1600) {
  return wav(constant(value, length)).toString('base64')
}

/** Deterministic fake extractor: first sample maps to a 2-D direction. */
class FakeExtractor {
  constructor() { this.dim = 2 }
  createStream() {
    return { samples: new Float32Array(0), acceptWaveform(obj) { this.samples = obj.samples }, inputFinished() {} }
  }
  isReady(stream) { return stream.samples.length >= 100 }
  compute(stream) { return new Float32Array([stream.samples[0] || 0, 0.02]) }
}

function fakeService(profilePath, extra = {}) {
  return createVoiceprintService({
    modelPath: modelStub,
    profilePath,
    loadRuntime: () => ({ SpeakerEmbeddingExtractor: FakeExtractor }),
    ...extra,
  })
}

test('cosine similarity and normalization are stable for basic vectors', () => {
  const normal = normalizeEmbedding(new Float32Array([3, 4]))
  assert.deepEqual(Array.from(normal).map(n => Math.round(n * 1000) / 1000), [0.6, 0.8])
  assert.ok(Math.abs(cosineSimilarity([3, 4], [3, 4]) - 1) < 1e-9)
  assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1])) < 1e-9)
  assert.ok(Math.abs(cosineSimilarity([1, 0], [-1, 0]) + 1) < 1e-9)
})

test('WAV parser accepts only the canonical 16 kHz mono PCM16 shape', () => {
  const mono = wav(constant(0.25, 200))
  assert.equal(parseWav16k(mono).length, 200)
  assert.ok(Math.abs(parseWav16k(mono)[0] - 0.25) < 0.0001)
  assert.throws(() => parseWav16k(wav(constant(0.1, 200), { rate: 24000 })), (error) => error instanceof VoiceprintError && error.code === 'voiceprint/bad-audio')
  assert.throws(() => parseWav16k(wav(constant(0.1, 200), { channels: 2 })), (error) => error.code === 'voiceprint/bad-audio')
  assert.throws(() => parseWav16k(Buffer.from('not-a-wave')), (error) => error.code === 'voiceprint/bad-audio')
  assert.throws(() => parseWav16k(wav(constant(0.1, 200), { encoding: 3 })), (error) => error.code === 'voiceprint/bad-audio')
  assert.equal(decodeWavBase64(mono.toString('base64')).length, 200)
})

test('voiceprint service enrolls three samples, persists only embeddings, verifies and resets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vp-test-'))
  const profilePath = path.join(dir, 'voiceprint.json')
  const service = fakeService(profilePath)
  try {
    assert.equal(service.status().exists, false)
    const enrolled = service.enroll({
      samples: [makeWav(0.20), makeWav(0.21), makeWav(0.19)],
    })
    assert.equal(enrolled.exists, true)
    assert.equal(enrolled.sampleCount, 3)
    assert.equal(enrolled.threshold, 0.55, 'new profiles use the conservative default')
    assert.ok(enrolled.minPairSimilarity >= 0.99)
    assert.equal(service.status().exists, true)
    assert.equal(service.status().dim, 2)

    const same = service.verify({ audioBase64: makeWav(0.205) })
    assert.equal(same.match, true)
    assert.ok(same.score >= service.threshold)

    const other = service.verify({ audioBase64: makeWav(-0.4) })
    assert.equal(other.match, false)
    assert.ok(other.score < service.threshold)

    const raw = fs.readFileSync(profilePath, 'utf8')
    assert.ok(!raw.includes('audioBase64'))
    assert.ok(!raw.includes('"samples"'))
    const record = JSON.parse(raw)
    assert.equal(record.embeddings.length, 3)
    assert.equal(record.mean.length, 2)
    assert.equal('audio' in record, false)

    const tooShort = service.verify({ audioBase64: makeWav(0.2, 50) })
    assert.equal(tooShort.match, false)
    assert.equal(tooShort.tooShort, true)

    assert.deepEqual(service.reset(), { exists: false })
    assert.equal(service.status().exists, false)
    assert.throws(() => service.verify({ audioBase64: makeWav(0.2) }), (error) => error.code === 'voiceprint/not-enrolled')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('inconsistent enrollment samples are rejected and do not overwrite the profile', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vp-consistency-'))
  const profilePath = path.join(dir, 'voiceprint.json')
  const service = fakeService(profilePath)
  try {
    service.enroll({ samples: [makeWav(0.2), makeWav(0.2), makeWav(0.2)] })
    const before = fs.readFileSync(profilePath, 'utf8')
    assert.throws(() => service.enroll({ samples: [makeWav(0.2), makeWav(0.2), makeWav(-0.8)] }),
      (error) => error instanceof VoiceprintError && error.code === 'voiceprint/inconsistent')
    assert.equal(fs.readFileSync(profilePath, 'utf8'), before)
    assert.equal(service.verify({ audioBase64: makeWav(0.2) }).match, true)
    assert.throws(() => service.enroll({ samples: [makeWav(0.2)] }), (error) => error.code === 'voiceprint/bad-request')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('RPC wrapper returns wire records and never leaks audio on errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vp-rpc-'))
  const profilePath = path.join(dir, 'voiceprint.json')
  const service = fakeService(profilePath)
  try {
    const status = await service.rpc('voiceprint/status', {})
    assert.equal(status.ok, true)
    assert.equal(status.value.exists, false)
    const enroll = await service.rpc('voiceprint/enroll', { samples: [makeWav(0.2), makeWav(0.2), makeWav(0.2)] })
    assert.equal(enroll.ok, true)
    const verify = await service.rpc('voiceprint/verify', { audioBase64: makeWav(0.2) })
    assert.equal(verify.ok, true)
    assert.equal(verify.value.match, true)
    const missing = await service.rpc('nope', {})
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'voiceprint/not-found')
    assert.equal(typeof missing.error.details, 'object')
    assert.notEqual(missing.error.details, null)
    assert.ok(!JSON.stringify(missing).includes('audioBase64'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a corrupt local profile reports not-enrolled so enrollment can recover', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vp-corrupt-'))
  const profilePath = path.join(dir, 'voiceprint.json')
  const service = fakeService(profilePath)
  fs.writeFileSync(profilePath, '{not-json')
  try {
    const status = service.status()
    assert.equal(status.exists, false)
    assert.equal(status.invalid, true)
    assert.throws(() => service.verify({ audioBase64: makeWav(0.2) }), (error) => error.code === 'voiceprint/profile-invalid')
    service.enroll({ samples: [makeWav(0.2), makeWav(0.2), makeWav(0.2)] })
    assert.equal(service.status().exists, true)
    assert.equal(service.verify({ audioBase64: makeWav(0.2) }).match, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('voiceprint RPC failures satisfy the DSH ConnectionRpcFailure wire shape (details object)', async () => {
  // DSH 0.3.0-rc.4's client response parser throws "connection: invalid server-response failure"
  // when an error lacks details. Every failed voiceprint call must carry code/message/details.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vp-shape-'))
  const profilePath = path.join(dir, 'voiceprint.json')
  const service = fakeService(profilePath)
  try {
    const responses = [
      await service.rpc('voiceprint/verify', { audioBase64: makeWav(0.2) }), // not-enrolled
      await service.rpc('voiceprint/enroll', { samples: ['x', 'y'] }), // bad-request
      await service.rpc('voiceprint/nope', {}), // not-found
    ]
    for (const response of responses) {
      assert.equal(response.ok, false)
      assert.equal(typeof response.error.code, 'string')
      assert.equal(typeof response.error.message, 'string')
      assert.equal(typeof response.error.details, 'object')
      assert.notEqual(response.error.details, null)
      assert.ok(!Array.isArray(response.error.details))
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('verification can match the best of the three enrolled recordings (not just their mean) and logs the score', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vp-best-'))
  const profilePath = path.join(dir, 'voiceprint.json')
  // FakeExtractor maps the PCM value 0.2 to approximately [1, 0.1]. The mean here
  // points elsewhere, so only comparing against the individual prototypes can pass.
  fs.writeFileSync(profilePath, JSON.stringify({
    version: 1,
    model: VOICEPRINT_MODEL_ID,
    modelSha256: VOICEPRINT_MODEL_SHA256,
    dim: 2,
    threshold: 0.62,
    consistencyThreshold: 0.55,
    createdAt: new Date().toISOString(),
    embeddings: [[1, 0], [-1, 0], [0, 1]],
    mean: [0, 1],
  }))
  const service = fakeService(profilePath)
  try {
    const result = service.verify({ audioBase64: makeWav(0.2), source: 'preview' })
    assert.equal(result.match, true)
    assert.ok(result.meanScore < result.threshold, 'the old mean-only check would have rejected')
    assert.ok(result.bestScore >= result.threshold)
    assert.equal(result.threshold, 0.62, 'a profile threshold is pinned to its enrollment; code defaults must not silently loosen it')
    const log = fs.readFileSync(path.join(dir, 'verify-log.jsonl'), 'utf8')
    assert.match(log, /"bestScore":/)
    assert.match(log, /"match":true/)
    assert.match(log, /"source":"preview"/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a model digest mismatch fails closed before the voiceprint runtime is used', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vp-digest-'))
  let runtimeLoaded = 0
  const service = createVoiceprintService({
    modelPath: modelStub,
    profilePath: path.join(dir, 'voiceprint.json'),
    verifyModelDigest: true,
    modelSha256: '0'.repeat(64),
    loadRuntime: () => { runtimeLoaded += 1; return { SpeakerEmbeddingExtractor: FakeExtractor } },
  })
  try {
    assert.throws(
      () => service.enroll({ samples: [makeWav(0.2), makeWav(0.2), makeWav(0.2)] }),
      (error) => error instanceof VoiceprintError && error.code === 'voiceprint/model-integrity',
    )
    assert.equal(runtimeLoaded, 0, 'an unverified model file must not reach the native runtime')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
