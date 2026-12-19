# #1068 T1-T3 compiled hook against the JIT hook

This experiment measures the installed hook in private fixtures and changes no product code. Nothing under `src/`, `bin/` or `hooks/` in this package differs from the base commit: the compiled entries are built from a stage copy under `os.tmpdir()` that carries three source edits, each refused unless its anchor occurs exactly once in the copied tree. Base commit `d65856057974e9b62819d4824eb17a8048e49ec4` (v0.63.0), Bun 1.5.0 on both hosts. The JSON receipt beside this file (`hook-compile-1068.json`) holds every row behind the tables below. Absolute paths in it are masked as `<root>`, `<stage>` and `<bun>`, so no user or temporary path is stored; every other field is as recorded.

## Measured arms

One hook call is two processes in all three arms: the hook, then the session-brief worker it spawns.

| Arm | Hook process | Worker process | What it represents |
|---|---|---|---|
| `jit` | `<bun> --smol <root>/bin/amem.js hook <Event>` | `<bun> --smol <root>/src/session-brief-worker.ts` | The installed form (`hooks/hooks.json`). |
| `compiled-hook+jit-worker` | `<stage>/dist/amem-hook hook <Event>` | `<bun> --smol <stage>/src/session-brief-worker.ts` | A compiled hook only. |
| `compiled` | `<stage>/dist/amem-hook hook <Event>` | `<stage>/dist/amem-worker` | Both entries compiled. |

The shipped parent spawns its worker through `process.execPath`, which a compiled hook resolves to itself, so the stage names the worker argv in `AMEM_HOOK_WORKER` (patch 2). `AMEM_HOOK_WORKER` is a stage name only; no shipped code reads it.

Stage builds, `bun build --compile --aot --outfile <out> <entry>` on a `git archive HEAD` copy:

| Host | Entry | Bytes | Build ms | Build id | Modules | Checked lines |
|---|---|---:|---:|---|---:|---:|
| macOS arm64 | `dist/amem-hook` | 75,198,946 | 693 | `b67c8002974b90f293e8a48ed6c44887` | 305 | 60,150 |
| macOS arm64 | `dist/amem-worker` | 64,003,810 | 354 | `e2486b844f7557819b70f144c3364068` | 178 | 33,573 |
| Linux x64 | `dist/amem-hook` | 91,347,920 | 1,135 | `787296c534fa949535008d8f2ff1af5b` | 305 | 60,150 |
| Linux x64 | `dist/amem-worker` | 81,009,616 | 598 | `1aca07ee708c0e617e5ab49f8590c5cf` | 178 | 33,573 |

## T1, AC1: `bun check --aot`

`bun check --aot` reports what a build would refuse and writes no executable, so AC1 reads it on both entries before either build.

| Entry | Exit | Errors | Files | Lines | TS100058 | TS100098 |
|---|---:|---:|---:|---:|---:|---:|
| `bin/amem.js` | 0 | 0 | 305 | 60,150 | 5 | 14 |
| `src/session-brief-worker.ts` | 0 | 0 | 178 | 33,573 | 1 | 0 |

Both rows are identical on both hosts. Nothing blocks compilation: no diagnostic on either entry is an error, and both builds then succeeded (table above).

| Diagnostic | Count | Locations | Class | Remedy |
|---|---:|---|---|---|
| TS100058, regex compiled at run time | 5 | `src/memory/public-prune-witness.ts:36:100`, `src/memory/purge-generation.ts:1014:52`, `src/memory/purge-remote-git.ts:66:16`, `src/memory/purge-remote-git.ts:99:14`, `src/memory/sync-placement-format.ts:41:124` | warning, not blocking | fixable in source. Each of these builds a pattern from an interpolated width or generation (`new RegExp("^[a-f0-9]{${n}}$")` and two ref prefixes), so it compiles on first use. Caching one pattern per width, or checking hex without a regex, makes it static. Nothing requires it for the build. |
| TS100058, worker bundle | 1 | `src/memory/sync-placement-format.ts:41:124` | warning, not blocking | same site, reached through the worker entry. |
| Note, regex compiled at run time | 2 | `@staix/mcp-stdio` | warning, not blocking, not fixable in this source | The two patterns live in a dependency, so neither a local source edit nor a build flag changes them. They compile at first use. |
| TS100098, file read not embedded | 14 | `src/skills-install.ts:27:58`, `34:33` (5), `44:35` (5), `92:93`, `95:31`, `109:33` | needs a build flag | `--asset <path>` embeds the file. Only a build that must carry the skill files needs it, and no hook path reads them (AC2). |

## T2, AC2: every Context source assumption and its outcome

Scanned at the base commit: 307 files (`src/**/*.ts` plus `bin/amem.js`), 30 files with 173 `import(` occurrences, 45 files with 92 file-read call sites (81 `readFileSync(`, 11 `readFile(`, no `Bun.file`). Every dynamic-import specifier is a literal; the only two non-literal-looking hits are prose in comments (`src/cli.ts:630`, `src/memory/sync-placement-transport.ts:814`).

| Assumption | Where | Outcome |
|---|---|---|
| Dynamic imports resolve at run time | 30 files, 173 calls | Works unchanged. Every specifier is a literal, so the build bundles each one; no lookup happens at run time. |
| Files are read from beside the module | 45 files, 92 call sites | Works unchanged on a hook path. Every read takes a path the caller supplies (memory home, project, fixture); none resolves beside the bundle. TS100098 names the 14 the build cannot see, all CLI-only skill files, which a `--asset` build would embed. |
| `process.execve` re-exec for `--smol` | `bin/amem.js:17` | Needs the described code change. Every launch `amem setup` writes carries `--smol` (the #698 inventory), so the installed path never takes this branch, but a compiled binary launched without it would execve a missing interpreter path. Patch 1 drops only the re-exec; the process keeps its own PID, stdin and process group, and the boot-clock handoff below it is the shipped one. |
| The worker is a `.ts` file beside the parent | `src/hooks.ts:318` | Needs the described code change. Patch 2 reads the worker argv from `AMEM_HOOK_WORKER` in the stage. A shipped compiled hook would need its own way to name the worker binary. |
| This release's version is read from `package.json` | `src/memory/formats.ts:32-33` | Needs the described code change. Under AOT there is no `../../package.json` beside the module, and the build does not embed it. Patch 3 substitutes the build's own release literal. Unpatched, `amemReaderVersion()` returns undefined and every format floor refuses, which is fail-closed rather than wrong, but it refuses every home with a floor. |
| `createRequire(import.meta.url)` | `src/memory/platform.ts:9` | Works unchanged. It resolves node builtins only; nothing is loaded from disk through it. |
| A CLI worker is forked from `process.execPath` | `src/ui/inbox-cache.ts:41` | Works unchanged, and it is not on a hook path. The only importer of `src/ui/plugin.ts` is `src/setup-console.ts:23`, reached from `src/cli.ts` and `src/setup.ts`. A build that put this path behind a compiled entry would need the worker binary named the same way as patch 2. |

No hook-path assumption is fixable by a build flag alone: the three that fail are an execve, a `.ts` worker path and a `package.json` beside the binary, all source-level. `--asset` covers only the CLI-only skill files, which the hook never reads.

## T3, AC3 and AC5: timed calls

Each host ran 15 timed samples per event and cache state per arm, 90 samples per arm, one warmup sweep per event and cache state before the timed runs, and a fresh fixture with empty spool and no capture database before every sample. The shared Bun transpiler cache held 22 files in every arm. Each timed child's working directory held one entry (`.git`); the launch directory held 24 entries on the Mac and 23 on Linux.

Two conditions belong with these numbers.

- **No stage attribution.** With `--hook-exec`, the harness passes no preload, so the summaries carry no usable stage marks: every row reports `stages 0/15`, `unattributedP50` equal to the outer wall, `unattributedShare 100` and `cacheHitsObserved 0`. The tables below therefore report wall and RSS only. A "hit" cell is labelled by fixture construction (`warmProjectCache` resolves the project cache before the sample), not confirmed inside the measured process, and this receipt does not claim that the hook observed the hit. #698's stage shares needed its preload and do not apply here.
- **The macOS launch directory was large.** TMPDIR held 10,115 / 10,114 / 10,114 entries across the three arms. Per #698, one Bun start under a directory of that size costs about 44-50 ms on macOS. All three arms paid it, so the comparison is consistent, but both absolute figures and the compiled-to-JIT gap include it, and the Linux figures (6 / 8 / 10 entries) do not.

Wall is milliseconds, p50 / p95, per event and project-cache state. RSS is the hook metric row's owned-image scope (self plus child), in MB, p50 / p95. Percentages are reductions of the `jit` p50 and p95 in the same cell.

### macOS arm64, Apple M5 Max (18 cores, 64 GiB), macOS 27.2.1 build 26B131

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `jit` | 103.34 / 112.83 | 76.83 / 97.36 | 104.64 / 120.01 | 75.53 / 86.75 | 105.19 / 113.45 | 75.63 / 82.76 |
| `compiled-hook+jit-worker` | 84.52 / 90.66 | 56.27 / 59.52 | 84.01 / 87.43 | 58.51 / 66.63 | 83.60 / 100.00 | 56.51 / 65.26 |
| `compiled` | 64.09 / 72.02 | 32.75 / 40.16 | 56.08 / 59.57 | 29.49 / 32.14 | 56.71 / 65.28 | 30.12 / 37.77 |

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `compiled-hook+jit-worker` | 18.2% / 19.6% | 26.8% / 38.9% | 19.7% / 27.1% | 22.5% / 23.2% | 20.5% / 11.9% | 25.3% / 21.1% |
| `compiled` | 38.0% / 36.2% | 57.4% / 58.8% | 46.4% / 50.4% | 61.0% / 63.0% | 46.1% / 42.5% | 60.2% / 54.4% |

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `jit` | 83.81 / 85.22 | 66.80 / 69.23 | 83.80 / 86.77 | 66.34 / 67.69 | 83.39 / 85.75 | 66.19 / 68.06 |
| `compiled-hook+jit-worker` | 69.33 / 70.36 | 52.66 / 53.41 | 69.14 / 69.97 | 52.92 / 53.63 | 69.31 / 70.13 | 52.38 / 53.41 |
| `compiled` | 50.31 / 50.38 | 33.48 / 33.53 | 50.30 / 50.34 | 33.48 / 33.53 | 50.28 / 50.33 | 33.48 / 33.50 |

RSS p50 reduction: `compiled-hook+jit-worker` 16.9-21.2%, `compiled` 39.7-49.9%.

### Linux x64, remote development runner on dgx01 (container, Bun 1.5.0 at `/usr/local/bin/bun`)

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `jit` | 106.51 / 112.44 | 97.22 / 104.72 | 107.59 / 110.83 | 97.16 / 100.39 | 109.21 / 111.73 | 90.20 / 95.07 |
| `compiled-hook+jit-worker` | 72.35 / 77.07 | 63.81 / 68.67 | 73.52 / 81.91 | 70.12 / 72.61 | 80.86 / 85.68 | 69.12 / 74.10 |
| `compiled` | 45.31 / 50.47 | 41.27 / 44.70 | 48.30 / 55.56 | 45.55 / 49.98 | 52.22 / 55.11 | 45.58 / 49.66 |

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `compiled-hook+jit-worker` | 32.1% / 31.5% | 34.4% / 34.4% | 31.7% / 26.1% | 27.8% / 27.7% | 26.0% / 23.3% | 23.4% / 22.1% |
| `compiled` | 57.5% / 55.1% | 57.5% / 57.3% | 55.1% / 49.9% | 53.1% / 50.2% | 52.2% / 50.7% | 49.5% / 47.8% |

| Arm | PreToolUse miss | PreToolUse hit | PostToolUse miss | PostToolUse hit | UserPromptSubmit miss | UserPromptSubmit hit |
|---|---:|---:|---:|---:|---:|---:|
| `jit` | 81.73 / 82.98 | 77.19 / 77.74 | 81.84 / 82.32 | 77.31 / 78.12 | 81.58 / 82.17 | 77.07 / 77.73 |
| `compiled-hook+jit-worker` | 76.79 / 77.29 | 72.28 / 73.30 | 76.77 / 77.41 | 72.43 / 72.98 | 76.61 / 77.55 | 72.36 / 72.99 |
| `compiled` | 67.02 / 67.16 | 62.61 / 62.76 | 66.98 / 67.18 | 62.53 / 62.71 | 67.03 / 67.14 | 62.58 / 62.73 |

RSS p50 reduction: `compiled-hook+jit-worker` 6.0-6.4%, `compiled` 17.8-19.1%. The Linux `rawRss` scope (`process.resourceUsage().maxRSS` plus the child's raw peak) differs from these figures in both directions, for example `jit` miss at 110.25 MB against `rssP50` 81.73 MB, because Linux `maxRSS` misreports a process that has exited. RSS is therefore compared within a platform only, on the metric row's owned-image scope; the raw figures are in the JSON.

Accounting was identical in all 36 cells and both hosts: 15 runs with 15 distinct samples, `drained 15`, `pending 0`, `captureUnreadable 0`, `rssObserved 15/15`, `drainSkipped 0`, `workerOutcomes` all zero, and 90/90 samples exited 0 in each arm.

## T3, AC4: equivalence and the deadline path

Equivalence compares, for fresh fixtures per event, the compiled arm against the `jit` arm: exit status, the memory home's file paths (spool, `-wal`, `-shm` and `.lock` excluded, hashes masked), the capture rows the call wrote (`id`, `at` and `session` dropped, hashes masked), masked stdout and stderr, the spool file count after the call, and the hook's own `kind: "hook"` metric row restricted to `abandonedChildren`, `captureDrops`, `captureDropReason`, `drainSkipped`, `drained`, `recapShown`, `recapSkip`, `rssScope`, `rssSources`, `transcriptOffset`, `transcriptStopReason`. Timers and RSS are compared in AC3 instead. Each arm's first call per event is a cold start and is recorded apart as a warmup, never compared; a call that overran on the host with neither a drain nor a deadline record is retaken, at most twice.

Each host ran 3 warmups and 3 compared calls per event and arm: 36 warmup records, 0 retakes, 36 compared calls. Every call exited 0.

| Event | Observations, identical in all three arms and both hosts |
|---|---|
| PreToolUse | 27 home paths, 2 capture rows, spool after 0, 0 stdout bytes |
| PostToolUse | 27 home paths, 2 capture rows, spool after 0, 0 stdout bytes |
| UserPromptSubmit | 27 home paths, 2 capture rows, spool after 0, 0 stdout bytes |
| SessionStart | 29 home paths, 1 capture row, spool after 1, 861 stdout bytes |

SessionStart keeps one spool file on every arm by design, so 1 is its expected count, not a residue. The verdicts:

| Host | Events | Reference | Arms compared | Equal | Differing fields |
|---|---|---|---:|---|---|
| macOS arm64 | PreToolUse, PostToolUse, UserPromptSubmit, SessionStart | `jit` | `compiled-hook+jit-worker`, `compiled` | 8 / 8 | none |
| Linux x64 | PreToolUse, PostToolUse, UserPromptSubmit, SessionStart | `jit` | `compiled-hook+jit-worker`, `compiled` | 8 / 8 | none |

One clarified reading: "equal" means no compared field differed. It does not mean the two processes were identical, and the no-preload arm cannot see stage marks (above), so stage-level equivalence was not observed.

The deadline path was observed on `Stop`, the event whose handler stages a backlog and then drains the worker. The harness seeds four staged `stageHookCapture` calls, starts the arm's own hook, and stops the worker with SIGSTOP by the hook's child pid (macOS through `libproc`, Linux from `/proc/<pid>/task/<pid>/children` after the pid's argv names the worker), so the parent's own 1 s deadline fires against a worker that cannot finish. Then: the hook's exit, the worker's reap, the deadline record, the skipped drain, the retained spool and its recovery by one ordinary JIT call.

| Host | Arm | Hook wall ms | Kill at ms | Bounded wait returned ms | Stopped worker pid | Survivors after exit | Spool after | Rows recovered | Backlog recovered | Spool after recovery |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| macOS arm64 | `jit` | 122.25 | 113.35 | 113.53 | 78019 | 0 | 5 | 7 | 4 | 0 |
| macOS arm64 | `compiled` | 121.98 | 113.15 | 113.37 | 78129 | 0 | 5 | 7 | 4 | 0 |
| Linux x64 | `jit` | 115.62 | 111.30 | 111.56 | 2848 | 0 | 5 | 7 | 4 | 0 |
| Linux x64 | `compiled` | 114.20 | 111.34 | 111.47 | 2901 | 0 | 5 | 7 | 4 | 0 |

All four runs returned the same verdict, every field true and no notes: `killed`, `stoppedWorker`, `reaped`, `deadlineRecorded`, `drainSkipped`, `captureRetained`, `captureRecovered`, `ok`. The kill reached the harness's own stopped child in the compiled arm as it did in the JIT arm (`workerExitObserved 1`), nothing survived the hook's exit, and the four staged excerpts plus the recovery call's own row (7 rows) reached the capture after the spool drained to 0. The compiled pair therefore keeps the deadline kill, the reap bound and the retained capture, on both hosts.

## AC5: the 25% p50 gate

The gate is at least 25% lower per-call p50 wall on the installed hook, with equivalence. p50 reduction per event and cache state:

| Event, cache | macOS, `compiled` | macOS, `compiled-hook+jit-worker` | Linux, `compiled` | Linux, `compiled-hook+jit-worker` |
|---|---:|---:|---:|---:|
| PreToolUse miss | 38.0% | 18.2% | 57.5% | 32.1% |
| PreToolUse hit | 57.4% | 26.8% | 57.5% | 34.4% |
| PostToolUse miss | 46.4% | 19.7% | 55.1% | 31.7% |
| PostToolUse hit | 61.0% | 22.5% | 53.1% | 27.8% |
| UserPromptSubmit miss | 46.1% | 20.5% | 52.2% | 26.0% |
| UserPromptSubmit hit | 60.2% | 25.3% | 49.5% | 23.4% |

- The fully compiled pair (`compiled`) meets the gate in all six cells on both hosts, with equivalence (AC4).
- The compiled hook with a JIT worker (`compiled-hook+jit-worker`) does not: it stays below 25% in four of six cells on macOS (18.2-22.5%) and in one of six on Linux (UserPromptSubmit hit, 23.4%). It is a measurement of the hook entry alone, not a candidate for the gate.
- Peak RSS drops are reported, not counted: `compiled` p50 is 33.48-50.31 MB against `jit`'s 66.19-83.81 MB on macOS (39.7-49.9% lower) and 62.53-67.03 MB against 77.07-81.84 MB on Linux (17.8-19.1% lower). A peak RSS drop alone does not ship.

This receipt states the gate outcome and nothing about how or whether the compiled hook is adopted.

## Commands

```sh
bun scripts/measure-hook-aot.ts --self-check
# T1-T2 on each host, from a package tree with node_modules installed:
STAGE=$(mktemp -d); OUT=$(mktemp -d)
bun scripts/measure-hook-aot.ts --root . --stage "$STAGE" \
  --events PreToolUse,PostToolUse,UserPromptSubmit,SessionStart --runs 3 --out "$OUT/t2.json"
# T3, three arms, 15 runs per event and cache state:
BUN=$(command -v bun); TREE=$PWD
JEXEC=$(bun -e "process.stdout.write(JSON.stringify([\"$BUN\",\"--smol\",\"$TREE/bin/amem.js\"]))")
bun scripts/measure-hook-calls.ts --root . --events PreToolUse,PostToolUse,UserPromptSubmit \
  --runs 15 --label jit --hook-exec "$JEXEC" > "$OUT/t3-jit.json"
H2=$(bun -e "process.stdout.write(JSON.stringify({AMEM_HOOK_WORKER: JSON.stringify([\"$BUN\",\"--smol\",\"$STAGE/src/session-brief-worker.ts\"])}))")
bun scripts/measure-hook-calls.ts --root . --events PreToolUse,PostToolUse,UserPromptSubmit \
  --runs 15 --label compiled-hook+jit-worker --hook-exec "$(printf '["%s"]' "$STAGE/dist/amem-hook")" --hook-env "$H2" > "$OUT/t3-arm2.json"
H3=$(bun -e "process.stdout.write(JSON.stringify({AMEM_HOOK_WORKER: JSON.stringify([\"$STAGE/dist/amem-worker\"])}))")
bun scripts/measure-hook-calls.ts --root . --events PreToolUse,PostToolUse,UserPromptSubmit \
  --runs 15 --label compiled --hook-exec "$(printf '["%s"]' "$STAGE/dist/amem-hook")" --hook-env "$H3" > "$OUT/t3-compiled.json"
```

The Linux series ran the same three commands inside `dot remote run dev/agent-mem/.worktrees/t746 --wait 14m -- bash -lc '...'`, with its own stage directory and the same `--tree .` stage source, so its stage was built from the mirrored working tree at the same commit.
