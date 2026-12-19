# Privacy

This plugin runs on a local DeepSeek Harness (DSH) Host and its browser session. It adds no analytics or telemetry.

## Data stored on this machine

| Location (under the user's DSH home, usually `~/.dsh/continuous-dictation/`) | Content | Retention |
|---|---|---|
| `voiceprint.json` | Enrollment metadata and **four 192-number vectors**: one normalized embedding per enrollment sample (3) and their normalized mean. Also threshold, consistency threshold, quality score, timestamps, model id/SHA. Plaintext JSON; `0600` is best-effort on Windows, **not encryption**. No raw audio. | Until overwritten by re-enrollment or manually deleted. |
| `verify-log.jsonl` (+ `.old`) | Numeric diagnostics only: UTC timestamp, fixed source enum (`preview`, `candidate` or `other`), match boolean, score/meanScore/bestScore, threshold, durationMs. No audio or transcript. | Current file rotates to `.old` after ~256 KB; about two files. Deleting the voiceprint via reset does **not** delete these logs. |
| `glossary.json` (optional, user-created) | User-supplied vocabulary terms, explicit replacement pairs and protect spans. It contains no audio. | Until the user edits or deletes it. |
| `dialect.json` (optional, user-created) + `dialect/` files | Opt-in local dialect engine setting and separately downloaded third-party runtime/model files. The setting contains no audio. | Until the user edits or deletes them. |

The plugin itself does not persist microphone recordings, PCM buffers or transcripts. PCM lives in browser memory while listening; completed candidate audio lives in browser memory until the utterance ends. DSH session storage is separate and is described below.

## What leaves this machine

- Enrollment embeddings, verification scores and audio used for voiceprint checking never leave the local Host.
- After a candidate passes voiceprint, the plugin calls DSH's configured speech provider with the whole utterance WAV. If the selected provider is DeepSeek cloud ASR, that audio leaves the machine under DSH/DeepSeek's terms and may be billed. With local SenseVoice it stays local.
- The optional streaming Zipformer and the optional tone model run locally. No audio is sent to them over the network at inference time.
- The optional pinyin glossary pass runs inside the local Host process. It receives final ASR text only in memory and sends nothing over the network; it does not write a correction log.
- When the optional local dialect engine is enabled and available, audio that passed the voiceprint gate is written to one temporary local WAV, transcribed by the local `llama-funasr-cli.exe`, and the temporary directory is removed afterwards. This path does not send that audio to the DSH provider. If the engine is disabled, missing, fails or times out, the plugin falls back to the DSH provider, which may be cloud; in that case the HUD switches its provider label back to the DSH provider and shows a fallback notice. The local label means the sentence was handled locally.
- `scripts/download-models.mjs` makes outbound HTTP requests only to download public model files; it sends no user audio.

## Voice prompts and the legacy tone hint

The v0.3 global voice controller sends recognized text through DSH's normal Session API: it becomes a prompt in the current session, or in a newly created session. That text is therefore persisted in the relevant DSH session history under DSH's normal rules; creating a session or sending a prompt leaves those domain records.

The global controller does **not** call the legacy experimental `emotion/remember` tone hint. The Host RPC is still present for backwards compatibility: if another local caller invokes it, the first 160 characters of the supplied text can be materialized by DSH as a persistent runtime-context snapshot in the session history, even after the five-minute memory TTL. To remove such a record, delete the corresponding DSH session/history with DSH's own tools.

When glossaries replace a homophone, the corrected text — not the original ASR spelling — is what the global router sends and DSH persists as the prompt. The HUD's correction note is browser UI state only and is cleared on the next utterance/stop.

## Cloud speech settings

The selected provider and its own data handling come from DSH speech-to-text settings. This plugin does not download or choose a cloud provider automatically. If the peer service is not ready it reports an error. Check DSH's privacy note for cloud ASR before enabling it.

## Delete local data

1. Stop voice commands and quit DSH.
2. Delete `~/.dsh/continuous-dictation/voiceprint.json`, `verify-log.jsonl` and `verify-log.jsonl.old` (or the whole `continuous-dictation` directory).
3. If desired, delete the affected DSH session(s) that may contain runtime-context tone snapshots.
4. Re-enroll only if you want to use the plugin again. Re-enrollment overwrites the profile atomically after all three samples succeed.

An advanced local client can call `voiceprint/reset`, which removes `voiceprint.json` only; there is no dedicated delete button in the UI in this release.

## Permissions and trust boundary

- Microphone permission is requested by the browser/DSH session; the plugin only captures while the user starts voice commands (or enrollment).
- The Host RPC channel is authenticated by DSH Connection. Do not expose it to another website, LAN or the public internet.
- Voiceprint matching is a convenience safety gate, not a biometric authentication product. See `SECURITY.md`.
