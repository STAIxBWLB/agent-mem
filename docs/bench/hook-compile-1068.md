---

# #1068 T1-T3 compiled hook against the JIT hook

This experiment measures the installed hook in private fixtures and changes no product code. Nothing under `src/`, `bin/`, `hooks/` or `package.json` in this package differs from the base commit: the compiled entries are built from a `git archive HEAD` stage under `os.tmpdir()` that carries two source edits, each refused unless its anchor occurs exactly once in the copied tree. Base commit `d65856057974e9b62819d4824eb17a8048e49ec4` (v0.63.0), Bun 1.5.0 on both hosts. The JSON receipt beside this file (`hook-compile-1068.json`) holds every row behind the tables below. Absolute paths in it are masked as `<root>`, `<stage>` and `<bun>`, so no user or temporary path is stored; every other field is as recorded.

The checks that answer about the unmodified tree are the first rows of every run. `bun check --aot` runs on the package root, for both entries, before any patch and before either build, and those rows carry `entryType: "package"`; the stage's own checks follow the build and carry `entryType: "stage"`. Rows are emitted as they are produced and the output file is written in a `finally`, so a run that stops keeps the rows it did produce and adds a `kind: "failure"` row naming the reason. `--stage` is resolved once, against the invoking directory, and that one absolute path is what the build and every read after it use.

## Measured arms

One hook call is two processes in all three arms: the hook, then the session-brief worker it spawns.

| Arm | Hook process | Worker process | What it represents |
|---|---|---|---|
| `jit` | `<bun> --smol <root>/bin/amem.js hook <Event>` | `<bun> --smol <root>/src/session-brief-worker.ts` | The installed form (`hooks/hooks.json`). |
| `compiled-hook+jit-worker` | `<stage>/dist/amem-hook hook <Event>` | `<bun> --smol <stage>/src/session-brief-worker.ts` | A compiled hook only. |
| `compiled` | `<stage>/dist/amem-hook hook <Event>` | `<stage>/dist/amem-worker` | Both entries compiled. |

The shipped parent spawns its worker through `process.execPath`, which a compiled hook resolves to itself, so the stage names the worker argv in `AMEM_HOOK_WORKER` (patch 2). `AMEM_HOOK_WORKER` is a stage name only; no shipped code reads it.

## Stage builds

`bun build --compile --aot --outfile <out> <entry>` on the stage copy, no other flag. The two edits the stage carries:

1. `bin/amem.js` drops its `process.execve` re-exec for `--smol`. A compiled executable has no interpreter to enter, so the process keeps its own pid, stdin and process group, and the boot-clock handoff below the guard is the shipped one.
2. `src/hooks.ts` takes the worker argv from `AMEM_HOOK_WORKER` when the stage sets it, and falls back to the shipped `process.execPath` spawn when it is unset.

| Host | Entry | Bytes | Build ms | Build id | Modules | Checked lines |
|---|---|---:|---:|---|---:|---:|
| macOS arm64 | `dist/amem-hook` | 75,198,946 | 725 | `415fcde4d6d3c7767e3dd4aa8ebdbf32` | 305 | 60,152 |
| macOS arm64 | `dist/amem-worker` | 64,003,810 | 401 | `e4bccffbb3250f4af808afcf45ebf1c5` | 178 | 33,575 |
| Linux x64 | `dist/amem-hook` | 91,347,920 | 1,180 | `3fc976fd535b800db4a3523dbd977d83` | 305 | 60,152 |
| Linux x64 | `dist/amem-worker` | 81,026,000 | 614 | `59e93e65d8aaa8fd32308a829f583871` | 178 | 33,575 |

The stage row records one directory, `<stage>`, and both binaries under it: the build ran with the stage as its working directory, so a relative `--stage` resolved against the invoker and again under the stage would have produced `<stage>/<stage>/dist`, and the two resolutions now happen once.

## T1, AC1: `bun check --aot`

`bun check --aot` reports what a build would refuse and writes no executable. It is read on the package root before any edit (rows 2 and 3 of a run), then on the stage after the build (rows 5 and 6).

| Entry | Tree | Exit | Errors | Files | Lines | TS100058 | TS100098 |
|---|---|---:|---:|---:|---:|---:|---:|
| `bin/amem.js` | package | 0 | 0 | 305 | 60,154 | 5 | 14 |
| `src/session-brief-worker.ts` | package | 0 | 0 | 178 | 33,575 | 1 | 0 |
| `bin/amem.js` | stage | 0 | 0 | 305 | 60,152 | 5 | 14 |
| `src/session-brief-worker.ts` | stage | 0 | 0 | 178 | 33,575 | 1 | 0 |

All four rows are identical on both hosts. The stage's hook entry checks two lines fewer than the package's because patch 1 replaces a four-line guard with two; every diagnostic is at the same location with the same count. Nothing blocks compilation: no diagnostic on either entry is an error, and both builds then succeeded (table above).

| Diagnostic | Count | Locations | Class | Remedy |
|---|---:|---|---|---|
| TS100058, regex compiled at run time | 5 | `src/memory/public-prune-witness.ts:36:100`, `src/memory/purge-generation.ts:1014:52`, `src/memory/purge-remote-git.ts:66:16`, `src/memory/purge-remote-git.ts:99:14`, `src/memory/sync-placement-format.ts:41:124` | warning, not blocking | fixable in source. Each of these builds a pattern from an interpolated width or generation (`new RegExp("^[a-f0-9]{${n}}$")` and two ref prefixes), so it compiles on first use. Caching one pattern per width, or checking hex without a regex, makes it static. Nothing requires it for the build. |
| TS100058, worker bundle | 1 | `src/memory/sync-placement-format.ts:41:124` | warning, not blocking | same site, reached through the worker entry. |
| Note, regex compiled at run time | 2 | `@staix/mcp-stdio` | warning, not blocking, not fixable in this source | The two patterns live in a dependency, so neither a local source edit nor a build flag changes them. They compile at first use. |
| TS100098, file read not embedded | 14 | `src/skills-install.ts:27:58`, `34:33` (5), `44:35` (5), `92:93`, `95:31`, `109:33` | not needed by either entry | `--asset <path>` would embed the file. No hook path reads these; they are CLI-only skill files (AC2), and neither compiled entry needs the flag. |

## T2, AC2: every Context source assumption and its outcome

Scanned at the base commit: 307 files (`src/**/*.ts` plus `bin/amem.js`), 29 files with 171 `import(` calls on code lines, 45 files with 92 file-read call sites (81 `readFileSync(`, 11 `readFile(`, no `Bun.file`). Every dynamic-import specifier is a literal, including the eleven on one line in `src/cli.ts:636` (the MCP preload list); the two other `import(` occurrences in the tree are prose inside comments (`src/cli.ts:630`, `src/memory/sync-placement-transport.ts:814`) and are not calls.

| Assumption | Where | Outcome |
|---|---|---|
| Dynamic imports resolve at run time | 29 files, 171 calls | Works unchanged. Every specifier is a literal, so the build bundles each one; no lookup happens at run time. |
| Files are read from beside the module | 45 files, 92 call sites | Works unchanged on a hook path. Every read takes a path the caller supplies (memory home, project, fixture); none resolves beside the bundle. TS100098 names the 14 the build cannot see, all CLI-only skill files, which an `--asset` build would embed and no hook path reads. |
| `process.execve` re-exec for `--smol` | `bin/amem.js:17` | The re-exec is avoidable with a build flag. `--compile-exec-argv=--smol` puts `--smol` into `process.execArgv`, the list the guard reads, so a build carrying it never takes the branch (probe 1). Patch 1 drops the branch instead; both are measured below, and the timed arms carry the patch. |
| The worker is a `.ts` file beside the parent | `src/hooks.ts:318` | Needs the source change. Patch 2 reads the worker argv from `AMEM_HOOK_WORKER` in the stage. No build flag names a second compiled binary, so a shipped compiled hook needs its own way to name the worker binary. |
| This release's version is read from `package.json` | `src/memory/formats.ts:32-33` | Works unchanged, with no flag. A vanilla compiled `bin/amem.js` prints 0.63.0 both before and after the `package.json` on disk is edited to 0.64.0 (probe 2), so the build carries its own release and needs no `--asset`. Under the compiled pair a capture floor at 0.63.0 drains and a floor at 0.64.0 refuses (probe 3), which is the floor still working. |
| `createRequire(import.meta.url)` | `src/memory/platform.ts:9` | Works unchanged. It resolves node builtins only; nothing is loaded from disk through it. |
| A CLI worker is forked from `process.execPath` | `src/ui/inbox-cache.ts:41` | Works unchanged, and it is not on a hook path. The only importer of `src/ui/plugin.ts` is `src/setup-console.ts:23`, reached from `src/cli.ts` and `src/setup.ts`. A build that put this path behind a compiled entry would need the worker binary named the same way as patch 2. |

Which of these a flag could replace is measured on unpatched copies, not argued:

| Probe | Tree | Flags | Observed |
|---|---|---|---|
| 1 `exec-argv` | stage copy, no patch | `--compile-exec-argv=--smol` | With the flag `process.execArgv` is `["--smol"]`; without it `[]`. The guard's condition is met by the build alone, and the binary keeps its own pid and stdio. This replaces patch 1 only; it names no worker. |
| 2 `release-read` | second stage copy, no patch | none | One binary, two launches; the only difference is `package.json` edited from 0.63.0 to 0.64.0 on disk. Both launches print 0.63.0, so the version comes from the build, not from a file beside it. |
| 3 `release-floor` | stage copy, both patches | none | The compiled pair against three floor files: floor 0.63.0, spool 0 and drained 1; floor 0.64.0, spool 1 and drained 0; no floor, drained 1. Neither stage patch touches the release read, so this is that read unpatched. |
| 4 `asset-package-json` | stage copy, both patches | `--asset package.json` | The same three calls with the flag on both builds: identical rows to probe 3. The flag neither supplies the release nor is needed to read it. |

So no build flag is required for either entry: the two stage edits are the whole source change, `--asset` changes nothing on a hook path, and `--compile-exec-argv=--smol` has an equivalent for patch 1 but none for patch 2.

## T3, AC3 and AC5: timed calls

Each host ran 15 timed samples per event and cache state per arm, 90 samples per arm and 6 summary rows per arm, with a fresh fixture (empty spool, no capture database) before every sample.

The shared Bun transpiler cache is the sum of every file under the three places Bun 1.5.0 writes it to under one home: `Library/Caches/bun` when macOS decides, `.cache/bun` when the start carries `XDG_CACHE_HOME`, and `.bun/install/cache` when it carries neither. A start writes one of the three (probed on both hosts: the same 25 `@t@/*.pile` files from the same module set), so the sum is that start's cache and a location this platform never picks stays absent at 0. The series fills it from real calls only, up to five warmup sweeps, and requires the count to be unchanged between sweeps. An arm whose starts all compile TypeScript but leaves the count at 0 stops the run with a message naming all three locations, and the count is asserted again before every timed sample. The three `cache-start` rows per arm carry the figure: 53 files in `jit` (hook and worker both TypeScript), 27 in `compiled-hook+jit-worker` (the worker only), 0 in `compiled` (no Bun start compiles anything, which is a reading rather than a missing one).

Each arm ran under its own freshly created, empty `TMPDIR` (`mktemp -d`), and each run's first row records what it inherited: `tmpdirEntries 0` in all six runs across both hosts. That makes these the small-directory control the previous round could not be: it measured the macOS arms under a TMPDIR holding 10,115 entries, and had to qualify both absolute figures with the 44-50 ms a Bun start pays under a directory that size on macOS (#698). With an empty directory that cost is in neither host's numbers here. The directory the harness itself was launched from held 24 entries on the Mac and 23 on Linux, which is not what the child starts under: every sample's own working directory held one entry (`.git`).

One condition belongs with these numbers. **No stage attribution.** With `--hook-exec` the harness passes no preload, so the summaries carry no usable stage marks: every row reports `stages 0/15`, `unattributedP50` equal to the outer wall, `unattributedShare 100` and `cacheHitsObserved 0`. The tables below therefore report wall and RSS only. A "hit" cell is labelled by fixture construction (`warmProjectCache` resolves the project cache before the sample), not confirmed inside the measured process, and this receipt does not claim that the hook observed the hit. #698's stage shares needed its preload and do not apply here.

Wall is milliseconds, p50 / p95, per event and project-cache state. RSS is the hook metric row's owned-image scope (self plus child), in MB, p50 / p95. Percentages are reductions of the `jit` p50 and p95 in the same cell.

### macOS arm64, Apple M5 Max (18 cores, 64 GiB), macOS 27.2.1 build 26B131

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `jit` | 90.35 / 97.43 | 89.64 / 98.42 | 88.24 / 94.49 | 87.83 / 102.66 | 89.22 / 108.45 | 88.27 / 96.68 |
| `compiled-hook+jit-worker` | 74.88 / 82.63 | 72.95 / 76.56 | 71.87 / 77.05 | 73.18 / 84.04 | 74.57 / 96.63 | 73.53 / 94.74 |
| `compiled` | 61.10 / 65.05 | 58.28 / 78.00 | 59.95 / 65.74 | 59.28 / 64.96 | 58.25 / 64.76 | 61.29 / 67.49 |

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `compiled-hook+jit-worker` | 17.1% / 15.2% | 18.6% / 22.2% | 18.6% / 18.5% | 16.7% / 18.1% | 16.4% / 10.9% | 16.7% / 2.0% |
| `compiled` | 32.4% / 33.2% | 35.0% / 20.7% | 32.1% / 30.4% | 32.5% / 36.7% | 34.7% / 40.3% | 30.6% / 30.2% |

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `jit` | 70.33 / 71.13 | 70.25 / 71.36 | 69.88 / 71.45 | 70.38 / 71.52 | 70.17 / 71.31 | 70.52 / 72.03 |
| `compiled-hook+jit-worker` | 61.16 / 62.44 | 61.17 / 61.83 | 60.94 / 61.84 | 61.08 / 62.13 | 61.17 / 62.30 | 61.16 / 61.86 |
| `compiled` | 50.50 / 50.55 | 50.50 / 50.64 | 50.50 / 50.56 | 50.48 / 50.56 | 50.48 / 50.55 | 50.50 / 50.58 |

RSS p50 reduction: `compiled-hook+jit-worker` 12.8-13.0%, `compiled` 27.8-28.2%.

### Linux x64, remote development runner on dgx01 (container, Bun 1.5.0 at `/usr/local/bin/bun`)

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `jit` | 101.04 / 106.61 | 98.97 / 102.77 | 99.10 / 104.21 | 102.40 / 107.68 | 99.32 / 101.27 | 98.69 / 106.28 |
| `compiled-hook+jit-worker` | 75.91 / 83.90 | 76.11 / 83.72 | 74.41 / 81.32 | 76.23 / 82.41 | 71.05 / 82.35 | 73.74 / 79.34 |
| `compiled` | 49.37 / 52.66 | 48.95 / 55.41 | 52.10 / 57.11 | 56.28 / 58.91 | 54.04 / 57.09 | 55.07 / 59.73 |

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `compiled-hook+jit-worker` | 24.9% / 21.3% | 23.1% / 18.5% | 24.9% / 22.0% | 25.6% / 23.5% | 28.5% / 18.7% | 25.3% / 25.3% |
| `compiled` | 51.1% / 50.6% | 50.5% / 46.1% | 47.4% / 45.2% | 45.0% / 45.3% | 45.6% / 43.6% | 44.2% / 43.8% |

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `jit` | 76.40 / 76.94 | 76.63 / 77.05 | 76.78 / 77.21 | 76.76 / 77.14 | 76.39 / 76.97 | 76.66 / 76.94 |
| `compiled-hook+jit-worker` | 73.59 / 73.91 | 73.44 / 73.66 | 73.38 / 73.67 | 73.37 / 73.89 | 73.28 / 74.00 | 73.20 / 73.78 |
| `compiled` | 67.38 / 67.57 | 67.37 / 67.64 | 67.45 / 67.59 | 67.46 / 67.63 | 67.43 / 67.69 | 67.35 / 67.61 |

RSS p50 reduction: `compiled-hook+jit-worker` 3.7-4.5%, `compiled` 11.7-12.1%. The Linux `rawRss` scope (`process.resourceUsage().maxRSS` plus the child's raw peak) differs from these figures in both directions, for example `jit` miss at 127.69 MB against `rssP50` 76.40 MB, because Linux `maxRSS` misreports a process that has exited. RSS is therefore compared within a platform only, on the metric row's owned-image scope; the raw figures are in the JSON.

Accounting was identical in all 18 summary rows on each host and in every arm: 15 runs with 15 distinct samples, `drained 15`, `pending 0`, `stalled 0`, `drainSkipped 0`, `captureUnreadable 0`, `ownRows 15`, `rssObserved 15/15`, `cwdEntries [1]`, `workerOutcomes` all zero, and 90/90 samples exited 0 in each arm.

## T3, AC4: equivalence, per call and per event

Two series answer AC4. The per-call series is the timed one above: each compiled arm is run with `--compare-with` against the `jit` arm's own output file, and its 90 timed calls are compared one by one with the JIT call at the same event, cache state and position in the series. Nine cells are compared per call: exit status, signal, masked stdout, masked stderr, the memory home's file paths, the capture rows the call wrote, the call's own row, the spool count after the call, and the hook's own `kind: "hook"` metric row restricted to `abandonedChildren`, `captureDrops`, `captureDropReason`, `drainSkipped`, `drained`, `recapShown`, `recapSkip`, `rssScope`, `rssSources`, `transcriptOffset`, `transcriptStopReason`. Timers and RSS are compared in AC3, never here. A cell either side never recorded is `incomplete`, a stall that survived its retakes is `incomplete`, and either withholds the gate; a differing cell is written as its own `mismatch` row beside the aggregate.

| Host | Arm | Calls | Equal | Differing | Incomplete | Gate |
|---|---|---:|---:|---:|---:|---|
| macOS arm64 | `compiled-hook+jit-worker` | 90 | 90 | 0 | 0 | pass |
| macOS arm64 | `compiled` | 90 | 90 | 0 | 0 | pass |
| Linux x64 | `compiled-hook+jit-worker` | 90 | 90 | 0 | 0 | pass |
| Linux x64 | `compiled` | 90 | 90 | 0 | 0 | pass |

The per-event series runs inside the stage harness, on fresh fixtures per event, and compares a whole call's observations rather than its timing: 3 warmup runs per event and arm (36 warmup records, never compared), then 3 compared calls per event and arm (36 compared calls, of which 24 candidate calls are paired against their JIT counterparts), with a retake for a call that overran on the host with neither a drain nor a deadline record. macOS retook 1 call and Linux 0, against a policy of 2 retakes.

| Event | Observations, identical in all three arms and both hosts |
|---|---|
| PreToolUse | 27 home paths, 2 capture rows, spool after 0, 0 stdout bytes |
| PostToolUse | 27 home paths, 2 capture rows, spool after 0, 0 stdout bytes |
| UserPromptSubmit | 27 home paths, 2 capture rows, spool after 0, 0 stdout bytes |
| SessionStart | 29 home paths, 1 capture row, spool after 1, 861 stdout bytes |

SessionStart keeps one spool file on every arm by design, so 1 is its expected count, not a residue. Both series agree: 8 per-event verdicts on each host, every one equal with no differing field, beside the 90 equal calls per compiled arm above.

One clarified reading: "equal" means no compared field differed. It does not mean the two processes were identical, and the no-preload arm cannot see stage marks (above), so stage-level equivalence was not observed.

The deadline path was observed on `Stop`, the event whose handler stages a backlog and then drains the worker. The harness seeds four staged `stageHookCapture` calls, starts the arm's own hook, and stops the worker with SIGSTOP by the hook's child pid (macOS through `libproc`, Linux from `/proc/<pid>/task/<pid>/children` after the pid's argv names the worker), so the parent's own 1 s deadline fires against a worker that cannot finish. Then: the hook's exit, the worker's reap, the deadline record, the skipped drain, the retained spool and its recovery by one ordinary JIT call.

| Host | Arm | Hook wall ms | Kill at ms | Bounded wait returned ms | Stopped worker pid | Survivors after exit | Spool after | Rows recovered | Backlog recovered | Spool after recovery |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| macOS arm64 | `jit` | 123.13 | 113.21 | 113.38 | 44720 | 0 | 5 | 7 | 4 | 0 |
| macOS arm64 | `compiled` | 123.51 | 113.24 | 113.38 | 44873 | 0 | 5 | 7 | 4 | 0 |
| Linux x64 | `jit` | 117.46 | 112.18 | 112.45 | 3213 | 0 | 5 | 7 | 4 | 0 |
| Linux x64 | `compiled` | 115.98 | 111.30 | 111.76 | 3268 | 0 | 5 | 7 | 4 | 0 |

All four runs returned the same verdict, every field true and no notes: `killed`, `stoppedWorker`, `reaped`, `deadlineRecorded`, `drainSkipped`, `captureRetained`, `captureRecovered`, `ok`. The kill reached the harness's own stopped child in the compiled arm as it did in the JIT arm (`workerExitObserved 1`), nothing survived the hook's exit, and the four staged excerpts plus the recovery call's own row (7 rows) reached the capture after the spool drained to 0. The compiled pair therefore keeps the deadline kill, the reap bound and the retained capture, on both hosts.

## AC5: the 25% p50 gate

The gate is at least 25% lower per-call p50 wall on the installed hook, with equivalence. p50 reduction per event and cache state:

| Event, cache | macOS, `compiled` | macOS, `compiled-hook+jit-worker` | Linux, `compiled` | Linux, `compiled-hook+jit-worker` |
|---|---:|---:|---:|---:|
| PreToolUse miss | 32.4% | 17.1% | 51.1% | 24.9% |
| PreToolUse hit | 35.0% | 18.6% | 50.5% | 23.1% |
| PostToolUse miss | 32.1% | 18.6% | 47.4% | 24.9% |
| PostToolUse hit | 32.5% | 16.7% | 45.0% | 25.6% |
| UserPromptSubmit miss | 34.7% | 16.4% | 45.6% | 28.5% |
| UserPromptSubmit hit | 30.6% | 16.7% | 44.2% | 25.3% |

- The fully compiled pair (`compiled`) meets the gate in all six cells on both hosts (macOS 30.6-35.0%, Linux 44.2-51.1%), with the per-call equivalence above.
- The compiled hook with a JIT worker (`compiled-hook+jit-worker`) does not: it stays below 25% in all six cells on macOS (16.4-18.6%) and in three of six on Linux (PreToolUse miss 24.9%, hit 23.1%, PostToolUse miss 24.9%). It is a measurement of the hook entry alone, not a candidate for the gate.
- p95 is reported beside p50 and is not the gate. The only cell where `compiled` falls under 25% on p95 is macOS PreToolUse hit (20.7%); Linux stays above 43.6% on both percentiles in every cell.
- Peak RSS drops are reported, not counted: `compiled` p50 is 50.48-50.50 MB against `jit`'s 69.88-70.52 MB on macOS (27.8-28.2% lower) and 67.35-67.46 MB against 76.39-76.78 MB on Linux (11.7-12.1% lower). A peak RSS drop alone does not ship.

This receipt states the gate outcome and nothing about how or whether the compiled hook is adopted.

## Commands

```sh
bun scripts/measure-hook-aot.ts --self-check
# T1-T2, the flag probes, per-event equivalence and the deadline path, from a package tree with node_modules installed:
STAGE=$(mktemp -d); OUT=$(mktemp -d)
bun scripts/measure-hook-aot.ts --root . --stage "$STAGE" --tree . \
  --flag-probe --events PreToolUse,PostToolUse,UserPromptSubmit,SessionStart --runs 3 --out "$OUT/t2.json"
# T3, three arms, 15 runs per event and cache state, each under its own empty TMPDIR, the two compiled arms
# compared call by call against the JIT arm's output:
BUN=$(command -v bun); TREE=$PWD
JEXEC=$(bun -e "process.stdout.write(JSON.stringify([\"$BUN\",\"--smol\",\"$TREE/bin/amem.js\"]))")
TMPDIR=$(mktemp -d) bun scripts/measure-hook-calls.ts --root . --events PreToolUse,PostToolUse,UserPromptSubmit \
  --runs 15 --label jit --hook-exec "$JEXEC" --out "$OUT/t3-jit.json" > "$OUT/t3-jit.log"
H2=$(bun -e "process.stdout.write(JSON.stringify({AMEM_HOOK_WORKER: JSON.stringify([\"$BUN\",\"--smol\",\"$STAGE/src/session-brief-worker.ts\"])}))")
TMPDIR=$(mktemp -d) bun scripts/measure-hook-calls.ts --root . --events PreToolUse,PostToolUse,UserPromptSubmit \
  --runs 15 --label compiled-hook+jit-worker --hook-exec "$(printf '["%s"]' "$STAGE/dist/amem-hook")" \
  --hook-env "$H2" --compare-with "$OUT/t3-jit.json" --out "$OUT/t3-arm2.json" > "$OUT/t3-arm2.log"
H3=$(bun -e "process.stdout.write(JSON.stringify({AMEM_HOOK_WORKER: JSON.stringify([\"$STAGE/dist/amem-worker\"])}))")
TMPDIR=$(mktemp -d) bun scripts/measure-hook-calls.ts --root . --events PreToolUse,PostToolUse,UserPromptSubmit \
  --runs 15 --label compiled --hook-exec "$(printf '["%s"]' "$STAGE/dist/amem-hook")" \
  --hook-env "$H3" --compare-with "$OUT/t3-jit.json" --out "$OUT/t3-compiled.json" > "$OUT/t3-compiled.log"
```

`--hook-env` refuses `HOME`, `AMEM_HOME`, `AGENTHUB_HOME`, `XDG_CONFIG_HOME` and `BUN_RUNTIME_TRANSPILER_CACHE_PATH` by exit 2 before any warmup: the first four decide where the hook stores its capture, and the last would split the cache one count is meant to cover. The Linux series ran the same commands inside `dot remote run dev/agent-mem/.worktrees/t746 --wait 14m -- bash -lc '...'`, with its own stage directory and the same `--tree .` stage source, so its stage was built from the mirrored working tree at the same commit.
