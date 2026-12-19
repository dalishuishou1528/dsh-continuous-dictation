# Third-party notices

This repository's own source code is licensed under MIT (see `LICENSE`). **Model weights and pretrained runtimes are not part of this repository and are not licensed by this repository's MIT license.** They are downloaded separately from their upstream publishers by `scripts/download-models.mjs` and remain subject to their own terms.

## CAM++ speaker-embedding model

- File: `models/campplus_zh_cn_16k.onnx`
- Upstream name: `3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx`
- SHA-256: `e6af4d4c444f3dab01d991bb9b7d5af98eb979e329f6c8880a19d5553561ed25`
- Upstream project: <https://github.com/modelscope/3D-Speaker> and <https://www.modelscope.cn/models/iic/speech_campplus_sv_zh-cn_16k-common>
- Distribution: <https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models>
- License indicated upstream: Apache License 2.0. A copy is at `licenses/Apache-2.0.txt`.
- We do not modify the downloaded model.

## Streaming Zipformer Chinese 14M model

- Files and fixed SHA-256 values:

  | File | SHA-256 |
  |---|---|
  | `encoder-epoch-99-avg-1.int8.onnx` | `1c556ea57cec304e55ec4b72e52c1cc098bb01476ed7d90f3de939fe126487b1` |
  | `decoder-epoch-99-avg-1.onnx` | `5ee0f03a2768ff1d5c83ef3a493243c7935d316cd41280037b14783a3467cc78` |
  | `joiner-epoch-99-avg-1.int8.onnx` | `a7cf9d82757bdcf786059454495a9ca95e4bd7347f72473fc08d794475c36169` |
  | `tokens.txt` | `8b294db9045d6e5f94647f4c1eec1af4da143a75053c399611444b378ff966ac` |

- Upstream model card: <https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23>
- Original open-source family: <https://github.com/k2-fsa/sherpa-onnx> (streaming Zipformer Chinese 14M).
- The upstream model card is labelled Apache-2.0. The model is described upstream as trained with WenetSpeech. **WenetSpeech's dataset terms are non-commercial (CC BY 4.0) and underlying audio rights may remain with original owners; the interaction between the model-card license and training-data terms has not been clarified here.** This repository therefore does not redistribute the weights. If you intend commercial use, confirm the applicable licenses with upstream/a lawyer first.
- We do not modify the downloaded model.
- The upstream `test_wavs_0.wav` is not used or downloaded by this repository.

## Runtime dependencies provided by DSH

The plugin uses the `sherpa-onnx-node` native runtime installed with DeepSeek Harness, and optionally SenseVoiceSmall already installed by DSH for the experimental tone hint. Those packages and weights are not redistributed here. They are covered by their own licenses.

## Pinyin glossary dependency

- Package: `pinyin-pro` 3.29.5 (MIT), author zh-lx.
- Source: <https://github.com/zh-lx/pinyin-pro> and <https://www.npmjs.com/package/pinyin-pro>.
- Used only in the local Host-side pinyin homophone correction pass. The package is installed from npm as a normal dependency and is not modified. Its license text is at `licenses/pinyin-pro-LICENSE.txt`.

## Optional local dialect ASR (not bundled)

The optional `dialect-asr.js` path is disabled by default and these files are not
included in this repository. The user downloads them separately from their
upstream publishers; they remain under their own licenses.

- **Fun-ASR-Nano-2512 GGUF** (Apache-2.0 on its model card):
  - <https://huggingface.co/FunAudioLLM/Fun-ASR-Nano-GGUF>
  - Used files: `funasr-encoder-f16.gguf`
    (SHA-256 `f92f91d01a24fbed6c863495b2ee8c6a6788144a02858b75743f0946668de8a2`)
    and `qwen3-0.6b-q5km.gguf`
    (SHA-256 `dc2e6e195c534cba0ea208c030d3ab55be4d3385ae4b726966cff8639a69aa2a2`).
  - Upstream project: <https://github.com/FunAudioLLM/Fun-ASR>
- **FunASR llama.cpp runtime v0.1.9** (MIT repository, includes pinned
  llama.cpp components): <https://github.com/modelscope/FunASR/releases/tag/runtime-llamacpp-v0.1.9>
  - Windows x64 AVX2 asset `funasr-llamacpp-windows-x64-avx2.zip`; local
    `llama-funasr-cli.exe` SHA-256
    `b96a6f7a9a69d216207fec72ad912da050c43b24ec03ee3abe140714847be5ea`.
- No third-party weights are redistributed by this repository; check the
  upstream licenses and data terms for your use. The runtime/model files were
  not modified. The optional `fsmn-vad.gguf` is not used by the plugin.
