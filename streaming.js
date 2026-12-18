/**
 * Local, low-memory streaming ASR for dsh-continuous-dictation.
 *
 * Runs sherpa-onnx's OnlineRecognizer (14M streaming Zipformer, INT8) inside the
 * DSH Host through the sherpa-onnx-node runtime that ships with DSH. The client
 * feeds 16 kHz mono PCM16 chunks and receives the current partial transcript.
 *
 * This module only does streaming transcription. Speaker verification stays in
 * voiceprint.js and runs before any transcript is allowed to be sent.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadSherpaRuntime } from './voiceprint.js'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))

export const STREAMING_MODEL_DIR = path.join(MODULE_DIR, 'models', 'streaming-zipformer-zh-14m')
export const STREAMING_CHANNEL_PREFIX = 'stream/'
const CHUNK_LIMIT_BYTES = 4 * 1024 * 1024

export class StreamingError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'StreamingError'
    this.code = code
  }
}

const fail = (code, message) => new StreamingError(code, message)

/** Decode base64 little-endian PCM16 (16 kHz mono) into Float32 samples in [-1, 1]. */
export function pcm16Base64ToFloat32(value) {
  if (typeof value !== 'string' || value.length === 0) throw fail('streaming/bad-audio', '流式音频块为空')
  let bytes
  try { bytes = Buffer.from(value, 'base64') } catch (_) { throw fail('streaming/bad-audio', '流式音频块 base64 无效') }
  if (bytes.length === 0 || bytes.length > CHUNK_LIMIT_BYTES) throw fail('streaming/bad-audio', '流式音频块为空或过大')
  if (bytes.length & 1) throw fail('streaming/bad-audio', '流式 PCM16 字节长度不是偶数')
  const samples = new Float32Array(bytes.length / 2)
  for (let i = 0; i < samples.length; i += 1) samples[i] = bytes.readInt16LE(i * 2) / 32768
  return samples
}

export function float32ToPcm16Base64(samples) {
  const out = Buffer.alloc(Math.max(0, samples.length) * 2)
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.max(-1, Math.min(1, Number(samples[i]) || 0))
    out.writeInt16LE(Math.round(v * 32767), i * 2)
  }
  return out.toString('base64')
}

/**
 * @param {{
 *   modelDir?: string,
 *   loadRuntime?: () => object,
 * }} [options]
 */
export function createStreamingService(options = {}) {
  const modelDir = options.modelDir ?? STREAMING_MODEL_DIR
  const loadRuntime = options.loadRuntime ?? loadSherpaRuntime
  const model = {
    encoder: path.join(modelDir, 'encoder-epoch-99-avg-1.int8.onnx'),
    decoder: path.join(modelDir, 'decoder-epoch-99-avg-1.onnx'),
    joiner: path.join(modelDir, 'joiner-epoch-99-avg-1.int8.onnx'),
    tokens: path.join(modelDir, 'tokens.txt'),
  }
  let recognizer = null
  let loadError = null
  // Each browser window gets its own streaming recogniser state. A single shared
  // stream leaked partial text across windows, and one window's reset erased the
  // other's subtitles. Bounded LRU prevents abandoned tabs/windows from growing it.
  const streams = new Map()
  const MAX_STREAMS = 32

  const getRecognizer = () => {
    if (recognizer !== null) return recognizer
    if (loadError !== null) throw loadError
    try {
      for (const [name, file] of Object.entries(model)) {
        if (!fs.existsSync(file)) throw fail('streaming/model-missing', `流式识别模型缺少 ${name}：${file}`)
      }
      const runtime = loadRuntime()
      if (!runtime || typeof runtime.OnlineRecognizer !== 'function') {
        throw fail('streaming/runtime-unavailable', 'DSH 运行时缺少 sherpa-onnx-node 的 OnlineRecognizer')
      }
      recognizer = new runtime.OnlineRecognizer({
        featConfig: { sampleRate: 16000, featureDim: 80 },
        modelConfig: {
          transducer: {
            encoder: model.encoder,
            decoder: model.decoder,
            joiner: model.joiner,
          },
          tokens: model.tokens,
          numThreads: 1,
          provider: 'cpu',
          debug: 0,
        },
        decodingMethod: 'greedy_search',
        maxActivePaths: 4,
        enableEndpoint: false,
      })
      return recognizer
    } catch (error) {
      loadError = error instanceof StreamingError
        ? error
        : fail('streaming/model-load-failed', '流式识别模型加载失败：' + (error instanceof Error ? error.message : String(error)))
      throw loadError
    }
  }

  const streamIdOf = (payload) => {
    const raw = payload && payload.streamId
    if (raw === undefined) return 'default'
    if (typeof raw !== 'string' || raw.length < 1 || raw.length > 96 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
      throw fail('streaming/bad-stream-id', '流式识别 streamId 无效')
    }
    return raw
  }

  const getStream = (payload) => {
    const id = streamIdOf(payload)
    const stream = streams.get(id)
    if (stream === undefined) throw fail('streaming/not-started', '流式识别还没有开始')
    return stream
  }

  const start = (payload) => {
    const r = getRecognizer()
    const id = streamIdOf(payload)
    let stream = streams.get(id)
    if (stream !== undefined) {
      r.reset(stream)
      // Refresh LRU recency.
      streams.delete(id)
      streams.set(id, stream)
    } else {
      if (streams.size >= MAX_STREAMS) streams.delete(streams.keys().next().value)
      stream = r.createStream()
      streams.set(id, stream)
    }
    return { started: true, text: '', streamId: id }
  }

  const feed = (payload) => {
    const id = streamIdOf(payload)
    const s = getStream(payload)
    const r = getRecognizer()
    // Refresh recency so an active stream is not evicted ahead of idle ones.
    streams.delete(id)
    streams.set(id, s)
    const samples = pcm16Base64ToFloat32(payload && payload.pcm16Base64)
    s.acceptWaveform({ samples, sampleRate: 16000 })
    let guard = 0
    while (r.isReady(s)) {
      r.decode(s)
      guard += 1
      if (guard > 10000) throw fail('streaming/decode-loop', '流式解码未能在步数上限内结束')
    }
    const result = r.getResult(s)
    return { text: String((result && result.text) || '') }
  }

  const reset = (payload) => {
    const stream = getStream(payload)
    const r = getRecognizer()
    r.reset(stream)
    return { reset: true, text: '' }
  }

  const rpc = async (endpoint, payload) => {
    try {
      switch (endpoint) {
        case 'stream/start': return { ok: true, value: start(payload) }
        case 'stream/feed': return { ok: true, value: feed(payload) }
        case 'stream/reset': return { ok: true, value: reset(payload) }
        default: throw fail('streaming/not-found', `未知流式识别接口：${String(endpoint)}`)
      }
    } catch (error) {
      if (error instanceof StreamingError) {
        return { ok: false, error: { code: error.code, message: error.message, details: {} } }
      }
      return {
        ok: false,
        error: {
          code: 'streaming/internal',
          message: error instanceof Error ? error.message : String(error),
          details: {},
        },
      }
    }
  }

  return { rpc, start, feed, reset, getRecognizer, modelDir, files: model }
}
