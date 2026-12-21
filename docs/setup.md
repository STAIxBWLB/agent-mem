# Setup, hooks and native intake

Moved from the README (#514). The [README](../README.md) keeps the overview and links.

## Install the CLI

Choose one route and set up your shell before installation.

- Standalone. With Bun 1.5.0 or later, keep the directory printed by `bun pm bin -g` on `PATH` and run `bun add -g @staix/agent-mem`. The same floor covers `amem mcp` and the Claude plugin.
- [Agent Suite](https://github.com/STAIxBWLB/agent-suite#install). With Bun 1.5.0 or later, put `$HOME/.local/bin` first on `PATH`. Preview with `asuite install amem --dry-run`, then run `asuite install amem`.

Verify the selected executable with `command -v amem` and `amem --version`.

For optional Suite-managed MCP and capture hooks, use this order. The example uses Codex.

- Preview `asuite sync --tools amem --hosts codex`. Review ownership and any conflicts before running `asuite sync --tools amem --hosts codex --apply`.
- Verify that the live MCP entry runs `asuite mcp-shim amem`. Stop if that entry is missing or points elsewhere. Running setup before sync can create a direct registration.
- If you want capture hooks, preview `amem setup codex`. Check that MCP stays Suite-managed before running `amem setup codex --apply`. Complete the client's hook-trust review when prompted.

For direct registration, skip Suite sync and follow the host-specific setup below.

## Setup / plugin

For Orca-managed Claude and Codex homes, setup writes the personal source that Orca copies into new sessions. Claude hooks go to `$HOME/.claude/settings.json` and its MCP entry to `$HOME/.claude.json`, because Orca syncs the personal `mcpServers` over each profile's copy (#243); the profile copies stay untouched. Codex MCP and hooks go to `$HOME/.codex/config.toml` and `hooks.json`. Detection requires an exact managed-home shape under `ORCA_USER_DATA_PATH` (default `~/Library/Application Support/orca`); a similar directory elsewhere is unchanged. Preview lists each redirect and its reason. Start a new Orca session after applying. Existing matching managed-copy receipts migrate on apply; undo restores the files and bytes recorded for that installation. Codex hooks still require the person's native `/hooks` review; setup never grants trust or writes `trusted_hash`.

`amem setup agy` registers MCP only in the current git repository's `.agents/mcp_config.json`, with an explicit absolute repository cwd and a private receipt per repository. `setup all` excludes agy; run it separately in each repository. Setup refuses tracked config files and JSONC, and warns when the file is not ignored. Restart Antigravity after applying, use one workspace per session, and ensure no global, plugin or running server is also named `amem`. Setup leaves global configuration untouched and installs no capture hook. Run `amem ingest agy` for manual capture. Undo removes `.agents` only when setup created it and it is still empty; pre-existing or nonempty directories remain. Older receipts still restore their configuration without directory cleanup. See the [Antigravity contract and capture limitation](antigravity.md).

`amem setup jcode` registers MCP and capture hooks (below), using Jcode v0.99.1's global `JCODE_HOME/mcp.json` (default `~/.jcode/mcp.json`). An explicitly set `JCODE_HOME` must be absolute for amem setup: empty, relative and literal `~` values are refused. Unset uses the default, and absolute values retain their literal spelling without trimming. It owns only `servers.amem`, sets `shared: false` for a workspace-bound session, and preserves unrelated configuration bytes. Jcode has no native MCP add/remove command in this release, so setup edits the owned entry directly. Setup also adds `amem hook jcode` to the `post_tool` and `turn_end` lifecycle hooks in `JCODE_HOME/config.toml`, keeping an existing user command for those events (array form). Each captured row is scoped by that event's `JCODE_HOOK_CWD`; events with no cwd or outside a Git repository are skipped. On `turn_end`, 0.23.0 also captures bounded journal metadata as `Title` and `Compact` rows, independently of the ordinary assistant-text capture. It does not ingest persisted message bodies or snapshots. There is still no `amem ingest jcode`: saved messages lack per-message origin while the session cwd can change. Launch Jcode with `JCODE_DISABLE_CLAUDE_MCP=1` and without a same-name project override, which could otherwise replace the private binding. Use a new workspace-bound session when changing projects. See the [Jcode contract and capture limitation](jcode.md).

`amem setup gemini` registers MCP at user scope in `~/.gemini/settings.json` (`GEMINI_CLI_HOME`, which must be absolute, moves it). It runs the native `gemini mcp add --scope user` (and `remove` for an earlier entry) in a private staging `HOME`, owns only `mcpServers.amem` and keeps every unrelated setting. Antigravity's `~/.gemini/config/mcp_config.json` is a different client's file and is never read or written; `amem setup agy` stays per repository. A workspace `.gemini/settings.json` that defines `mcpServers.amem` overrides the user entry. Setup refuses settings that are not strict JSON (Gemini allows comments, but setup's exact undo needs strict JSON) and runtime paths containing `$`, which Gemini expands. On Gemini CLI 0.67.0 or later, setup adds SessionEnd transcript ingest and a BeforeAgent brief hook to the same settings file, each with a 3-second timeout. The brief appears once on the first prompt in a fresh session; later prompts are silent after a bounded transcript probe. Files over 256 KiB, malformed or unreadable transcripts, and stdin input above `HOOK_INPUT_BYTES` produce no context. Gemini's headless SessionStart additionalContext is stored with the prompt in one user message and dropped on resume, so setup omits that hook. Source inspection indicates a new transcript after `/clear` is treated as fresh; the native clear path was not run. The hook removes `prompt` immediately after JSON parsing, before policy screening, and never changes the prompt. Older versions get MCP registration only. Run `amem ingest gemini` for manual capture. Setup leaves `GEMINI.md` untouched. See [the Gemini CLI contract](gemini-cli.md) for details. `setup all` includes Gemini CLI when it is installed.

`amem setup opencode` registers MCP only in OpenCode 1.18.35's global `opencode.json` (default `~/.config/opencode/opencode.json`; an absolute `XDG_CONFIG_HOME` moves it and is used literally, untrimmed, as OpenCode does; a relative value is refused). It owns only `mcp.amem`, a `type: "local"` server with no `cwd`, so OpenCode starts it in each session's project directory, and it preserves unrelated configuration bytes. OpenCode's `mcp add` is interactive and has no remove, so setup edits the owned entry directly. Setup refuses strict-JSON violations (JSONC), a sibling `opencode.jsonc` or `config.json` in the same directory (OpenCode merges them over this file) and `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR` or `OPENCODE_CONFIG_CONTENT`. A project `opencode.json` that defines `mcp.amem` overrides the global entry. Setup installs no plugin or capture hook. Run `amem ingest opencode` for manual capture. See [the OpenCode contract](opencode.md) for session database details. `setup all` includes OpenCode when its CLI is installed.

`amem setup qwen` previews a user-scope MCP registration and a bounded SessionEnd ingest hook in the same `QWEN_HOME/settings.json` (default `~/.qwen/settings.json`). `--apply` and `--undo` follow the same confirmed, private-receipt contract as the other targets. Unrelated settings, servers and hooks are preserved. Qwen runs this hook on normal interactive exit; use `amem ingest qwen` when the session ends without that hook. Native-client operation is source-verified; the installed-package tests use stub registration CLIs.

Preview the exact configuration files, native registration commands and private undo receipts before changing anything:

```sh
amem setup all
amem setup claude --apply
amem setup codex --apply
amem setup kimi --apply
amem setup pi --apply
amem setup all --undo
```

`--apply` and `--undo` are explicit writes; the default remains a read-only plan. They do not require a TTY prompt, and an agent marker supplies identity rather than a tool refusal. Follow workspace authorization for changes to machine configuration. Native Claude, Codex, Pi, Qwen and Gemini MCP registration commands run in a private temporary HOME before the listed files are published; current Kimi Code uses its MCP JSON file. No AGENTS.md, CLAUDE.md or rule files are edited. Repeated apply is a no-op even after routine CLI metadata writes. Registrations use the absolute Bun path found on PATH, preserving its stable symlink rather than a versioned Cellar target; temporary package entries (such as bunx caches) are refused; reapply refreshes moved package/runtime locations automatically. Private receipts restore original bytes, permissions and absent-file state when files are untouched. When a CLI updates its own metadata, undo restores only the managed MCP entry and hook rows while preserving those updates; edits to those managed entries refuse rather than overwrite. Config files have an 8 MiB bound and generated TOML is validated before publication.

Human setup reports group each target's MCP, hook and skill changes and end with a summary. Static notes appear when relevant to a change; use `--verbose` to include them on a no-change run. Use `--json` for full paths and the unchanged machine-readable plan or result.

Claude receives its seven bounded hooks; Jcode receives `post_tool` and `turn_end` capture hooks. Codex, Kimi and Qwen receive SessionStart context and SessionEnd ingest; Gemini CLI 0.67.0 or later receives BeforeAgent context and SessionEnd ingest. Pi receives a session_shutdown extension. [Codex's native `/hooks` review](https://learn.chatgpt.com/docs/hooks) remains a pending person step: setup never grants or bypasses hook trust. Native registration requires a CLI exposing `mcp` administration (Claude, Codex, Pi, Qwen and Gemini are checked through their help before any registration command); current Kimi Code uses its documented config files. `setup all` skips and reports missing CLIs; an individual missing target refuses. Setup does not download tools or start a resident worker.

Codex setup also registers a `SessionStart` hook that prints the existing brief as `hookSpecificOutput.additionalContext`. `startup`, `clear`, `compact` and `fork` receive the full brief; `resume` receives only its untrusted-data header. The hook requires the input `cwd` to resolve to the hook's current working directory. It does not need `transcript_path` or parse a Codex rollout; it uses prepared capture rows and current policy screening. The complete context, including any instruction, header and loss notice, is capped at 1,200 UTF-8 bytes. Even if each token used one byte, this is at most 1,200 tokens, below Codex's 2,500-token default for Korean and other text. When `AGENTHUB_PEER_ID` is set, the hook emits nothing because agent-hub already supplies its peer preface. Setup never writes Codex trust state; review both `session_start` and `session_end` entries in Codex `/hooks`.

Qwen 0.27.1 and Kimi Code 2.9.0 receive a `SessionStart` hook that uses the same screened brief and `hookSpecificOutput.additionalContext`. Qwen's `startup`, `clear`, `compact` and `branch` sources get the full brief; `resume` gets only the untrusted-data header. Its hook runs again after compact. Kimi gets the full brief on `startup` and the header on `resume`; one matcher covers both documented sources. Gemini CLI 0.67.0 or later receives a `BeforeAgent` hook. It probes the effective transcript and emits the brief only on the first prompt in a fresh session. Each call is bounded to a 256 KiB transcript; invalid, unreadable and oversized transcripts are silent, and the hook drops the `prompt` field before policy screening. Gemini's SessionStart additionalContext is unsafe in headless mode because it is saved with the prompt and dropped on resume, so amem does not install a SessionStart hook. Gemini appends BeforeAgent context as a separate trailing prompt part; ingest removes that part before capturing user text, and also removes a leading `<hook_context>` wrapper such as one a foreign SessionStart hook adds; a message holding only that wrapper produces no capture row. Gemini Record lines are refused by ingest, so its brief does not include the Record instruction. Codex, Qwen, Kimi and Gemini require payload `cwd` to resolve to the hook's current working directory. The context remains capped at 1,200 UTF-8 bytes, and a hook error or policy refusal prints nothing so the session continues. When `AGENTHUB_PEER_ID` is set, the hook emits nothing because agent-hub already supplies the peer preface. Qwen Record intake remains unsupported; adding SessionStart does not change Record handling or Qwen's separate capture-version check and does not establish additional SessionEnd capture support.

## Local compiled hooks (#1076)

On macOS arm64 and Linux x64, applying setup for a hook host also prepares a local executable for this installation. Claude, Codex, Qwen, Kimi, Jcode and hook-capable Gemini use it. `setup all` builds once. Pi shutdown still runs ingest. OpenCode and Antigravity still register MCP only. Windows and other platforms keep the Bun source hook.

For a Claude plugin installation, run the installed plugin's entry from its own directory. This command changes no hook registration, MCP server, permissions or skills.

```sh
bun --smol bin/amem.js setup hook-runtime
bun --smol bin/amem.js setup hook-runtime --apply
bun --smol bin/amem.js setup hook-runtime --undo
bun --smol bin/amem.js setup hook-runtime --list
```

Preview writes nothing and shows whether setup would build, reuse the verified file or keep the source hook. Apply uses the current Bun to build one executable for both processes, roughly 65-95 MB plus temporary build space. The package can be read-only. No extra binary is downloaded. Before activation under `$HOME/.amem-hooks/`, the executable must capture its first event in a project with an existing record and in a second project with no capture database. Both checks use temporary homes. If the hook parks its capture in the queue, setup runs the ordinary drain once within the existing qualification timeout. Setup requires the expected rows exactly once and an empty queue. The hook command in the host stays the same.

If setup cannot verify a build, the source hook remains available. Check [`hookRuntimeStatus`](cli.md) in JSON and the `hookRuntime` message for the cause and next step. A failed first capture can indicate slow storage or blocked execution. A missing, outdated or altered image also falls back to source. Run apply again after changing Bun or upgrading the package. When registering a different installation with `--root`, run the build-only command from that installation. A Suite switch to another installation uses that installation's own verified image, if present.

Undo removes the requesting target's registration from this cache. It removes the executable only when no target still needs it and its identity and digest match. A plugin-only registration is independent of direct host setup. Interrupted builds and modified files may leave unused files in the private directory.

Each physical install path has its own directory under `$HOME/.amem-hooks/<install-root-hash>/`. Changing paths can leave another 65-95 MB executable behind on each upgrade. Setup never removes another installation's image. Before removing an old installation, run undo for its registered targets from that installation if you also want to remove those registrations. For a plugin-only build, use `bun --smol bin/amem.js setup hook-runtime --undo` there. The separate retirement command can inspect verified leftovers from a superseded install.

`amem setup hook-runtime --list` inspects up to 64 immediate cache entries and reports counts and fixed reasons. It resolves the configured HOME to the same physical directory as setup and inspects the cache without following links. The preview is read-only and reports no package paths or file names. An extra entry, a failed check or unverified registrations make the result incomplete (`complete: false` in JSON). An absent install root or offline volume remains unresolved. Existing receipts record setup targets, and older launchers or plugin registrations may still refer to the cache. Use the counts for manual review.

Run `amem setup hook-runtime --retire` for a read-only retirement preview. It reports up to 64 immediate entries and selects at most one verified receipt and image per confirmation. An installation is eligible when its root is missing under an existing readable physical parent, or when an accessible installation has a verified package version, Bun version, platform or input fingerprint mismatch. Active, offline, unreadable, linked or otherwise uncertain entries stay for manual review. Unknown siblings and cache directories stay in place. A hook that has selected the image and then encounters a failed exec continues with the source hook.

Back up the private hook cache before you retire an image. Repeat the same command with `--confirm --fingerprint <hex>` from the preview. The command uses the installation's setup lock and checks the receipt and image again before unlinking. If the preview is incomplete or changed, run a new preview. Add `--json` for counts, bytes and the confirmation result.

## MCP session attribution

Direct Claude setup supplies `AMEM_ORIGIN_HOST=claude` to its stdio server.
The server hashes the session ID Claude supplied at launch. An explicit
`AMEM_ORIGIN_SESSION` takes precedence. Reconnect the MCP server after
`/clear` so a retained child does not keep using its previous session ID.
Apply again to refresh a direct Claude receipt from before this change.
Agent-suite-managed entries keep their shim and do not receive this marker
from amem setup.

| Setup target | Session available to setup's MCP server |
| --- | --- |
| Claude | `CLAUDE_CODE_SESSION_ID` in the stdio child at launch. [Claude Code environment](https://code.claude.com/docs/en/env-vars) |
| Codex | Session IDs are available in shell/tool children. Local MCP startup has no confirmed thread ID. [Codex stdio request](https://github.com/openai/codex/issues/19937) |
| Kimi | Setup registers a static stdio command. SessionEnd capture runs separately with transcript context. |
| Pi | The shutdown extension sees session context. Native stdio registration has no verified session ID. |
| Qwen | The SessionEnd hook knows the session. Setup's user-scope stdio registration has no verified session ID. |
| Jcode | `JCODE_HOOK_SESSION_ID` is a hook variable. Private stdio binding supplies the workspace. [Jcode contract](jcode.md) |
| OpenCode | Local MCP launch supplies an instance directory and configured environment. [OpenCode contract](opencode.md) |
| Gemini CLI | The hook receives `session_id`. Stdio configuration supplies configured environment variables. [MCP settings](https://geminicli.com/docs/tools/mcp-server/), [hook payload](https://geminicli.com/docs/hooks/reference/) |
| Antigravity | Workspace setup binds the directory. The client can reuse a running server across sessions. [Antigravity contract](antigravity.md) |

A host that already knows the session may supply `AMEM_ORIGIN_SESSION` to a
per-session MCP child. Otherwise these registrations leave the origin session
absent.

To keep several releases side by side, install each under its own root (for example `<install>/releases/<version>/`) and register one with `amem setup <target> --root <abs path> --apply`. The root is resolved to its real path, so a `current` link registers the release it names, and replacing another install never changes what the registered hooks and MCP server load. `amem manifest --json` prints the version, the MCP tools (read-only ones as `{ name, readOnly: true }`) and the commands of an install. See [versions on one machine](contracts.md#versions-on-one-machine-199).

For a Claude Code plugin installation instead of direct setup registration:

```sh
claude plugin marketplace add STAIxBWLB/agent-mem
claude plugin install agent-mem@agent-mem
```

The plugin packages MCP plus the existing `hooks/hooks.json` once, using Claude's default hook discovery. It needs no `--plugin-dir`. Choose either plugin installation or direct Claude setup to avoid registering the same hooks twice. The direct setup dry run names an installed agent-mem plugin and warns about duplicate MCP and hook registrations.

Capture hooks left by a removed install (#512): `amem setup codex|qwen|kimi|pi` treats any SessionEnd (Pi: `session_shutdown`) hook with the amem capture form `<bun> --smol <...>/@staix/agent-mem/bin/amem.js ingest <target>[ --json]` as amem's own, whatever its install root. The preview lists each such entry other than the current one, and identical extra copies of the current one, under `removes` (file and event). Apply leaves exactly one entry per target and keeps every other hook in place and order; undo restores the files byte for byte. A Pi extension counts as amem's only when its bytes are exactly setup's own output for its launch root; a customized one is never replaced, and setup refuses until you inspect it, move your changes to another extension file or remove it. `amem doctor` reports a managed capture hook whose bun or amem entry path no longer exists in its `setup` section, naming the target, file and event but not the command; rerun `amem setup <target> --apply` to replace it. It also reports an applied setup receipt whose recorded amem install root no longer exists, naming the target, the receipt phase and `amem setup <target> --apply` (refresh) or `amem setup <target> --undo` (remove), with no path; placement sync refuses the same receipt before any effect (#520).

For Antigravity, run `amem setup agy --list` to see receipt workspaces, their current or stale state, and the commands to run from each repository. Run the printed apply or undo command for every stale workspace, or run `amem setup agy --refresh` to preview and `amem setup agy --refresh --apply` to refresh every receipted workspace in one run (#659). Refresh touches only workspaces that already have a receipt, reports a deleted repository with its restore-then-undo step, keeps going past one workspace's refusal, and exits 1 when any workspace was refused. The listing also supports `--json` and reads only receipts and launcher roots. A stale receipt is one whose recorded install is known to be missing. If the listing cannot safely resolve a receipt, it reports that the list is incomplete.

## Retire a stale setup receipt

When the live MCP entry runs `asuite mcp-shim amem`, agent-suite owns MCP and the skills. Setup uses the package entry under `pkgs/amem/current` for its capture hooks, so a suite version switch keeps the same hook commands. In `amem setup <target> --json`, an action with `suiteManaged.hooksCurrent: true` has matching hooks. If `suiteManaged.hooksCurrent` is false, see the action's state for the required hook change or an unverified suite install. `suiteManaged.receiptUpdate: true` means apply will write or update the receipt, including when hooks already match. Direct setup omits `suiteManaged`.

Preview with `amem setup <target>`, then use `amem setup <target> --apply` to update the hooks and adopt an older setup receipt after suite takeover. Doctor names that command when the receipt or hooks need updating. The rewritten receipt tracks setup-owned hook changes and leaves MCP and skills under suite management during apply and undo.

When agent-suite has taken over a native target and the old install directory has been removed, run `amem setup <target> --retire-receipt` to preview retirement. Run the same command with `--confirm` to remove that target's receipt. For Antigravity (`agy`), run both commands from the receipted Git workspace. On a placement home, `amem doctor` prints both commands for each eligible receipt.

Retirement requires the live amem MCP entry and its hooks to resolve to one agent-suite install. On a placement home the replacement also has to meet the active writer floors. Confirmation rechecks the receipt, wiring, and removed install. It removes only the receipt, so the live MCP configuration, hooks, and skills stay in place. The receipt's undo history is removed with it.

## Shell completion

Generate completion for `zsh`, `bash`, or `fish` with `amem completion <shell>`. Generation prints a script to stdout; it does not install files or edit shell configuration. The following commands configure shell completion.

### zsh

```sh
mkdir -p ~/.zfunc
amem completion zsh > ~/.zfunc/_amem
```

Enable it by adding these lines to `~/.zshrc`, placing `fpath` before your existing `compinit` call (use only one `compinit` call):

```sh
fpath=(~/.zfunc $fpath)
autoload -Uz compinit
compinit
```

Start a new shell. After upgrading amem, regenerate `~/.zfunc/_amem` with the same command and start a new shell. To remove it, delete `~/.zfunc/_amem` and start a new shell; remove the added `fpath` entry only if no other completions use that directory.

### bash

```sh
mkdir -p ~/.local/share/bash-completion/completions
amem completion bash > ~/.local/share/bash-completion/completions/amem
```

Enable it by adding this line to `~/.bashrc`:

```sh
source ~/.local/share/bash-completion/completions/amem
```

Source that file or start a new interactive Bash. After upgrading amem, regenerate it and source it again. To remove it, delete that file, remove its source line from `~/.bashrc`, and run `complete -r amem` in the current shell (or start a new shell).

### fish

```sh
mkdir -p ~/.config/fish/completions
amem completion fish > ~/.config/fish/completions/amem.fish
```

Fish loads this directory automatically. Start a new fish shell. After upgrading amem, regenerate the file and start a new shell. To remove it, delete `~/.config/fish/completions/amem.fish` and start a new shell, or run `complete -c amem -e` to clear the current shell's definitions.

### Manual Tab checks

These interactive checks remain unrun until a person checks them in each installed shell; automated syntax/candidate tests do not establish terminal behavior.

- Type `amem ` and press Tab: top-level commands appear.
- Type `amem goal ` and press Tab: goal subcommands appear.
- Type `amem list --tier ` and press Tab: `short` and `long` appear.
- Type `amem goal state <id> ` and press Tab: goal states appear.
- Type `amem import claude-mem --db ` and press Tab in a directory containing a filename with spaces: the path remains one argument.
- Type `amem completion ` and press Tab: `zsh`, `bash`, and `fish` appear.

## Claude Code hooks and SessionStart context

### Show session recaps automatically

With the Claude Code hooks installed, add `"showSessionRecap": true` to the JSON object in the active [memory home](cli.md#data-directory)'s `amem.config.json`. Keep the other settings in that file. For a new file, use

```json
{
  "showSessionRecap": true
}
```

At startup, Claude Code shows at most three recent summaries, and only those that fit in the model's 1,200-byte `additionalContext`. For multibyte text such as Korean, Chinese or Japanese, usually only one summary fits. Work items, curated notes and Record lines share that space. If no summary fits, no recap appears.

After compaction, Claude Code shows the current recap when available and labels any fallback as "Other session history". Resuming a session does not print a new recap. Anyone who can see the terminal or a screen recording can read the text. A session's scrollback can still contain earlier messages.

The default is off. Remove the key or set it to `false` to stop new messages without reinstalling hooks. Older versions that do not recognize this key reject the configuration, so remove it before downgrading or sharing the home with those versions. The repository's `.amem/config` cannot set it. The console's Recap panel remains available on demand with either setting.

### Plugin and context delivery

The package includes a local Claude Code plugin: `.claude-plugin/plugin.json` and `hooks/hooks.json`. Install the package as above, then explicitly load its package root in a person's Claude Code session. A checkout can be loaded directly:

```sh
claude --plugin-dir /absolute/path/to/agent-mem
```

Use the directory containing `.claude-plugin/`, `hooks/` and `bin/`, not the global executable directory. These are setup instructions, not an installation performed by this repository. Package installation alone does not edit Claude settings, register the plugin or disable any existing memory integration. Check for duplicate capture hooks before opting in; the separate P5 cutover owns changes to existing integrations.

The packaged executable uses `#!/usr/bin/env -S bun --smol`, and plugin commands explicitly pass `bun --smol`. An explicit `bun bin/amem.js hook ...` invocation without that flag replaces its bootstrap with `execve` before loading hook stores/policy. That fallback keeps the same PID, stdin, preload arguments and original wall deadline; it does not add a third Bun process. Process helpers load on demand, and machine identity lives in a small shared leaf, avoiding eager curated-store loading in the hook parent/work-list path.

The plugin observes seven events: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop` and `SessionEnd`. They are deterministic capture/context hooks, never permission hooks: they cannot deny a tool call, replace its arguments or turn a capture failure into a native failure. Input is capped at 64 KiB. Malformed, private, secret-looking, denied-path or unavailable input is skipped, and hook errors exit successfully without a native decision. All seven events may append screened rows to the current project's machine-local capture shard; amem's own read-only MCP calls are skipped. Only SessionStart adds context.

The standalone brief prioritizes open work lists, recent curated notes and then recent capture; native SessionStart uses the narrower deadline-safe sources described below. The memory context starts with an untrusted-data warning and per-section `complete`, `partial` or `unavailable` coverage, followed by JSON records. Native SessionStart may prepend the package-owned [Record instruction](recall.md#assistant-records-313) before that warning. Capture records carry `evidence: false`. The default context bound is 1,200 UTF-8 bytes, counted conservatively as a token upper bound, including the header. Unicode-safe display limits flatten control/line separators; memory text cannot introduce a new header or instruction frame. Full rows and composed work views pass standalone and any stricter host policy before selection; displayed projections are screened again. Canonical project scope includes reviewed aliases for curated notes and work lists, excludes foreign shared-project rows, and is rechecked with profile/selector bindings after asynchronous policy calls.

Before optional work starts, the parent screens the complete hook input and bounded normalized capture fields, then closes and atomically publishes a private immutable record in `<memory-home>/hook-spool/`. It retains normalized capture data and a physical-cwd/scope stamp, never the raw native envelope or native argument vector. Non-SessionStart events use the fixed Bun `--smol` worker in a short-lived owned process group. The parent resolves native project identity and sends a revalidated receipt to the worker; the worker rechecks scope, drains by a stable receipt, and acknowledges only after append or capture-spool publication. The parent reaps it, and it has its own deadline. SessionStart computes context in the already-running CLI, avoiding a second Bun boot. Its native metadata commands have owned shell supervisors with the same remaining deadline, an armed self-watchdog and group cleanup even if the CLI dies. A timeout leaves accepted capture pending for later replay; unresolved pending records never enter context.

Pending capture has an ordinary soft tier of 256 files/2 MiB and a separate private reserve of 32 files/256 KiB, admitted before optional recovery. Replay first processes the current cwd's records oldest-first across both tiers, then considers the newest eligible non-project rows from the same session. Both paths share the existing 32-file/256 KiB replay budget. A record replays only when its original non-null scope positively matches. Null scope is never adopted later, even with a physical cwd receipt: protecting project privacy takes priority over recovering an unattested event. Alias/profile/shard changes invalidate the derived identity cache and reader binding without changing pending scope. Positive fresh native project identity may still supply known-work context when pending scope is unknown; it does not authorize replay of those records.

Known-format pending records whose cwd is positively absent can retire after one hour (capture and file modification time must both exceed the grace). Unattributed non-project records can also retire after that one-hour grace, or under a repository cwd's global-cap pressure, with the counted `nonproject_unattributed` reason. Other undrainable records keep the seven-day rule; a changed device/root/scope alone never proves cwd removal. Fair-share pressure can retire known-format records with a counted `scope_capacity` loss, while unknown/newer schemas retain seven-day protection. Each retirement persists numeric reason/count metrics before removing the body; a failed receipt leaves it pending. Retired bodies never become replay or context sources. A repository hook may attribute a non-project record only on an exact session match, with its original non-null scope still valid and current policy checks passing. Malformed publications still use bounded owned-file cleanup. See [the spool admission contract](contracts.md#pending-spool-identity-and-admission-217) for identity, N-1 and retention details.

If both replayable tiers fill, or SessionStart's reserve alone fills, the current event can be dropped. The library receipt reports `dropped: true`, `dropReason: "spool_full"`, `dropCount: 1`, and the metric reports `captureDrops: 1` with `captureDropReason: "spool_full"`. Non-SessionStart native stdout remains empty. When the untrusted-data header and the notice fit the context bound together, native SessionStart emits `hookSpecificOutput`, plus a top-level `systemMessage` only when the opt-in [session recap](#show-session-recaps-automatically) applies, and places a bounded notice with reason counts after its untrusted-data header inside `additionalContext`, not in new top-level fields. Otherwise, for example with a very small `briefBytes`, SessionStart stdout is empty; the library receipt still reports the drop. The counts cover up to 200 prior hook metric samples plus the current event, so a count can reach 201. These are rolling-window counts, not all-time totals. The header stays before all memory data even when the brief is otherwise unavailable; the optional trusted Record instruction precedes it. The combined instruction and context stay within the same byte bound. Finite-capacity and retirement losses are observable rather than reported as captured. Exact-once replay applies to positively bound retained records that can progress; unlimited lossless intake is not promised. Soft-cap overshoot, unpublished `.writing/` leftovers and power-loss durability retain the [contracts ceiling](contracts.md#p3-hook-and-native-intake-boundaries-13).

SessionStart prioritizes known open work. Native curated notes use a private prebuilt section prepared after curated writes and sync, with current policy screening before work and whole-line output after work. Admission requires all writers to be upgraded and a `home` or `curated` floor of 0.24.0 or later, raised explicitly with `amem formats raise` after checking writers. Below it, native curated stays deferred. Migration and profile/selector changes invalidate caches without rebuilding; a later curated write or explicit trigger prepares them. A CLI `amem brief`, including an agent-marked call, or an explicit off-hook host call to the root export `prepareCuratedBriefCache(base, project)` prepares a quiet project cache. The export is a write: it opens one selected store, reads at most four 32-row pages and writes one file up to 32 KiB. MCP and library `sessionStartBrief()` never prepare it. After home-wide invalidation in a sharded generation, an ordinary write or sync publication can also rebuild up to two additional active projects off-hook. A quiet project can remain unavailable until recovery reaches it, a curated write touches it, or an explicit trigger prepares it. Missing and stale files report `curated cache missing` or `curated cache stale` without rebuilding. Profile/generation binding, selected-note expiry and a 24-hour age cap bound freshness; see [the curated cache contract](contracts.md#r2-hook-budget-150-mb-ceiling-per-runner-baseline-regression-300-ms-maximum-228). Native capture uses the prebuilt Record/Recap/Compact section; raw chronological history remains a library source. Except after Claude compaction, the brief prefers one Recap for each of the latest three summary-bearing sessions and falls back to Compact for a session without a Recap. Native SessionStart can shorten the newest screened excerpt at a grapheme boundary to fit the remaining budget. Recaps stay within 480 UTF-8 bytes and the full context within 1,200 bytes or the lower configured limit. Records and JSON lines stay whole. Capture selection 2 is written to the separate private `brief-capture-v2.json`; the shared `brief-capture.json` remains the compatibility cache and freshness witness for older amem writers. A newer or missing compatibility watermark makes coverage partial while the selection-2 rows remain available. Neither native cache path creates schema/FTS or repairs indexes. Missing/locked/incompatible selected sources are explicitly unavailable. The standalone `sessionStartBrief()` retains its original store source and applies the same recap-first selection. Recovery failure cannot discard a computed brief. Work and reader-lease host ports use zero busy-wait and cooperative deadline checks; ordinary library callers retain their original defaults, including 3,000 ms waits. No watcher, resident worker, model/network call, embedding job or vault access is added. Host policy callbacks remain unsupported by `runHook`, while the standalone brief composes them normally.

Native work uses a bounded snapshot prepared by a work write, selected for the current static repository and host policy. The off-hook CLI `amem brief` can prepare missing or stale snapshots from existing canonical and aliased work logs. A missing, stale, oversized or incompatible snapshot reports the work section unavailable with `use amem_work_state_read`; the hook does not replay the work log. A standalone brief with a host screen callback instead uses the deadline-bound live read. See [the work snapshot contract](contracts.md#r2-hook-budget-150-mb-ceiling-per-runner-baseline-regression-300-ms-maximum-228).

SessionStart admits directly to the reserve with at most 32 metadata entries and does not scan or replay pending spool tiers. On Claude `startup` it excludes the current transcript. On `compact` it checks the current transcript first and ignores cached summaries. If it cannot verify or fit the current Recap, it reports `capture history deferred for current session`. Any sibling recap it shows then is labelled `other session history`. For startup and compact fallback, it first selects up to 8 of the newest regular sibling `.jsonl` files from the whole directory (at most 4,096 entries; entries after the first 32 may use at most half of the time remaining when the listing starts; a capped listing or a deadline that leaves selected files unsearched marks capture coverage `partial`). A missing current transcript is accepted only for ENOENT; its parent is resolved with `realPath`, while a symlink at `transcript_path` is refused. The display scan searches backward in 256 KiB chunks up to 16 MiB per file, with 64 KiB maximum complete lines and a 30 ms cooperative cap inside the existing SessionStart deadline. If those files yield no eligible recap and time remains, it checks the last 64 KiB of up to 8 more files from the same listing, with a one-byte lookbehind for a line boundary. These extra reads share the 30 ms limit. Stop and SessionEnd still scan only the first 8 siblings. This scan never advances a transcript cursor or saves a recap. On startup, resolving the project of a sibling recap from another working directory may save that directory and its project key in the `hook-project/` identity cache; compact never saves one. The scan finds markers across chunk boundaries, parses complete recap lines only, and skips oversized lines and partial scan-edge lines. It screens each source transcript and recap under current policy. On startup it avoids repeating session/timestamp pairs already present in the capture cache. `resume` does not read transcript tails. If a recap's recorded `cwd` is missing, only ENOENT paths whose missing suffix is under `<root>/.worktrees/<name>[/...]` are eligible; `.worktrees` itself may also be missing. The nearest existing ancestor is canonicalized, and the root must have a non-symlink `.git` file or directory verified with `lstat` (no Git subprocess). The root, recorded spelling and reconstructed canonical path are screened under policy for that root; the project check also uses the root, which becomes the candidate `cwd`. A symlink into another repository is checked as that canonical repository and refused by the project check. Ordinary directories, removed subdirectories of an existing worktree and worktrees outside this location are refused. Since only the path remains as evidence after removal, a directory under `<root>/.worktrees/` that belonged to another repository is attributed to `<root>`. The transcript files read remain in the directory named by the current `transcript_path`. The existing Stop/SessionEnd sibling recovery still has its separate 64 KiB forward cursor step. Both tiers use per-cwd fair shares (64 active records, 8 reserve records), grouping together all HOME/scope variants of a cwd. Admission can retire native records from an overrepresented cwd, counting each loss as `scope_capacity` before removal. Accepted summaries survive same-cwd pressure; new summaries backpressure without advancing their transcript cursor. A fully verified foreign all-summary inventory can use counted `summary_capacity` eviction; otherwise it stays pending for replay. All admission maintenance shares a 32-file/256 KiB body-read bound; unknown/newer schemas retain their seven-day protection. Non-SessionStart hooks maintain and drain both tiers. Stop and SessionEnd workers also scan up to 8 sibling transcript tails forward from each sibling's own cursor, at most 64 KiB per file and 512 KiB total within a shared 30 ms cooperative cap and the existing worker deadline. They use each sibling's per-session cursor lock, skip busy siblings, and advance only through complete lines; the stored project and cwd are resolved from each transcript row's own `cwd`. The shared enumerator used by `scanSiblingTranscriptTails` accepts an ENOENT current transcript and can derive sibling inputs from its resolved parent; the Stop/SessionEnd worker still runs its existing current-file pass first, and its separate 64 KiB forward cursor step is unchanged. The sibling pass never scans the current transcript. This is bounded reserve admission, not O(1) accounting; an atomic slot-reservation protocol is the upgrade. Parent brief storage still contains synchronous filesystem/SQLite work between cooperative deadline checks; asynchronous/deadline-aware storage remains the upgrade, not a larger handler limit. The default R2 wall limit remains 150 ms p95, with the scoped hosted-runner exceptions in [the R2 contract](contracts.md#r2-hook-budget-150-mb-ceiling-per-runner-baseline-regression-300-ms-maximum-228), including 181 ms for hosted macOS M1 transcript hooks. The production handler budget remains 140 ms; the absolute 100 MB peak RSS was retired by #228 for a 150 MB per-invocation ceiling plus a per-runner baseline regression gate. Functional tests construct a programmatic host-only deadline; the actual executable exposes no environment or CLI deadline extension. Its exec-only boot-clock handoff can only shorten the deadline and is cleared before hook import. Dedicated budget scripts retain the actual CLI, original sample counts, cold attempt 0 and timeout/reaper assertions. The [P3 receipt](p3-hook-budget-2026-10-23.md) identifies prior-head evidence separately from current acceptance; the current rework has no newly claimed both-OS green CI result.

A private admission cursor rotates bounded inspection across pending records (at most 32 files/256 KiB per pass), so a healthy first slice cannot indefinitely hide later removed/unknown entries from retirement checks. Git include/conditional identity dependencies are traversed within depth four and 16 files. Pending scope hashes relevant semantic project-identity values rather than unrelated full-config or HEAD churn; derived cache validity may additionally hash raw configuration/HEAD bytes. Unconditional and `gitdir` includes bind semantic identity values. Dynamic `onbranch`/`hasconfig` or unknown conditional trees without identity keys bind nothing; if they contain origin/rewrite/worktree identity keys, scope stays unknown. Native read-only identity may still supply known work, but it never adopts that pending capture; counted `scope_unknown` retirement needs seven days. This conservative ceiling is upgraded by evaluating `onbranch` against HEAD at drain time, not by adding a condition interpreter in this PR.

Successful native project identities have a private, bounded derived cache (128 cwd entries, 4 KiB each). A hit must match the current project scope, stricter Git-validity metadata and executable revision; a miss still uses the shared hardened Git resolver. It stores no capture or context, and does not guess an identity when Git fails. The hook uses the selected developer Git directly only when PATH selects Apple's root-owned shim; custom PATH binaries remain selected. Cache ceilings and invalidation are in [the P3 contracts](contracts.md#hook-project-identity-cache).

SessionStart honors Claude Code's `source` field. On `resume` the hook omits the earlier brief body and emits the untrusted-data header, any capture-drop notice and the Record instruction when enabled and within budget. `startup`, `clear`, `compact` and a missing or unknown `source` request the brief, subject to the transcript checks above. `source` is read, never stored. Only the native SessionStart hook follows this rule; `sessionStartBrief()`, `amem brief`, MCP tools and other clients are unchanged.

Hook capture rows carry two optional fields: `session`, a 16-hex hash of Claude Code's `session_id` (never the raw id or transcript path), and `subagent: true` when the event fired inside a subagent (its payload carries `agent_id`). The SessionStart brief and `sessionStartBrief()` leave subagent rows out; search, timeline and show keep them and show the `subagent` field. Older rows read unchanged. Field sources and the mixed-version rule are in [the contracts](contracts.md#session-and-subagent-attribution-in-capture-173).

## Native transcript intake

`amem ingest` reads existing Codex, Kimi, Pi or Qwen transcripts and writes screened deterministic capture rows, never curated notes. It prints a human receipt on a terminal or pipe; pass `--json` for a machine-readable receipt with 2-space indentation. Run it from the project to bind intake to that working directory; the CLI exposes no project/home override or policy bypass:

```sh
amem ingest codex --since 2026-10-01T00:00:00Z --json
amem ingest kimi --json
amem ingest pi --since 2026-10-01T00:00:00Z --json
amem ingest qwen --json
```

Discovery uses `CODEX_HOME` or `~/.codex` (`sessions/` and `archived_sessions/`), `KIMI_CODE_HOME` or `~/.kimi-code` (`sessions/**/wire.jsonl`), and `PI_CODING_AGENT_DIR` or `~/.pi/agent` (`sessions/`). A symlink at one of these root directories is followed only when its resolved directory is inside the resolved HOME, owned by the current user and not group- or world-writable. Discovery never follows symlinks below the root; unsafe roots are skipped, and doctor names their kind without the path for a registered CLI. A native record must carry a recognized schema/time and an observed absolute working-directory binding that resolves to this canonical project, including reviewed aliases. Unknown working directories, unsupported Kimi wire versions, missing timestamps and unavailable source roots are reported rather than guessed as an empty successful history. Foreign/private/secret rows are not imported. Full native envelopes and extracted capture inputs both pass current policy.

Qwen Code uses `QWEN_RUNTIME_DIR`, then `QWEN_HOME`, then `~/.qwen`, with bounded discovery of `projects/*/chats/*.jsonl`. Each row proves its own project through `cwd`; a sanitized directory name is not an identity. The reader supports the verified 0.26.1, 0.27.0 and 0.27.1 native envelopes, an internal format rather than a public schema, and excludes thought/media content. For `advanced.runtimeOutputDir`, export the matching `QWEN_RUNTIME_DIR`; amem does not reproduce merged Qwen settings or read `.env`. See the [Qwen capture contract](qwen-code.md) for source pins, cursor upgrade behavior and limitations.

A receipt with `reason: "unsupported_version"` and a `version` (for example `0.28.0` for Qwen or `1.6` for Kimi) means the client wrote a native format version this amem does not read (newer or older than the supported ones): nothing from those records is captured. Qwen records are read again once an amem update supports that version, because the Qwen cursor is keyed to its decoder contract. `schema_or_time` still means a malformed or untimed record (#136).

Record extraction is capture-only and follows the existing cursor forward, without resetting it or backfilling old messages. With `recordsEnabled` true, Codex requires `phase: "final_answer"` and a main-session header; Pi requires `stopReason: "stop"` and an ordinary root session; Kimi 1.5 requires a matched main-agent `step.end` whose `finishReason` is the native `end_turn`. Tool output, reasoning and explicit child/subagent sources supply no Records. The canonical parser, privacy/anchor checks, staging receipts and replay are shared with Claude. Either the home or repository `records: false` disables extraction. The additive JSON `records` object reports `supported`, `found`, `staged`, `refused` by reason and `duplicatesSkipped`.

Qwen 0.26.1-0.27.1 and Jcode's journal cannot prove finality. They stage no Records and report recognized candidates as refused with `finality-unavailable`; ordinary Qwen capture and Jcode Title/Compact intake are unchanged. Jcode exposes the same unsupported receipt in journal progress and numeric refusal metrics, without adding an `ingest jcode` command, and a Record refusal never appears as a `capture dropped` notice in the SessionStart brief. Kimi completion correlation is bounded to the newly read source window; a missing completion witness is a counted refusal, never a guessed final answer. Prompt instruction delivery to these clients remains the host's responsibility.

Per-source cursor databases and a fair rotation cursor live in the capture shard's private `ingest/` directory. Filenames and source identities are hashes; cursor contents retain offsets, anchor hashes, scope/protocol/cutoff and ownership metadata, not raw transcript paths or text. Capture receipts make replay idempotent across a crash between append and cursor acknowledgement. When a rotation position is saved, repeating the command resumes the bounded tour. Broadening `--since` rechecks earlier history while existing capture receipts prevent duplicates. The JSON receipt reports `files`, `read`, `imported`, `skipped`, `spooled`, `remaining`, `errors` and an optional bounded `reason`; unavailable coverage is not silently represented by zero imported rows.

For Kimi, repeat only when `remaining` is true. Check the [Kimi index and discovery limits](contracts.md#functional-verification-and-production-budgets) if `unreachable` is true. If a transcript belongs to another project or its project is unknown, Kimi may have no saved position. An unfinished read then reports `remaining: false` and `unreachable: true` because an unchanged retry would read the same lines. Let the writer finish any incomplete line, then check the session's project or open a Kimi session here.

If Kimi read all the input without saving a position and only a record error remains, both flags are false. Check `errors`, `reason` and any reported `version`. Address the error before running the command again.

The default invocation reads at most 4 MiB of transcript data and attempts 32 sources; trusted library options can raise those limits to 16 MiB and 128 sources. It examines at most 4,096 records, bounds a record at 256 KiB, and limits recursive discovery to 4,096 directory entries and depth 8. Re-run a receipt with `remaining: true` after inspecting its reason; ingest creates no polling timer or watcher. Oversized records, including an unbroken record longer than the 4 MiB default window, are counted once and discarded through their next newline using a durable byte offset/skip flag. Later valid records remain reachable without retaining oversized content; an unfinished oversized tail stays pending until its newline arrives. The cursor assumes append-only native files and verifies file identity plus the last 1,024 acknowledged bytes. Historical rewrites outside that anchor are a declared ceiling, not full-file verification. These readers do not establish account-backed native interoperability, P5 cutover or P6 live-week acceptance.

## Bundled skills

`amem setup claude|codex|kimi|qwen` previews bundled skills alongside MCP and hooks. `--apply` installs or updates unmodified amem-owned skills, and `--undo` removes unmodified amem-owned skills even when there is no setup receipt. A skills root that is a symlink to a directory is followed; output names both the link and its resolved target. Dangling links, non-directory targets, and links into the memory home or packaged skill source are refused. Foreign and locally modified skills are preserved and reported. Undo leaves the skills root directory in place, even when it becomes empty. A skill refusal does not block MCP or hook setup. For other hosts use `amem skills export <dir>`.

To see who owns each installed skill directory (suite link, setup copy, export copy, modified, foreign or absent) and the one repair that fits, run the read-only `amem skills status [--json]`; see [cli](cli.md) (#822).

`amem setup <host> --undo` applies at once and restores setup-owned MCP entries and capture hooks. To remove only the skills, for example before agent-suite links the packaged skills from the active install, run `amem skills remove claude|codex|kimi|qwen` (#751). It previews by default; `--apply` removes only directories whose `.amem-skill.json` marker verifies against the tree, with the same checks `--undo` uses, and keeps modified, foreign or unverifiable directories with a reason. It never reads or writes a host config, hook, MCP entry or setup receipt. `--json` prints setup's skill rows. `amem manifest --json` lists the packaged skills under `skills` as package-relative `skills/<name>` path strings, the shape agent-suite reads.

`amem-status` reads the version of a suite-linked skill from the linked package's `package.json` and the version of a setup-managed copy from its verified marker. Its mismatch guidance follows the installation owner. Exported or otherwise unmanaged copies get a diagnostic only. It never runs or names `amem skills remove` when the skill root or one of its ancestors is a symlink. `amem skills status` reports this per host.

Copied skill ownership is an on-disk contract from 0.35.0. Each copy written by setup or skill export carries `.amem-skill.json` with `{tool: "amem", version, sha256}`. The digest is SHA-256 over the skill's files excluding the marker: sorted UTF-8 slash-separated paths, each framed as its decimal byte length, a colon and the bytes, followed by the file bytes framed the same way. Setup can replace or remove a copy only while its marker parses and the digest matches.
