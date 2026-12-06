---
name: amem-status
description: Diagnose amem installation, capture, storage and sync health in a read-only report. Use when asked to check amem health, setup drift, capture freshness or sync status.
---

# amem status

Read `references/amem-adapter.md`; when running from a checkout or plugin source, fall back to `../_shared/amem-adapter.md`.

- Compare `amem --version` with the installed skill version and inspect `which -a amem` for PATH collisions. Classify each installed `amem-status` skill directory and report where its version comes from:
  - **asuite link**: a symlink whose target resolves through `<suite home>/pkgs/amem/` (default `~/.agenthub/suite`) into the `skills/` directory of an `@staix/agent-mem` package. The version is `version` in that package's `package.json`, two levels above `skills/<name>`; report "linked by asuite". A missing marker is expected. On a mismatch with `amem --version`, name `asuite sync --tools amem --apply` (for agy, `asuite sync --tools amem --hosts agy --workspace <project dir> --apply`) or the PATH fix, never `amem setup <host> --apply`.
  - **marker copy**: a real directory with a valid `.amem-skill.json` (`{tool: "amem", version, sha256}`) whose digest matches the tree, under a host that `amem setup` manages (claude, codex, kimi, qwen). A modified copy or an invalid marker is unmanaged: report the reason. Compare the version; repair with `amem setup <host> --apply`.
  - **unmanaged**: anything else, including copies from `amem skills export`, a foreign directory or an unreadable marker or package. Report the version as unknown with the reason and name no repair command.
  - Never run `amem skills remove` when the skill root or an ancestor under HOME is a symlink; report the path.
  - Report missing commands as unavailable, not healthy.
- Run `amem status --json`, `amem doctor --json`, `amem capacity --json` and `amem sync --status --json`. Summarize resolved home, generation and shard migration, pending candidates and expiry warnings, capture freshness and drops, brief token cost, index comparison, reader leases, policy, setup drift and placement writer verification when present. Report unavailable checks and errors explicitly.
- Group findings by urgency and provide at most one highest-priority repair command at the end. Do not execute a repair in this skill.
