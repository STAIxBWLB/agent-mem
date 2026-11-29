# #694 T1: hook stage attribution and a bundled hook entry (one Mac run)

Status: T1 receipt, not shipped. `dist/` and the stage are derived and not committed; `bin/amem.js` is unchanged and a source checkout runs `src/`.
Machine: one Mac run (Apple silicon, Bun 1.4.4), 2026-11-29. dgx02 was unreachable, so no repeated dgx02 runs back these numbers.

## Result

The bundle gives no measurable gain on this run. The continue threshold (p50 outer-wall drop of at least a quarter with identical side effects) is not met. Side effects are identical (AC2 passes).

| Root | Outer wall p50 | Runtime start p50 | Module load p50 | Handler p50 |
|---|---:|---:|---:|---:|
| source (pass 1) | 116.89 | 36.29 | 11.40 | 69.20 |
| bundle stage (pass 1) | 117.07 | 37.17 | 11.86 | 68.04 |
| source (pass 2) | 118.22 | 37.37 | 11.62 | 69.23 |
| bundle stage (pass 2) | 116.70 | 36.67 | 12.75 | 67.28 |

Milliseconds, 30 PostToolUse runs per row through each root's real `bin/amem.js` (`bun scripts/hook-side-effects.ts --wall 30 <source> <stage> <source> <stage>`).
Runtime start is `bun --smol -e 0`; module load is importing `src/hooks.ts` minus runtime start; handler is outer wall minus both. The outer wall includes the `--smol` re-exec in `bin/amem.js`, so runtime start is paid twice inside it.

Reading: module loading is about 11-13 ms of the wall and the bundle does not shrink it, because Bun's transpile cache already makes the 103 source modules cheap. Runtime start (about 36 ms, twice through the re-exec) and the handler (about 68 ms, mostly native git spawns and the worker) dominate, and a bundle touches neither.

### Source stage trace (existing `scripts/measure-hook-stages.ts`, cold SessionStart)

Warm attempt: `loaded` 44.1 ms (runtime start plus re-exec plus preload), `parent-entry` 59.4 ms (module load about 15 ms), native git spawns 63.8-75.1 ms (about 11 ms), brief 76.1-81.6 ms, `output-ready` 82.3 ms. The cold first attempt adds about 30 ms before `parent-entry` and three native spawns on a project-cache miss.
The stages script validates its literal anchors against `src/` and inserts markers at load time, which a pre-bundled file cannot satisfy without changing `test/fakes/hook-stage-preload.ts`. T1 changes no test, so the bundle side is attributed only by the wall split above.

## AC2: equivalence

`bun scripts/hook-side-effects.ts --compare <source> <stage> --functional` runs all seven hook events as subprocesses in a private home per root and compares the memory-home file tree, every capture.db table row and stdout. Volatile ids, timestamps and the fixture-derived project and machine keys are masked.

- source vs stage: equivalent in 5 of 5 runs (13 files, 10 capture rows, 7 outputs, capture.db present, 2 spool control files).
- source vs source: equivalent in 2 of 2 runs (the noise control).

Subprocess runs are the AC2 evidence. No test was edited.

The existing hook test files were also run unchanged inside the stage (one Mac run). Passing in the stage: hook-lifecycle, hook-output-contract, hook-native, hook-project (12), hook-read-deadline (5), hook-includes (5), hook-drain-accounting (10). Failing in the stage only, and passing at the source root:

- hook-pending-lossless: `unavailable brief preserves the untrusted header and native byte bound` (oversized false and true).
- hook-session-priority: `a repeated full-tier refusal cannot discard the brief already computed by recovery`, with and without the optional capture load.

These tests replace a module by path at load time (`Bun.plugin` `onLoad` on `session-brief.ts`, `hook-project.ts` or `memory/capture.ts`). The bundle inlines those modules, so the substitution never applies and the test sees the real module. That is a test-harness dependency on the module layout, not a hook behaviour difference, so the tests stay unedited. Fifteen hook test files use `onLoad` this way (hook-host-boundary, hook-native-work-screen, hook-pending-lossless, hook-project-async, hook-project, hook-session-metadata, hook-session-priority, hook-session-reserve, hook-spool-identity, hook-spool-summary-pressure, hook-spool-writing, hook-spool, hook-timeout-phases, hook-transcript-interleave, hook-transcript-worker). Only those run above were checked in the stage; T2 has to decide how they cover a shipped bundle.

The real `bin/amem.js` path (no `--functional`) is not a stable AC2 basis on a loaded Mac: under the native 140 ms budget the worker drain sometimes does not start, so even source vs source differs (2 of 3 equivalent, 1 of 3 with capture.db). `--functional` uses the fixture's 2000 ms host deadline on the same subprocess path.

## Why the earlier 34 ms experiment left captures in the spool

Reproduced in a scratch stage with `src/hooks.ts` re-exporting `dist/hooks.js` (a plain `bun build --outfile dist/hooks.js`): 14 files, 0 capture rows, no capture.db, the captures left in `hook-spool/` and one in `.capacity/`. The cause is the worker spawn at `src/hooks.ts:198`. `new URL("./session-brief-worker.ts", import.meta.url)` resolves against `dist/`, where no worker exists. The spawn's child exits at once, the parent takes the fail-open path, the receipt never drains and no capture store opens. The fast wall came from never running the worker.

Isolation: with a shim at `dist/session-brief-worker.ts` that imports the source worker, the worker started and exited 0 but still drained nothing. `import.meta.main` is false in an imported module, so the worker body never ran. With the real bundled worker at `dist/` (its `../../package.json` left unrewritten), the stage matched the source. So the cause is the worker file, not the package.json floor read: an unreadable `READER_VERSION` did not change this workload's side effects.

## Path-relative sites

The build (`bun scripts/build-hook.ts --out <stage>`) scans every module in the closure of `src/hooks.ts` and `src/session-brief-worker.ts` (103 inputs) and fails on any reachable site that is not listed below, or whose text no longer matches. The stage copies the whole package tree and replaces only those two files, at the same `src/` depth.

| Site | Reachable from hook | Bundle resolution |
|---|---|---|
| src/hooks.ts:198 worker URL | yes | unchanged: the bundled worker sits beside it at `src/session-brief-worker.ts` |
| src/memory/formats.ts:32 `../../package.json` | yes | rewritten to `../package.json` |
| src/memory/platform.ts:9 `createRequire` | yes | unchanged: only loads the builtin `node:child_process` |
| src/memory/sync-placement-checkpoint-person.ts:268 `ownRoot` default `../..` | yes | rewritten to `..` (package root) |
| src/sync-placement-writer-context.ts:238 `ownRoot` `..` | yes | unchanged: the module already sits in `src/` |
| src/memory/sync-placement-checkpoint-person.ts:264 | yes | doc comment, no code |
| src/cli.ts:92, 757, 773, 852, 900, 1726 | no | not bundled |
| src/memory/doctor.ts:466 | no | not bundled |
| src/memory/eval-fixture.ts:14, 16 | no | not bundled |
| src/memory/sync-placement-realm-admission.ts:308 | no | not bundled |
| src/memory/sync-placement-remote-admission.ts:166 | no | not bundled |
| src/setup-console.ts:23, src/setup-drift.ts:229, src/setup.ts:158, 340, 800 | no | not bundled |
| src/skills-install.ts:19, src/ui/inbox-cache.ts:41, src/ui/inbox-worker-version.ts:11, src/ui/plugin.ts:56 | no | not bundled |

### Writer attestation

The hook closure reaches writer attestation: `sync-placement-checkpoint-person.ts` (`checkpointOnBound` own-root default) and `sync-placement-writer-context.ts` (`ownRoot`). Both resolve to the stage's package root after the rewrite above, which is the same root the source checkout reports. Without the rewrite, the `../..` default would name the parent of the package root, a different writer root. AC2 did not exercise a placement checkpoint, so equivalence here rests on the resolved path, not on a run.

## Commands

```
bun scripts/build-hook.ts --out <stage>
bun scripts/hook-side-effects.ts --compare <source> <stage> --functional
bun scripts/hook-side-effects.ts --wall 30 <source> <stage>
bun scripts/measure-hook-stages.ts
```
