# Changelog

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
