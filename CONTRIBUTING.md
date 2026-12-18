# Contributing

Thanks for helping improve continuous voice input for DSH.

1. Open an issue describing the user-visible problem, with a synthetic minimal example. Do not attach real voice recordings, voiceprints, session logs, private transcripts, API keys or personal paths.
2. Run `npm run check`, `npm test`, and `node scripts/check-public.mjs` before proposing a pull request. Tests must stay hermetic: use temporary directories and stubs; do not require a microphone, a paid API key or model weights.
3. New behavior needs a failing regression test first. Privacy, auto-send and voiceprint changes need an explicit risk note in the PR.
4. Do not commit model weights; `models/` is downloaded locally by users and ignored by git. Do not weaken the public-repository hygiene gate without discussing why.

By contributing, you agree that your code contribution is licensed under MIT. Third-party model weights retain their upstream terms (see `THIRD_PARTY_NOTICES.md`).
