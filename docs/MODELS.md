# Models and runtime

The GitHub repository contains code and tests, not neural-network weights. Run:

```powershell
node scripts/download-models.mjs
node scripts/download-models.mjs --check
```

The first command downloads fixed files into `models/` and checks every SHA-256 before the file is moved into place. A bad hash is rejected. The script uses the official upstream URLs first and an HF mirror as fallback. It has no package-manager dependencies.

## Files

### Voiceprint: CAM++

- `models/campplus_zh_cn_16k.onnx` — 28,281,139 bytes
- Source: <https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx>
- SHA-256 `e6af4d4c444f3dab01d991bb9b7d5af98eb979e329f6c8880a19d5553561ed25`
- 16 kHz Chinese speaker embedding, 192 dimensions. See `THIRD_PARTY_NOTICES.md`.

### Streaming preview: Zipformer Chinese 14M

- Directory `models/streaming-zipformer-zh-14m/`
- Source model card: <https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23>
- Mirror: <https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23>
- INT8 encoder, FP32 decoder, INT8 joiner, and `tokens.txt` are checked by SHA-256 (see `THIRD_PARTY_NOTICES.md`).
- About 31 MB of weights. It is a low-memory streaming model without punctuation.

### Final speech recognition and tone

The final transcript uses whatever DSH speech-to-text provider is selected in DSH settings. Local SenseVoice / cloud DeepSeek ASR are provided by DSH, not bundled here. The optional tone hint uses the SenseVoiceSmall `emotion` field already installed by DSH; if unavailable the hint is skipped and sending continues.

## Model integrity

- `voiceprint.js` checks the CAM++ file's SHA-256 before first loading in production and rejects mismatches (`voiceprint/model-integrity`).
- A profile is pinned to the model id and model digest recorded at enrollment; changing the model or the pinned code default does not silently loosen an existing profile.
- `scripts/download-models.mjs --check` verifies all expected files without network access.

## Licensing caution

The streaming model card is labelled Apache-2.0 but is trained on WenetSpeech, whose published dataset terms are non-commercial. This repository does not redistribute the weights. Confirm upstream terms before commercial use. See `THIRD_PARTY_NOTICES.md`.

## Optional real-model smoke

After `node scripts/download-models.mjs --check` succeeds, run the plugin in DSH with the local SenseVoice provider once. Unit/CI tests use small stubs and do not require models or a microphone.
