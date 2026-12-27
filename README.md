# agent-mem

Curated memory with append-only JSONL logs, a derived SQLite index, short- and long-term tiers, a typed graph, goals with leases, and git sync between machines. Extracted from [agent-hub](https://github.com/STAIxBWLB/agent-hub), with compatible storage and entry IDs.

<!-- facts:version -->
Version: 0.70.0. Requires Bun 1.5.0 or later; runtime dependencies: @staix/cli-output, @staix/mcp-stdio.
<!-- /facts:version -->

## Quick start

Choose one installation method. The npm package, Claude plugin and Suite require Bun 1.5.0 or newer. On macOS arm64 and Linux x64, the [standalone release executable](docs/cli.md#release-executable) can run MCP without a separate Bun install.

### Standalone install

Keep the directory printed by `bun pm bin -g` on `PATH` in new shells.

```sh
bun add -g @staix/agent-mem
amem --version
```

### Install with asuite

With [Agent Suite](https://github.com/STAIxBWLB/agent-suite#install) on macOS or Linux, preview the selection, then install and check which executable your shell finds.

```sh
export PATH="$HOME/.local/bin:$PATH"
asuite install amem --dry-run
asuite install amem
command -v amem
amem --version
```

Keep `$HOME/.local/bin` on `PATH`. Check `command -v amem` and compare `amem --version` with `asuite list`. If the installer kept a standalone copy, check its owner before switching. Use `asuite update amem` for the Suite-managed copy.

For [optional host setup](docs/setup.md#install-the-cli), sync the MCP entry with `asuite sync` before using `amem setup` for capture hooks.

### Standalone host setup

For hosts managed directly by `amem`, preview all targets and apply the one you want.

```sh
amem setup all
amem setup claude --apply
```

Replace `claude` with `codex`, `kimi`, `pi`, `qwen`, `jcode`, `opencode` or `gemini` for that client. The default command shows a read-only plan; `--apply` writes it without an interactive prompt. Complete the client's own hook-trust review when prompted.

Agents can submit pending memory candidates through MCP. Review each candidate with the CLI; acceptance and rejection recheck the configured policy and record the caller's actor and peer:

```sh
amem review list
amem review accept CANDIDATE_ID  # or: amem review reject CANDIDATE_ID
```

Replace `CANDIDATE_ID` with an id from the list. MCP remains proposal-only: it never accepts a candidate or writes a curated note.

Claude's registered hooks capture events during the session. The configured Codex/Kimi/Qwen SessionEnd hooks and Pi shutdown extension ingest transcript tails incrementally. Gemini's SessionEnd hook replays the session file when it changes or the capture database needs to be repopulated. If those integrations are unavailable, run `amem ingest codex` (or `kimi` / `pi` / `qwen` / `gemini`) after each session, then repeat the review loop. The [setup section](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/setup.md#setup--plugin) describes the registration and native trust steps.

From a checkout, install development dependencies with `bun install` and run `bun src/cli.ts --help`.

## Commands

| Area | Commands | Details |
| --- | --- | --- |
| Setup and hooks | `amem setup <client> [--apply\|--undo\|--retire-receipt]`, `amem ingest <client>`, `amem completion <shell>` | [docs/setup.md](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/setup.md) |
| Notes and review | `amem note add`, `amem review list\|accept\|reject\|walk\|decide\|targets`, `amem decay --propose`, `amem consolidate`, `amem vault-candidates`, `amem vault-promote` | [docs/cli.md](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/cli.md), [docs/recall.md](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/recall.md) |
| Read and search | `amem list`, `amem search`, `amem show`, `amem graph`, `amem brief`, `amem eval` | [docs/cli.md](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/cli.md), [docs/recall.md](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/recall.md) |
| Health | `amem status`, `amem doctor`, `amem capacity`, `amem projects`, `amem usage`, `amem gc`, `amem config show\|set` | [docs/cli.md](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/cli.md), [docs/configuration.md](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/configuration.md) |
| Sync and migration | `amem sync`, `amem migrate`, `amem prune`, `amem formats raise` | [docs/sync.md](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/sync.md), [docs/curated-shard-migration.md](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/curated-shard-migration.md) |
| Console | `amem setup console`, plugin for <!-- facts:console-pin -->`@staix/agent-console` 0.1.3<!-- /facts:console-pin --> | [docs/cli.md](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/cli.md#console-acon) |

Bundled amem skills are previewed and installed alongside supported client setup. For other hosts, use `amem skills export <dir>`; see [setup](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/setup.md) and [CLI](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/cli.md).

Run `amem --help` or `amem <command> --help` for every option.

Curated notes can carry an optional [writer-session key](docs/contracts.md#note-session-attribution-722).

## MCP tools

Run `amem mcp --skills` to opt in to [serving bundled skills over MCP](docs/contracts.md#mcp-skills-pilot).

<!-- facts:mcp-tools -->
12 tools, generated from `MCP_TOOLS` in `src/mcp.ts`:

| Tool | Read-only | Purpose |
| --- | --- | --- |
| `amem_search` | yes | Search screened memory in this project. |
| `amem_evidence` | yes | Return a bounded bundle of cited, live curated entries for a question. |
| `amem_show` | yes | Show a screened memory entry in this project by its exact id or unique prefix. |
| `amem_timeline` | yes | Read screened memory near an entry or time in this project. |
| `amem_brief` | yes | Read an intent/path-scoped brief of live public memory, ranked by requested-node matches up to three; fails lead among equal matches, followed by one-hop neighbours. |
| `amem_graph` | yes | Read the screened curated-memory neighbourhood. |
| `amem_work_state_read` | yes | Read project work lists; closed lists/items can be included explicitly. |
| `amem_work_state_write` | no | Append scalar project work-list fields; null clears, task selects an item, list status done closes. |
| `amem_remember` | no | Propose a memory candidate (text, optional kind/title/topic), or kind=fail with approach, symptom, cause, evidenceRefs and retryWhen. |
| `amem_correct` | no | Propose a correction to an exact curated entry id visible in this project. |
| `amem_vault_candidates` | yes | List screened durable curated notes for review before moving them to a vault. |
| `amem_capacity` | yes | Read this machine's bounded capture capacity proposal; applying it requires the matching CLI preview and `--confirm`. |
<!-- /facts:mcp-tools -->

## Docs

- [Setup, hooks and native intake](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/setup.md), with the per-client pages for [Jcode](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/jcode.md), [Qwen Code](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/qwen-code.md), [Gemini CLI](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/gemini-cli.md), [OpenCode](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/opencode.md) and [Antigravity](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/antigravity.md)
- [CLI reference](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/cli.md): configuration and privacy policy, review, console, capture and search, repo scope, project shards, doctor, library, session MCP
- [Recall, consolidation and records](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/recall.md)
- [Generation migration, prune and sync placement](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/sync.md), [curated shard migration](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/curated-shard-migration.md)
- [Measure placement lock waits with `SyncProgress`](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/sync.md#observing-placement-lock-waits-from-a-host)
- [Contracts](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/contracts.md) and [purging a leaked entry](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/purge.md)
- [Development and publishing](https://github.com/STAIxBWLB/agent-mem/blob/main/docs/development.md)

License: MIT.
