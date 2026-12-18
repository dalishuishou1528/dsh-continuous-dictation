/**
 * Local speaker verification for dsh-continuous-dictation.
 *
 * Only embeddings are persisted (no audio). The CAM++ model runs in the DSH
 * Host process through the `sherpa-onnx-node` dependency already shipped by
 * DSH 0.3.0-rc.4; the browser half never sees another person's transcript
 * because verification happens before the speech-to-text request is made.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))

/** Channel served by the Host through DSH Connection RPC. */
export const VOICEPRINT_CHANNEL = '/dsh-continuous-dictation'
/** Constant advertised to the client and pinned in the profile record. */
export const VOICEPRINT_MODEL_ID = '3dspeaker-campplus-sv-zh-cn-16k-common'
export const VOICEPRINT_MODEL_FILE = 'campplus_zh_cn_16k.onnx'
export const VOICEPRINT_MODEL_SHA256 = 'e6af4d4c444f3dab01d991bb9b7d5af98eb979e329f6c8880a19d5553561ed25'
/**
 * Conservative default minimum cosine similarity for a fresh enrollment.
 *
 * A cosine cutoff is NOT universal: it depends on the embedding model, microphone,
 * room, language, and utterance length. This value is a starting point, not a
 * security guarantee. Each profile stores its own threshold; calibrate with
 * same-speaker and impostor trials on your own hardware, and remember that a
 * recorded replay or a similar voice can pass a speaker-embedding check. This is
 * a convenience gate for a personal microphone, not authentication.
 *
 * Verification compares against all three original enrollment samples as well as
 * their mean. The default is intentionally more conservative than convenience-
 * tuned local settings; lowering it accepts more false accepts.
 */
export const VOICEPRINT_THRESHOLD = 0.55
/** All three enrollment recordings must be mutually consistent. */
export const VOICEPRINT_ENROLL_CONSISTENCY = 0.55
export const VOICEPRINT_REQUIRED_SAMPLES = 3
const MAX_WAV_BYTES = 8 * 1024 * 1024

export class VoiceprintError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'VoiceprintError'
    this.code = code
  }
}

const fail = (code, message) => new VoiceprintError(code, message)

/** Recursively locate the DSH Host installation without assuming a checkout. */
function installAnchors() {
  const anchors = []
  if (typeof process.env.DSH_INSTALL_DIR === 'string' && process.env.DSH_INSTALL_DIR !== '') {
    anchors.push(process.env.DSH_INSTALL_DIR)
  }
  if (typeof process.resourcesPath === 'string' && process.resourcesPath !== '') {
    anchors.push(path.join(process.resourcesPath, 'app.asar', 'dsh'))
  }
  if (typeof process.execPath === 'string' && process.execPath !== '') {
    anchors.push(path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh'))
  }
  return anchors
}

/**
 * Load the speaker-embedding runtime that ships with the running DSH Host.
 * @returns {object} `sherpa-onnx-node` exports
 */
export function loadSherpaRuntime() {
  const failures = []
  for (const anchor of installAnchors()) {
    try {
      const requireFromDsh = createRequire(path.join(anchor, 'package.json'))
      const runtime = requireFromDsh('sherpa-onnx-node')
      if (runtime && typeof runtime.SpeakerEmbeddingExtractor === 'function') return runtime
      failures.push(`${anchor}: missing SpeakerEmbeddingExtractor`)
    } catch (error) {
      failures.push(`${anchor}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw fail(
    'voiceprint/runtime-unavailable',
    '当前 DSH 运行时缺少 sherpa-onnx-node（需要 0.3.0-rc.4 的语音输入依赖）：' + (failures[0] || '不可用'),
  )
}

/**
 * Parse the canonical 16 kHz mono PCM16 WAV produced by the client.
 * Rejects every other format instead of silently feeding wrong-rate audio to
 * the embedding model.
 * @param {Buffer|Uint8Array} input
 * @returns {Float32Array}
 */
export function parseWav16k(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw fail('voiceprint/bad-audio', '不是有效的 WAV（RIFF/WAVE）音频')
  }
  let format = null
  let data = null
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = Math.min(buffer.length, start + size)
    if (id === 'fmt ' && size >= 16) {
      format = {
        encoding: buffer.readUInt16LE(start),
        channels: buffer.readUInt16LE(start + 2),
        sampleRate: buffer.readUInt32LE(start + 4),
        bitsPerSample: buffer.readUInt16LE(start + 14),
      }
    } else if (id === 'data') {
      data = buffer.subarray(start, end)
    }
    offset = start + size + (size & 1)
    if (format !== null && data !== null) break
  }
  if (format === null || data === null) throw fail('voiceprint/bad-audio', 'WAV 缺少 fmt/data 块')
  if (format.encoding !== 1 || format.channels !== 1 || format.sampleRate !== 16000 || format.bitsPerSample !== 16) {
    throw fail('voiceprint/bad-audio', `仅支持 16 kHz 单声道 PCM16 WAV（收到 ${format.sampleRate} Hz/${format.channels} ch/${format.bitsPerSample} bit）`)
  }
  if (data.length < 2 || (data.length & 1) !== 0) throw fail('voiceprint/bad-audio', 'WAV 数据长度无效')
  const samples = new Float32Array(data.length / 2)
  for (let i = 0; i < samples.length; i += 1) samples[i] = data.readInt16LE(i * 2) / 32768
  return samples
}

/** @param {string} value */
export function decodeWavBase64(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(MAX_WAV_BYTES * 4 / 3) + 16) {
    throw fail('voiceprint/bad-audio', '音频字段为空或超过 8 MiB 上限')
  }
  let buffer
  try {
    buffer = Buffer.from(value, 'base64')
  } catch (error) {
    throw fail('voiceprint/bad-audio', '音频 base64 解码失败：' + (error instanceof Error ? error.message : String(error)))
  }
  if (buffer.length === 0 || buffer.length > MAX_WAV_BYTES) {
    throw fail('voiceprint/bad-audio', '音频为空或超过 8 MiB 上限')
  }
  return parseWav16k(buffer)
}

/** @param {Float32Array} vector */
export function normalizeEmbedding(vector) {
  let norm = 0
  for (let i = 0; i < vector.length; i += 1) norm += vector[i] * vector[i]
  norm = Math.sqrt(norm)
  if (!Number.isFinite(norm) || norm === 0) throw fail('voiceprint/invalid-embedding', '声纹向量无效')
  const out = new Float32Array(vector.length)
  for (let i = 0; i < vector.length; i += 1) out[i] = vector[i] / norm
  return out
}

/** @param {ArrayLike<number>} a @param {ArrayLike<number>} b */
export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) {
    throw fail('voiceprint/invalid-embedding', '声纹向量维度不一致')
  }
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  if (normA === 0 || normB === 0) throw fail('voiceprint/invalid-embedding', '声纹向量为零向量')
  return dot / Math.sqrt(normA * normB)
}

/** @param {Float32Array[]} embeddings */
function meanEmbedding(embeddings) {
  const dim = embeddings[0].length
  const mean = new Float32Array(dim)
  for (const embedding of embeddings) {
    if (embedding.length !== dim) throw fail('voiceprint/invalid-embedding', '声纹向量维度不一致')
    for (let i = 0; i < dim; i += 1) mean[i] += embedding[i]
  }
  for (let i = 0; i < dim; i += 1) mean[i] /= embeddings.length
  return normalizeEmbedding(mean)
}

/** Default profile location. Only embeddings and thresholds are stored. */
export function defaultProfilePath() {
  return path.join(os.homedir(), '.dsh', 'continuous-dictation', 'voiceprint.json')
}

/**
 * Build the local voiceprint service. Dependencies are injectable for tests.
 * @param {{
 *   modelPath?: string,
 *   profilePath?: string,
 *   threshold?: number,
 *   consistencyThreshold?: number,
 *   requiredSamples?: number,
 *   loadRuntime?: () => object,
 * }} [options]
 */
export function createVoiceprintService(options = {}) {
  const modelPath = options.modelPath ?? path.join(MODULE_DIR, 'models', VOICEPRINT_MODEL_FILE)
  const profilePath = options.profilePath ?? defaultProfilePath()
  const threshold = options.threshold ?? VOICEPRINT_THRESHOLD
  const consistencyThreshold = options.consistencyThreshold ?? VOICEPRINT_ENROLL_CONSISTENCY
  const requiredSamples = options.requiredSamples ?? VOICEPRINT_REQUIRED_SAMPLES
  const eventLogPath = path.join(path.dirname(profilePath), 'verify-log.jsonl')
  const loadRuntime = options.loadRuntime ?? loadSherpaRuntime
  const verifyModelDigest = options.verifyModelDigest ?? options.modelPath === undefined
  const expectedModelSha256 = options.modelSha256 ?? VOICEPRINT_MODEL_SHA256
  let runtime = null
  let extractor = null
  let loadError = null

  const getExtractor = () => {
    if (extractor !== null) return extractor
    if (loadError !== null) throw loadError
    try {
      if (!fs.existsSync(modelPath)) {
        throw fail('voiceprint/model-missing', `声纹模型文件不存在：${modelPath}`)
      }
      if (verifyModelDigest) {
        const actual = createHash('sha256').update(fs.readFileSync(modelPath)).digest('hex')
        if (actual !== expectedModelSha256) {
          throw fail('voiceprint/model-integrity', '声纹模型 SHA-256 与固定版本不匹配，已拒绝加载；请重新下载模型')
        }
      }
      runtime = loadRuntime()
      extractor = new runtime.SpeakerEmbeddingExtractor({
        model: modelPath,
        numThreads: 1,
        provider: 'cpu',
        debug: false,
      })
      if (!extractor || typeof extractor.dim !== 'number' || extractor.dim <= 0) {
        throw fail('voiceprint/model-load-failed', '声纹模型加载后维度无效')
      }
      return extractor
    } catch (error) {
      loadError = error instanceof VoiceprintError
        ? error
        : fail('voiceprint/model-load-failed', '声纹模型加载失败：' + (error instanceof Error ? error.message : String(error)))
      throw loadError
    }
  }

  const embedPcm = (samples) => {
    let ex
    try {
      ex = getExtractor()
    } catch (error) {
      throw error
    }
    const stream = ex.createStream()
    stream.acceptWaveform({ samples, sampleRate: 16000 })
    stream.inputFinished()
    if (!ex.isReady(stream)) {
      throw fail('voiceprint/too-short', '录音太短，无法提取声纹（请至少说约 0.6 秒）')
    }
    let raw
    try {
      // The DSH-shipped sherpa build disallows external buffers for this path.
      raw = ex.compute(stream, false)
    } catch (error) {
      throw fail('voiceprint/inference-failed', '声纹推理失败：' + (error instanceof Error ? error.message : String(error)))
    }
    if (!raw || raw.length === 0) throw fail('voiceprint/inference-failed', '声纹推理没有返回向量')
    return normalizeEmbedding(Float32Array.from(raw))
  }

  const embedBase64 = (audioBase64) => embedPcm(decodeWavBase64(audioBase64))

  /**
   * Append numeric-only verification diagnostics locally (no audio, no transcript).
   * This is what lets us tell a near miss from a wrong speaker after a real attempt.
   */
  const logVerify = (record) => {
    try {
      fs.mkdirSync(path.dirname(eventLogPath), { recursive: true })
      try {
        if (fs.statSync(eventLogPath).size > 256 * 1024) {
          fs.rmSync(`${eventLogPath}.old`, { force: true })
          fs.renameSync(eventLogPath, `${eventLogPath}.old`)
        }
      } catch (_) { /* first write or no old log */ }
      fs.appendFileSync(eventLogPath, JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n', 'utf8')
    } catch (_) { /* diagnostics must never break verification */ }
  }

  const readProfile = () => {
    let text
    try {
      text = fs.readFileSync(profilePath, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return null
      throw fail('voiceprint/profile-invalid', '读不到本机声纹档案：' + (error instanceof Error ? error.message : String(error)))
    }
    let record
    try {
      record = JSON.parse(text)
    } catch (error) {
      throw fail('voiceprint/profile-invalid', '本机声纹档案不是有效 JSON；请重录声纹')
    }
    const validVector = (vector) => Array.isArray(vector) && vector.length === record.dim
      && vector.every(value => typeof value === 'number' && Number.isFinite(value))
    if (!record || record.version !== 1 || record.model !== VOICEPRINT_MODEL_ID
      || record.modelSha256 !== VOICEPRINT_MODEL_SHA256
      || !Number.isInteger(record.dim) || record.dim < 1 || record.dim > 8192
      || !Number.isFinite(record.threshold)
      || record.threshold < 0 || record.threshold > 1
      || !Array.isArray(record.mean) || record.mean.length !== record.dim
      || !record.mean.every(value => typeof value === 'number' && Number.isFinite(value))
      || !Array.isArray(record.embeddings) || record.embeddings.length < 1
      || !record.embeddings.every(validVector)) {
      throw fail('voiceprint/profile-invalid', '本机声纹档案格式/版本不匹配；请重录声纹')
    }
    return record
  }

  const writeProfile = (record) => {
    fs.mkdirSync(path.dirname(profilePath), { recursive: true })
    const temporary = `${profilePath}.${process.pid}.tmp`
    fs.writeFileSync(temporary, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(temporary, profilePath)
    try { fs.chmodSync(profilePath, 0o600) } catch (_) { /* best effort on Windows */ }
  }

  const status = () => {
    let profile
    try {
      profile = readProfile()
    } catch (error) {
      // A corrupt/old-version local vector must not trap the user: expose it as
      // "not enrolled" so the three-sentence enrollment can overwrite it.
      if (error instanceof VoiceprintError && error.code === 'voiceprint/profile-invalid') {
        return {
          exists: false, sampleCount: 0, threshold, model: VOICEPRINT_MODEL_ID,
          dim: null, createdAt: null, invalid: true,
        }
      }
      throw error
    }
    if (profile === null) {
      return { exists: false, sampleCount: 0, threshold, model: VOICEPRINT_MODEL_ID, dim: null, createdAt: null }
    }
    return {
      exists: true,
      sampleCount: Math.max(1, Math.min(requiredSamples, Array.isArray(profile.embeddings) ? profile.embeddings.length : 1)),
      threshold: profile.threshold,
      model: profile.model,
      dim: profile.dim,
      createdAt: profile.createdAt ?? null,
    }
  }

  /**
   * @param {{samples?: string[]}} payload
   */
  const enroll = (payload) => {
    const samples = payload && payload.samples
    if (!Array.isArray(samples) || samples.length !== requiredSamples) {
      throw fail('voiceprint/bad-request', `声纹登记需要恰好 ${requiredSamples} 句录音`)
    }
    const embeddings = []
    for (let i = 0; i < samples.length; i += 1) {
      try {
        embeddings.push(embedBase64(samples[i]))
      } catch (error) {
        if (error instanceof VoiceprintError) {
          throw new VoiceprintError(error.code, `第 ${i + 1} 句录音：${error.message}`)
        }
        throw error
      }
    }
    let minPair = 1
    for (let i = 0; i < embeddings.length; i += 1) {
      for (let j = i + 1; j < embeddings.length; j += 1) {
        minPair = Math.min(minPair, cosineSimilarity(embeddings[i], embeddings[j]))
      }
    }
    if (minPair < consistencyThreshold) {
      throw fail('voiceprint/inconsistent', `三次录音声音不一致（最低相似度 ${minPair.toFixed(2)} < ${consistencyThreshold}），可能混入别人声音，请独自重录`)
    }
    const mean = meanEmbedding(embeddings)
    const createdAt = new Date().toISOString()
    const record = {
      version: 1,
      model: VOICEPRINT_MODEL_ID,
      modelSha256: VOICEPRINT_MODEL_SHA256,
      dim: mean.length,
      threshold,
      consistencyThreshold,
      createdAt,
      enrollmentQuality: Math.round(minPair * 1000) / 1000,
      embeddings: embeddings.map(vector => Array.from(vector, value => Math.round(value * 1e7) / 1e7)),
      mean: Array.from(mean, value => Math.round(value * 1e7) / 1e7),
    }
    writeProfile(record)
    return {
      exists: true,
      sampleCount: requiredSamples,
      threshold,
      minPairSimilarity: record.enrollmentQuality,
      createdAt,
    }
  }

  /**
   * Verify one utterance against the enrolled prototype. Never returns audio
   * or a transcript; a failed match is a normal value, not an exception.
   * @param {{audioBase64?: string}} payload
   */
  const verify = (payload) => {
    const profile = readProfile()
    if (profile === null) throw fail('voiceprint/not-enrolled', '尚未登记声纹，请先登记 3 句声音样本')
    // The log may record only a fixed provenance enum, never arbitrary caller text.
    const requestedSource = payload && payload.source
    const source = requestedSource === 'preview' || requestedSource === 'candidate' ? requestedSource : 'other'
    // The threshold is pinned to this enrolled profile. Updating the conservative
    // code default must never silently loosen an existing biometric profile.
    const effectiveThreshold = profile.threshold
    const tooShortResult = {
      match: false, tooShort: true, score: null, meanScore: null, bestScore: null,
      threshold: effectiveThreshold,
    }
    let samples
    try {
      samples = decodeWavBase64(payload && payload.audioBase64)
    } catch (error) {
      if (error instanceof VoiceprintError && error.code === 'voiceprint/too-short') {
        return tooShortResult
      }
      throw error
    }
    const durationMs = Math.round(samples.length / 16)
    let probe
    try {
      probe = embedPcm(samples)
    } catch (error) {
      if (error instanceof VoiceprintError && error.code === 'voiceprint/too-short') {
        logVerify({ kind: 'verify', source, tooShort: true, durationMs, threshold: effectiveThreshold })
        return tooShortResult
      }
      throw error
    }
    if (probe.length !== profile.dim) {
      throw fail('voiceprint/profile-invalid', '声纹档案维度与当前模型不一致；请重录声纹')
    }
    const meanScore = cosineSimilarity(probe, profile.mean)
    let bestScore = meanScore
    if (Array.isArray(profile.embeddings)) {
      for (const enrolled of profile.embeddings) {
        if (!Array.isArray(enrolled) || enrolled.length !== profile.dim) continue
        const candidate = cosineSimilarity(probe, enrolled)
        if (candidate > bestScore) bestScore = candidate
      }
    }
    // Natural commands are shorter/noisier than the three reading prompts. Match the
    // best of the three original recordings as well as their mean to stop false rejects.
    const score = Math.max(meanScore, bestScore)
    const rounded = Math.round(score * 10000) / 10000
    const roundedMean = Math.round(meanScore * 10000) / 10000
    const roundedBest = Math.round(bestScore * 10000) / 10000
    const match = rounded >= effectiveThreshold
    logVerify({
      kind: 'verify', source, match, score: rounded, meanScore: roundedMean, bestScore: roundedBest,
      threshold: effectiveThreshold, durationMs,
    })
    return {
      match,
      score: rounded,
      meanScore: roundedMean,
      bestScore: roundedBest,
      threshold: effectiveThreshold,
      tooShort: false,
    }
  }

  const reset = () => {
    try {
      fs.rmSync(profilePath, { force: true })
    } catch (error) {
      throw fail('voiceprint/profile-invalid', '移除本机声纹档案失败：' + (error instanceof Error ? error.message : String(error)))
    }
    return { exists: false }
  }

  /**
   * DSH Connection RPC handler. Returns the `{ok,value}` / `{ok,error}` wire
   * records expected by `connection.rpc.call`.
   */
  const rpc = async (endpoint, payload) => {
    try {
      let value
      switch (endpoint) {
        case 'voiceprint/status':
          value = status()
          break
        case 'voiceprint/enroll':
          value = enroll(payload)
          break
        case 'voiceprint/verify':
          value = verify(payload)
          break
        case 'voiceprint/reset':
          value = reset()
          break
        default:
          throw fail('voiceprint/not-found', `未知声纹接口：${String(endpoint)}`)
      }
      return { ok: true, value }
    } catch (error) {
      if (error instanceof VoiceprintError) {
        // DSH's browser response parser requires a ConnectionRpcFailure `details` object;
        // omitting it downgrades every classified error to "invalid server-response failure".
        return { ok: false, error: { code: error.code, message: error.message, details: {} } }
      }
      return {
        ok: false,
        error: {
          code: 'voiceprint/internal',
          message: error instanceof Error ? error.message : String(error),
          details: {},
        },
      }
    }
  }

  return {
    rpc,
    status,
    enroll,
    verify,
    reset,
    getExtractor,
    modelPath,
    profilePath,
    threshold,
    consistencyThreshold,
    requiredSamples,
  }
}
