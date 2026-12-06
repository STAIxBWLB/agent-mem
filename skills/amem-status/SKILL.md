---
name: amem-status
description: Diagnose amem installation, capture, storage and sync health in a read-only report. Use when asked to check amem health, setup drift, capture freshness or sync status.
---

# amem status

Read `references/amem-adapter.md`; when running from a checkout or plugin source, fall back to `../_shared/amem-adapter.md`.

- Compare `amem --version` with the installed skill version and inspect `which -a amem` for PATH collisions. Classify each installed `amem-status` skill directory and report where its version comes from:
  - **asuite link**: verify that the skill directory is a symlink resolving into `skills/amem-status` in an `@staix/agent-mem` package under `<suite home>/pkgs/amem/`. Use `AGENT_SUITE_HOME` when set, otherwise `<agent-hub home>/suite` (default `~/.agenthub/suite`). Read the version from the linked package's `package.json` and report "linked by asuite". On a mismatch, use `which -a amem` to identify a PATH collision. For a suite repair, name `asuite sync --tools amem --apply`, or for agy name `asuite sync --tools amem --hosts agy --workspace <project dir> --apply`.
  - **marker copy**: for Claude, Codex, Kimi or Qwen, verify that the real skill directory is under the skill root used by `amem setup` and that its `.amem-skill.json` has `tool: "amem"`, a readable version and a SHA-256 digest matching the skill tree. Exclude the marker, sort slash-separated paths, then hash each UTF-8 path and its file bytes in that order, prefixing each with its decimal byte length and a colon. Report the marker version. For a mismatch in a setup-managed copy, name `amem setup <host> --apply`.
  - **unmanaged**: use this for an exported copy, a foreign directory, an unreadable marker or package, or an install whose owner cannot be established. Report the reason and the version when it can be verified, otherwise report it as unknown. Omit repair commands for this directory.
  - Report missing commands as unavailable, not healthy.
- Run `amem status --json`, `amem doctor --json`, `amem capacity --json` and `amem sync --status --json`. Summarize resolved home, generation and shard migration, pending candidates and expiry warnings, capture freshness and drops, brief token cost, index comparison, reader leases, policy, setup drift and placement writer verification when present. Report unavailable checks and errors explicitly.
- Group findings by urgency and provide at most one highest-priority repair command at the end. Do not execute a repair in this skill.
