#!/usr/bin/env node
/** Public-repository hygiene gate. Run offline from any cwd: node scripts/check-public.mjs */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SKIP_DIRS = new Set(['.git', 'node_modules', 'coverage', '__pycache__'])
const FORBIDDEN_FILES = [
  /\.onnx$/i, /\.wav$/i, /\.mp3$/i, /\.m4a$/i, /\.zip$/i, /\.env(?:\.|$)/i,
  /^(?:voiceprint|verify-log).*\.jsonl?$/i, /\.part$/i, /\.log$/i,
]
const FORBIDDEN_DIRS = new Set(['verification', 'models', 'coverage', '__pycache__'])
const PATTERNS = [
  ['Windows user path', /[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s`'"<>]+/i],
  ['old workspace path', /[A-Za-z]:[\\/]+DP(?:工作区域|\\|\\工作区域)/i],
  ['administrator username', /\bAdministrator\b/i],
  ['DSH session UUID filename', /session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i],
  ['GitHub token literal', /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}\b/],
  ['OpenAI-like key literal', /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['API key assignment', /(?:api[_-]?key|password|secret|token)\s*[:=]\s*['"][A-Za-z0-9_\-]{16,}['"]/i],
]
const REQUIRED = ['LICENSE', 'README.md', 'SECURITY.md', 'PRIVACY.md', 'THIRD_PARTY_NOTICES.md', 'ci/github-actions-ci.yml']

let errors = 0
const bad = (message) => { errors += 1; console.error('FAIL ' + message) }

for (const rel of REQUIRED) if (!fs.existsSync(path.join(ROOT, rel))) bad(`missing required file ${rel}`)

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    const rel = path.relative(ROOT, full).replaceAll('\\', '/')
    if (entry.isDirectory()) {
      if (FORBIDDEN_DIRS.has(entry.name)) bad(`forbidden directory present: ${rel}/`)
      else walk(full)
      continue
    }
    if (FORBIDDEN_FILES.some(re => re.test(entry.name))) { bad(`forbidden file type present: ${rel}`); continue }
    if (entry.isSymbolicLink()) { bad(`symlink not allowed: ${rel}`); continue }
    if (entry.name === 'check-public.mjs') continue // contains the detector patterns themselves
    if (/\.(?:js|mjs|cjs|json|md|ya?ml|txt|svg)$/i.test(entry.name)) {
      const text = fs.readFileSync(full, 'utf8')
      for (const [name, re] of PATTERNS) if (re.test(text)) bad(`${name} in ${rel}`)
      if (/\.json$/i.test(entry.name)) { try { JSON.parse(text) } catch (e) { bad(`invalid JSON ${rel}: ${e.message}`) } }
    }
  }
}
walk(ROOT)
console.log(`Public hygiene check: ${errors === 0 ? 'PASS' : 'FAIL'} (${errors} issue${errors === 1 ? '' : 's'})`)
process.exitCode = errors === 0 ? 0 : 1
