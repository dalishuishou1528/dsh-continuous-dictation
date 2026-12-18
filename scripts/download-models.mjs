#!/usr/bin/env node
/**
 * Download the optional pretrained models used by dsh-continuous-dictation.
 *
 * Usage:
 *   node scripts/download-models.mjs            download missing files and verify hashes
 *   node scripts/download-models.mjs --check    offline: verify files already on disk
 *   node scripts/download-models.mjs --help
 *
 * No npm dependencies. A downloaded file is accepted only when its SHA-256
 * matches the pinned digest. Failed downloads stay as .part and are deleted.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HF_REPO = 'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23/resolve/main'
const HF_MIRROR = 'https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23/resolve/main'
const CAMPP = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx'
const CAMPP_MIRROR = 'https://hf-mirror.com/csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx'

export const MODELS = [
  { path: 'models/campplus_zh_cn_16k.onnx', sha256: 'e6af4d4c444f3dab01d991bb9b7d5af98eb979e329f6c8880a19d5553561ed25', urls: [CAMPP, CAMPP_MIRROR], bytes: 28281139 },
  { path: 'models/streaming-zipformer-zh-14m/encoder-epoch-99-avg-1.int8.onnx', sha256: '1c556ea57cec304e55ec4b72e52c1cc098bb01476ed7d90f3de939fe126487b1', urls: [HF_REPO, HF_MIRROR], bytes: 21621684 },
  { path: 'models/streaming-zipformer-zh-14m/decoder-epoch-99-avg-1.onnx', sha256: '5ee0f03a2768ff1d5c83ef3a493243c7935d316cd41280037b14783a3467cc78', urls: [HF_REPO, HF_MIRROR], bytes: 7509745 },
  { path: 'models/streaming-zipformer-zh-14m/joiner-epoch-99-avg-1.int8.onnx', sha256: 'a7cf9d82757bdcf786059454495a9ca95e4bd7347f72473fc08d794475c36169', urls: [HF_REPO, HF_MIRROR], bytes: 1795562 },
  { path: 'models/streaming-zipformer-zh-14m/tokens.txt', sha256: '8b294db9045d6e5f94647f4c1eec1af4da143a75053c399611444b378ff966ac', urls: [HF_REPO, HF_MIRROR], bytes: 48697 },
].map(m => ({ ...m, urls: m.urls.map(u => u.endsWith('/tokens.txt') ? u.replace('/resolve/main/tokens.txt', '/resolve/main/tokens.txt') : u) }))

// For the HF files, append the basename when the URL ends with the shared prefix.
for (const m of MODELS) {
  if (m.path.startsWith('models/streaming-zipformer-zh-14m/')) {
    const name = path.basename(m.path)
    m.urls = m.urls.map(u => u + '/' + name)
  }
}

function sha256(file) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024)
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      hash.update(buf.subarray(0, n))
    }
  } finally { fs.closeSync(fd) }
  return hash.digest('hex')
}

function verifyFile(target) {
  const file = path.join(ROOT, target.path)
  if (!fs.existsSync(file)) return { ok: false, reason: 'missing' }
  const actual = sha256(file)
  const size = fs.statSync(file).size
  if (actual !== target.sha256) return { ok: false, reason: `sha256 mismatch (got ${actual.slice(0, 12)}…)`, actual, size }
  if (typeof target.bytes === 'number' && size !== target.bytes) return { ok: false, reason: `size ${size} != ${target.bytes}` }
  return { ok: true, size }
}

async function downloadOne(target) {
  const destination = path.join(ROOT, target.path)
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  let lastError = null
  for (const url of target.urls) {
    const part = destination + '.part'
    try {
      console.log(`download ${target.path} <- ${url}`)
      // Bound each source so an unreachable or stalled origin does not block the
      // mirror fallback for minutes. SHA-256 is verified regardless of source.
      const response = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'dsh-continuous-dictation-model-downloader/0.2' }, signal: AbortSignal.timeout(60000) })
      if (!response.ok) throw new Error('HTTP ' + response.status)
      const bytes = Buffer.from(await response.arrayBuffer())
      if (typeof target.bytes === 'number' && bytes.length !== target.bytes) throw new Error(`size ${bytes.length} != ${target.bytes}`)
      const actual = crypto.createHash('sha256').update(bytes).digest('hex')
      if (actual !== target.sha256) throw new Error(`sha256 mismatch ${actual.slice(0, 12)}…`)
      fs.writeFileSync(part, bytes)
      fs.renameSync(part, destination)
      console.log(`OK ${target.path} (${bytes.length} bytes)`)
      return
    } catch (error) {
      lastError = error
      try { fs.rmSync(part, { force: true }) } catch (_) {}
      console.error(`FAIL ${url}: ${error.message || error}`)
    }
  }
  throw lastError || new Error('no download URL')
}

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node scripts/download-models.mjs [--check] [--help]')
    console.log('Downloads CAM++ and the streaming Zipformer files into ./models and verifies pinned SHA-256. --check never uses the network.')
    return 0
  }
  const checkOnly = args.includes('--check')
  if (args.some(x => !['--check', '--help', '-h'].includes(x))) { console.error('Unknown arguments. Use --help.'); return 2 }
  let fail = 0
  for (const target of MODELS) {
    let result = verifyFile(target)
    if (result.ok) { console.log(`OK ${target.path} (${result.size} bytes)`); continue }
    if (result.reason !== 'missing') console.log(`INVALID ${target.path}: ${result.reason}`)
    if (checkOnly) { console.log(`MISSING ${target.path}`); fail = 1; continue }
    if (result.reason !== 'missing') { console.error(`Refusing to overwrite invalid file; remove it first: ${path.join(ROOT, target.path)}`); fail = 1; continue }
    try { await downloadOne(target); if (!verifyFile(target).ok) throw new Error('post-download verification failed') }
    catch (error) { console.error(`FAILED ${target.path}: ${error.message || error}`); fail = 1 }
  }
  if (fail) console.error('Model verification/download did not complete. See docs/MODELS.md.')
  return fail ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
