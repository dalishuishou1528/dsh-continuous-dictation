# Voice commands (voiceprint gate · auto-send)

The composer row shows **Enroll my voice** when no profile exists, then **Voice command**. DSH's original microphone button is unchanged.

## Use

1. Click **Enroll my voice** and read three prompts aloud alone. Each clips after ≈0.9 s pause; inconsistent samples are rejected without replacing an existing profile.
2. Click **Voice command**. A local 14M streaming Zipformer shows partial text while you speak. A 0.7 s silence is only a candidate, not a direct send decision.
3. The candidate is checked locally against your voiceprint. Only a match is transcribed by the current DSH speech provider. Streaming preview is hidden until voiceprint passes.
4. Send when the sentence looks complete, or when a candidate reaches the fallback of **80 JavaScript characters or 28 s of accumulated audio**. An unfinished candidate is held and the whole accumulated utterance is re-transcribed at the next candidate.
5. Click **Stop voice commands** (or switch sessions) to stop. Listening pauses for spoken playback and resumes after a short guard delay. Losing window focus does not stop it.

## Limits and safety

- **Auto-send is irreversible.** Misrecognition, noise, a false accept, or replay enters the current conversation directly. Never use this as confirmation for login, payment, large or irreversible actions.
- **The voiceprint is a convenience gate.** The default threshold is 0.55 for new profiles; thresholds depend on microphone/room and are not a universal security value. Similar voices or replays may pass. Each profile pins its threshold, so changing code defaults does not silently loosen an existing profile.
- **Early preview and overlapping speech.** After an early preview match, a different person overlapping the microphone may briefly appear as provisional "Hearing" text until the next candidate. Final sending still requires the full-candidate voiceprint check, but speaker verification itself can false-accept. Disable this plugin on shared microphones.
- **Voiceprint model**: CAM++ runs locally on CPU after a fixed SHA-256 check. Vectors never leave the machine.
- **Final ASR**: uses the existing DSH voice-input provider. Local SenseVoice stays local; choosing DeepSeek cloud ASR sends that matched audio to the selected service under its terms. Missing/unready models fail clearly; no silent switch.
- **Length**: 0.7 s silence or a 45 s capture segment produces a candidate; one normal utterance can exceed 28 s. The DSH speech gateway defaults to 120 s / 4 MiB per request. The plugin derives an utterance budget from the advertised catalog limits and discards over-budget audio before verification with a visible message instead of accumulating a guaranteed rejection. The original mic button is separate.
- **Tone hint**: optional, a model guess, may be wrong. Host memory expires after five minutes, but DSH persists it as a runtime-context entry in session history; old snapshots are not removed by TTL. The entry may contain the first 160 characters of the utterance.
- **Insertion and submit**: the plugin inserts text and calls `submit()`. DSH `submit()` is asynchronous; final acceptance/failure is reported by DSH's own input state and notices. If the draft is temporarily unavailable, text waits in a pending queue.
- Model weights are not in this repository. Run `node scripts/download-models.mjs` to download and verify them. See the root README and PRIVACY.md.
