# First capture on Linux (#1076)

A new FTS5 capture shard committed its schema **12 times** before the first event could commit. Grouping the same statements reduced that to **one**. On Linux x64 with Bun 1.5.0, median compiled schema time on a project-cache miss fell from 20.02 to 3.56 ms. The project cache can be warm even when the capture shard is new.

## Locating the delay

In the [original installed check](https://github.com/STAIxBWLB/agent-mem/blob/4e9542f31a34a67418c5cee3ac379e12cbcb7817/docs/bench/hook-runtime-1076.md), compiled PreToolUse miss 3 had its project receipt at 24.96 ms and started draining at 26 ms. It exited at 115.90 ms with one file pending. Those marks locate the delay after project resolution but cannot identify the blocking instruction.

The [hosted initialization trace](https://github.com/STAIxBWLB/agent-mem/actions/runs/50500135845/job/155821691252) narrows the problem. Compiled UserPromptSubmit run 71 selected WAL by 46.52 ms and entered schema setup at 46.53 ms. At exit (124.87 ms) it had reached neither FTS nor append. Among 89 completed compiled initializations, schema p50/p95 were 8.08/12.09 ms and append p50/p95 were 0.75/0.86 ms. The released 0.63.0 control left 57 of 90 first calls pending.

In a separate Linux trace, compiled PostToolUse miss 2 started draining at 28.53 ms. WAL selection took 21.03 ms, schema creation took 56.72 ms and the first row committed at 112.29 ms. The delay spanned multiple stages. WAL selection alone can still stall, and these elapsed times include scheduling delays.

## Transaction and recovery checks

Run `CI=true bun test test/capture-initialization.test.ts test/hook-capture-handoff.test.ts` on synthetic homes. The first test prints two observations in the CI log. The fresh case takes the grouped path. The partial control executes the same initial table statement separately just before the presence check, so the existing migration path performs the remaining work. Both timers include creating the table. The control includes one redundant create-if-absent check. These single observations check transaction boundaries and give timing context, with no time threshold.

On an empty, uninterrupted WAL the nonzero database-size field of each commit frame gives the following counts. The writer remained open throughout. Page size was 4,096 bytes, journal mode was WAL and synchronous was 2 in each Linux probe.

| Path | Schema frames | Schema commits | Total commits after one event |
|---|---:|---:|---:|
| Original | 24 | 12 | 13 |
| Grouped | 13 | 1 | 2 |

Commit markers count transactions. They do not measure system calls. The new schema, including both brief indexes, rolls back on a late failure. A second first-open writer that cannot take the lock spools its event. The next writer stores both events once. An already initialized shard needs no new writer lock on open. The first row and byte accounting keep their separate transaction.

## Phase measurements

In disposable copies of `4e9542f3`, compare its original capture code with only the change from `764b1950`. For this diagnostic, record synchronous time marks in memory-backed files around WAL selection, from the WAL size bound through FTS, and from the append path through row commit. Values are p50/p95 in ms for completed phases. Each row covers 45 calls per revision across three events. Cache state refers to the project lookup. No failed attempt was replaced.

| Arm | Cache | WAL before | WAL after | Schema before | Schema after | Append before | Append after |
|---|---|---:|---:|---:|---:|---:|---:|
| Compiled | miss | 4.35/5.20 | 3.82/4.62 | 20.02/22.20 | 3.56/4.17 | 1.70/1.88 | 1.40/1.72 |
| Compiled | hit | 4.33/4.72 | 3.70/4.82 | 20.04/21.89 | 3.56/4.18 | 1.66/1.89 | 1.43/1.77 |
| JIT | miss | 4.42/4.78 | 3.53/4.78 | 20.63/23.30 | 4.18/5.05 | 2.07/2.19 | 1.79/2.22 |
| JIT | hit | 4.31/4.87 | 3.72/4.90 | 21.11/22.37 | 4.17/4.92 | 2.11/2.32 | 1.85/2.15 |

The original diagnostic completed 180/180. The grouped diagnostic completed 90/90 compiled and 89/90 JIT. For JIT PreToolUse hit 13 the worker started draining at 53.96 ms and entered WAL selection at 59.83 ms. It exited at 126.08 ms with one pending file and no schema mark. Its three unfinished phases are excluded from the 44 completed JIT hit observations. Hit 12 committed at 108.78 ms with an empty spool but differed on the metric. Instrumentation adds work.

## Installed comparison

The [hosted Ubuntu run before this change](https://github.com/STAIxBWLB/agent-mem/actions/runs/50502140149/job/155827777788) checked `4e9542f3`. Compiled finished 24/24 seeded and 90/90 timed calls. JIT finished 17/24 seeded and 47/90 timed calls. Two seeded and 19 timed comparisons failed outside the reference deadline exception. Three more JIT host cases left one file pending each (turn_end, PostToolUseFailure and Stop).

| Event | Cache | Hosted compiled p50/p95 ms | Hosted JIT complete | Failed JIT drain start ms | Failed JIT calls without a drain mark |
|---|---|---:|---:|---:|---:|
| PreToolUse | miss | 69.29/75.69 | 0/15 | 94-102 | 2 |
| PreToolUse | hit | 56.28/60.52 | 15/15 | - | 0 |
| PostToolUse | miss | 69.88/80.24 | 0/15 | 95-103 | 1 |
| PostToolUse | hit | 59.42/61.65 | 15/15 | - | 0 |
| UserPromptSubmit | miss | 71.68/74.68 | 2/15 | 91-103 | 2 |
| UserPromptSubmit | hit | 56.68/62.89 | 15/15 | - | 0 |

For the grouped check, apply only the capture change to a disposable copy of the same hook revision, install its frozen dependencies and run `bun scripts/check-hook-runtime.ts` without phase marks. One independent Linux x64 runner checked the packed plugin launcher, including both process starts. All 15 JIT and 15 compiled calls in each cell completed. All six compiled timing cells met the median and p95 criteria.

| Event | Cache | JIT p50 ms | Compiled p50 ms | Compiled p95 ms | Median reduction |
|---|---|---:|---:|---:|---:|
| PreToolUse | miss | 83.37 | 44.23 | 47.50 | 46.95% |
| PreToolUse | hit | 75.09 | 41.07 | 46.85 | 45.30% |
| PostToolUse | miss | 86.49 | 43.57 | 46.27 | 49.62% |
| PostToolUse | hit | 74.72 | 40.67 | 41.59 | 45.58% |
| UserPromptSubmit | miss | 85.75 | 44.36 | 46.80 | 48.26% |
| UserPromptSubmit | hit | 74.86 | 40.59 | 42.81 | 45.78% |

All 24 seeded compiled calls passed. The deadline check reaped the worker in 0.38 ms with no survivors. Recovery stored the four backlog events and the stopped event once each, with no pending files. The hosted and independent runners differ, so only the paired phase measurements above isolate the storage change. The integrated release tree still needs both hosted native checks.
