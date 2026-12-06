---
name: amem-status
description: Diagnose amem installation, capture, storage and sync health in a read-only report. Use when asked to check amem health, setup drift, capture freshness or sync status.
---

# amem status

Read `references/amem-adapter.md`; when running from a checkout or plugin source, fall back to `../_shared/amem-adapter.md`.

- Compare `amem --version` with the installed skill version and inspect `which -a amem` for PATH collisions. Classify each installed `amem-status` skill directory by its owner:
  - **asuite link**: a symlink whose target passes through agent-suite's package directory (`<suite home>/pkgs/amem/current/`, default `~/.agenthub/suite`) and whose resolved path lies under the `skills/` directory of an `@staix/agent-mem` package. A link elsewhere, even into an `@staix/agent-mem` package, is foreign: report it as unknown. Its version is `version` in the package's `package.json`, two levels above `skills/<name>`; report "linked by asuite" once the preview `asuite sync --tools amem` (no `--apply`) accepts the link, because suite sync refuses a link it did not make; if it refuses, report unknown. A missing marker is expected here. If that version differs from `amem --version`, another `amem` precedes it on PATH or asuite has not synced: name `asuite sync --tools amem --apply` (add `--workspace <project>` for an Antigravity project skill) or the PATH fix, never `amem setup <host> --apply`.
  - **marker copy**: a real directory with `.amem-skill.json`; compare its version as before and repair with `amem setup <host> --apply`. If the host's MCP entry is suite-managed, the copy predates the handover: and the host's skill root is not itself a symlink (suite sync skips a linked root, so removal would leave no skills), name `amem skills remove <host> --apply`, then `asuite sync --tools amem --apply`.
  - **unknown**: neither case applies (a foreign directory, an unreadable marker or package). Report the version as unknown with the reason, not healthy.
  - Report missing commands as unavailable, not healthy.
- Run `amem status --json`, `amem doctor --json`, `amem capacity --json` and `amem sync --status --json`. Summarize resolved home, generation and shard migration, pending candidates and expiry warnings, capture freshness and drops, brief token cost, index comparison, reader leases, policy, setup drift and placement writer verification when present. Report unavailable checks and errors explicitly.
- Group findings by urgency and provide at most one highest-priority repair command at the end. Do not execute a repair in this skill.
