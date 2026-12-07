---
name: amem-status
description: Diagnose amem installation, capture, storage and sync health in a read-only report. Use when asked to check amem health, setup drift, capture freshness or sync status.
---

# amem status

Read `references/amem-adapter.md`; when running from a checkout or plugin source, fall back to `../_shared/amem-adapter.md`.

- Compare `amem --version` with the installed skill versions and inspect `which -a amem` for PATH collisions. Run `amem skills status --json` (add `--workspace <project dir>` for agy project scope) and report each row's `owner`, `version` and `versionSource` as given; do not infer ownership from the file system. Say that `suite-link` ownership is inferred (`ownerEvidence: "inferred"`). Report a `linkedRoot` as a skill root that asuite sync skips. When a row has a `linkedRoot` (the skill root or an ancestor under HOME is a symlink), never run or name `amem skills remove` for it; report the path. Take repair commands only from a row's `repair`; rows without one get none. If the command is unavailable, report skill ownership as unavailable, not healthy.
- Run `amem status --json`, `amem doctor --json`, `amem capacity --json` and `amem sync --status --json`. Summarize resolved home, generation and shard migration, pending candidates and expiry warnings, capture freshness and drops, brief token cost, index comparison, reader leases, policy, setup drift and placement writer verification when present. Report unavailable checks and errors explicitly.
- Group findings by urgency and provide at most one highest-priority repair command at the end. Do not execute a repair in this skill.
