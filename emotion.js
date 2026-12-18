/**
 * Local speech-emotion labelling for dsh-continuous-dictation.
 *
 * DSH already installs FunAudioLLM's SenseVoiceSmall (int8) for its local speech
 * input. Its sherpa-onnx result carries an `emotion` field (NEUTRAL / HAPPY / SAD /
 * ANGRY / FEARFUL / DISGUSTED / SURPRISED / ...) alongside the transcript. DSH's
 * own speech-input provider discards that field, so this Host service runs the
 * already-installed model directly and returns only a label (never transcript or
 * audio) to the browser.
 *
 * This is a model judgement, not a fact: angry/neutral boundaries are fuzzy,
 * especially for calm or sarcastic anger. It never gates recognition or sending.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { decodeWavBase64, loadSherpaRuntime } from './voiceprint.js'

export const EMOTION_CHANNEL_PREFIX = 'emotion/'

const LABELS = {
  NEUTRAL: { label: 'neutral', zh: '平静' },
  HAPPY: { label: 'happy', zh: '开心' },
  SAD: { label: 'sad', zh: '难过' },
  ANGRY: { label: 'angry', zh: '愤怒' },
  FEARFUL: { label: 'fearful', zh: '害怕' },
  DISGUSTED: { label: 'disgusted', zh: '厌恶' },
  SURPRISED: { label: 'surprised', zh: '惊讶' },
  EMO_UNKNOWN: { label: 'unknown', zh: '不确定' },
  UNKNOWN: { label: 'unknown', zh: '不确定' },
}

export class EmotionError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'EmotionError'
    this.code = code
  }
}

const fail = (code, message) => new EmotionError(code, message)

/** `'<|ANGRY|>'` -> `{label:'angry', zh:'愤怒'}`; unknown values never throw. */
export function normalizeEmotionLabel(raw) {
  const key = String(raw || '').toUpperCase().replace(/[<|>]/g, '').trim()
  return LABELS[key] || { label: 'unknown', zh: '不确定' }
}

export function resolveSenseVoiceModelDir(options = {}) {
  // An explicit directory is an override (and lets a bad/missing override fail closed).
  if (typeof options.modelDir === 'string' && options.modelDir !== '') return options.modelDir
  const candidates = []
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '') {
    candidates.push(path.join(process.env.DSH_HOME, 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx'))
  }
  candidates.push(path.join(os.homedir(), '.dsh', 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx'))
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'model.int8.onnx')) && fs.existsSync(path.join(dir, 'tokens.txt'))) return dir
  }
  return candidates[0] || ''
}

/**
 * @param {{modelDir?: string, loadRuntime?: () => object}} [options]
 */
export function createEmotionService(options = {}) {
  const modelDir = resolveSenseVoiceModelDir(options)
  const loadRuntime = options.loadRuntime ?? loadSherpaRuntime
  let recognizer = null
  let loadError = null

  const getRecognizer = () => {
    if (recognizer !== null) return recognizer
    if (loadError !== null) throw loadError
    try {
      const model = path.join(modelDir, 'model.int8.onnx')
      const tokens = path.join(modelDir, 'tokens.txt')
      if (!modelDir || !fs.existsSync(model) || !fs.existsSync(tokens)) {
        throw fail('emotion/model-missing', '找不到 DSH 已安装的本地 SenseVoice 情绪模型：' + (modelDir || '（无候选目录）'))
      }
      const runtime = loadRuntime()
      if (!runtime || typeof runtime.OfflineRecognizer !== 'function') {
        throw fail('emotion/runtime-unavailable', 'DSH 运行时缺少 sherpa-onnx-node 的 OfflineRecognizer')
      }
      recognizer = new runtime.OfflineRecognizer({
        featConfig: { sampleRate: 16000, featureDim: 80 },
        modelConfig: {
          senseVoice: {
            model,
            language: 'auto',
            useInverseTextNormalization: 1,
          },
          tokens,
          numThreads: 1,
          provider: 'cpu',
          debug: 0,
        },
      })
      return recognizer
    } catch (error) {
      loadError = error instanceof EmotionError
        ? error
        : fail('emotion/model-load-failed', '情绪识别模型加载失败：' + (error instanceof Error ? error.message : String(error)))
      throw loadError
    }
  }

  const load = () => {
    getRecognizer()
    return { loaded: true, model: 'SenseVoiceSmall-int8', labels: Object.values(LABELS).map(x => x.zh).filter((v, i, a) => a.indexOf(v) === i) }
  }

  const analyze = (payload) => {
    let samples
    try {
      samples = decodeWavBase64(payload && payload.audioBase64)
    } catch (error) {
      throw fail('emotion/bad-audio', error instanceof Error ? error.message : '音频无效')
    }
    const r = getRecognizer()
    const stream = r.createStream()
    stream.acceptWaveform({ samples, sampleRate: 16000 })
    r.decode(stream)
    const result = r.getResult(stream) || {}
    const mapped = normalizeEmotionLabel(result.emotion)
    return {
      label: mapped.label,
      zh: mapped.zh,
      raw: String(result.emotion || ''),
      lang: String(result.lang || ''),
      event: String(result.event || ''),
      durationMs: Math.round(samples.length / 16),
    }
  }

  const rpc = async (endpoint, payload) => {
    try {
      if (endpoint === 'emotion/load') return { ok: true, value: load() }
      if (endpoint === 'emotion/analyze') return { ok: true, value: analyze(payload) }
      throw fail('emotion/not-found', `未知情绪识别接口：${String(endpoint)}`)
    } catch (error) {
      if (error instanceof EmotionError) {
        return { ok: false, error: { code: error.code, message: error.message, details: {} } }
      }
      return {
        ok: false,
        error: {
          code: 'emotion/internal',
          message: error instanceof Error ? error.message : String(error),
          details: {},
        },
      }
    }
  }

  return { rpc, load, analyze, getRecognizer, modelDir }
}
