# Session-summary host support

Survey completed 2026-12-12 KST for #839. This is native capability research, not an implementation or an adoption decision. Each host is pinned to the version installed on the survey machine and read at the matching source tag. No hook was registered and no native client was run for this survey. Local stores were read for structure and fill counts only, never for content. The shipped amem hooks still follow [the current capture/context boundary](contracts.md#p3-hook-and-native-intake-boundaries-13). Claude Code is the reference host (native `SessionStart` brief, `Title`/`Recap`/`Compact` capture) and is not re-surveyed here.

**Two different questions.** The consumer side asks whether a command run at session start can put text into the model's context. The producer side asks whether the host already writes a free plaintext session title or summary that `amem ingest <cli>` could read without a model or network call of its own. A summary the host generated with its own model is still free to read; amem makes no call.

## Consumer side: session start

Each factual cell links to official docs or commit-pinned source. `unknown` means neither source nor docs settle it.

| Host and checked version | Session-start event | Input fields | Output reaches model context? | Size limit | Failure behaviour |
| --- | --- | --- | --- | --- | --- |
| Codex **0.177.3**, `58a34cde`. [Tag][X-pin] | `SessionStart` command hook. [Event][X-input] | `session_id`, `transcript_path`, `cwd`, `model`, `permission_mode`, `source` = `startup`/`resume`/`clear`/`compact`/`fork`. [Input][X-input] [Source][X-source] | **Source-traced yes:** `hookSpecificOutput.additionalContext`, or plain non-JSON stdout on exit 0, becomes model context. [Parser][X-parse] [Runtime][X-runtime] | Default **2,500 tokens** per hook (`additional_context_limit`); larger text is spilled to a temp file and replaced by a head/tail preview with its path. [Limit][X-limit] [Config][X-limit-config] | Non-zero exit or invalid JSON-looking stdout: failed run, no context, session continues. `continue: false` stops. Default timeout 600 s. [Exit][X-exit] |
| Gemini CLI **0.67.0**, `dc6602ce`. [Tag][G-pin] | `BeforeAgent` command hook, on every prompt. `SessionStart` exists but is unsafe for headless brief injection because its context is stored with the prompt and Gemini drops that message on resume. [BeforeAgent][G-input] [Headless][G-headless] | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `timestamp`, `prompt`. [BeforeAgent][G-input] | **Source-traced; separate native smoke below:** `BeforeAgent` `hookSpecificOutput.additionalContext` is appended as a separate final part after the prompt. `SessionStart` instead prepends the context in headless mode; resume removes the entire wrapper-prefixed user message. `<` and `>` are escaped. [BeforeAgent][G-input] [Headless][G-headless] [Escape][G-escape] | Host limit unknown. amem probes at most 256 KiB of transcript per prompt; oversized files are silent. | amem returns no output on invalid, unreadable, used or oversized transcripts; Gemini hook timeout is in milliseconds. The fresh-session gate is transcript based and skips brief generation after the first prompt. [Timeout][G-timeout] |
| Qwen Code **0.27.1**, `c2eccf74`. [Tag][Q-pin] | `SessionStart`. [Source enum][Q-source] | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `timestamp`, `permission_mode`, `model`, optional `agent_type`, `source` = `startup`/`resume`/`clear`/`compact`/`branch`. [Common][Q-input] [Event][Q-event] | **Source-traced yes:** trimmed `getAdditionalContext()` is applied to the chat; after compaction the hook fires again with `compact` and its context is re-applied. [Hook][Q-hook] [Apply][Q-apply] | unknown | Hook errors are logged and yield no context. Command timeout default 60 s. [Hook][Q-hook] [Timeout][Q-timeout] |
| Kimi Code **2.9.0**, `914549ff`. [Tag][K-pin] | `SessionStart`, matcher `startup` or `resume`. [Docs][K-event] | `session_id`, `cwd`, `source`, `sessionTitle`, `model`, `profile`. [Trigger][K-trigger] | **Documented and source-traced yes:** `additionalContext` is injected as a hidden user-role reminder, never shown in the UI; multiple hooks concatenate. [Docs][K-context] [Entry][K-entry] | unknown | Timeout default 30 s (1-600 s). Non-zero exit handling at this event unknown. [Config][K-timeout] |
| Antigravity CLI **1.5.27** installed; official docs snapshot 2026-12-12 (no version binding). [Docs][A-doc] | `SessionStart`, once per new conversation before the first model invocation. [Event][A-doc] | `conversationId`, `workspacePaths`, `transcriptPath`, `artifactDirectoryPath`, `modelName`, `lastUserInput`, `hookEventName`, `cwd`; no startup/resume source. [Common fields][A-doc] | **Documented yes, different shape:** stdout `injectSteps[]` with `systemMessage` or `userMessage` steps that stay in history. Not the Claude `additionalContext` shape. [Event][A-doc] | unknown | Handler `timeout` documented in seconds (earlier snapshot: default 30 s); failure behaviour at this event unknown. Native binding to 1.5.27 unknown. [Docs][A-doc] |
| Pi **1.9.1**, `85d8aa11`. [Tag][P-pin] | `session_start` extension event (`reason` = `startup`/`reload`/`new`/`resume`/`fork`); no command hooks. [Event][P-start] | In-process `event` and `ctx` (`ctx.cwd`, session manager). [Event][P-start] | **No at `session_start`** (notification only). `before_agent_start` can return a persistent `message` sent to the model. [Event][P-before] | unknown | Handlers are awaited; no documented callback deadline (see [failure-hook survey](failure-hook-host-support.md)). |
| OpenCode **1.19.5**, `810c0eba`. [Tag][O-pin] | No session-start command hook; plugin `event` callback sees bus events. [Plugin API][O-event] | Plugin event object. [Plugin API][O-event] | **Experimental only:** `experimental.chat.system.transform` can push system strings per request; no stable hook. [Plugin API][O-system] | unknown | unknown |
| jcode **1.6.1**, `7c3fedd4`. [Tag][J-pin] | `session_start` (`SOURCE` = `create`/`resume`/`attach`). [Config][J-config] [Fire][J-fire] | Env `JCODE_HOOK_SESSION_ID`, `JCODE_HOOK_CWD`, `SOURCE`, `MODEL`. [Fire][J-fire] | **No:** dispatched as an observer with stdout discarded. Only `post_tool_feedback` reaches the model, after a tool result. [Observer][J-observer] | n/a | Observer; fail-open. [Observer][J-observer] |

## Implementation follow-up (2026-12-13)

A separate native smoke used Gemini CLI 0.67.0 with temporary `HOME`, `AMEM_HOME` and `AGENTHUB_HOME`, a dummy `GEMINI_API_KEY`, and a localhost-only model stub. The setup-written `BeforeAgent` command ran on startup and two `--resume latest` calls. Each model request contained the brief header once; the three synthetic prompt canaries appeared in the corresponding request history. A foreign static `SessionStart` context hook also fired, and its context and the brief appeared in that request; prompt survival in that case was not assessed. The network guard recorded no denied external hosts.

The exact installed hook command took 53.36 ms with a synthetic fresh transcript and 21.87 ms with the actual used transcript after the prompts; output sizes were 408 and 0 bytes. This is a command-level timing. Interactive mode and `/clear` were not run. The `/clear` behavior remains source-traced only.

## Producer side: session title and summary

"Observed" counts come from the survey machine's own stores, read for structure only.

| Host | Plaintext title | Plaintext summary or compaction | Where | Notes |
| --- | --- | --- | --- | --- |
| Codex 0.177.3 | `thread_name` in `~/.codex/session_index.jsonl`. [Index][X-index] | **No usable text:** `compacted` rollout items carry `message` plus `replacement_history`; locally 143/143 had an empty `message` and the summary only inside an `encrypted_content` compaction item. [Item][X-compacted] | `~/.codex/session_index.jsonl`, `~/.codex/sessions/**/rollout-*.jsonl` | Observed `thread_name` values are first-prompt prefixes, not summaries. |
| Gemini CLI 0.67.0 | none separate | **Yes:** a one-line session summary the CLI generates with its own model, saved as a `$set {summary}` metadata record. [Generate][G-summary] [Prompt][G-summary-prompt] [Save][G-save] | `~/.gemini/tmp/<slug>/chats/session-*.jsonl` | Written for the **previous** session at the next interactive start, so a SessionEnd ingest sees it one session late. Compression snapshots are not recorded in the chat file (no recording call found). |
| Qwen Code 0.27.1 | **Not used:** the title sidecar holds `displayName` and `source`; every local sidecar (68) has `source` `prompt`, which upstream derives from the first user prompt. Only `manual`/`auto` would count. [Sidecar][Q-title] [Source][Q-title-source] | **Yes:** `system` record subtype `chat_compression` with `compressedHistory` summary turns and `summaryPrefixLength`. [Payload][Q-compress] | `<chats>/<sessionId>.title.json`; session JSONL | `amem ingest qwen` accepts record versions 0.26.1, 0.27.0 and 0.27.1, each fixture-verified (#839, [ingest.ts](../src/ingest.ts)). |
| Kimi Code 2.9.0 | **Yes:** `title`, `titleKind` = `custom`/`generated` in session `state.json`. [Metadata][K-title] | **Yes:** `context.apply_compaction` wire record; at protocol 1.5 `summary` is the raw summary string and `contextSummary` a prefixed copy. [Wire][K-compact] | `~/.kimi-code/sessions/<wd>/<session>/state.json`, `agents/main/wire.jsonl` | Observed: 2/60 recent sessions had a title; the 0/60 compaction count was a sampling result, and a full scan found the record in 38 wire files. `titleKind` `replaceable` is first-prompt text, not a title. |
| Antigravity CLI 1.5.27 | **Yes:** `conversation_summaries.title`. | **Undocumented:** `raw_summary` is a binary (protobuf-like) blob; `preview` text column. | `~/.gemini/antigravity-cli/conversation_summaries.db` | Observed: 7,745 rows, 42 with a title, 43 with a preview, all with `raw_summary`. Columns read from the local schema; no public contract. |
| Pi 1.9.1 | **Yes:** `session_info` entry `name` (set by `/name`). [Entry][P-info] | **Yes:** `compaction` entry `summary`, `branch_summary` entry `summary`. [Compaction][P-compaction] [Branch][P-branch] | session JSONL | Pi generates these with its own model. |
| OpenCode 1.19.5 | **Yes:** `session.title`, unless it matches the default-title pattern. [Default][O-title] | **Yes:** assistant message with `summary: true` after compaction, text in its parts. [Compaction][O-compact] | `<xdgData>/opencode/opencode.db` | Observed: 22 sessions, 15 with default titles, 1 summary message. |
| jcode 1.6.1 | **Yes:** session `title`. [Session][J-title] | **Yes:** `StoredCompactionState.summary_text`. [Compaction][J-compact] | jcode session journal | Already captured as `Title` and `Compact` rows by [hook-jcode-journal.ts](../src/hook-jcode-journal.ts). |

## Reading the evidence

- **Same output shape as Claude:** Codex, Gemini, Qwen and Kimi read `hookSpecificOutput.additionalContext`. Codex, Qwen and Kimi use SessionStart; Gemini uses BeforeAgent because its headless SessionStart path can remove a prompt from resumed history. Their input field names differ (Kimi has no `transcript_path`; Gemini BeforeAgent adds `prompt`), so a host adapter maps safe metadata before the existing brief runs.
- **Antigravity** needs an output adapter (`injectSteps[].systemMessage`) and a native smoke, since the docs are not bound to a CLI version.
- **Pi and OpenCode** have no command hook at session start. Pi's managed extension could inject through `before_agent_start`; OpenCode only through an experimental plugin API.
- **jcode** has a session-start hook, but its output never reaches the model in 1.6.1.
- **Codex** writes no free plaintext summary: compaction is encrypted and the thread name is a prompt prefix.
- Size limits are only established for Codex. Elsewhere the brief's own byte budget is the only bound.

## Source pins and unknowns

- Codex `rust-v0.177.3`: `58a34cdec07973026e933ce8ee6d436df11d22b9`.
- Gemini CLI `v0.67.0`: `dc6602cec4a6e823aa33937144245dc421e5165f`.
- Qwen Code `desktop-v0.27.1` (tag `v0.27.1`): `c2eccf7459c8d6d4b2a5df3733d2f3833153763b`.
- Kimi Code `@moonshot-ai/kimi-code@2.9.0`: `914549ff404ade6c8ff5d55ad23c8d9c4fbf3e58`.
- Pi `v1.9.1`: `85d8aa1104042064da11f68c1f77cbd931dbb769`.
- OpenCode `v1.19.5`: `810c0eba1a7348036f8bdf61e6632d0c36c6876c`.
- jcode `v1.6.1`: `7c3fedd4b64497c70308a0b9739f6fb218a4b807`.
- Antigravity hooks page fetched 2026-12-12 UTC, response-body SHA-256 `12982fd94c76a356e24fa162f1415a524d604fce7afe5645c7e61a1c34ffc8c2`. Antigravity source is not public; producer columns come from the local database schema only.

[X-pin]: https://github.com/openai/codex/releases/tag/rust-v0.177.3
[X-input]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/hooks/src/schema.rs#L523-L537
[X-source]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/hooks/src/events/session_start.rs#L23-L43
[X-parse]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/hooks/src/events/session_start.rs#L243-L315
[X-exit]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/hooks/src/events/session_start.rs#L316-L330
[X-runtime]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/core/src/hook_runtime.rs#L106-L160
[X-limit]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/hooks/src/output_spill.rs#L13-L90
[X-limit-config]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/hooks/src/engine/discovery.rs#L98
[X-index]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/rollout/src/session_index.rs#L27-L35
[X-compacted]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/history/src/lib.rs#L622-L630
[G-pin]: https://github.com/google-gemini/gemini-cli/releases/tag/v0.67.0
[G-source]: https://github.com/google-gemini/gemini-cli/blob/dc6602cec4a6e823aa33937144245dc421e5165f/packages/core/src/hooks/types.ts#L604-L628
[G-input]: https://github.com/google-gemini/gemini-cli/blob/dc6602cec4a6e823aa33937144245dc421e5165f/packages/core/src/hooks/types.ts#L141-L147
[G-ui]: https://github.com/google-gemini/gemini-cli/blob/dc6602cec4a6e823aa33937144245dc421e5165f/packages/cli/src/ui/AppContainer.tsx#L598-L617
[G-headless]: https://github.com/google-gemini/gemini-cli/blob/dc6602cec4a6e823aa33937144245dc421e5165f/packages/cli/src/gemini.tsx#L955-L975
[G-escape]: https://github.com/google-gemini/gemini-cli/blob/dc6602cec4a6e823aa33937144245dc421e5165f/packages/core/src/hooks/types.ts#L260-L276
[G-timeout]: https://github.com/google-gemini/gemini-cli/blob/dc6602cec4a6e823aa33937144245dc421e5165f/packages/core/src/hooks/hookRunner.ts#L36
[G-summary]: https://github.com/google-gemini/gemini-cli/blob/dc6602cec4a6e823aa33937144245dc421e5165f/packages/core/src/services/sessionSummaryUtils.ts#L325-L400
[G-summary-prompt]: https://github.com/google-gemini/gemini-cli/blob/dc6602cec4a6e823aa33937144245dc421e5165f/packages/core/src/services/sessionSummaryService.ts#L51
[G-save]: https://github.com/google-gemini/gemini-cli/blob/dc6602cec4a6e823aa33937144245dc421e5165f/packages/core/src/services/chatRecordingService.ts#L1239-L1245
[Q-pin]: https://github.com/QwenLM/qwen-code/tree/c2eccf7459c8d6d4b2a5df3733d2f3833153763b
[Q-source]: https://github.com/QwenLM/qwen-code/blob/c2eccf7459c8d6d4b2a5df3733d2f3833153763b/packages/core/src/hooks/types.ts#L1085-L1091
[Q-input]: https://github.com/QwenLM/qwen-code/blob/c2eccf7459c8d6d4b2a5df3733d2f3833153763b/packages/core/src/hooks/types.ts#L262-L270
[Q-event]: https://github.com/QwenLM/qwen-code/blob/c2eccf7459c8d6d4b2a5df3733d2f3833153763b/packages/core/src/hooks/types.ts#L1104-L1109
[Q-hook]: https://github.com/QwenLM/qwen-code/blob/c2eccf7459c8d6d4b2a5df3733d2f3833153763b/packages/core/src/core/client.ts#L2879-L2913
[Q-apply]: https://github.com/QwenLM/qwen-code/blob/c2eccf7459c8d6d4b2a5df3733d2f3833153763b/packages/core/src/core/client.ts#L3085-L3105
[Q-timeout]: https://github.com/QwenLM/qwen-code/blob/c2eccf7459c8d6d4b2a5df3733d2f3833153763b/packages/core/src/hooks/hook-timeout.ts#L17
[Q-compress]: https://github.com/QwenLM/qwen-code/blob/c2eccf7459c8d6d4b2a5df3733d2f3833153763b/packages/core/src/services/chatRecordingService.ts#L704-L731
[Q-title]: https://github.com/QwenLM/qwen-code/blob/c2eccf7459c8d6d4b2a5df3733d2f3833153763b/packages/core/src/services/session-title-sidecar.ts#L11-L61
[Q-title-source]: https://github.com/QwenLM/qwen-code/blob/c2eccf7459c8d6d4b2a5df3733d2f3833153763b/packages/core/src/services/chatRecordingService.ts#L781
[K-pin]: https://github.com/MoonshotAI/kimi-code/releases/tag/%40moonshot-ai/kimi-code%402.9.0
[K-event]: https://github.com/MoonshotAI/kimi-code/blob/914549ff404ade6c8ff5d55ad23c8d9c4fbf3e58/docs/en/customization/hooks.md#L136
[K-context]: https://github.com/MoonshotAI/kimi-code/blob/914549ff404ade6c8ff5d55ad23c8d9c4fbf3e58/docs/en/customization/hooks.md#L113-L117
[K-timeout]: https://github.com/MoonshotAI/kimi-code/blob/914549ff404ade6c8ff5d55ad23c8d9c4fbf3e58/docs/en/customization/hooks.md#L49
[K-trigger]: https://github.com/MoonshotAI/kimi-code/blob/914549ff404ade6c8ff5d55ad23c8d9c4fbf3e58/packages/agent-core-v2/src/features/externalHooks/session/sessionExternalHooksService.ts#L153-L181
[K-entry]: https://github.com/MoonshotAI/kimi-code/blob/914549ff404ade6c8ff5d55ad23c8d9c4fbf3e58/packages/agent-core-v2/src/features/externalHooks/internal/sessionStart.ts#L9-L15
[K-title]: https://github.com/MoonshotAI/kimi-code/blob/914549ff404ade6c8ff5d55ad23c8d9c4fbf3e58/packages/agent-core-v2/src/session/sessionMetadata/sessionMetadataService.ts#L156-L175
[K-compact]: https://github.com/MoonshotAI/kimi-code/blob/914549ff404ade6c8ff5d55ad23c8d9c4fbf3e58/packages/agent-core-v2/src/wire/wireService.ts#L873-L875
[A-doc]: https://antigravity.google/docs/hooks#sessionstart
[P-pin]: https://github.com/earendil-works/pi/releases/tag/v1.9.1
[P-start]: https://github.com/earendil-works/pi/blob/85d8aa1104042064da11f68c1f77cbd931dbb769/packages/coding-agent/docs/extensions.md#L473-L484
[P-before]: https://github.com/earendil-works/pi/blob/85d8aa1104042064da11f68c1f77cbd931dbb769/packages/coding-agent/docs/extensions.md#L615-L660
[P-compaction]: https://github.com/earendil-works/pi/blob/85d8aa1104042064da11f68c1f77cbd931dbb769/packages/coding-agent/src/core/session-manager.ts#L91-L100
[P-branch]: https://github.com/earendil-works/pi/blob/85d8aa1104042064da11f68c1f77cbd931dbb769/packages/coding-agent/src/core/session-manager.ts#L106-L112
[P-info]: https://github.com/earendil-works/pi/blob/85d8aa1104042064da11f68c1f77cbd931dbb769/packages/coding-agent/src/core/session-manager.ts#L141-L145
[O-pin]: https://github.com/sst/opencode/releases/tag/v1.19.5
[O-event]: https://github.com/sst/opencode/blob/810c0eba1a7348036f8bdf61e6632d0c36c6876c/packages/plugin/src/index.ts#L224
[O-system]: https://github.com/sst/opencode/blob/810c0eba1a7348036f8bdf61e6632d0c36c6876c/packages/plugin/src/index.ts#L291-L296
[O-title]: https://github.com/sst/opencode/blob/810c0eba1a7348036f8bdf61e6632d0c36c6876c/packages/opencode/src/session/session.ts#L51-L55
[O-compact]: https://github.com/sst/opencode/blob/810c0eba1a7348036f8bdf61e6632d0c36c6876c/packages/opencode/src/session/compaction.ts#L395-L405
[J-pin]: https://github.com/1jehuang/jcode/releases/tag/v1.6.1
[J-config]: https://github.com/1jehuang/jcode/blob/7c3fedd4b64497c70308a0b9739f6fb218a4b807/crates/jcode-config-types/src/lib.rs#L886-L889
[J-fire]: https://github.com/1jehuang/jcode/blob/7c3fedd4b64497c70308a0b9739f6fb218a4b807/crates/jcode-app-core/src/agent.rs#L1110-L1124
[J-observer]: https://github.com/1jehuang/jcode/blob/7c3fedd4b64497c70308a0b9739f6fb218a4b807/crates/jcode-base/src/hooks.rs#L524-L540
[J-title]: https://github.com/1jehuang/jcode/blob/7c3fedd4b64497c70308a0b9739f6fb218a4b807/crates/jcode-session-types/src/lib.rs#L762
[J-compact]: https://github.com/1jehuang/jcode/blob/7c3fedd4b64497c70308a0b9739f6fb218a4b807/crates/jcode-session-types/src/lib.rs#L330-L332
