/**
 * dsh-continuous-dictation — Host half.
 *
 * Exposes the local-only RPC channel used by the browser half:
 *  - voiceprint/*: CAM++ speaker verification (the embedding model runs here via
 *    DSH's bundled sherpa-onnx-node; only numeric embeddings are persisted);
 *  - stream/*: the 14M streaming Zipformer partial-transcript service.
 * The browser still verifies the speaker before sending any transcript.
 */
import { createVoiceprintService, VOICEPRINT_CHANNEL } from './voiceprint.js'
import { createStreamingService } from './streaming.js'
import { createEmotionService } from './emotion.js'
import { createVoiceToneRegistry, registerVoiceToneContext } from './voice-tone.js'
import { createGlossaryService } from './asr-glossary.js'
import { createDialectService } from './dialect-asr.js'

export const name = 'continuous-dictation'

/** Seed an injected service as a direct property, as required by DSH's connection RPC helper. */
function extendWithService(child, serviceName) {
  const value = typeof child.get === 'function' ? child.get(serviceName) : undefined
  const like = child
  if (value !== undefined && typeof like.extend === 'function') return like.extend({ [serviceName]: value })
  return child
}

export function apply(ctx) {
  const voiceprint = createVoiceprintService()
  const streaming = createStreamingService()
  const emotion = createEmotionService()
  const voiceTone = createVoiceToneRegistry()
  const glossary = createGlossaryService()
  const dialect = createDialectService()

  // Session-scoped tone hint: never in the user message or chat bubble, but DSH
  // persists it as a collapsed, expandable runtime-context injection (and logs it).
  ctx.inject(['systemPrompt'], (scope) => {
    registerVoiceToneContext(scope.systemPrompt, voiceTone)
  })
  ctx.effect(() => () => voiceTone.dispose())
  ctx.effect(() => () => dialect.dispose())

  // The RPC transport is authenticated by DSH's Connection service. `webServer`
  // is needed by connection.rpc.handle() to attach its route. `ctx.inject`
  // keeps a headless profile loadable without this optional surface.
  ctx.inject(['connection', 'webServer'], (child) => {
    const scoped = extendWithService(child, 'webServer')
    const connection = scoped.connection
    const dispose = connection.rpc.handle(VOICEPRINT_CHANNEL, (endpoint, payload, signal) => {
      if (typeof endpoint === 'string' && endpoint.startsWith('stream/')) return streaming.rpc(endpoint, payload)
      if (typeof endpoint === 'string' && endpoint.startsWith('glossary/')) return glossary.rpc(endpoint, payload, signal)
      if (typeof endpoint === 'string' && endpoint.startsWith('dialect/')) return dialect.rpc(endpoint, payload, signal)
      if (endpoint === 'emotion/remember') {
        const stored = voiceTone.remember(payload || {})
        if (stored !== null) return { ok: true, value: { stored: true, label: stored.label, zh: stored.zh } }
        return { ok: false, error: { code: 'emotion/bad-tone', message: '无效的语气提示', details: {} } }
      }
      if (typeof endpoint === 'string' && endpoint.startsWith('emotion/')) return emotion.rpc(endpoint, payload)
      return voiceprint.rpc(endpoint, payload)
    })
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  })
}
