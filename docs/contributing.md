# Contributing to agent-mem

[AGENTS.md](../AGENTS.md) lists the checks and boundaries for every change. The procedures below apply to the named tasks.

## Commands and verification

### Remote runs

For `dot remote run` or `dot remote verify` on dgx02, take one slot per worktree up to the `max_runs` reported by `dot remote status`. Announce the slot in an `[FYI]` hub message before starting.

### Refusal messages

Name commands and options from `COMMANDS`. The refusal inventory checks those names, and CI rejects additions to `scripts/refusal-inventory.baseline.json`. Run `bun scripts/refusal-inventory.ts --base <sha>` locally with the full 40-character commit SHA of the PR base to check both the messages and baseline growth. Omitting `--base` skips the growth check.

For a refusal requiring external action or a decision, add a source-adjacent comment of the form `refusal-by-design: operator-knowledge|world-action|human-authority <reason>`. Choose the applicable category.

### Instruction budget

After changing `AGENTS.md`, run this from the repository root. Count both managed ranges including their marker lines and final newlines. Spacing outside them belongs to the project. The whole file must fit in 12,000 bytes.

```sh
wc -c < AGENTS.md
python3 - <<'PY'
from pathlib import Path

root = Path("AGENTS.md").read_bytes()
managed = 0
for tag in (b"AGENT_HUB", b"AGENT_HUB_SPECS"):
    start = b"<!-- " + tag + b":BEGIN "
    end = b"<!-- " + tag + b":END -->\n"
    if root.count(start) != 1 or root.count(end) != 1:
        raise SystemExit("Missing or duplicate managed marker")
    first = root.index(start)
    size = root.index(end, first) + len(end) - first
    managed += size
    print(tag.decode(), size)

print("managed", managed, "project", len(root) - managed, "total", len(root))
if len(root) > 12000:
    raise SystemExit("Instruction budget check failed")
PY
```

## Conventions and structure

- Pin exactly two runtime dependencies, `@staix/cli-output` at 0.1.6 and `@staix/mcp-stdio` at 1.2.1. In `src/`, import only these packages, Node built-ins, `bun:sqlite` and relative files within `src/`. Keep both packages off write paths, including transitive imports.
- Keep CLI formatting in `*-text.ts` presentation modules and MCP transport in the stdio adapter. Run the boundary check after changes.
- Keep `README.md` to the overview, install, quick start, short command overview and links. Put command details, procedures, contracts and rationale in `docs/`.

## Host integration

### Runtime dependencies

Treat every runtime dependency change as host-facing. Match the exact `@staix/cli-output` version pinned by agent-hub and vault-mem. When the pin moves, use `hub_task_handoff` in the same release cycle to ask both projects to raise it to the same version.

### Host compatibility

- Across agent-mem minor releases preserve the root and `./platform` exports that vault-mem, agent-review and agent-hub import. Keep the original agent-hub schema name for existing stores.
- Before recording vault links, require every host sharing the memory home to run a P2 vault-link-capable version (0.4.0 or later). Require an exact pin or a bounded range with a lower bound of at least 0.4.0 and a host API check at load. Recheck support when changing a host pin or range. See [Generation-only vault links](contracts.md#generation-only-vault-links) for the host import path and compatibility checks.

## Pull requests

For PR titles, bodies and commit messages, use `Refs #N` or "stays open" for issues that should remain open. Unless the PR should close the issue, never put `close`, `closes`, `closed`, `fix`, `fixes`, `fixed`, `resolve`, `resolves` or `resolved` directly before `#N` or `owner/repo#N`, even in a negation.

## Releasing

### Release order

Release agent-mem first, then vault-mem and agent-review, then agent-hub. Raise a consumer's dependency floor only in its own PR after publishing the required agent-mem release.

### CHANGELOG and compatibility

- In `CHANGELOG.md` use `#N` only for agent-mem issues and PRs, `agent-hub#N` for agent-hub issues and PRs and `task N` for board tasks. Preserve past entries.
- Count N-1 by minor line. Use the latest published plain patch of the preceding minor in the same major. At minor 0 use the highest plain release of the preceding major.
- State `Compatibility with N-1 (<version>)` per surface only in minor-release entries. Patch releases keep their minor line's N-1 and add no N-1 line. Ship a minor release if that compatibility cannot be kept.

### Release checks

1. Before tagging, write the version's `## <version>` section in `CHANGELOG.md`. Run `bun run check:docs --require-fresh`. Recheck each stale document against the current `origin/main` commit. Set its `verifiedAgainst` in `docs/verified.json` to that commit, never a branch commit, in a PR merged before the tag.
2. Before publication, require the release workflow's successful identical-tree `check` proof with both OS gates. Keep the version, main ancestry, CHANGELOG, manifest, typecheck, boundary and pack gates. Manual release dispatch is proof-only and must never publish. Do not move a release tag while its run is active.
3. After release, read back the published version with a cache-busting registry request. Do not use `npm view` for this check. Read back the Release body.

After npm publication and Release notes, native runners produce `amem-v<version>-<target>.tar.gz` and `amem-v<version>-<target>.sha256`. The release job checks the archive's sole member, its SHA-256 and the extracted executable's version before uploading. The upload job rechecks the same frozen tag object. The read-only release dispatch never uploads assets. To verify packaging without publishing, run `bash scripts/package-amem-executable.sh <target> <output-directory>` on the matching architecture.

Read [Release gate reuse](contracts.md#release-gate-reuse-302) when changing this workflow or investigating a reuse refusal.

## Storage invariants

- Resolve paths through the shared `realPath`. Never call `realpathSync` directly.
- The curated index filename comes from `indexFileName` in `src/memory/index-file.ts` (#199).
- Keep the sole floor writer in `src/memory/formats-raise.ts`. See [Versions on one machine](contracts.md#versions-on-one-machine-199).

## CLI and policy boundaries

### Session identity and input

- Keep actor identity out of new `NoteEntry` fields, source enums and body lines. See [contracts.md](contracts.md) for displayed-actor derivation and the authorization boundary.
- Keep `review decide` as the non-interactive form of `review walk`. Do not require a generic stdin TTY.

### Reads and writes

- Match marked CLI read options against the startup-bound MCP handlers `amem_search`, `amem_show`, `amem_timeline`, `amem_graph`, `amem_vault_candidates` and `amem_capacity`. Use the configured policy screen for the output of any other marked read through the person handler.
- Apply the standalone policy in the memory home's `amem.config.json` (secrets, personal data, PII patterns and deny paths). Only a repository's `.amem/config` may narrow it. Keep host privacy policy out of this package. Import and promotion retain the secret screen. Sync screens the rows it would actually publish. Continue accepting `--policy-free` without bypassing the screen.
- Never write curated notes or goals from `amem mcp`, `amem hook <event>` or `amem ingest <codex|kimi|pi|qwen|opencode|gemini|agy>`. Keep the MCP read telemetry sample content-free (#485).

### Memory home

Use `memoryHome()` to select storage in this order.

1. Use `AMEM_HOME` when set.
2. Follow the `home` pointer in the default home's `amem.config.json`. Only the pointer comes from this file when it redirects storage. Read policy keys from the file inside the selected home.
3. Fall back to the default home, `$AGENTHUB_HOME/memory` or, when unset, `~/.agenthub/memory`.
