# Global voice control (cross-session, always resident)

Since v0.3 the voice entry is no longer inside each conversation composer. It lives in the app shell: the **Global voice** button beside Settings at the bottom of the sidebar, plus a **top HUD overlay** while enabled. Switching sessions or opening the plugin market/plugin page/scheduled tasks page does not stop or reload global voice.

## Using it

1. The first click enrolls a voiceprint: read the three prompts shown in the HUD alone. Each clips after ≈0.9 s silence; inconsistent samples are rejected without overwriting a profile.
2. With a profile, click **Global voice**. First start loads local models (a few seconds); wait for “Global voice · listening”.
3. Ordinary complete sentences go to the currently active session after a candidate (0.7 s pause or a 45 s capture segment) passes voiceprint + final ASR. If there is no active session, a new session is created first.
4. Deterministic UI commands (short phrases; local regex routing, not an LLM; the same intents also accept English commands):
   - “新建会话” — create/open a blank session in the workspace of the current active session; if none is active, DSH Host's default workspace is used.
   - “新建会话，帮我核对今天的账” — create a session and send the text after the separator as its first prompt.
   - “切换到财务复核” — case-insensitive substring match against session `displayTitle`; opens the most recently updated match; an explicit switch miss reports an error and does not prompt. Softer “打开/回到…会话” phrasings fall back to an ordinary prompt when no title matches.
   - “切到上一个会话” / “切到下一个会话” — move by `updatedAt` among sidebar-visible ordinary sessions only; subagent, side and archived sessions are excluded.
   - “打开插件市场” / “打开插件管理” / “打开插件” — open the DSH Plugins page (includes the market entry); uses plugin navigation when available.
   - “打开自动化任务” / “打开定时任务” / “打开计划任务” — open the scheduled-tasks main panel.
   - “回到会话” — return the main panel to the conversation.
   - “停止语音命令” / “停止” — stop global voice.
5. The HUD shows status, level, interim text or the last action, a Stop button and (while listening) “重录声纹”. Startup/enrollment errors stay visible until dismissed. A new candidate clears the last result so live subtitles take priority. Switching sessions never stops it.

## Accuracy (v0.4)

- When DSH speech is set to `auto` and the selected provider advertises `zh`, the final request uses the Mandarin hint. Explicit language choices are respected; providers that only declare `auto` still receive `auto` from the Host.
- Final ASR text runs through a local Host-side glossary (`asr-glossary.js`, pinyin-pro) using tone-bearing homophone matching (for example the measured `钩机差异 → 勾稽差异`). It sends text to no new service and writes no correction log; the HUD shows the applied correction.
- Optional user glossary: `~/.dsh/continuous-dictation/glossary.json` with `{"terms":["term"],"replace":{"wrong":"right"},"protect":["literal to keep"]}`; replacement outputs and protected spans are final against the pinyin pass. Edits apply to the next candidate.
- Four synthetic Mandarin TTS segments with known reference (224 Han/alphanumeric code points, punctuation and number formatting normalized): 3 raw character errors → 1 after glossary (`得/的` remains), CER 1.34% → 0.45%. This is a small synthetic sample, not a general accuracy guarantee. DeepSeek cloud ASR had the same word errors on these clips, so the plugin does not silently switch to the paid cloud service.
- The default list excludes high-collision words such as 研发支出 (would corrupt 研发之初), 普通话 (普通化) and 审计意见 (审计一件); negative tests cover those normal sentences. Other unseen homophone collisions can still be mis-corrected.

## Safety and limits

- Voiceprint is a local convenience gate, not authentication (new-profile default 0.55; each profile pins its threshold). Similar voice, replay, or a mix can false-accept; in global mode that affects the whole DSH page.
- The router only runs after a candidate passes voiceprint + final ASR; prompts are sent via the DSH Session API (`prompt(..., 'queue')`, checking `ok`), and new sessions are created with `sessions.create` before prompting. DSH permissions and confirmations still apply to whatever the assistant does.
- The global controller does not invoke the legacy `emotion/remember` tone hint. The old RPC remains for backwards compatibility.
- The old `conversation.input.right` local button is no longer registered, avoiding duplicate controllers/microphones. DSH's built-in microphone stays separate.
- Command parsing is simple; other phrasing goes to the current session as a normal prompt. Title switching only looks at displayed titles, not message contents or duplicate-name disambiguation. The pre-existing preview/hand-off limitations remain in README.
