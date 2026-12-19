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
| macOS arm64 | `dist/amem-hook` | 75,198,946 | 772 | `415fcde4d6d3c7767e3dd4aa8ebdbf32` | 305 | 60,152 |
| macOS arm64 | `dist/amem-worker` | 64,003,810 | 388 | `e4bccffbb3250f4af808afcf45ebf1c5` | 178 | 33,575 |
| Linux x64 | `dist/amem-hook` | 91,347,920 | 1,205 | `3fc976fd535b800db4a3523dbd977d83` | 305 | 60,152 |
| Linux x64 | `dist/amem-worker` | 81,026,000 | 615 | `59e93e65d8aaa8fd32308a829f583871` | 178 | 33,575 |

The stage row records one directory, `<stage>`, and both binaries under it: the build ran with the stage as its working directory, so a relative `--stage` resolved against the invoker and again under the stage would have produced `<stage>/<stage>/dist`, and the two resolutions now happen once.

`--stage` must name a directory that does not exist or is empty. Extraction has no keep-existing option, so a stage directory holding anything is refused before the copy with `is not a fresh directory (it still holds files)` or `(it is not a directory)`, rather than written over: a reused directory would keep whatever an earlier run left there, and the stage would no longer be the base plus its two named patches. The archive is built in a private temporary directory of its own and removed after extraction, so nothing is written beside either the package root or the stage.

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

Scanned at the base commit by the TypeScript parser, not by text: 307 files (`src/**/*.ts` plus `bin/amem.js`), 13 files with 117 `import(...)` calls and 54 `import type (...)` nodes, every specifier of both a string literal, including the eleven calls on one line in `src/cli.ts:636` (the MCP preload list); the only two `import(` tokens in the tree that are neither a call nor a type node are prose inside comments (`src/cli.ts:630`, `src/memory/sync-placement-transport.ts:814`). 45 files make 91 file-read call sites (81 `readFileSync(`, 10 `readFile(`, no `Bun.file`).

| Assumption | Where | Outcome |
|---|---|---|
| Dynamic imports resolve at run time | 13 files, 117 calls (and 54 `import type` nodes) | Works unchanged. Every specifier is a literal, so the build bundles each one; no lookup happens at run time. |
| Files are read from beside the module | 45 files, 91 call sites | Works unchanged on a hook path. Every read takes a path the caller supplies (memory home, project, fixture); none resolves beside the bundle. TS100098 names the 14 the build cannot see, all CLI-only skill files, which an `--asset` build would embed and no hook path reads. |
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

One condition belongs with these numbers. **No stage attribution.** With `--hook-exec` the harness passes no preload, so the summaries carry no usable stage marks: every row reports `stages 0/15`, `unattributedP50` equal to the outer wall, `unattributedShare 100` and `cacheHitsObserved 0`. The tables below therefore report wall and RSS only. A "hit" cell is confirmed before the sample, not asserted by construction: `warmProjectCache` runs the project resolver under the series' own counted home, diverting only the warm start's own Bun transpiler cache so the platform cache those tables carry is untouched by it, and `projectCacheHit` then resolves again under that same home with a Git reader that throws on every call, so only a binding whose cwd, scope, validity, binary and project all still match can answer. A miss throws before any sample is taken, and every `hit` sample repeats the check. The claim is therefore that the binding the series published is the one the call's home and cwd resolve under; no mark inside the hook process reports the hit, which is what the absent preload leaves unobservable. #698's stage shares needed its preload and do not apply here.

Wall is milliseconds, p50 / p95, per event and project-cache state. RSS is the hook metric row's owned-image scope (self plus child), in MB, p50 / p95. Percentages are reductions of the `jit` p50 and p95 in the same cell.

### macOS arm64, Apple M5 Max (18 cores, 64 GiB), macOS 27.2.1 build 26B131

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `jit` | 104.89 / 116.07 | 105.01 / 114.31 | 109.37 / 122.21 | 102.98 / 110.88 | 104.09 / 111.39 | 116.44 / 129.42 |
| `compiled-hook+jit-worker` | 77.93 / 81.47 | 77.63 / 80.22 | 83.19 / 89.68 | 89.24 / 93.65 | 93.06 / 108.08 | 95.60 / 102.45 |
| `compiled` | 70.49 / 87.69 | 70.85 / 84.30 | 66.45 / 77.95 | 66.83 / 78.33 | 71.57 / 78.11 | 73.68 / 83.95 |

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `compiled-hook+jit-worker` | 25.7% / 29.8% | 26.1% / 29.8% | 23.9% / 26.6% | 13.3% / 15.5% | 10.6% / 3.0% | 17.9% / 20.8% |
| `compiled` | 32.8% / 24.5% | 32.5% / 26.3% | 39.2% / 36.2% | 35.1% / 29.4% | 31.2% / 29.9% | 36.7% / 35.1% |

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `jit` | 71.30 / 72.22 | 71.41 / 72.58 | 71.31 / 71.84 | 71.39 / 72.33 | 71.69 / 72.59 | 70.78 / 72.56 |
| `compiled-hook+jit-worker` | 61.50 / 62.09 | 61.47 / 62.30 | 61.81 / 62.33 | 61.42 / 61.94 | 61.69 / 62.36 | 61.31 / 61.80 |
| `compiled` | 50.61 / 50.70 | 50.56 / 50.66 | 50.53 / 50.59 | 50.53 / 50.59 | 50.55 / 50.64 | 50.58 / 50.69 |

RSS p50 reduction: `compiled-hook+jit-worker` 13.3-14.0%, `compiled` 28.5-29.5%.

### Linux x64, remote development runner on dgx01 (container, Bun 1.5.0 at `/usr/local/bin/bun`)

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `jit` | 97.99 / 101.31 | 98.28 / 124.31 | 101.99 / 105.36 | 102.98 / 106.38 | 103.93 / 126.61 | 100.96 / 105.22 |
| `compiled-hook+jit-worker` | 79.44 / 82.83 | 77.35 / 81.60 | 78.99 / 82.02 | 78.58 / 82.27 | 77.84 / 154.92 | 78.15 / 84.12 |
| `compiled` | 53.09 / 56.41 | 53.72 / 57.94 | 52.49 / 55.59 | 52.95 / 58.65 | 46.72 / 49.79 | 45.68 / 54.10 |

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `compiled-hook+jit-worker` | 18.9% / 18.2% | 21.3% / 34.4% | 22.6% / 22.2% | 23.7% / 22.7% | 25.1% / -22.4% | 22.6% / 20.1% |
| `compiled` | 45.8% / 44.3% | 45.3% / 53.4% | 48.5% / 47.2% | 48.6% / 44.9% | 55.0% / 60.7% | 54.8% / 48.6% |

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `jit` | 76.64 / 77.03 | 76.64 / 77.21 | 76.48 / 77.02 | 76.48 / 76.90 | 76.53 / 77.17 | 76.53 / 77.05 |
| `compiled-hook+jit-worker` | 73.32 / 73.77 | 73.29 / 74.05 | 73.41 / 73.66 | 73.48 / 73.89 | 73.39 / 73.77 | 73.43 / 73.73 |
| `compiled` | 67.45 / 67.55 | 67.34 / 67.61 | 67.40 / 67.70 | 67.36 / 67.66 | 67.45 / 67.66 | 67.44 / 67.63 |

RSS p50 reduction: `compiled-hook+jit-worker` 3.9-4.4%, `compiled` 11.9-12.1%. The Linux `rawRss` scope (`process.resourceUsage().maxRSS` plus the child's raw peak) differs from these figures in both directions, for example `jit` miss at 127.69 MB against `rssP50` 76.64 MB, because Linux `maxRSS` misreports a process that has exited. RSS is therefore compared within a platform only, on the metric row's owned-image scope; the raw figures are in the JSON.

Accounting is clean in 32 of the 36 summary rows: `outcomes` all `complete`, `drained 15`, `pending 0`, `drainSkipped 0`, `captureUnreadable 0`, `ownRows 15`, `rssObserved 15/15` and `cwdEntries [1]`. The other four each hold one sample that did not drain, and none of them is a `compiled` arm:

| Host | Arm | Cell | Outcomes | Drained | Pending | Unreadable | Own rows |
|---|---|---|---:|---:|---:|---:|---:|
| macOS arm64 | `jit` | UserPromptSubmit hit | 13 `complete`, 2 `unfinished` | 12 | 3 | 1 | 12 |
| Linux x64 | `jit` | PreToolUse hit | 15 `complete` | 14 | 1 | 1 | 14 |
| Linux x64 | `jit` | UserPromptSubmit miss | 15 `complete` | 14 | 1 | 1 | 14 |
| Linux x64 | `compiled-hook+jit-worker` | UserPromptSubmit miss | 15 `complete` | 14 | 1 | 0 | 14 |

The macOS `jit` cell is the reference side the per-call comparison below meets at positions #1, #4 and #5: two calls the rule counts `unfinished`, and one whose capture file could not be read. All 90 samples in each of the six arms exited 0 with no signal, and every sample wrote its own metric row. Both `compiled` arms drained 15 of 15 in every cell on both hosts.

## T3, AC4: equivalence, per call and per event

Two series answer AC4. The per-call series is the timed one above: each compiled arm is run with `--compare-with` against the `jit` arm's own output file, and its 90 timed calls are compared one by one with the JIT call at the same event, cache state and position in the series. Nine cells are compared per call: exit status, signal, masked stdout, masked stderr, the memory home's file paths, the capture rows the call wrote, the call's own row, the spool count after the call, and the hook's own `kind: "hook"` metric row restricted to `abandonedChildren`, `captureDrops`, `captureDropReason`, `drainSkipped`, `drained`, `recapShown`, `recapSkip`, `rssScope`, `rssSources`, `transcriptOffset`, `transcriptStopReason`. Timers and RSS are compared in AC3, never here. A cell either side never recorded is `incomplete`, a stall that survived its retakes is `incomplete`, and either withholds the gate; a differing cell is written as its own `mismatch` row beside the aggregate.

| Host | Arm | Calls | Equal | Differing | Incomplete | Gate |
|---|---|---:|---:|---:|---:|---|
| macOS arm64 | `compiled-hook+jit-worker` | 90 | 87 | 3 | 2 | withheld |
| macOS arm64 | `compiled` | 90 | 87 | 3 | 2 | withheld |
| Linux x64 | `compiled-hook+jit-worker` | 90 | 87 | 3 | 0 | withheld |
| Linux x64 | `compiled` | 90 | 88 | 2 | 0 | withheld |

**The gate is withheld in all four cells.** Nothing was adjusted to change that: the rule above is the one the runs were made with, and it is stated here as it ran.

Each mismatch was read back to its two samples. The eleven mismatch rows describe six distinct positions, five of them shared by both arms on their host, and ten of the eleven are settled by the reference side: the JIT hook there leaves its own call in the spool, writes no capture row for it, and reports `drained` absent or 0, sometimes with its capture file unreadable. Those are not positions where a compiled arm did something the JIT arm did not; they are positions where the JIT arm did not do what it does everywhere else. Every mismatch row differs in the same five cells — home paths, capture rows, own row, spool after and metric — which is the shape of one side having written one fewer capture record.

| Host | Arm | Event, cache, position | JIT reference | Compiled arm | Read as |
|---|---|---|---|---|---|
| macOS arm64 | both | UserPromptSubmit hit #1 | `unfinished`, spool 1, 0 capture rows, no `drained`, 3 home paths, 129.4 ms | `complete`, spool 0, 1 row, `drained 1`, 11 home paths | reference left its call |
| macOS arm64 | both | UserPromptSubmit hit #4 | same as #1, 120.8 ms | `complete`, spool 0, 1 row, `drained 1` | reference left its call |
| macOS arm64 | both | UserPromptSubmit hit #5 | `complete` with the capture unreadable, spool 1, 0 rows, `drained 0`, 124.8 ms | `complete`, spool 0, 1 row, `drained 1` | reference left its call |
| Linux x64 | both | PreToolUse hit #14 | `complete` with the capture unreadable, spool 1, 0 rows, `drained 0`, 124.3 ms | `complete`, spool 0, 1 row, `drained 1` | reference left its call |
| Linux x64 | both | UserPromptSubmit miss #10 | same as #14, 126.6 ms | `complete`, spool 0, 1 row, `drained 1` | reference left its call |
| Linux x64 | `compiled-hook+jit-worker` | UserPromptSubmit miss #8 | `complete`, spool 0, 1 row, `drained 1`, 104.7 ms | `complete`, spool 1, 0 rows, `drained 0`, 154.9 ms | **compiled arm left its call** |

So the per-call claim this receipt can make is narrow and exact: in 87 of 90 macOS and 87 or 88 of 90 Linux calls the nine cells agree, and the calls that do not agree are dominated by a JIT reference that failed to drain. The one exception is Linux `compiled-hook+jit-worker` at UserPromptSubmit miss #8, where the arm with the JIT worker took 154.9 ms, left its spool file behind and wrote no capture row — that is the compiled hook's own call unfinished, not the reference's. Neither arm with both entries compiled shows that on either host. The gate stays withheld in all four cells regardless, because the rule counts those positions as differing or incomplete whatever their cause.

The per-event series runs inside the stage harness, on fresh fixtures per event, and compares a whole call's observations rather than its timing: 3 warmup runs per event and arm (36 warmup records, never compared), then 3 compared calls per event and arm (36 compared calls, of which 24 candidate calls are paired against their JIT counterparts), with a retake for a call that overran on the host with neither a drain nor a deadline record. Neither host retook a call (0 and 0, against a policy of 2 retakes), and no `equivalence-stall` row was written anywhere.

| Event | Observations, identical in all three arms and both hosts |
|---|---|
| PreToolUse | 27 home paths, 2 capture rows, spool after 0, 0 stdout bytes |
| PostToolUse | 27 home paths, 2 capture rows, spool after 0, 0 stdout bytes |
| UserPromptSubmit | 27 home paths, 2 capture rows, spool after 0, 0 stdout bytes |
| SessionStart | 29 home paths, 1 capture row, spool after 1, 861 stdout bytes |

That table holds for 35 of the 36 compared rows. The exception is macOS `compiled` at PreToolUse, position 0: 27 home paths and 0 stdout bytes as above, but one capture row instead of two and a spool of 1 instead of 0, which is the call the harness records as `unfinished`. SessionStart keeps one spool file on every arm by design, so 1 is its expected count, not a residue.

The per-event verdicts are therefore **7 of 8 on macOS and 8 of 8 on Linux**. The macOS PreToolUse verdict for `compiled` is `equal: false` with `differing ["capture rows", "spool after", "metric"]` and `incomplete ["1 unfinished call(s): compiled@PreToolUse#0 unfinished"]`; the JIT run at that position drained, wrote two capture rows and returned 0 from the spool. The compiled hook's very first call to the stage wrote its capture after the read that compares it, so the compared row is short one record. The other 7 macOS verdicts and all 8 Linux verdicts are equal with no differing field.

One clarified reading: "equal" means no compared field differed. It does not mean the two processes were identical, and the no-preload arm cannot see stage marks (above), so stage-level equivalence was not observed.

The deadline path was observed on `Stop`, the event whose handler stages a backlog and then drains the worker. The harness seeds four staged `stageHookCapture` calls, starts the arm's own hook, and stops the worker with SIGSTOP, so the parent's own bounded wait fires against a worker that cannot finish. The worker is picked among the hook's own direct children by its argv: macOS reads the children through `libproc`, Linux reads `/proc/<pid>/task/<pid>/children`, and both poll until a child's command line names the worker the arm was configured with. Each run logged its own polls and any ambiguous match — 580, 232, 8,367 and 1,871 polls, 0 ambiguous — so no run stopped a child it could not name. Then: the hook's exit, the worker's reap, the deadline record, the skipped drain, the retained spool and its recovery by one ordinary JIT call.

| Host | Arm | Hook wall ms | Kill at ms | Bounded wait returned ms | Stopped worker pid | Survivors after exit | Spool after | Rows recovered | Backlog recovered | Spool after recovery |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| macOS arm64 | `jit` | 124.39 | 114.08 | 114.63 | 42899 | 0 | 5 | 7 | 4 | 0 |
| macOS arm64 | `compiled` | 121.24 | 111.24 | 111.81 | 43026 | 0 | 5 | 7 | 4 | 0 |
| Linux x64 | `jit` | 117.32 | 111.90 | 112.17 | 3212 | 0 | 5 | 7 | 4 | 0 |
| Linux x64 | `compiled` | 115.79 | 112.29 | 112.71 | 3267 | 0 | 5 | 7 | 4 | 0 |

All four runs returned the same verdict, every field true and no notes: `killed`, `stoppedWorker`, `reaped`, `deadlineRecorded`, `drainSkipped`, `captureRetained`, `captureRecovered`, `ok`. The reaps took 0.55, 0.56, 0.27 and 0.43 ms, inside the product's 10 ms reap bound. The kill reached the harness's own stopped child in the compiled arm as it did in the JIT arm (`workerExitObserved 1`), nothing survived the hook's exit, and the four staged excerpts plus the recovery call's own row (7 rows) reached the capture after the spool drained to 0. The compiled pair therefore keeps the deadline kill, the reap bound and the retained capture, on both hosts.

## AC5: the 25% p50 gate

The gate is at least 25% lower per-call p50 wall on the installed hook, with equivalence. p50 reduction per event and cache state:

| Event, cache | macOS, `compiled` | macOS, `compiled-hook+jit-worker` | Linux, `compiled` | Linux, `compiled-hook+jit-worker` |
|---|---:|---:|---:|---:|
| PreToolUse miss | 32.8% | 25.7% | 45.8% | 18.9% |
| PreToolUse hit | 32.5% | 26.1% | 45.3% | 21.3% |
| PostToolUse miss | 39.2% | 23.9% | 48.5% | 22.6% |
| PostToolUse hit | 35.1% | 13.3% | 48.6% | 23.7% |
| UserPromptSubmit miss | 31.2% | 10.6% | 55.0% | 25.1% |
| UserPromptSubmit hit | 36.7% | 17.9% | 54.8% | 22.6% |

- The p50 leg is met by the fully compiled pair (`compiled`) in all six cells on both hosts: macOS 31.2-39.2%, Linux 45.3-55.0%. Stated per platform and per event because that is what the work claims; there is no platform or event where it is below 25%.
- The compiled hook with a JIT worker (`compiled-hook+jit-worker`) does not meet it: macOS is above 25% in two of six (PreToolUse miss 25.7%, hit 26.1%) and below in four (PostToolUse miss 23.9%, hit 13.3%, UserPromptSubmit miss 10.6%, hit 17.9%); Linux is above in one of six (UserPromptSubmit miss 25.1%) and below in five (18.9-23.7%). It is a measurement of the hook entry alone, not a candidate for the gate.
- **AC5 as written is not passed**, because it is 25% with equivalence and the equivalence leg is withheld in all four AC4 cells above. The timing halves are met by `compiled` on both hosts and the timing half alone is not the claim. Neither the rule nor the threshold was changed to reach a different reading.
- p95 is reported beside p50 and is not the gate. `compiled` falls under 25% on p95 in one cell, macOS PreToolUse miss (24.5%); every other `compiled` cell stays at 26.3% or above. On Linux `compiled-hook+jit-worker`, UserPromptSubmit miss reads -22.4% on p95 against a 25.1% p50, because one sample of that series took 154.9 ms; its p50 is unaffected.
- Peak RSS drops are reported, not counted: `compiled` p50 is 50.53-50.61 MB against `jit`'s 70.78-71.69 MB on macOS (28.5-29.5% lower) and 67.34-67.45 MB against 76.48-76.64 MB on Linux (11.9-12.1% lower); `compiled-hook+jit-worker` is 61.31-61.81 MB on macOS (13.3-14.0% lower) and 73.29-73.48 MB on Linux (3.9-4.4% lower). A peak RSS drop alone does not ship.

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

`--hook-env` refuses `HOME`, `AMEM_HOME`, `AGENTHUB_HOME`, `XDG_CONFIG_HOME` and `BUN_RUNTIME_TRANSPILER_CACHE_PATH` by exit 2 before any warmup: the first four decide where the hook stores its capture, and the last would split the cache one count is meant to cover. Two malformed forms are refused earlier still, also with exit 2: a value that is not a JSON object prints `--hook-env is not a JSON object, so nothing was read from it`, and a member that is not a string prints `--hook-env gives <key> (<type>), which is/are not string values`, where the type is `null`, `array` or a `typeof` name. Neither refusal prints a value, only the field and its type. The Linux series ran the same commands inside `dot remote run dev/agent-mem/.worktrees/t746 --wait 14m -- bash -lc '...'`, with its own stage directory and the same `--tree .` stage source, so its stage was built from the mirrored working tree at the same commit.
