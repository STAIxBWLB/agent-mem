# First capture on a seeded home (#1076)

## Failure before the worker reads stdin

On macOS arm64 with Bun 1.5.0, the parent can spend the whole work window waiting for a newly built worker to start. The parent stops the child at the original deadline. The input survives in the spool and the hook exits 0. A check of the exit code alone misses the failed capture.

The [original observations](https://github.com/STAIxBWLB/agent-mem/blob/cc334e44824add0dd0d09a55852bfaad9da424ab/docs/bench/hook-compile-1068.md) included a 122.81 ms compiled `PreToolUse` call with just the seed row and one pending item. Three earlier attempts had the same result. On 2026-12-19 I repeated the check using the packed 0.63.0 tree, the stage builder and the seeded fixture at `cc334e44`. Each invocation got a new project and memory directory under a small temporary directory. The series shared a separate, empty initial HOME. The first three attempts took 122.6, 122.2 and 121.2 ms. Each had one pending record, no new row and no drain-start metric. Run 0 completed on this reproduction. All six JIT controls completed.

I isolated worker startup by opening a pipe, leaving stdin open without sending data and timing the first RSS frame. The worker sends this frame before it requests any input. This experiment needs no project lookup, capture database or replay. The table includes the first invocation of every new build.

| Worker launch | Spawn returned (ms) | First frame (ms) | Second launch, first frame (ms) |
|---|---:|---:|---:|
| New standalone worker | 1.27 | 590.36 | 9.00 |
| New program without the runtime, loaded by the installed Bun | 0.28 | 281.77 | 16.17 |
| Same executable as the running parent, separate child process | 1.66 | 11.90 | Not repeated |

The first standalone launch used 34 ms of CPU in total. The first frame arrived well after the 115 ms work ceiling. Dropping the embedded runtime alone left a 282 ms delay. These observations locate the failure before worker input. They do not identify a particular macOS subsystem.

## One image, two processes

For the diagnostic control I bundled the existing stage hook and worker together and ran the worker as a detached child of the same executable. The diagnostic build was 75,314,530 bytes. On the very first launch the outer process still paid the cold start cost. The worker no longer made a second cold start inside the parent deadline.

| Attempt | Outer wall (ms) | Handler (ms) | Drain start (ms) | Own rows | Pending |
|---|---:|---:|---:|---:|---:|
| First | 728.75 | 65.11 | 57 | 1 | 0 |
| Second | 58.69 | 50.00 | 42 | 1 | 0 |
| Third | 59.39 | 50.47 | 42 | 1 | 0 |
| 0 | 56.02 | 47.60 | 40 | 1 | 0 |
| 1 | 73.45 | 64.84 | 42 | 1 | 0 |
| 2 | 58.81 | 50.20 | 41 | 1 | 0 |

All six attempts preserved the seed and returned immediately readable rows with the expected event and marker. Both output streams were empty. The first outer time exceeds the 300 ms limit for an installed hook. This stage cannot establish the installed timing gate. Setup must verify the actual capture before activation. Each installed invocation must account for the entire dispatcher cost, including any later cold start.

## Linux x64 control

The same scratch experiment on Linux x64 with Bun 1.5.0 at `cc334e44` took 5.81 ms to reach the first frame of the separate worker and 4.82 ms on the next launch. The separate pair completed six of six seeded calls. The combined diagnostic image (91,478,992 bytes) also completed six of six. Outer times in order were 33.97, 32.31, 28.78, 30.51, 29.25 and 29.63 ms. Every call preserved one seed, added exactly one matching row and left no pending items. These are measurements on the diagnostic stage. They exclude installed dispatch.

## Reproducing the failing control

Start at the [original measurement revision](https://github.com/STAIxBWLB/agent-mem/commit/cc334e44824add0dd0d09a55852bfaad9da424ab) with the pinned Bun and installed dependencies. Use a fresh stage outside the installation. The assertion includes the three initial starts. The number of affected starts depends on how long the first worker takes to launch.

```sh
lab=$(mktemp -d)
mkdir "$lab/tmp"
archive=$(npm pack --silent --ignore-scripts --pack-destination "$lab")
tar -xzf "$lab/$archive" -C "$lab"
ln -s "$PWD/node_modules" "$lab/node_modules"
TMPDIR="$lab/tmp" bun scripts/measure-hook-aot.ts --root . --tree "$lab/package" \
  --stage "$lab/stage" --runs 3 --events PreToolUse --out "$lab/pre.json"
bun -e '
const calls = (await Bun.file(process.argv[1]).json()).filter(r =>
  r.arm === "compiled" && r.event === "PreToolUse" &&
  ["equivalence-warmup", "equivalence"].includes(r.kind))
console.table(calls.map(({run, wallMs, ownRow, spoolAfter}) => ({run, wallMs, ownRow, spoolAfter})))
if (calls.length !== 6 || calls.some(r => r.outcome !== "complete" ||
    r.ownRow !== "exactly-one" || r.spoolAfter !== 0)) process.exit(1)
' "$lab/pre.json"
```

For the startup-only control, build a new worker before its first invocation. Start it with piped stdin and stdout and wait for the first complete `{"rss":[0]}` line. End stdin and await exit. Running this on the executable that the seeded control just used would measure a repeat launch.

## Installed check after review

**Release remains blocked.** At `d94e11cf` the Linux x64 package check passed. On macOS arm64 the fifth seeded PreToolUse invocation left a pending item. The check stopped there. There are no new macOS timing cells for this revision. The earlier results below belong to a different build.

At setup the image must now pass both a seeded capture and a first write into a separate empty home. Updating the receipt protocol prevents reuse of an image qualified under the earlier rule. For ordinary compiled calls the parent starts the native lookup before spawning the worker and awaits the lookup even on a launch error. Transcript workers still start before the lookup. The test reads rows through a read-only store and treats an unreadable store as a failed observation.

The previous hosted [check run](https://github.com/STAIxBWLB/agent-mem/actions/runs/50498308334) tested the merge tree for `54357ccf`. macOS left the seed alone on attempts -3, 0, 1 and 2. Ubuntu passed all six seeded PreToolUse attempts. Five timed compiled calls there left pending items, four with a rollback journal present. The UserPromptSubmit hit p95 was 233.48 ms. A locked JIT store then interrupted the host matrix. These failures remain part of the record.

### Current native results

- macOS arm64, Bun 1.5.0, 66,232,930-byte image. In order -1, -2, -3, 0, 1, 2 the outer times were 71.56, 118.09, 80.71, 74.08, **122.30**, 109.61 ms. Run 1 exited 0 with a compiled worker, the seed, no own row and one pending file. The metric had no drain frame and there was no project cache file. This narrows the observation to before a reported drain. It does not identify a specific slow operation. Setup qualification and a passing run 0 alone cannot establish completion on every fresh home.
- Linux x64, Bun 1.5.0, 83,057,616-byte image. All 24 seeded calls and all 90 timed compiled calls completed. The first six outer times were 40.24, 38.22, 41.07, 40.27, 38.95 and 39.35 ms. All 11 additional host and input comparisons agreed. The forced stop left zero survivors, with exit observed after 0.22 ms of reap. All five records were recovered once.
- Linux raw timed comparisons agreed in 88 of 90 pairs. JIT PostToolUse misses 9 and 10 reported 113.80 and 113.28 ms in the handler, zero drained and one pending. In each pair the candidate completed with its own row and an empty spool. Only those two reference failures used the JIT deadline exception.

| Linux event | Project cache | JIT p50 ms | Compiled p50 ms | Reduction | Compiled p95 ms | RSS p95 MB |
|---|---|---:|---:|---:|---:|---:|
| PreToolUse | miss | 95.42 | 52.32 | 45.17% | 61.54 | 65.96 |
| PreToolUse | hit | 87.60 | 56.93 | 35.01% | 60.09 | 61.63 |
| PostToolUse | miss | 96.25 | 60.29 | 37.36% | 63.52 | 65.99 |
| PostToolUse | hit | 83.54 | 57.38 | 31.32% | 61.95 | 61.51 |
| UserPromptSubmit | miss | 94.20 | 61.32 | 34.90% | 66.20 | 65.90 |
| UserPromptSubmit | hit | 82.76 | 56.36 | 31.90% | 59.40 | 61.55 |

### Independent first-write diagnostic

The Linux diagnostic in `scripts/measure-capture-init.ts` uses a new project and memory home for each event. It rotates through the unmodified 0.63.0 release tree and source and compiled execution of a disposable candidate tree with synchronous timing marks. These marks add I/O, so the diagnostic cannot serve as an installed gate. The [raw results](hook-runtime-1076.json) include the earlier diagnostic snapshot `89719e75` under `initialization`. Phase marks are milliseconds from the start of the command. A missing end means the operation did not report completion. The two row counts distinguish the original event and a different follow-up event. A null count means the final read was unavailable.

On Linux overlayfs the unmodified release left 3 of 90 first writes pending with rollback journals. On run 65 a subsequent event stored both rows once and emptied the spool. On runs 82 and 83 the subsequent event left two pending. The instrumented source hook finished 90 of 90. The instrumented compiled hook completed 89 of 90. On run 83 it opened the file in 0.22 ms, started WAL selection at 76.86 ms and never reported returning from that statement. The next event reached WAL selection at 28.17 ms and also returned with work pending. Both left a rollback journal. Completed compiled calls had median durations of 3.78 ms for WAL selection and 15.75 ms for schema creation including FTS. No change was made to synchronization, journal mode, database layout or timeouts.

Pending first writes therefore also occur on the released source hook. The trace distinguishes WAL selection from subsequent schema work for the instrumented miss. It cannot identify an individual filesystem call or attribute a different run's miss to the same cause.

Possible follow-ups require separate decisions. Keeping the current spool and recovery contract preserves durability and compatibility but does not meet the immediate capture requirement on a slow disk. Batching existing schema statements into a transaction could reduce later syncs, but cannot prevent a stall during the earlier WAL selection. Preparing an empty database before a hook would change which files setup creates and when. It would need a design for unknown projects, concurrent writers, purge and old clients, and would leave the first unseen project uncovered. Reducing sync guarantees risks losing an acknowledged record after power loss and was not tested. These observations do not call for a change to the derived index version or any format floor.

## Earlier installed check on 2026-12-19

At `cd60f52b` all 12 medians cleared 25%. Linux failed two compiled captures and the 150 ms group p95. The [per-call observations](hook-runtime-1076.json) retain the failed calls, partial experiments and reference exceptions. Each group name identifies the phase, arm, event and project-cache state. A null runtime on a reference denotes source execution.

The failing test at `e7cf826d`, before product edits, observed three misses at 815.61, 122.94 and 122.63 ms on a new separate pair. Run 0 and the following calls completed. At the diagnostic single-image entry, the first real invocation took 757.59 ms and completed, as did the five subsequent invocations. Setup therefore qualifies the actual file on a synthetic project outside the handler path before publishing it. Qualification itself requires the original seed, one new row, both spool inventories empty and a worker in the new image.

The long delay was observed on new executables. It did not recur on every launch. A separate development-tree check of an already qualified file after about three minutes in a nested Git fixture returned in 117.64 ms with no new row and no worker start recorded. The next call took 78.96 ms and completed. This was before overlapping worker startup with metadata lookup. Neither this observation nor the short installed sequence establishes behavior after eviction or reboot. No caches were dropped.

### Installed command and budgets

At `cd60f52b`, run `bun scripts/check-hook-runtime.ts` with the pinned Bun 1.5.0, installed dependencies and a system temporary directory outside any Git checkout. It extracts the npm tarball, links the dependency directory outside the package and makes the package directory read-only. The same `bun --smol bin/amem.js hook` command runs with a prepared or unprepared private HOME. The 0.63.0 development tree produced a single 66,365,026-byte image on macOS arm64 and 83,205,072 bytes on Linux x64. The build is local, outside the tarball.

Each measured cell uses 15 fresh project/memory fixtures with one entry in the working directory. A separate read checks the requested project-cache state under the same HOME before each call. The stable transpiler file counts were 54 for JIT and 4 for installed dispatch. They include the worker's Linux cache. The timing includes the Bun launcher, validation, process replacement and return to the caller. P95 is nearest rank. RSS is the hook's combined reading in MB.

| OS | Event | Cache | JIT p50 ms | Compiled p50 ms | Reduction | Compiled p95 ms | RSS p95 MB |
|---|---|---|---:|---:|---:|---:|---:|
| macOS | PreToolUse | miss | 99.11 | 71.06 | 28.30% | 86.76 | 44.23 |
| macOS | PreToolUse | hit | 74.38 | 54.00 | 27.40% | 85.04 | 34.27 |
| macOS | PostToolUse | miss | 95.28 | 71.14 | 25.34% | 76.33 | 44.22 |
| macOS | PostToolUse | hit | 75.22 | 56.33 | 25.11% | 59.40 | 34.19 |
| macOS | UserPromptSubmit | miss | 100.63 | 70.76 | 29.69% | 74.20 | 44.22 |
| macOS | UserPromptSubmit | hit | 77.27 | 54.50 | 29.47% | 57.39 | 34.23 |
| Linux | PreToolUse | miss | 100.36 | 62.18 | 38.05% | 102.49 | 66.04 |
| Linux | PreToolUse | hit | 85.43 | 56.43 | 33.94% | 62.70 | 61.57 |
| Linux | PostToolUse | miss | 102.08 | 61.71 | 39.55% | 63.37 | 65.95 |
| Linux | PostToolUse | hit | 85.65 | 57.40 | 32.98% | 61.58 | 61.45 |
| Linux | UserPromptSubmit | miss | 96.71 | 62.77 | 35.09% | **187.06** | 65.91 |
| Linux | UserPromptSubmit | hit | 85.69 | 59.57 | 30.49% | 62.42 | 61.62 |

### Capture and recovery

- All 24 seeded candidate calls and their references agreed on each platform. The six macOS PreToolUse calls took 74.00, 84.10, 73.85, 75.03, 74.65 and 70.89 ms. The Linux calls took 42.19, 42.49, 42.51, 39.21, 41.24 and 42.60 ms. Each had one seed, one matching new row and no pending file. SessionStart returned the work marker and deferred capture. Eleven additional host and input comparisons agreed per OS. BeforeAgent intentionally has no hook metric.
- With the compiled worker stopped during Stop, the parent observed exit within 0.55 ms of the kill on macOS and 0.44 ms on Linux. Neither left a survivor. Four backlog rows and the stopped event were each recovered once, with zero files pending.
- Timed calls matched 90/90 on macOS and 88/90 on Linux. Linux UserPromptSubmit misses 0 and 3 returned in 124.48 and 187.06 ms with one pending item each. Both reported a compiled worker, zero drains and one abandoned child. Both had reached the capture database and one still had a rollback journal. No retry or reference exception was applied.
- An independent Linux overlay filesystem control opened 120 fresh scratch SQLite databases at 150 ms intervals, selected WAL, created two tables and two indexes and inserted one row. The median was 12.08 ms and p95 was 13.82 ms. One iteration took 698.00 ms, including 148.49 ms switching to WAL. This demonstrates a possible storage delay beyond the work budget. It cannot attribute either hook miss to a specific syscall.
- Earlier checks are retained separately. On Linux at `849977f9`, compiled PostToolUse misses 0 and 1 left work pending, and JIT miss 13 hit its own deadline. The harness then expected a metric on Gemini and stopped. On macOS at `4233c6d8`, the temporary directory was inside another repository. The hit probe detected a miss and stopped before collecting timing cells. The current harness checks for nested repositories before building.

The Mac and Linux checks verify reapply, a held setup lock, stale same-version inputs, rebuild and undo. Both native jobs must pass against the release tree. These observations do not authorize release.
