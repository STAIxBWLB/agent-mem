# Gemini CLI contract

Investigation and setup contract for #176 (Gemini CLI target), recorded 2026-10-31. Started from codex's discovery checkpoint (`00a68ab`, recorded against 0.53.1); the installed client has since moved, so everything below is re-pinned to the installed `gemini --version` **0.61.0** and to source tag [`google-gemini/gemini-cli@v0.61.0`](https://github.com/google-gemini/gemini-cli/tree/v0.61.0) (commit `bb523741c7429a44d03e964bc124c7c92df59d5f`), read through the GitHub API. Only `--help`/`--version`, the local settings file's key names and one local transcript's record key names were read. The native `mcp add`/`remove` commands were run only in a scratch `HOME`/`GEMINI_CLI_HOME`. No session content, credential or instruction file (`GEMINI.md`) was opened or changed.

## Configuration boundary

- User settings: `<home>/.gemini/settings.json`, where `<home>` is `GEMINI_CLI_HOME` when set, else the OS home directory ([`packages/core/src/utils/paths.ts` homedir](https://github.com/google-gemini/gemini-cli/blob/v0.61.0/packages/core/src/utils/paths.ts), [`packages/core/src/config/storage.ts` getGlobalSettingsPath](https://github.com/google-gemini/gemini-cli/blob/v0.61.0/packages/core/src/config/storage.ts)). Workspace settings: `<project>/.gemini/settings.json`. System settings and defaults files can be redirected with `GEMINI_CLI_SYSTEM_SETTINGS_PATH` and `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`.
- MCP servers live under `mcpServers.<name>` with `command` and `args` for stdio servers.
- Settings are read through `strip-json-comments`, and the native writer preserves comments (`updateSettingsFilePreservingFormat`). Strings in settings expand `$VAR`, `${VAR}` and `${VAR:-default}` ([`packages/cli/src/utils/envVarResolver.ts`](https://github.com/google-gemini/gemini-cli/blob/v0.61.0/packages/cli/src/utils/envVarResolver.ts)).
- **Antigravity is a different client.** `~/.gemini/config/mcp_config.json` (and `~/.gemini/antigravity*`) belong to Antigravity; Gemini CLI does not read them for MCP. amem setup never reads or writes them, and `amem setup agy` stays repository-scoped.

## Native MCP commands

`gemini mcp add|remove|list|enable|disable` exist. `add <name> <commandOrUrl> [args...]` and `remove <name>` take `--scope user|project` (default `project`; `project` is refused when the cwd is the home directory) and `--transport stdio|sse|http` ([`packages/cli/src/commands/mcp/add.ts`](https://github.com/google-gemini/gemini-cli/blob/v0.61.0/packages/cli/src/commands/mcp/add.ts), [`remove.ts`](https://github.com/google-gemini/gemini-cli/blob/v0.61.0/packages/cli/src/commands/mcp/remove.ts)). Arguments after `--` are appended to `args`.

Observed in a scratch `HOME`/`GEMINI_CLI_HOME` with 0.61.0: `gemini mcp add --scope user --transport stdio amem <bun> -- --smol <entry> mcp` writes `mcpServers.amem = { "command": <bun>, "args": ["--smol", <entry>, "mcp"] }` and keeps unrelated keys (and comments) in `settings.json`; `gemini mcp remove --scope user amem` deletes only that entry and leaves `"mcpServers": {}`.

## Setup decision

`amem setup gemini` uses the native registration path, like Claude, Codex, Pi and Qwen:

- The native `gemini mcp add --scope user` runs in a private staging directory used as `HOME` and `GEMINI_CLI_HOME`, with the system settings paths redirected into it. A prior `amem` entry is removed with `gemini mcp remove --scope user amem` first. Only the produced server record is taken; every unrelated setting comes from the original file, and setup refuses if the native run changed any other MCP server.
- It owns `mcpServers.amem` and, from Gemini CLI 0.67.0, one `SessionEnd` and one `SessionStart` command hook (see [Hooks](#hooks)). Preview by default; `--apply`/`--undo` with a private receipt in `<memory-home>/setup/gemini.json`; idempotent re-apply; undo restores the original bytes when the file is untouched; otherwise it restores the prior `mcpServers.amem` value (or removes the entry), removes only managed hooks and puts back any hook that apply replaced, keeps unrelated settings and hooks, and refuses if a managed hook was changed but still runs the same command; a hook whose command was edited is left in place.
- Refused before any native call: settings that are not strict JSON (comments are valid for Gemini CLI but setup's byte-preserving restore needs strict JSON); a relative `GEMINI_CLI_HOME`; a Bun or entry path containing `$` (Gemini expands it); symlinked config paths.
- A workspace `<project>/.gemini/settings.json` that defines `mcpServers.amem` overrides the user entry; setup does not inspect or edit workspace files.
- On Gemini CLI 0.67.0 or later, `--apply` installs the `SessionEnd` hook that runs `amem ingest gemini --hook-input` and appends capture rows for the ended session, plus a `SessionStart` hook that emits the screened brief. Startup receives the full brief and resume only the untrusted-data header. The CLI fires on clear but uses only `systemMessage` for that source, so it drops `additionalContext`. Older versions get MCP only and capture runs manually with `amem ingest gemini`. No instruction file (`GEMINI.md`) is installed or edited. `setup all` includes Gemini; when `gemini` is not on `PATH` it is reported and skipped.
- The verified layout version is 0.61.0; setup reports a different installed version as advisory.

Live check on this Mac (2026-10-31): with the real `gemini` 0.61.0 and a scratch `HOME` holding a settings file and an Antigravity `config/mcp_config.json`, `amem setup gemini --apply` added exactly the planned server and kept the other server and `ui` key; `--undo` restored the original bytes exactly; the Antigravity file was unchanged.

## Hooks

Settings-file hooks exist for `BeforeTool`, `AfterTool`, `BeforeAgent`, `Notification`, `AfterAgent`, `SessionStart`, `SessionEnd`, `PreCompress`, `BeforeModel`, `AfterModel` and `BeforeToolSelection`; SessionStart input includes `session_id`, `transcript_path`, `cwd`, and `source` (`startup`, `resume`, or `clear`). From Gemini CLI 0.67.0, `amem setup gemini` adds hooks to the same user `settings.json`. SessionEnd runs `<bun> --smol <entry> ingest gemini --hook-input --json`; SessionStart runs `<bun> --smol <entry> hook SessionStart --host gemini`. Each has `timeout: 3000` (Gemini hook timeouts are milliseconds). The SessionStart adapter requires a matching cwd and ignores `transcript_path`. Gemini escapes `<` and `>` when it embeds `additionalContext` in a synthetic `<hook_context>` user turn. Ingest removes one leading escaped hook-context block before capturing user text, so the brief is not retained as user-authored content; later mentions of the tag are untouched and a hook-only turn produces no row. Gemini Record intake is refused as `finality-unavailable`, so the brief does not include a Record instruction. On older versions, setup registers MCP only and capture runs manually with `amem ingest gemini`. Undo removes only the managed hooks and MCP entry.

## Transcripts: `amem ingest gemini` (#647)

Sessions are JSONL at `<home>/.gemini/tmp/<project-id>/chats/session-<time>-<id8>.jsonl`, written by [`chatRecordingService.ts`](https://github.com/google-gemini/gemini-cli/blob/v0.61.0/packages/core/src/services/chatRecordingService.ts). The first record is session metadata (`sessionId`, `projectHash`, `startTime`, `kind`); message records are `{ id, timestamp, content, type, ... }`.

`amem ingest gemini [--since <iso>] [--json]` reads every session file, or with `--hook-input` only the `transcript_path` from stdin:

- **Replay, not a byte cursor.** Each file is replayed like the native loader: `$set.messages` replaces, `$patch` edits or removes (`removeIds`), `$rewindTo` drops the target and every later message. Only messages still present after replay are captured.
- **Session-level origin (D3).** A session belongs to a project only when its project directory's `.project_root` names that project and the session is bound to exactly one directory; a session widened by `/dir add` or without a root is skipped and counted as `unattributed`.
- **Keyed by session and message id (D4).** A rewrite of the same message adds no row; there is no retraction of a row captured before a later rewind.
- **Records.** Gemini message records carry no completion marker, so an `amem:` Record line in an answer is refused as `finality-unavailable` and never staged.
- **Privacy.** Every message and tool call passes the configured standalone policy (secrets, PII, private spans, deny paths) before the shard write; thoughts are not captured and tool arguments are withheld like other hosts.
- **Cost.** A warm pass compares a per-file stat stamp with a private cursor under the capture shard and reads nothing; measured 2026-11-28 on a live home, p95 39 ms in process over 20 passes. Until a project's first admitted row there is no capture shard and no cursor, so each pass rereads the same bounded sessions (#778).
- **Session summary (#839).** Gemini writes a one-line summary of the previous session at the next interactive start as a `{$set: {summary}}` record. The newest one becomes a `Recap` row keyed by session and summary text, timed at the session's last message (its start time when it has none), so it arrives one session late and a re-read adds no copy. A corrected summary adds one row and keeps the old one.
