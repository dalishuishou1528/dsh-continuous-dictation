# Changelog

## 0.8.0 (2026-12-19)

- **Automatic session-name routing for ordinary speech**: a clear prefix title followed by punctuation/space (`财务复核，把上个月流水再核一下。`) or a unique pinyin-fuzzy equivalent (`季度项目里成碑报，第四条…`) opens that visible session and sends only the text after the divider, without requiring a `switch` or `给…发` frame. It never guesses: duplicate exact titles return ambiguous; no exact plus multiple contains opens a confirmation choice (candidates); unique contains only is allowed.
- **Ask when not sure**: a visible session title mentioned only inside the sentence (for example `请把财务复核上个月的数据整理成表格`) holds the original prompt in memory for up to 60 seconds and shows `你是要发给「财务复核」吗？说确认或取消`. Only a whole-word confirmation (确认/是/好/发吧) or a bare candidate title (optionally with confirmation wording) selects the pending target; a fresh sentence that happens to mention the same title clears the old pending and is handled as new speech. 取消/不是/不发 cancels without sending anywhere. Several candidate titles ask which one. Every confirmation rechecks that the target is still visible and unarchived. Timers clear pending state and HUD, expiry reports rather than sending the word “确认” as a current prompt; controller turnOff (including HUD stop) clears pending. More recent titles may be listed first.
- **Punctuation-insensitive uniqueness**: prefix checks use the same NFKC/lowercase/alphanumeric key as the host matcher, so titles that differ only in punctuation (`财务复核：报告A` vs `财务复核-报告B`, or `财务复核（旧）` vs `财务复核·旧`) go to candidate confirmation or ambiguous rather than picking the newest. Only a `pinyin-edit` fuzzy match may auto-route the fuzzy branch.
- New tests: 7 router tests in v0.8 (prefix exact/fuzzy auto route; middle-mention confirmation; multi choose/cancel; new sentence replaces old pending; duplicate/multi-contains guard; visibility recheck + expiry; punctuation variants). `npm test` now 97 total. 0.6 dialect engine and 0.7 explicit send commands unchanged.

## 0.7.0 (2026-12-19)

- **Address an existing session without saying "switch to …"**: voice phrases such as `给财务复核发：把上个月流水再核一下`, `在财务复核里问：这个版本什么时候上线？`, `对我上次说的财务复核发，…` and `帮我跟产品发布准备那个会话说：…` resolve an existing visible session, open it, and queue the text after the separator into that session. Exact normalized title has priority; a unique exact wins over a newer longer title that contains it. Duplicate exact or multiple non-exact contains return `ambiguous` before any open/prompt. With an explicit session cue (会话/对话/聊天/里面/那里…) a miss reports an error; without such a cue a non-match falls back to the whole original sentence for the current assistant (so "给妈妈发消息，说我晚点回家" is not swallowed). The chosen target still goes through the tone-bearing pinyin fuzzy matcher when no literal match exists.
- **Safety grammar**: requires a leading preposition (给/对/跟/向/找/和/在/去), a spoken verb (说/问/发/告诉…; includes "发消息说"), and a punctuation separator. Pronoun/generic targets (`我自己`, `我们自己`, `我们俩`, `本人`, `各位`, `所有人`, `每个人`, `我团队`…) are rejected; ordinary "给我说说今天的事", "他告诉：…", "我们在群里说：…" and "找一下财务复核问：…" gets the correct target. The `到/一下` cleanup applies only when the original preposition was `找`; titles such as `到北京出差` / `一下科技` are not stripped. No changes to the dialect engine from 0.6.0. New tests total **90** (5 new).

## 0.6.0 (2026-12-19)

- **Optional local dialect ASR (off by default)**: add `dialect-asr.js`, a Host RPC (`dialect/status`, `dialect/transcribe`) and an opt-in final-transcription route to Fun-ASR-Nano-2512 via the FunASR llama.cpp GGUF runtime (`llama-funasr-cli.exe`, encoder f16 + Qwen3-0.6B q5_K_M). The official model supports Chinese/English/Japanese and lists seven dialects including Jin, but this repo's test is synthetic Mandarin/dialect clips only; **real 后套话 is not verified**.
- Enable with `~/.dsh/continuous-dictation/dialect.json` `{"enabled":true}`; optional files live under `~/.dsh/continuous-dictation/dialect/` in an ASCII-only path because the Windows C++ runtime cannot open the Chinese workspace path. No model weights are bundled or committed.
- Local final stage only runs after the voiceprint gate; streaming preview remains the 14M Zipformer. If disabled, missing, erroring or timing out, the wrapper falls back to the DSH speech provider. CLI is invoked without the built-in FSMN VAD (the client already segments audio), which preserves short isolated words; tests cover local-only path, timeouts, cancellation, temp WAV cleanup and fallback.
- Cancellation is passed from `DictationController` through `voiceRpc`/connection RPC to the Host `AbortSignal`; an aborted local request never starts a fallback (which could be cloud). The queue is bounded (default max 2 pending) and returns `dialect/busy`; abort/timeout keeps the active child and WAV until `close` (with a bounded force-kill grace) so the next spawn cannot overlap. A kill `error` event during draining is recorded but does not bypass the close/grace wait; `dispose()` uses the same stop path. HUD switches back to the DSH provider and shows a fallback notice if local fails, and restores the local label on a later success. `package.json.files` includes `dialect-asr.js`.
- Measured on this i5-11400H CPU (includes process start/model load): 1.3 s phrase ~1.6 s; 11 s Mandarin 1 ~4.0 s. A 1.5× sped-up Mandarin clip was still transcribed; this is not real fast-speech/Jin acceptance. **85** unit tests (11 new in `tests/dialect.test.mjs`).

## 0.5.0 (2026-12-19)

- **Language regression fix**: stop forcing `zh` when DSH speech selection is `auto`. The final transcription request now forwards `selection.language` unchanged, letting the provider's own multilingual detection work (SenseVoice advertises auto/zh/en/yue/ja/ko); an explicit DSH language choice remains authoritative. The Chinese streaming preview is unchanged.
- **Natural spoken switch commands**: strip spoken lead-ins (嗯/呃/现在/请/帮我…), accept object-first phrases only with an explicit session object such as `会话/对话/聊天[…窗口]` or `绘画窗口`: `现在把会话窗口切换到…` / `把绘画窗口切换到…`. Generic window/page/painting edits (`把窗口切到全屏`, `把页面切换到深色模式`, `把绘画换到水彩风格`) and bare switches in a later sentence (`…。切换到静音模式。`) remain ordinary prompts. A last-sentence switch is accepted only when that sentence explicitly names a session object.
- **Fuzzy session titles** via local pinyin-pro RPC: exact/substring first, then tone-bearing pinyin token edit-distance matching with a confidence margin (example: the synthetic `季度项目里成碑报` → `季度项目里程碑报告`). Boundary-safe token comparison and length normalization prevent short-title hijacking. Fuzzy is never used for weak “open/summarize … 会话” cues; those fall back to a prompt. Ambiguous or low-confidence matches refuse instead of switching; hidden/archived/blank rows stay excluded. Matcher input is capped on NFKC-normalized lengths (query/title 256 code points, 12,000 total title chars, 2,000,000 DP cells); the loop yields after every title and honors AbortSignal promptly.
- Tests now 74 (3 new: language auto preservation explicit language, natural command + fuzzy route, and title matcher/negative cases).

## 0.4.0 (2026-12-19)

- Mandarin accuracy pass 1: final ASR requests now hint `zh` when DSH speech is on `auto` and the chosen provider advertises Mandarin; providers that only accept `auto` still receive `auto`. The user's explicit language setting is respected.
- Added a local, deterministic Host-side glossary pass before routing/sending: equal-tone pinyin matches (for example `钩机 → 勾稽`) are corrected against a curated **finance/audit** term list (DSH command words intentionally excluded from the default list). No audio or text leaves the machine for this pass.
- Added optional user glossary at `~/.dsh/continuous-dictation/glossary.json` (`{"terms":[...],"replace":{"误写":"正写"},"protect":["原样保留"]}`), read without restart; malformed files fall back to the defaults. Explicit `replace` targets and `protect` spans are final and not re-corrected by the pinyin pass.
- Global HUD reports applied corrections (`已按术语表校正：…`). Tests now 71: 7 glossary/route tests and a voiceRpc unwrapping test in global tests; the global controller test verifies hint/refinement/corrections.
- Fixed before release (independent review): glossary results are unwrapped values from `voiceRpc`, not the Host wire envelope; added direct `voiceRpc` and index RPC integration tests. Removed high-collision default terms (`研发支出`, `普通话`, `审计意见`) with negative tests (`研发之初`, `普通化`, `审计一件`).
- Fixed before release (second independent-review pass): explicit replacement outputs and `protect` spans are final; add tests that replacement targets are not re-corrected, wrong spellings can be preserved, and default collisions are reversible. Documented that the glossary file/matches are not logged but corrected text persists as the normal prompt.
- Known limits: glossary only fixes known vocabulary and can still over-correct an intentional homophone; it does not make SenseVoice/DeepSeek perfect and numbers/punctuation/ITN are not rewritten.

## 0.3.0 (2026-12-18)

- **Global root-level voice control (Skydive-style)**: one `DictationController` persists across session switches; the old per-session composer button is no longer registered.
- Added an always-available **Global voice** button in `sidebar.footer.action` and a root `shell.overlay` HUD (state, level, interim text, errors, Stop). Both are root-scoped and survive conversation/panel changes.
- Voice router commands: new session, new session with prompt, switch to named/previous/next session, open plugins/plugin market page, open scheduled-tasks page, return to conversation, stop. Other text is sent to the current session (or a new session when none is active) via `Session.prompt` + `Sessions.create`.
- Switch targets only sidebar-visible ordinary sessions (subagent/side/archived records excluded). Broad “回到…继续分析”/“去查…” phrases remain ordinary prompts. Root HUD startup/enrollment errors remain visible, live transcripts take priority over the previous result, and listening exposes Re-enroll.
- Non-current blank placeholders are also excluded from switching. Soft “打开/回到…会话” phrases with no matching title fall back to an ordinary prompt; only explicit 切换到/切到/换到/switch-to misses are reported without sending. A voiceprint that disappears mid-session is now shown as a root-level error after stopping.
- Added English intents matching the English HUD help.
- Root HUD overlay entries have no per-session owner; `streamId` isolation and voiceprint gating remain unchanged.
- Added 7 hermetic router/interpreter tests (total 63).

## 0.2.0

First public, sanitized release.

### Reliability

- Candidates are judged by the audio snapshot they carry; later incoming audio can no longer promote an earlier short, incomplete candidate into an auto-send.
- Automatic send ends the utterance before handing text to the composer, so a busy draft does not retain the completed audio buffer and new speech belongs to the next utterance.
- After a successful send the streaming recogniser remains available for the next utterance without restarting the microphone.
- Streaming states are isolated by `streamId` with a bounded LRU, so two DSH windows no longer share partial transcripts or reset each other.
- Audio budgets derive from the DSH speech catalog (duration and byte limits): the capture segment is capped at 45 s, the whole utterance may use the provider budget up to its advertised ceiling, and over-budget audio is discarded before verification/ASR with a visible message.
- CAM++ model file is checked against its fixed SHA-256 before first load; corrupted/tampered files fail closed.
- Profiles validate model id/digest, shape and finiteness of all stored vectors.

### Security / privacy changes to defaults

- New enrollments use a conservative threshold **0.55**; the threshold is pinned per profile and a new code default does not silently loosen an existing enrollment. Locally calibrated thresholds remain a user's responsibility and are not published.
- Public release removes internal verification reports, real-user examples, local paths, calibration statistics and runtime logs.
- Docs accurately describe the early-preview latch limitation, cloud ASR data flow and DSH-persisted tone context.
- Model weights are no longer distributed by this repository; `scripts/download-models.mjs` downloads from upstream and verifies SHA-256.

### Tests / packaging

- 56 hermetic tests (VAD, snapshot/budget, streaming window isolation, voiceprint, tone, RPC shapes); tests use temporary directories/stub models and need no microphone, key or model download.
- Added MIT LICENSE, THIRD_PARTY_NOTICES, SECURITY, PRIVACY, model guide, public-tree scanner and an optional GitHub Actions CI template.
