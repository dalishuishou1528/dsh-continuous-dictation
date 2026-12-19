/**
 * Optional local dialect ASR: Fun-ASR-Nano-2512 via the FunASR llama.cpp
 * GGUF runtime. It is an opt-in fallback to the DSH speech provider, not a
 * replacement for it. The default is disabled; see dialect.json below.
 *
 * Only the local C++ executable is invoked. Audio never leaves this machine
 * while this engine is handling it. The tiny preview Zipformer is unchanged.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

// The Windows C++ CLI cannot open model paths containing Chinese characters,
// so these optional files live under the ASCII-only user config directory
// instead of the plugin's workspace model folder.
const DIALECT_HOME = path.join(os.homedir(), '.dsh', 'continuous-dictation')

export const DIALECT_CONFIG_PATH = path.join(DIALECT_HOME, 'dialect.json')
export const DIALECT_MODEL_DIR = path.join(DIALECT_HOME, 'dialect', 'funasr-nano-gguf')
export const DIALECT_RUNTIME_DIR = path.join(DIALECT_HOME, 'dialect', 'funasr-llamacpp-0.1.9')
export const DIALECT_ENGINE = 'funasr-nano-gguf'
const MAX_AUDIO_BYTES = 8 * 1024 * 1024

function dialectError(code, message, details = {}) {
  const error = new Error(message)
  error.code = code
  error.details = details
  return error
}

function fromError(error) {
  if (error && typeof error.code === 'string' && typeof error.message === 'string') return error
  return dialectError('dialect/internal', error instanceof Error ? error.message : String(error))
}

/**
 * @param {{
 *   configPath?: string,
 *   runtimeDir?: string,
 *   modelDir?: string,
 *   timeoutMs?: number,
 *   stopGraceMs?: number,
 *   maxPending?: number,
 *   spawnImpl?: typeof spawn,
 * }} [options]
 */
export function createDialectService(options = {}) {
  const configPath = options.configPath || DIALECT_CONFIG_PATH
  const defaultRuntimeDir = options.runtimeDir || DIALECT_RUNTIME_DIR
  const defaultModelDir = options.modelDir || DIALECT_MODEL_DIR
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1000, options.timeoutMs) : 180000
  const stopGraceMs = Number.isFinite(options.stopGraceMs) ? Math.max(10, options.stopGraceMs) : 5000
  const maxPending = Number.isFinite(options.maxPending) ? Math.max(1, Math.floor(options.maxPending)) : 2
  const spawnImpl = options.spawnImpl || spawn
  let queue = Promise.resolve()
  let pending = 0
  let activeChild = null
  let activeStop = null
  let disposed = false

  const readConfig = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch (_) { return {} }
  }

  const resolvePaths = (config) => {
    const runtimeDir = typeof config.runtimeDir === 'string' && config.runtimeDir !== '' ? config.runtimeDir : defaultRuntimeDir
    const modelDir = typeof config.modelDir === 'string' && config.modelDir !== '' ? config.modelDir : defaultModelDir
    const exeName = process.platform === 'win32' ? 'llama-funasr-cli.exe' : 'llama-funasr-cli'
    return {
      exe: path.join(runtimeDir, exeName),
      encoder: path.join(modelDir, 'funasr-encoder-f16.gguf'),
      model: path.join(modelDir, 'qwen3-0.6b-q5km.gguf'),
    }
  }

  const status = () => {
    const config = readConfig()
    const files = resolvePaths(config)
    const missing = Object.entries(files).filter(([, file]) => !fs.existsSync(file)).map(([name]) => name)
    const enabled = config.enabled === true
    return { enabled, available: enabled && missing.length === 0, engine: DIALECT_ENGINE, missing }
  }

  const invoke = (wavPath, paths, signal) => new Promise((resolve, reject) => {
    const started = Date.now()
    if (signal && signal.aborted) {
      reject(dialectError('dialect/aborted', '方言识别已取消'))
      return
    }
    let child
    try {
      child = spawnImpl(paths.exe, ['--enc', paths.encoder, '-m', paths.model, '-a', wavPath], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(dialectError('dialect/failed', '方言识别引擎启动失败：' + error.message))
      return
    }
    activeChild = child
    let out = ''
    let err = ''
    let settled = false
    let timer = null
    let graceTimer = null
    let stopping = null
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(graceTimer)
      if (signal) signal.removeEventListener('abort', onAbort)
      if (activeChild === child) activeChild = null
      if (activeStop === stopWith) activeStop = null
      if (error) reject(error)
      else resolve(value)
    }
    const stop = () => { try { child.kill() } catch (_) {} }
    // Do not clear activeChild or reject until the real child 'close' arrives:
    // the next queued request must not start while this ~1GB model process is
    // still alive, and the temporary WAV must stay alive until then too.
    const stopWith = (error) => {
      if (settled || stopping !== null) return
      stopping = error
      stop()
      // Bound the normally immediate Windows TerminateProcess → close handshake.
      graceTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch (_) {}
        finish(error)
      }, stopGraceMs)
    }
    activeStop = stopWith
    const onAbort = () => stopWith(dialectError('dialect/aborted', '方言识别已取消'))
    timer = setTimeout(() => stopWith(dialectError('dialect/timeout', `方言识别超过 ${Math.round(timeoutMs / 1000)} 秒`)), timeoutMs)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk) => { out += chunk; if (out.length > 50000) out = out.slice(-50000) })
    child.stderr.on('data', (chunk) => { err = (err + chunk).slice(-4000) })
    child.on('error', (error) => {
      // If this is a kill failure while draining, keep waiting for 'close' or
      // the grace timer. Finishing here would release the next request while
      // the old model process may still be alive.
      if (stopping !== null) return
      finish(dialectError('dialect/failed', '方言识别引擎运行失败：' + error.message))
    })
    child.on('close', (code) => {
      if (settled) return
      if (stopping) { finish(stopping); return }
      if (code !== 0) {
        finish(dialectError('dialect/failed', `方言识别失败（exit ${code}）`, { stderr: err.slice(-1000) }))
        return
      }
      const text = String(out).replace(/\r/g, '').trim()
      if (text === '') {
        finish(dialectError('dialect/empty', '方言识别返回空文本'))
        return
      }
      finish(null, { text, engine: DIALECT_ENGINE, elapsedMs: Date.now() - started })
    })
  })

  const transcribeBytes = (bytes, wavPath, paths, signal) => {
    fs.writeFileSync(wavPath, bytes)
    return invoke(wavPath, paths, signal)
  }

  const transcribeBase64 = (audioBase64, signal) => {
    if (disposed) return Promise.reject(dialectError('dialect/disposed', '方言识别服务已停止'))
    if (pending >= maxPending) return Promise.reject(dialectError('dialect/busy', '方言识别队列已满，请稍后再试'))
    if (typeof audioBase64 !== 'string' || audioBase64.length === 0 || audioBase64.length > Math.ceil(MAX_AUDIO_BYTES / 3) * 4) {
      return Promise.reject(dialectError('dialect/bad-audio', '方言音频为空或过大'))
    }
    let bytes
    try { bytes = Buffer.from(audioBase64, 'base64') } catch (_) { return Promise.reject(dialectError('dialect/bad-audio', '方言音频 base64 无效')) }
    if (bytes.length < 44 || bytes.length > MAX_AUDIO_BYTES) return Promise.reject(dialectError('dialect/bad-audio', '方言音频为空或过大'))
    if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
      return Promise.reject(dialectError('dialect/bad-audio', '方言引擎需要 16 kHz 单声道 WAV'))
    }
    const run = async () => {
      if (disposed) throw dialectError('dialect/disposed', '方言识别服务已停止')
      if (signal && signal.aborted) throw dialectError('dialect/aborted', '方言识别已取消')
      const config = readConfig()
      if (config.enabled !== true) return null
      const paths = resolvePaths(config)
      const missing = Object.entries(paths).filter(([, file]) => !fs.existsSync(file)).map(([name]) => name)
      if (missing.length > 0) throw dialectError('dialect/model-missing', '方言模型文件不完整', { missing })
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dialect-'))
      try {
        return await transcribeBytes(bytes, path.join(tempDir, 'utterance.wav'), paths, signal)
      } finally {
        try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch (_) {}
      }
    }
    pending += 1
    const counted = async () => {
      try { return await run() } finally { pending -= 1 }
    }
    const next = queue.then(counted, counted)
    queue = next.then(() => undefined, () => undefined)
    return next
  }

  async function rpc(endpoint, payload, signal) {
    try {
      if (endpoint === 'dialect/status') return { ok: true, value: status() }
      if (endpoint === 'dialect/transcribe') {
        const audioBase64 = payload && typeof payload === 'object' ? payload.audioBase64 : undefined
        const state = status()
        if (!state.enabled) return { ok: true, value: { enabled: false } }
        if (!state.available) {
          return { ok: false, error: { code: 'dialect/model-missing', message: '方言模型文件不完整', details: { missing: state.missing } } }
        }
        const result = await transcribeBase64(audioBase64, signal)
        if (result === null) return { ok: true, value: { enabled: false } }
        return { ok: true, value: { enabled: true, ...result } }
      }
      return { ok: false, error: { code: 'dialect/not-found', message: '未知方言识别接口', details: {} } }
    } catch (error) {
      const failure = fromError(error)
      return { ok: false, error: { code: failure.code, message: failure.message, details: failure.details || {} } }
    }
  }

  function dispose() {
    disposed = true
    if (activeChild) {
      if (activeStop) activeStop(dialectError('dialect/disposed', '方言识别服务已停止'))
      else { try { activeChild.kill() } catch (_) {} }
    }
  }

  return { rpc, status, transcribeBase64, dispose }
}
