# AGENTS.md background

사람용 해설본. 에이전트 지시 정본: `AGENTS.md`. 절 번호는 정본과 같다.

## Pull requests

Draft PRs defer macOS tests and measurements to the ready-for-review run. The required macOS aggregate fails with `macOS deferred` while deferred, preventing a draft run from satisfying the merge gate. This follows the owner-approved #402 contract of 2026-11-14 to reduce macOS runner demand.

Since #1122 the PR stays a draft through CI, the AREV record and the hub approval, and the configured conductor or the person readies it at the approved head. `.agenthub/sdlc.toml` does not set `github_review = "arev"`, so a PR readied before the approval also asks for a separate GitHub approval, and AREV is a record rather than a session that can merge. Setting `github_review` is a person decision.

## Commands and verification

Agents working in this repository run only the typecheck, boundary check, the test files their change affects and `npm pack --dry-run` before reporting a change (#502). The full suite is about 365 files and roughly 43 minutes serial on Linux, and CI already runs it on both operating systems as a merge gate. In one test-only PR, a local full run held this repository's heavy slot for over 30 minutes while other heavy work waited. A local or remote full run is kept for when CI cannot run or a reviewer asks for it. Implement tasks that touch the CLI and policy boundary, a privacy screen or a storage format have their plan reviewed before code is written. Of 34 recently approved board tasks, 14 needed rework over 25 change-request rounds, and most review-loop time went to three tasks whose findings were acceptance-criteria readings and privacy-boundary gaps a plan review catches early. Each rejected round also costs an Ubuntu CI run of about 60 runner minutes.

## Scope and sessions

On 2026-10-17 claude-mem's Chroma held 4.0 GB RSS for 11 hours and blocked heavy-job admission. This was the context for the #13 resource limits.

As of 2026-12-07 agent-mem and its three consumers shipped on separate cycles. `asuite update` installed them together, selecting the newest agent-mem allowed by each consumer. The ranges were `>=0.33.0 <1.0.0` for vault-mem, `>=0.40.0 <1.0.0` for agent-review and `>=0.50.0 <1.0.0` for agent-hub.

## agent-hub coordination

The 2026-10-25 owner decision gave this repository its own hub at its real path. The `AGENT_HUB` block from `ahub init` binds the project. The CLI refuses `ahub init` and `ahub up` in agent shells.

## Merging

The 2026-10-25 owner decision delegated the merge to the approving reviewer (agent-hub#786). With AREV as the reviewer the approver is a review record, not a session, so #1122 moved the duty to the configured conductor or the person and added the `arev gate` condition; the codex-connector review source is no longer part of the gate. Automatic branch deletion was off here (`delete_branch_on_merge`).

## Releasing

The tag workflow rejects stale documentation stamps.

## Things agents get wrong

- The 2026-10-16 extraction contract kept the agent-hub schema, hash and path conventions so existing stores would remain readable.
- On 2026-10-24 PR #36 closed shard design issue #15 while T3 was still open. GitHub recognized the closing keyword even in a negated statement. The pinned `closing-refs` workflow checks PRs here.
- On 2026-11-17 declining a staged task excluded its owner and stalled the task between steps.

## 변경 이력

- 2026-12-21: #1122 aligned §Pull requests and §Merging with the AREV review flow. A PR is readied at the approved head, and the configured conductor or the person merges once both required checks and the `arev gate` pass; the `github_review` setting stayed a person decision.
- 2026-12-17: #952 moved procedures, including the refusal baseline check, to [contributing.md](contributing.md) and the history here. Review clarified the merge duty and the instruction budget check. Both managed blocks stayed unchanged.
- 2026-11-27: #587 added the exact mcp-stdio pin at the stdio transport boundary. Writer pins continue to cover only agent-mem source.

- 2026-11-14: Added the draft-first PR flow and ready-for-review handoff in #402.
- 2026-11-14: The dgx02 remote slot cap now points to `dot remote status` `max_runs` (5 at the time) instead of a fixed 3, which had held back a verification in tasks 251/252.
- 2026-11-16: #431 removed the agent actor gates (read allowlist, sync-placement activation, history reads, brief cache, model consolidation, review walk refusal) and replaced the person-only `formats.json` rule with `amem formats raise`.
- 2026-11-20: #502 replaced the local full-suite completion check with the affected test files (CI holds the full suite) and added plan review before boundary, privacy-screen or storage-format changes; rationale in §Commands and verification above.
- 2026-11-20: #514 added the README-overview rule to §Conventions and structure; the #502 rationale moved here from README §Development.
- 2026-11-21: #538 permits a checked host API range for vault-link-capable hosts while retaining the P2 minimum.
- 2026-11-24: Added the host-facing dependency rule to §Things agents get wrong. agent-hub 0.46.0's recovery package checked agent-mem's declared dependencies and refused 0.37.0 after its first dependency was added, so `ahub upgrade` failed (agent-hub#1664). One shared `@staix/cli-output` version across amem, agent-hub and vault-mem also keeps a single installed copy.
