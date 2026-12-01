# In-process hook capture drain

Refs #698. Design only. **No-go with the current synchronous storage path.** A one-row hook spool budget limits how much replay starts. It cannot bound one SQLite or filesystem call. Moving that work into the hook would remove the parent's ability to return while a worker is stuck. #698 and AC2 stay open pending the owner's decision.

## Deadline and synchronous calls

The installed handler has a 140 ms budget. `hookWorker` retains 25 ms for cleanup, races work against a timer, kills its owned process group when necessary, and gives a stuck worker a bounded reap window. An in-process timer cannot run while JavaScript is blocked in native code. The drain's remaining-time check occurs before each eligible row. It cannot interrupt any operation already running. See [hook deadline and worker](../src/hooks.ts#L185).

| Step | Available bound | Worst case for one call |
|---|---|---|
| Project identity and scope | Keep the existing owned native Git supervisor and deadline. Scope validation limits individual control-file reads and checks physical paths and ownership. | A synchronous file lookup, open or read can block for the filesystem's duration. A Git subprocess deadline does not cover that call. |
| Spool inventory, claim and cleanup | Limit to one current row, keep the existing bytes and directory-entry caps, refuse an incomplete inventory, and check the deadline before claiming or acknowledging. | One synchronous directory read, metadata check, record read, rename or unlink has no hook-level millisecond bound. Inventory includes both active and reserve tiers even with a one-row replay budget. |
| Lifecycle, configuration and policy | Validate and screen before writing using current scope, aliases, lifecycle and configured policy. Check time between these steps. Exclude host callbacks, which have no owned termination contract. | Lifecycle/configuration reads and one full screen pass are indivisible from the deadline's perspective. Input limits cap work volume and do not provide a wall-time guarantee. |
| SQLite open, schema and lock contention | Use `busyTimeoutMs: 0` for the primary capture handle to avoid busy-handler sleep on the main DB. A warm-only design would also need to exclude schema/index repair and legacy migration. | Zero SQLite busy wait provides no bound for one open, PRAGMA, DDL or transaction call. The legacy migration can open a second handle with a 25 ms busy timeout per wait. FTS construction can scan history. |
| Capture insert, older spool drain, retention and close | The append transaction is atomic. The capture store has its own spool replay (up to 1,000 lines and a byte limit), and eviction checks elapsed time between bounded batches. Splitting the hook replay budget does not shrink these inner operations. | One SQLite statement or transaction remains synchronous, including inserting into indexes and running triggers. A commit or close may wait on native I/O. Wrapper deadline checks cannot interrupt it. |
| File publication and SQLite durability | Retain existing write-and-rename publication and WAL transactions. Do not add a per-row sync or weaken the current durability settings to meet the benchmark. | A synchronous write, rename or SQLite VFS sync can stall for the storage device's duration. There is no finite application deadline for a sync already in the kernel. |
| Transcript input and cursor | Exclude transcript reading from the candidate. The existing scanner caps the tail bytes, checks work time between records and advances its cursor only past accounted work. | One synchronous transcript read or cursor commit has no deadline bound. The scan budget is not a safe in-process kill replacement. |

Source paths: [hook spool inventory and replay](../src/hook-spool.ts#L88), [claim and decode](../src/hook-spool.ts#L380), [capture replay](../src/hook-spool.ts#L873), [capture store open](../src/memory/capture.ts#L305), [secondary spool publication](../src/memory/capture.ts#L395), [append](../src/memory/capture.ts#L460), [capture spool drain](../src/memory/capture.ts#L525), [retention](../src/memory/capture.ts#L647), [policy](../src/memory/policy.ts#L235), [lifecycle](../src/memory/lifecycle.ts#L27) and [transcript read](../src/hook-transcript.ts#L119).

## Failure and replay

1. Stage the normalized input using the existing owned publication. Before a claim, insufficient time or uncertainty leaves that publication pending. Any fallback to the worker must occur before ownership of the replay attempt has changed.
2. Claim with the existing rename and identity checks. Revalidate scope, configured policy and lifecycle. On transient failure after the claim, leave the claim for replay. A follow-up drain can reclaim it. Policy or lifecycle retirement keeps its existing quarantine or counted reason. A timeout is not a policy retirement or a drop.
3. Pass the stable record digest into `CaptureStore.append`. A contention fallback keeps an immutable capture-spool publication. A committed write and a failed acknowledgement can coexist. The unique receipt-derived row key makes the replay idempotent across that window. Recheck ownership before unlinking the hook claim. Do not invent a second acknowledgement path.
4. A caught JS error remains fail-open without native output. Cancellation cannot be reported while a synchronous call is blocked. A killed or deferred worker that did not acknowledge a capture leaves it pending under the existing counted-never-dropped rule. The in-process version cannot preserve the same return-time guarantee today.

## Candidate scope and RSS gate

Consider only `PreToolUse`, `PostToolUse` and `UserPromptSubmit` with standalone policy, one eligible current record and no other backlog or uncertain ownership. Leave `SessionStart` on its existing context path and leave `Stop` and `SessionEnd` on the isolated transcript path. Keep the current host callback behavior. Multiple rows, capture-store backlog, migration, possible eviction, contention or uncertain work would require the existing worker path before a claim. These restrictions improve the workload envelope. They leave the one-call blocking limit unresolved and can also reduce how often the fast path is available.

Loading SQLite, capture code, the page cache and FTS machinery in the parent is an added parent RSS cost. Avoid estimating it by adding the baseline child RSS to the parent RSS, which double-counts runtime and mapped pages. Compare the same fixture's observed RSS and then run the real process-tree budget suite, including the separate cold-start, contention, deferred drain and timeout cohorts. R1 must check for no lingering process groups after each hook, including Git supervisor cases and the worker fallback. R2 must verify attribution, wall p95, the peak ceiling and regression against the same-runner baseline on both hosted OSes. Use [the hook budget harness](../scripts/measure-hooks-budget.ts) and [its gate definitions](../scripts/budget-attempt.ts). The current general ceiling is 150 MB, with the wall budget checked separately.

The historical #201 cold-home 100-title StopBurst result hit 101.50 MB and failed its 100 MB RSS gate. The later bounded-admission experiment did not establish an RSS fix. These are separate workload results and do not estimate this spike's parent RSS or prove a margin for moving transcript work into it. Preserve the [transcript workload gates](bench/transcript-summaries-201.md) unchanged.

## Disposable Linux spike

An exact checkout of `af278151` ran the installed command, `bun --smol <entry> hook <Event>`, with no preload in the reported controls. Bun 1.4.4, fresh small TMPDIRs, 15 calls per event and cache state. The worker series ran first. A disposable copy then replaced only the eligible one-row drain. It kept the existing project resolver, the hook spool claim and replay rules, the SQLite writer, and receipt-based acknowledgement. Broader replay and transcript paths stayed on their existing routes. The implementation exists only in the scratch experiment.

The fixture started with zero spool files and no capture DB, and only the hit fixtures warmed project identity. The paired diagnostic cohort confirmed the expected cache marks and saw no worker subprocess in the spike. No-preload controls do not emit worker marks. Capture counts below are confirmations by reading the committed capture DB after each call.

| Event | Cache | Worker p50 (ms) | In-process p50 (ms) | Reduction | Capture confirmed, worker / in-process |
|---|---|---:|---:|---:|---:|
| PreToolUse | miss | 101.83 | 68.88 | 32.4% | 15/15 / 15/15 |
| PreToolUse | hit | 91.02 | 63.08 | 30.7% | 15/15 / 15/15 |
| PostToolUse | miss | 105.24 | 68.27 | 35.1% | 15/15 / 15/15 |
| PostToolUse | hit | 93.77 | 60.21 | 35.8% | 15/15 / 15/15 |
| UserPromptSubmit | miss | 102.02 | 68.55 | 32.8% | 15/15 / 15/15 |
| UserPromptSubmit | hit | 91.29 | 62.41 | 31.6% | 15/15 / 15/15 |

The spike reached the 25% p50 target in all six fixture cells. Both variants persisted 90/90 captures, emitted no stdout and left empty active and reserve hook spools. This was one uncontended Linux fixture series. It did not inject interruption or storage stalls, validate content equivalence under failure, or run on hosted runners. It does not establish AC2 or AC3.

A separate raw-RSS probe used three no-preload calls per cell. Parent-only process peak p50 was 33.25 MB in both variants (18 samples each). The observed incremental parent estimate was therefore about 0 MB at the reported precision on this small fixture. Parent maxima were 35.00 MB isolated and 33.25 MB in-process. These are raw child rusage readings from the harness, which may include inherited memory at fork on Linux. The combined accounted RSS p50 was 82.71 MB isolated and 45.02 MB in-process. The parent estimate is provisional because the test has no old capture database, no pending capture-store replay and no contention. It does not replace the R2 gate or establish an upper bound.

## Decision

**No-go for calling the current drain synchronously in the hook.** The fixture shows enough speed improvement to justify investigating a different execution boundary. The unbounded SQLite and filesystem calls still prevent the spike from meeting the deadline requirement. Even in the one-row case, the spike can enter those calls after its last time check.

Reconsider only if a proposed path can let the hook return by its deadline while a stalled write remains safely recoverable. Prove that property with injected lock, file I/O, commit and acknowledgement stalls. Reopen the fixture after each failure and establish one capture per accepted receipt, intact replay state, and identical stdout. The path must also pass attributed R1/R2 on Linux and macOS, including existing timeout, contention and burst cases, and show at least a 25% p50 improvement on the installed no-preload command without reducing confirmed captures. Preserve the existing process boundary until those conditions are demonstrated and the owner approves a plan.
