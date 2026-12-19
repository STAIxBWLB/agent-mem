# Compiled and JIT hooks on Bun 1.5.0 (#1068)

**Timing passed for the compiled pair in all 12 event and cache combinations. Strict equivalence failed on macOS.** Both compiled entries completed all 180 timed calls across the two platforms. A separate macOS check on a seeded home caught a compiled `PreToolUse` call that exited successfully with its own record still pending. That failure was on the compiled side. The two macOS discrepancies in the timed comparison were on the JIT side.

This T1-T3 receipt uses commit `58ec18667fd53900e93554a50e0fc0e27e036ff8` and the 0.63.0 product tree at `d65856057974e9b62819d4824eb17a8048e49ec4`. The [JSON observations](hook-compile-1068.json) include the full checker output, build results, probes, seeded calls, timing samples, discrepancies and deadline records. Absolute launch and fixture paths are masked. Times are milliseconds. Run numbers start at zero.

## T1 and AC1. Checks before and after staging

`bun check --aot --no-pretty` ran on both unmodified entries before building, then on the two entries in the scratch stage. The counts below were identical on macOS arm64 and Linux x64. All eight checks exited 0 with zero errors. No finding blocked compilation.

| Tree | Entry | Files | Lines | TS100058 | TS100098 | TS100173 |
|---|---|---:|---:|---:|---:|---:|
| package | `bin/amem.js` | 305 | 60,154 | 5 | 14 | 0 |
| package | `src/session-brief-worker.ts` | 178 | 33,575 | 1 | 0 | 0 |
| stage | `bin/amem.js` | 305 | 60,152 | 5 | 15 | 1 |
| stage | `src/session-brief-worker.ts` | 178 | 33,575 | 1 | 0 | 0 |

| Finding | Classification and evidence |
|---|---|
| TS100058 in `src/memory/` | Source. The hook graph constructs patterns at run time in `public-prune-witness.ts:36`, `purge-generation.ts:1014`, `purge-remote-git.ts:66,99` and `sync-placement-format.ts:41`. The worker reaches only the last. Fixed patterns or direct validation could avoid the runtime compilation. |
| Note on two expressions in `@staix/mcp-stdio` | Dependency source. The hook checker reports runtime compilation. Neither entry needs a build flag for it. |
| TS100098 in `src/skills-install.ts` | Asset flag for standalone skill installation. The hook graph includes 14 diagnostics at lines 27, 34 (five), 44 (five), 92, 95 and 109. Those files are inputs to the installer. No measured hook needed `--asset` for them. |
| TS100098 in `src/setup-console.ts:34`, stage only | Asset flag for console setup. The setup code reads `src/ui/plugin.ts` to hash it. This CLI path was outside the hook runs. |
| TS100173 in `src/hooks.ts:320`, stage only | Source. The fallback still names a worker file relative to the module. Both staged arms supplied a worker command, so neither used that fallback. |

## T2 and AC2. Builds and source assumptions

The stage copies the files from `npm pack` outside the package. It rejects links and special files in that copy before linking the installed dependencies and editing files. Two edits apply only to this copy. The launcher skips its interpreter re-exec and the worker spawn takes a command from `AMEM_HOOK_WORKER`. The measured binaries used `bun build --compile --aot` without extra flags. No package files or installed hook definitions changed.

| Platform | Entry | Bytes | Build ms | Bundled modules |
|---|---|---:|---:|---:|
| macOS arm64 | hook | 75,198,946 | 1997 | 305 |
| macOS arm64 | worker | 64,003,810 | 732 | 178 |
| Linux x64 | hook | 91,364,304 | 1175 | 305 |
| Linux x64 | worker | 81,026,000 | 583 | 178 |

| Assumption | Measured outcome or limit |
|---|---|
| `bin/amem.js` re-executes Bun for `--smol` | A flag can satisfy this guard. In the separate probe, `--compile-exec-argv=--smol` added the argument to `process.execArgv`. The bare build did not have it. The timed stage used the launcher edit described above. |
| `src/hooks.ts` launches a TypeScript worker with `process.execPath` | Requires a source change for a compiled parent. The executable itself occupies `process.execPath`. The mixed arm supplied Bun plus `--smol` and the staged worker source. The compiled pair supplied the worker binary. The deadline probe identified each worker from its command line. |
| `src/ui/inbox-cache.ts` forks `inbox-worker.ts` | Unchanged outside the hook path. This UI fork was never executed. A compiled UI parent using itself as the interpreter would need a separate worker launch change. |
| `src/memory/formats.ts:33` reads the release relative to the module | Worked unchanged. The same binary printed 0.63.0 before and after the scratch manifest changed to 0.64.0. Both with and without `--asset package.json`, the worker drained at floor 0.63.0 and without a floor, and left one item pending at 0.64.0. |
| `src/memory/platform.ts` loads process and async APIs through `createRequire` | Worked unchanged on the exercised paths, including project resolution and a nonempty SessionStart brief. No loader replacement or disk-code flag was used. |
| Dynamic imports | The two entry graphs built without `--aot-allow-code-from-disk`. All 117 runtime import expressions in 13 files use literal arguments. The 54 import-type nodes do not execute. This inventory does not establish which unrelated CLI branches are bundled or run. |
| File reads | 81 calls to `readFileSync` in 44 files and no `Bun.file` calls. The ten calls to the local `readFile` helper in `sync-placement-checkpoint.ts` exclude its declaration at line 48. The measured paths worked with fixture files on disk and no asset flags. See the separate setup warnings above. |

The inventory uses TypeScript 5.9.3 on 307 files under `src/` and `bin/amem.js`. It visits `CallExpression` nodes by callee and counts `ImportTypeNode` separately. The JSON `inventory.sites` lists the source locations. The four flag and release probes ran separately from the comparison calls.

## T3 and AC3. Wall time and peak RSS

Each platform ran 270 timed calls in one pass. The three arms were the installed JIT command (`bun --smol bin/amem.js hook <event>`), the compiled hook with a JIT worker (mixed), and the compiled pair. Each arm ran 15 calls per event and cache state. The numbers include every scheduled call, even if it failed to drain. There were no retries, no preloads and no stage attribution in the timed series.

- Each call used a fresh Git project with one entry (`.git`), an empty spool and no capture database. Each arm began with a fresh, empty temporary directory. The launch directory had 24 entries on both platforms.
- The project binding includes `HOME`. The preparatory process kept the measured environment and disabled only its own Bun transpiler cache. A read through the product resolver with publication disabled had to return without Git for each hit and request Git for each miss. All 270 hits and all 270 misses passed this pre-call probe. It checks availability immediately before timing. There is no instrumentation inside the timed process.
- Within each arm the Bun transpiler cache stayed warm across both project states. Real launches filled it before timing. The count stayed at 53 files for JIT, 27 for mixed and zero for the compiled pair, including the worker's cache location. The helper left the count unchanged.
- Wall covers parent launch through return. The peak RSS per call comes from the hook's `owned-images` metric. Its raw counterpart is recorded separately in JSON. The table reports the median and nearest-rank p95 of each. With 15 samples p95 is the maximum.

Each cell shows **wall p50 / p95 in ms** followed by **peak RSS p50 / p95 in MB**.

### macOS arm64

| Event | Cache | JIT | Mixed | Compiled pair |
|---|---|---:|---:|---:|
| PreToolUse | miss | 104.22 / 124.05 · 69.02 / 70.14 | 85.85 / 117.39 · 56.98 / 58.11 | 61.03 / 73.76 · 43.59 / 43.66 |
| PreToolUse | hit | 80.58 / 103.90 · 58.36 / 59.97 | 60.98 / 69.82 · 46.94 / 47.86 | 36.40 / 45.47 · 33.63 / 33.67 |
| PostToolUse | miss | 108.02 / 126.17 · 69.45 / 70.44 | 86.28 / 95.81 · 57.14 / 58.39 | 60.98 / 67.17 · 43.58 / 43.64 |
| PostToolUse | hit | 84.39 / 112.94 · 58.86 / 59.42 | 60.42 / 68.28 · 46.80 / 47.44 | 38.19 / 43.45 · 33.63 / 33.66 |
| UserPromptSubmit | miss | 105.09 / 128.58 · 69.09 / 71.14 | 78.48 / 93.35 · 57.27 / 57.92 | 62.12 / 68.91 · 43.53 / 43.67 |
| UserPromptSubmit | hit | 77.08 / 85.38 · 59.06 / 59.61 | 54.12 / 88.98 · 47.02 / 48.08 | 34.56 / 38.87 · 33.59 / 33.63 |

### Linux x64

| Event | Cache | JIT | Mixed | Compiled pair |
|---|---|---:|---:|---:|
| PreToolUse | miss | 101.04 / 104.04 · 76.64 / 77.34 | 74.03 / 80.93 · 70.53 / 73.27 | 52.39 / 55.99 · 66.46 / 66.83 |
| PreToolUse | hit | 90.26 / 92.75 · 72.40 / 72.75 | 67.39 / 72.83 · 68.00 / 68.44 | 44.74 / 47.62 · 62.13 / 62.32 |
| PostToolUse | miss | 101.19 / 104.87 · 76.84 / 77.16 | 75.10 / 76.63 · 72.39 / 72.66 | 50.61 / 56.53 · 66.50 / 66.73 |
| PostToolUse | hit | 88.94 / 90.73 · 72.40 / 73.03 | 67.30 / 72.39 · 68.05 / 68.45 | 44.84 / 51.62 · 62.05 / 62.21 |
| UserPromptSubmit | miss | 99.51 / 104.44 · 76.75 / 77.13 | 73.44 / 78.13 · 72.48 / 72.82 | 44.12 / 48.25 · 66.47 / 66.82 |
| UserPromptSubmit | hit | 84.69 / 87.31 · 72.22 / 72.79 | 67.13 / 72.26 · 68.09 / 68.35 | 42.75 / 47.12 · 62.06 / 62.25 |

## AC4. Completion and equivalence

The comparison matches event, cache state and position. It checks exit status, signal, stdout, stderr, relative home paths, capture contents, ownership of the row, spool count and selected hook metric fields. It masks volatile timestamps, fixture paths, hashes, row IDs and session IDs. Wall and RSS are reported separately. Before comparing, each side must complete independently. A successful exit with a missing, duplicate or unreadable capture, the wrong event or run marker, or a pending spool fails the three drain events.

| Platform | Timed arm compared with JIT | Equal | Incomplete or different | Strict gate |
|---|---|---:|---:|---|
| macOS arm64 | compiled-hook+jit-worker | 88/90 | 2 | withheld |
| macOS arm64 | compiled | 88/90 | 2 | withheld |
| Linux x64 | compiled-hook+jit-worker | 90/90 | 0 | pass |
| Linux x64 | compiled | 90/90 | 0 | pass |

All 540 timed calls exited 0 without a signal. The four mismatches above came from two JIT reference calls shared by both comparisons. In each case the JIT home was missing the capture spool subdirectory, had zero rows and left one pending item. Both alternatives wrote their own row and emptied the spool. Neither comparison discarded these positions.

| macOS JIT reference | Cache | Run | Wall ms | Observation |
|---|---|---:|---:|---|
| PostToolUse | miss | 0 | 126.17 | `drained` was 0 |
| UserPromptSubmit | miss | 1 | 128.58 | No `drained` field |

The [owner decision](https://github.com/STAIxBWLB/agent-mem/issues/1068#issuecomment-7867362306) distinguishes missed work on the JIT side from missed work on the compiled side. The two timed misses are consistent with fail-open deadline handling. These observations alone cannot attribute the exact cause or prove a later write.

### Separate checks on a seeded home

Each platform also ran three warmups and three comparison calls per event and arm, including SessionStart. The fixture starts with one capture and a project work item. For each drain event, completion requires the seed and exactly one new row carrying that call's marker. SessionStart intentionally leaves the seed and one pending spool item. Its JSON output must contain the seeded work marker in `additionalContext`. All 18 compared SessionStart calls met that condition.

Linux passed all eight event-by-arm comparisons. macOS passed five of eight. The following calls exited 0 with only the seed and one pending record. Their counterparts completed.

| macOS arm | Event | Run | Wall ms | Observation |
|---|---|---:|---:|---|
| Compiled pair | PreToolUse | 0 | 122.81 | No drain count. The JIT reference wrote its own capture. This is a compiled-side failure. |
| JIT | UserPromptSubmit | 1 | 115.54 | `drained` was 0. This affects both candidate comparisons. |

The excluded warmups are recorded too. All three macOS compiled PreToolUse warmups lacked their own capture and left one pending item. Linux JIT UserPromptSubmit warmup -1 had its row but still showed one pending item. None of those warmups replaced a measured call.

### Worker deadline and recovery

The Stop fixture staged four backlog items and suspended only the identified child worker. The parent killed the worker, observed its exit and preserved the Stop capture. In all four cases the hook exited 0, no stopped worker survived, and one later JIT call drained five pending items. The seven rows comprised the seed, the four backlog items exactly once, the Stop row and the recovery call.

| Platform | Arm | Kill ms | Reap interval ms | Handler ms | Outer wall ms | Result |
|---|---|---:|---:|---:|---:|---|
| macOS arm64 | jit | 113.162 | 0.518 | 114.318 | 122.670 | pass |
| macOS arm64 | compiled | 114.000 | 0.196 | 114.545 | 123.475 | pass |
| Linux x64 | jit | 112.240 | 0.255 | 113.392 | 116.741 | pass |
| Linux x64 | compiled | 111.159 | 0.365 | 111.881 | 114.180 | pass |

The verdict checks the hook's kill clock against 115 ms, the ordered, unrounded wait interval against 10 ms, the handler metric against 140 ms and outer wall against 300 ms. Each timed group's p95 was below 150 ms.

## AC5. Reduction in median wall time

Pass means at least 25% lower p50 than JIT for that same event, cache and platform. Percentages use unrounded medians. The timing verdict and completion verdict are independent.

| Platform | Event | Project cache | Mixed | Compiled pair |
|---|---|---|---:|---:|
| macOS arm64 | PreToolUse | miss | 17.63% fail | 41.44% pass |
| macOS arm64 | PreToolUse | hit | 24.32% fail | 54.82% pass |
| macOS arm64 | PostToolUse | miss | 20.12% fail | 43.55% pass |
| macOS arm64 | PostToolUse | hit | 28.40% pass | 54.75% pass |
| macOS arm64 | UserPromptSubmit | miss | 25.33% pass | 40.89% pass |
| macOS arm64 | UserPromptSubmit | hit | 29.78% pass | 55.16% pass |
| Linux x64 | PreToolUse | miss | 26.73% pass | 48.15% pass |
| Linux x64 | PreToolUse | hit | 25.34% pass | 50.43% pass |
| Linux x64 | PostToolUse | miss | 25.78% pass | 49.99% pass |
| Linux x64 | PostToolUse | hit | 24.32% fail | 49.58% pass |
| Linux x64 | UserPromptSubmit | miss | 26.20% pass | 55.66% pass |
| Linux x64 | UserPromptSubmit | hit | 20.73% fail | 49.52% pass |

The compiled pair passed 12 of 12 timing comparisons. Mixed passed three of six on macOS and four of six on Linux.

## Reproduction

Run on each native platform with Bun 1.5.0 and the locked dependencies installed. The Linux run used a fresh checkout of the same commit. Use a new scratch directory outside any Git repository. A comparison exit of 1 with an `equivalence` row records a withheld gate. Keep the file and continue with the next arm.

```bash
set -eu
out=$(mktemp -d)
pkg=$(npm pack --silent --ignore-scripts --pack-destination "$out")
tar -xzf "$out/$pkg" -C "$out"
ln -s "$PWD/node_modules" "$out/node_modules"
mkdir "$out/t2tmp"
TMPDIR="$out/t2tmp" bun scripts/measure-hook-aot.ts --root . --tree "$out/package" \
  --stage "$out/stage" --flag-probe --probe-stage "$out/probes" --runs 3 --out "$out/t2.json"

export out
for arm in jit mixed compiled
do
  mkdir "$out/tmp-$arm"
  label=$arm
  args=(--runs 15)
  if [ "$arm" = jit ]
  then
    exe=$(bun -e 'process.stdout.write(JSON.stringify([process.execPath,"--smol",process.env.out+"/package/bin/amem.js"]))')
  else
    exe=$(bun -e 'process.stdout.write(JSON.stringify([process.env.out+"/stage/dist/amem-hook"]))')
    if [ "$arm" = mixed ]; then label=compiled-hook+jit-worker; fi
    worker=$(ARM=$arm bun -e 'const dir=process.env.out+"/stage"
      const argv=process.env.ARM==="mixed" ? [process.execPath,"--smol",dir+"/src/session-brief-worker.ts"] : [dir+"/dist/amem-worker"]
      process.stdout.write(JSON.stringify({AMEM_HOOK_WORKER:JSON.stringify(argv)}))')
    args+=(--hook-env "$worker" --compare-with "$out/jit.json")
  fi
  rc=0
  TMPDIR="$out/tmp-$arm" bun scripts/measure-hook-calls.ts --root "$out/package" \
    --events PreToolUse,PostToolUse,UserPromptSubmit --label "$label" --hook-exec "$exe" \
    "${args[@]}" --out "$out/$arm.json" || rc=$?
  if [ "$rc" -ne 0 ]
  then
    [ "$rc" -eq 1 ] && grep -q '"kind": "equivalence"' "$out/$arm.json" || exit "$rc"
  fi
done
```
