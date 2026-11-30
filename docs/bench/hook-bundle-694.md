# #694 T1: hook stage attribution and a bundled hook entry (one Mac run, large TMPDIR)

Status: T1 receipt, not shipped. `dist/` and the stage are derived and not committed; `bin/amem.js` is unchanged and a source checkout runs `src/`.
Machine: one Mac run (Apple silicon, Bun 1.4.4), 2026-11-29. dgx02 was unreachable, so no repeated dgx02 runs back these numbers.

## Result

Observed on this fixture: the p50 outer wall was about 114-119 ms for both source and bundle. These are fixture observations only, not proof that a bundle gives no gain and not a ceiling on what it can save (AC1 is unverified, see below). T1 stays an unshipped experiment. The owner's decision on whether to continue #694 is pending: the earlier stop used a module-load ceiling that this receipt no longer supports.

Large TMPDIR: every run here used this agent session's scratch directory (about 96,000 entries) as TMPDIR, and the fixture project sat under it. PR #699 (#698 T1) shows that a working directory under such a directory makes each `bun --smol` start cost about 44-46 ms instead of about 5 ms on the Mac. That inflated the ~117 ms wall and the ~38-42 ms runtime start, so module load's ~10% share here is too low. PR #699’s corrected shared-cache series measures module load on tool and prompt events at 23.3-25.6% of wall time on dgx02 and 15.3-21.4% on the Mac, both with a fresh TMPDIR. These shares supersede the earlier 28-31% and 17-24% figures. Those shares do not show how much a bundle would save either.

- T1 equivalence evidence, partial: the direct `hookMain` subprocess entry matched source vs bundle in 5 of 5 runs on exit status, memory-home file paths, selected capture.db rows and stdout, with every fixture event persisted. Cursor DB state was not compared, four unchanged tests fail in the stage, and the launcher comparison was inconclusive.
- Real `bin/amem.js` launcher comparison: inconclusive under the Mac native budget (neither root drained its spool in 5 of 5 runs). Conclusive launcher-path equivalence is needed only for shipping, which T1 does not do.
- Stuck-spool cause in the earlier 34 ms experiment: the worker path at `src/hooks.ts:198` resolved into `dist/`, where no worker existed.
- Four load-time substitution tests fail only in the stage and stay untouched (see AC2).
- Where the time goes, corrected 2026-11-29: the installed hook command (`bun --smol <entry> hook <Event>`) and the `env -S bun --smol` shebang both already carry `--smol`, so `bin/amem.js` does not re-exec on those paths and the installed hook pays one Bun start, not two. The two-start figure below is a modelled fallback (a launch without `--smol`), not installed-hook cost. The attribution of the installed path to runtime start, module load and handler stages is #698 T1.

### What this receipt does not verify (OCR review 2026-12-01)

The owner's decision on #694 is pending. These claims stay unverified and must not be read as established:

- AC1, launcher improvement ceiling: the wall benchmark (`--wall`) counts every zero exit as a completed call, but the hook fails open with exit 0, so a timed call may have skipped work. It also has no bundled handler-stage trace (the stage script's anchors cannot apply to a bundle). The wall numbers are observations on this fixture only; they do not establish how much work each timed call did, so they neither prove no gain nor set a ceiling for a launcher or bundle improvement.
- AC2, partly checked: the direct-hook comparison (`--direct`, 5/5) covered every event's exit status, the memory-home file paths (13 files), selected capture.db rows (10) and stdout (7 outputs), with volatile ids and times masked. The comparison excludes virtual and FTS tables, cursor database state, and other file contents. The four substitution tests above fail in the stage. Direct-entry equivalence (5/5) is therefore partial evidence, and launcher-path equivalence is inconclusive. Full equivalence is not established.
- Module-load share: the large TMPDIR increased wall time and depressed the module-load share to about 10%. A savings estimate would require comparable completed hook work.

| Root | Outer wall | One runtime start | Two starts (modelled fallback) | Fallback re-exec overhead | Module load | Residual (fallback model) |
|---|---:|---:|---:|---:|---:|---:|
| source (pass 1) | 117.06 | 38.39 | 76.98 | 38.59 | 12.52 | 27.56 |
| bundle stage (pass 1) | 118.48 | 39.64 | 78.98 | 39.34 | 13.35 | 26.15 |
| source (pass 2) | 118.64 | 41.74 | 84.80 | 43.06 | 14.25 | 19.59 |
| bundle stage (pass 2) | 114.00 | 38.33 | 77.80 | 39.47 | 14.06 | 22.14 |

p50 in milliseconds, 30 PostToolUse runs per row through each root's real `bin/amem.js` (`bun scripts/hook-side-effects.ts --wall 30 <source> <stage> <source> <stage>`).
One runtime start is `bun --smol -e 0`. Two starts is a `bun -e` process that `execve`s `bun --smol -e 0`. It models the launcher's re-exec, which runs only for a launch without `--smol`; the outer wall here ran `bin/amem.js` through its `--smol` shebang and did not re-exec. Module load is importing `src/hooks.ts` minus one start. The residual column subtracts two starts and so understates the installed-path remainder by one start; it is kept only as the fallback model. Subtracting the separate one-start and module-load estimates from the launcher wall leaves an arithmetic remainder of about 62-66 ms. The harness did not trace what happened in that interval.

The separate probes measured one start at about 38-42 ms and module loading at about 12-14 ms under the large TMPDIR. The source and bundle module-load estimates were similar on this fixture.

Resolved by #698 T1 (PR #699): #694 measured one `bun --smol -e ''` start at about 4 ms from an ordinary cwd, while this harness measured about 38-42 ms because its starts ran with the fixture project as cwd under the large TMPDIR. Bun's start cost depends on the child's working directory; the launch parent (shell vs `Bun.spawnSync`) does not explain it.

### Source stage trace (existing `scripts/measure-hook-stages.ts`, cold SessionStart)

Warm attempt: `loaded` 44.1 ms (runtime start plus preload; the shebang carries `--smol`, so no re-exec), `parent-entry` 59.4 ms (module load about 15 ms), native git spawns 63.8-75.1 ms (about 11 ms), brief 76.1-81.6 ms, `output-ready` 82.3 ms. The cold first attempt adds about 30 ms before `parent-entry` and three native spawns on a project-cache miss.
The stages script validates its literal anchors against `src/` and inserts markers at load time, which a pre-bundled file cannot satisfy without changing `test/fakes/hook-stage-preload.ts`. T1 changes no test, so the bundle side is attributed only by the wall split above.

## AC2: equivalence

`bun scripts/hook-side-effects.ts --compare <source> <stage> [--direct]` runs all seven hook events as subprocesses in a private home per root. It first requires each root to show that it ran: every event exits 0 and capture.db holds exactly one row per hook event plus the transcript title (8 rows). Once both roots pass, the harness compares memory-home file paths, rows from non-virtual capture.db tables whose names do not contain `fts`, and stdout, with volatile ids, timestamps and the fixture-derived project and machine keys masked. Otherwise it prints `equivalent: null` with each root's persisted events and exits 2.

The two entry modes are separate evidence:

- Direct entry (`--direct`): a subprocess imports the root's `src/hooks.ts` and calls `hookMain` with the fixture's 2000 ms host deadline. It bypasses `bin/amem.js` and its re-exec, and compares only the listed observations. Source and stage both persisted all expected events, and the selected observations matched in 5 of 5 runs (13 file paths, 10 selected capture.db rows, 7 outputs). The source control matched in 1 of 1.
- Real launcher (default): `<root>/bin/amem.js hook <event>` with the native deadline. Every event exits 0 with the same stdout bytes for both roots, but neither root persisted all 8 rows in any run: 5 of 5 compare runs printed `equivalent: null`. Per-root single runs: source persisted 0 rows in 5 of 5; stage persisted 0, 1, 0, 1 and 3 rows. The rest stayed in `hook-spool/` (4-6 records), as the native budget allows. Launcher-path equivalence is therefore not established on this Mac. It needs the dgx02 runs, or a fixture that drains the spool before the comparison.

Subprocess runs are the AC2 evidence. No test was edited.

The existing hook test files were also run unchanged inside the stage (one Mac run). Passing in the stage: hook-lifecycle, hook-output-contract, hook-native, hook-project (12), hook-read-deadline (5), hook-includes (5), hook-drain-accounting (10). Failing in the stage only, and passing at the source root:

- hook-pending-lossless: `unavailable brief preserves the untrusted header and native byte bound` (oversized false and true).
- hook-session-priority: `a repeated full-tier refusal cannot discard the brief already computed by recovery`, with and without the optional capture load.

These tests replace a module by path at load time (`Bun.plugin` `onLoad` on `session-brief.ts`, `hook-project.ts` or `memory/capture.ts`). The bundle inlines those modules, so the substitution never applies and the test sees the real module. That is a test-harness dependency on the module layout, not a hook behaviour difference, so the tests stay unedited. Fifteen hook test files use `onLoad` this way (hook-host-boundary, hook-native-work-screen, hook-pending-lossless, hook-project-async, hook-project, hook-session-metadata, hook-session-priority, hook-session-reserve, hook-spool-identity, hook-spool-summary-pressure, hook-spool-writing, hook-spool, hook-timeout-phases, hook-transcript-interleave, hook-transcript-worker). Only those run above were checked in the stage; T2 has to decide how they cover a shipped bundle.


## Why the earlier 34 ms experiment left captures in the spool

Reproduced in a scratch stage with `src/hooks.ts` re-exporting `dist/hooks.js` (a plain `bun build --outfile dist/hooks.js`): 14 files, 0 capture rows, no capture.db, the captures left in `hook-spool/` and one in `.capacity/`. The cause is the worker spawn at `src/hooks.ts:198`. `new URL("./session-brief-worker.ts", import.meta.url)` resolves against `dist/`, where no worker exists. The spawn's child exits at once, the parent takes the fail-open path, the receipt never drains and no capture store opens. The fast wall came from never running the worker.

Isolation: with a shim at `dist/session-brief-worker.ts` that imports the source worker, the worker started and exited 0 but still drained nothing. `import.meta.main` is false in an imported module, so the worker body never ran. With the real bundled worker at `dist/` (its `../../package.json` left unrewritten), the stage drained to capture.db like the source (10 capture-db rows, measured with the earlier comparator before the persistence check existed). So the cause is the worker file, not the package.json floor read: an unreadable `READER_VERSION` did not change this workload's side effects.

## Path-relative sites

The build (`bun scripts/build-hook.ts`, into a fresh temp directory, or `--out` naming a path that must not exist yet; it never erases a directory) scans every module in the closure of `src/hooks.ts` and `src/session-brief-worker.ts` (103 inputs) and fails on any reachable site that is not listed below, or whose text no longer matches, and tells the operator to add or correct the reviewed `bundleSites` entry and this table before retrying. The stage copies the whole package tree and replaces only those two files, at the same `src/` depth.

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

The path-site guard counts the reviewed expression in the full source text. If a future edit moves its sole occurrence into a comment, the guard can accept it and rewrite the comment. A second, different path expression on the same line as a reviewed expression can also pass because the guard checks matching lines.

### Writer attestation

The hook closure reaches writer attestation: `sync-placement-checkpoint-person.ts` (`checkpointOnBound` own-root default) and `sync-placement-writer-context.ts` (`ownRoot`). Both resolve to the stage's package root after the rewrite above, which is the same root the source checkout reports. Without the rewrite, the `../..` default would name the parent of the package root, a different writer root. AC2 did not exercise a placement checkpoint, so equivalence here rests on the resolved path, not on a run.

## Commands

```
bun scripts/build-hook.ts            # fresh temp stage; --out <new path> refuses an existing path
bun scripts/hook-side-effects.ts --compare <source> <stage> --direct
bun scripts/hook-side-effects.ts --compare <source> <stage>
bun scripts/hook-side-effects.ts --wall 30 <source> <stage>
bun scripts/measure-hook-stages.ts
```
