# Security and safety

## Report a vulnerability

Please use GitHub's private **Report a vulnerability / Security advisory** on this repository. Do not include real recordings, voice vectors, session logs, API keys or personal transcripts in a public issue.

Supported line: the latest `main` branch, tested with DeepSeek Harness 0.3.0-rc.4.

## What this plugin guarantees — and does not

- **This is not authentication.** Speaker embeddings can be fooled by a similar voice, a recording or a mix that contains the enrolled voice. A false accept can trigger an **irreversible automatic send**. Do not use it as the only check for sign-in, payments, transfers, deletions or high-impact actions.
- The plugin compares against the mean of three enrollment samples and each of the three samples; higher best-of-N similarity increases acceptance opportunities. The default threshold is a conservative starting point, not a calibrated guarantee. Each profile pins its threshold.
- Cloud ASR receives the matched utterance if the user selected a cloud speech provider. The voiceprint model itself runs locally on CPU and its vectors are never uploaded.
- Early streaming preview is gated by a rolling local voiceprint check, but after an early match a different overlapping speaker's provisional subtitle can appear before the next candidate. Final sending is gated by the candidate whole-utterance verification; that check can also be wrong.
- Transcribed text is untrusted input. A spoken prompt or media audio that passes the gate could trigger tool calls. Use DSH approvals/sandboxing; do not weaken them for voice commands.
- Host RPC endpoints are protected by DSH's authenticated local Connection. They should not be exposed to an untrusted webpage, LAN or public internet. Tone records supplied through `emotion/remember` accept caller-provided session IDs; a compromised local client is outside this plugin's threat model.
- No network telemetry is added by this plugin. Model downloads are an explicit separate script.

## Secrets and local state

Never commit `.env`, credentials, `voiceprint.json`, `verify-log.jsonl`, recordings or real session data. The public repository check (`scripts/check-public.mjs`) blocks forbidden file types and known local-path patterns, but it is not a substitute for a careful review.

## Supported runtime

`engines.dsh` currently targets `^0.3.0-rc.4`. Other DSH versions may change internal APIs. Model weights are downloaded from upstream with SHA-256 validation; do not disable that check.
