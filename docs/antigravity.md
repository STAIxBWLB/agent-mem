# Antigravity setup research

Step 1 research, checked 2026-10-26. CLI/TUI (`agy`), the standalone IDE and the Antigravity App are distinct surfaces. A shared configuration path does not establish identical process or transcript behavior.

# Setup boundary

`amem setup agy` previews a repository-scoped MCP registration. `--apply` writes only the owned `mcpServers.amem` entry in `<repo>/.agents/mcp_config.json`, with an explicit absolute repository `cwd`. The repository is the real git toplevel of the setup working directory. Setup refuses outside a git repository or when the config is git-tracked, and warns when it is not ignored. It never writes the global Gemini configuration. `setup all` excludes agy; run it separately in each repository.

Private undo receipts are keyed by repository. Apply is idempotent; undo restores only that repository and refuses an edited owned entry. Unrelated configuration bytes are preserved. Only strict JSON is accepted: comments, trailing commas, BOM and duplicate owned keys refuse. A JSONC-preserving codec is the future upgrade for commented native files.

When an install that a receipt names is removed, sync and doctor point to `amem setup agy --list`, which lists every receipt workspace with its state and the apply or undo command to run there (see [setup](setup.md)). When agent-suite has taken over that wiring, run `amem setup agy --retire-receipt` and then `--confirm` from the receipted workspace instead (#807).

Restart Antigravity after setup. Use one workspace per session and ensure no other global, plugin or running server is named `amem`; setup can detect collisions only in the workspace file it reads. Native TUI/IDE launch and interactive completion remain unverified; the installed-package smoke initializes the registered MCP command directly.

No capture hook is installed. `amem ingest agy [--since <iso>] [--json]` (#647) reads `~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript.jsonl` by hand:

- A conversation is attributed only when `conversation_summaries.db` lists exactly one workspace URI for it and that directory is this project (D3); every other conversation is skipped as `unattributed` before its transcript is read. The database is read from an in-memory copy with committed `-wal` frames replayed in memory, so no sidecar file is created; an unreadable or corrupt `-wal` reports `source_unavailable`. A WAL that appears or changes during the snapshot also sets `remaining` to true so the caller can retry.
- Discovery checks up to 65,536 summary rows, newest first when the database has `last_modified_time`. A summary without a transcript is skipped before project lookup and does not count toward `unattributed`. A pass attempts up to 256 changed matching transcripts. Failed reads count toward that limit. Unchanged transcripts with a matching cursor take no slot.
- If all 256 attempts yield no capture before the shard exists, the next pass can continue at the first untried match. The local position contains only a hash. Once the capture store exists, ingest uses transcript cursors after checking the descriptor and database identity.
- Only steps with `status: "DONE"` are captured, keyed by conversation and step index (D4); tool calls by step and call index.
- An `amem:` Record line is staged only from a DONE planner response without tool calls in a conversation whose status is idle.
- Policy screening and the warm-pass stamp work as for Gemini CLI; measured 2026-11-28 on a live store, p95 48 ms.

# Evidence and version boundary

- Official public repository: [google-antigravity/antigravity-cli](https://github.com/google-antigravity/antigravity-cli). The checked revision is [`bf1e6e6d4a05803d21dbe9af5ffba04d8b4fc0ff`](https://github.com/google-antigravity/antigravity-cli/commit/bf1e6e6d4a05803d21dbe9af5ffba04d8b4fc0ff), whose changelog starts at CLI `1.4.7`. Its public tree contains documentation/examples, not the runtime MCP parser or spawn implementation.
- Current official web documentation is mutable and was read on the date above. It is not a source pin for every installed IDE version.
- Sibling agent-hub receipts cover isolated account-free CLI `1.4.2` and `1.4.7` plugin/hook transport. They do not verify amem, global MCP cwd, or the IDE. The 1.4.7 receipt records binary SHA-256 `b7a13e53c9f49921692676ef8edc2e60ceb67064c00bc732d9a364ec3ad75b32`.
- This task ran no native agy command and accessed no account, real Antigravity/Gemini home or private transcript. No installed-client acceptance is claimed.

# MCP configuration and project binding

The [official MCP guide](https://antigravity.google/docs/mcp) documents one shared global file for current CLI and IDE, `~/.gemini/config/mcp_config.json`, plus workspace-local `.agents/mcp_config.json`. Entries live under `mcpServers`; local stdio uses `command`, `args`, optional `env`, and an explicit `cwd` working-directory field.

amem binds its project from process cwd at startup. Its entry therefore needs an absolute, deliberately selected `cwd`; the guide does not establish an automatic workspace default or a workspace-variable template. A global entry pinned to project A remains bound to A when accessed from another window. It cannot be described as automatic per-window project discovery. A project-local entry must still specify cwd.

The [settings guide](https://antigravity.google/docs/settings?tab=cli) says a same-named already-running MCP server keeps its name across configuration sources. Do not assume a workspace or plugin entry overrides a global `amem` entry. Report collisions instead. CLI preferences in `~/.gemini/antigravity-cli/settings.json` are separate from MCP configuration.

The pinned [CLI changelog](https://github.com/google-antigravity/antigravity-cli/blob/bf1e6e6d4a05803d21dbe9af5ffba04d8b4fc0ff/CHANGELOG.md#L446) states that plugin MCP servers with relative or missing cwd resolve against the plugin directory. Merely putting amem inside `.agents/plugins/amem/` does not bind it to the workspace root.

# Registration, plugins and redirects

- The pinned [changelog](https://github.com/google-antigravity/antigravity-cli/blob/bf1e6e6d4a05803d21dbe9af5ffba04d8b4fc0ff/CHANGELOG.md#L599) confirms native MCP `add`, `remove`, `list`, `enable` and `disable`, including `--type`, `--env` and `--header`. Exact add argument ordering and a native cwd flag were not established from primary documentation; no argv was guessed or run.
- The [plugin guide](https://antigravity.google/docs/plugins?tab=cli) documents project `.agents/plugins/<name>/` bundles containing a manifest, `mcp_config.json` and `hooks.json`. Its CLI installation section names `~/.gemini/antigravity-cli/plugins/`, while its other sections and settings guide name `~/.gemini/config/plugins/`. This inconsistency is not a verified multi-directory discovery contract. Direct MCP setup need not install a plugin.
- The pinned changelog records MCP support for single-line and block comments plus trailing commas. A strict-JSON editor must explicitly refuse that valid native JSONC syntax or preserve it; it must not silently discard it.
- No Antigravity-specific config-home override, cwd template, variable-interpolation contract or account-free native staging contract was established. Do not borrow Gemini CLI environment variables or assume changing HOME alone isolates account/keychain behavior.

# Hook capability and capture boundary

The [official hooks guide](https://antigravity.google/docs/hooks?tab=cli) documents global `~/.gemini/config/hooks.json`, workspace `.agents/hooks.json` and plugin-local hooks. A named hook maps to event handlers. Events are `SessionStart`, `PreInvocation`, `PostInvocation`, `PreToolUse`, `PostToolUse` and `Stop`; `SessionEnd` is not documented. Tool events use matcher groups; the other events contain handlers directly.

Handlers execute shell commands. Timeout is seconds, default 30. JSON stdin uses camelCase fields including `conversationId`, `workspacePaths` and `transcriptPath`. `Stop` means execution-loop termination, not necessarily application shutdown; `fullyIdle` distinguishes unfinished background work. Passive capture must not inject steps or request continuation.

These fields do not establish per-row project origin. Multiple workspace paths and mutable conversation state require an independent supported transcript contract before ingestion. The guide describes `transcript.jsonl`, whereas the sibling 1.4.2 receipt observed `transcript_full.jsonl`. No stable row schema/version or cross-surface replay guarantee was established, so setup research does not authorize automatic historical capture.

# Sibling implementation context

The reviewed agent-hub files are `src/adapters/agy/{definition,entry,hooks}.ts` and `src/cli/agy-mcp.ts`. The launcher owns three project-plugin files, starts native agy in a project cwd, and supplies `AGENTHUB_PROJECT_DIR` explicitly to its MCP server. That environment binding makes its receipt unsuitable as proof of amem's native process cwd. The hub decoder's strict transcript allowlist and advisory hook behavior are integration-specific, not an Antigravity transcript specification.

## Conversation title (#839)

`amem ingest agy` reads `conversation_summaries.title` where the column exists (an older database still ingests its messages). A non-empty title becomes one `Title` row keyed by conversation and title, timed at the first final step. The title is part of the session's change stamp, so a title set after the last step is still read; the same title adds nothing, and a new one adds one row. `raw_summary` and `preview` are never read.
