# Changelog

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
