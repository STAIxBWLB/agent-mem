---
name: amem-review
description: Review and consolidate amem candidates, recheck notes and prepare scoped promotion. Use when asked to curate amem candidates, review stale project memory or promote an amem note.
---

# amem review

Read `references/amem-adapter.md`; when running from a checkout or plugin source, fall back to `../_shared/amem-adapter.md`.

- Run `amem consolidate --json` to queue deterministic project-local candidates, including eligible recent capture records. Candidates are not evidence or curated notes.
- Inspect `amem review list --json`, then use the full candidate ID with `amem review decide <id> accept|reject|defer --json`. Inspect the preview, including `overlaps` and `originRecheck`, before repeating the decision with `--confirm`. Alternatively use `amem review walk` in a terminal.
- Use `amem review targets --json` for recheck priorities and `amem decay --propose` to queue unused-injection candidates. `amem decay --apply` previews exact revisions; add `--confirm` only after review. `amem dedupe` previews reconciliation; `--apply` writes it.
- For repository promotion, preview `amem promote <id> --to repo`, inspect the screened line and repository visibility, then add `--confirm`; a public or unverified repository also needs `--confirm-public` and the ID prefix. Use `amem repo status` and preview `amem repo attributes` before `--confirm`.

## Preserve notes in a personal vault

- Use `amem_vault_candidates` or `amem vault-candidates` to list candidates. With vmem 0.26.2 or later on PATH, run `amem vault-promote` to see short IDs, vaults and suggested values. Agent sessions stay in the current project.
- Preview up to 20 notes with `amem vault-promote --select <prefix>,<prefix> --vault <vault> --domain <domain> --topics <topics> --log-project <project>`. Check the log project against the registry shown in the preview or use `-` for no project. Add `--json` to read the full preview.
- Inspect each action, path and issue. For an existing note, use `--item <prefix>:action=link:<note>` and preview again. Once authorized, run the printed `amem vault-promote --confirm <plan-id>` once for the reviewed plan.
- Check each note, link and log event with `amem vault-promote --result <plan-id>`. This check writes nothing. If interrupted or partially complete, check the result first and follow each item's next step. Retry the same plan only when indicated. Preserving a note leaves the original readable in amem and does not change capture retention.
