# #698 T1: per-call hook cost attribution with the installed command line (one Mac run)

Status: measurement only, no product change. Two hosts, 15 runs per row each: the main series on dgx02 (`dot remote run`, Linux 6.8 container, 224 CPUs, Bun 1.4.4, 2026-11-30, head e2500132) and one labelled Mac run (Apple silicon, macOS, Bun 1.4.4, 2026-11-29). The dgx02 section comes first; the Mac sections below are kept unchanged.

Harness: `bun scripts/measure-hook-calls.ts` (marks in `scripts/hook-call-marks.ts`). Each call runs the exact command `amem setup` installs, `bun --smol <entry> hook <Event>` (src/setup.ts:268), in a private fixture home, with a BUN_OPTIONS preload that records numeric marks only. Every literal anchor is validated to occur exactly once before any run.

## Evidence limits (OCR review 2026-12-01)

These limits apply to both hosts' tables. No new measurement was run; T2 stays pending on the owner's choice. AC1 is not claimed as established.

- Cache state is confounded for SessionStart: miss and hit batches share one fixture whose per-cwd spool reserve accumulates across runs, so the two batches ran at different spool occupancy. The SessionStart miss vs hit difference is not a clean cache effect.
- Git attribution is approximate: the "git" figures count every native `spawnSync` the preload sees whose argv starts with `git`, and the async native-spawn marks can lose overlapping spawns. Read the git counts and times as upper-level indications, not exact git cost.
- "Worker spawn to reap" is only that interval. It includes deadline termination and does not observe whether the worker drained or with what outcome. It is not worker work time.
- SessionStart module load includes its stdin intake, and the stage anchors do not cover SessionStart's actual spool and output paths. A missing spool-write timing on SessionStart does not show that no write occurred.

## Main series: dgx02 (2026-11-30)

`TMPDIR=$(mktemp -d /tmp/hc.XXXX) bun scripts/measure-hook-calls.ts --startup-gap --runs 15`, then the same with `--runs 15`, inside `dot remote run`. Entry counts at start: TMPDIR 0 entries, `/tmp` 2, cwd (the worktree mirror) 21. The fixture project therefore sat under a small TMPDIR.

Startup gap, p50 ms: `bun --smol -e ''` 1.08; `-e 0` 2.55; fixture env 2.48; piped stdin 2.46; cwd = fixture project 2.52; cwd = `os.tmpdir()` 2.43; small new dir under it 2.41; cwd = `/tmp` 2.46. With a small TMPDIR no cwd pays a start penalty, consistent with the Mac `/tmp` column.

| Event | Cache | Outer wall p50 | Stages at or above a quarter | Ranking (stage p50 ms, share) |
|---|---|---:|---|---|
| PreToolUse | miss | 96.21 | worker spawn to reap, module load | worker 42.57 (44.2%), module load 27.54 (28.6%), project 9.11 (9.5%; git 3.59, 1 spawn), runtime start 3.43, preload 3.24, screen 2.31, spool write 2.17, stdin 0.68 |
| PreToolUse | hit | 85.76 | worker spawn to reap, module load | worker 41.86 (48.8%), module load 26.79 (31.2%), runtime start 3.35, preload 3.05, screen 2.30, spool write 2.14, project 0.94 (0 spawns), stdin 0.68 |
| PostToolUse | miss | 95.17 | worker spawn to reap, module load | worker 42.12 (44.3%), module load 27.01 (28.4%), project 9.57 (10.1%; git 3.70, 1 spawn), runtime start 3.23, preload 3.10, screen 2.31, spool write 2.12, stdin 0.64 |
| PostToolUse | hit | 85.40 | worker spawn to reap, module load | worker 42.12 (49.3%), module load 26.62 (31.2%), runtime start 3.27, preload 3.05, screen 2.28, spool write 2.11, project 0.94 (0 spawns), stdin 0.62 |
| UserPromptSubmit | miss | 93.59 | worker spawn to reap, module load | worker 42.12 (45.0%), module load 26.47 (28.3%), project 9.04 (9.7%; git 3.59, 1 spawn), runtime start 3.24, preload 3.04, spool write 2.12, screen 1.77, stdin 0.63 |
| UserPromptSubmit | hit | 84.53 | worker spawn to reap, module load | worker 41.57 (49.2%), module load 26.51 (31.4%), runtime start 3.22, preload 2.99, spool write 2.11, screen 1.80, project 0.92 (0 spawns), stdin 0.62 |
| SessionStart | miss | 63.94 | module load | module load 27.81 (43.5%), project 12.22 (19.1%; git 6.06, 1 spawn), runtime start 3.25, preload 2.99, screen 2.04, exit after output 1.64, stdin 0.91 |
| SessionStart | hit | 61.23 | module load | module load 27.68 (45.2%), project 10.05 (16.4%; git 8.11, 1 spawn), runtime start 3.21, preload 2.97, screen 2.03, exit after output 1.25, stdin 0.90 |

### The two hosts rank stages differently

- Worker spawn to reap is first on both hosts for tool and prompt events (dgx02 about 42 ms, Mac about 29-30 ms).
- Module load is second and at or above a quarter on every dgx02 row (about 27 ms, 28-45%); on the Mac it is about 14 ms and reaches a quarter only on SessionStart and some hits.
- Project resolution on a cache miss is a quarter-stage on the Mac (about 25-26 ms, 31%) but only about 9-12 ms (10-19%) on dgx02, where its attributed git spawn time is about 3.6-8 ms instead of 11-17 ms (approximate).
- SessionStart: dgx02 names only module load; the Mac names project resolution and module load.
- Runtime start is about 3.2-3.4 ms on dgx02 against 6.5-7 ms on the Mac.

So worker spawn-to-reap (not worker work time) is the stable top interval; the second stage is host-dependent (module load on Linux, git-backed project resolution on a Mac cache miss).

## Mac run (one run, 2026-11-29)

### Launch-parent control: shell-launched vs Bun.spawnSync (added 2026-11-30)

The same `--startup-gap --runs 15`, which now also times the start through `/bin/sh -c '<bun> --smol -e 0'` (how a host runs the installed hook string), with `/bin/sh -c ':'` as the shell's own baseline. p50 ms:

| Case | Mac, TMPDIR = scratch (103,597 entries) | Mac, TMPDIR = /tmp (3,103 entries) | dgx02, fresh TMPDIR (0 entries) |
|---|---:|---:|---:|
| Bun.spawnSync `bun --smol -e 0` | 5.55 | 5.51 | 2.64 |
| Bun.spawnSync, cwd = fixture project | 55.71 | 6.16 | 2.28 |
| Bun.spawnSync, cwd = /tmp | 6.48 | 8.13 | 2.29 |
| `/bin/sh -c ':'` (shell baseline) | 2.88 | 3.62 | 0.42 |
| `/bin/sh -c 'bun --smol -e 0'` | 8.48 | 10.17 | 3.20 |
| same, cwd = fixture project | 57.70 | 11.29 | 3.07 |
| same, cwd = /tmp | 9.49 | 10.14 | 3.14 |

The shell parent adds about its own baseline (about 3-5 ms on the Mac, under 1 ms on dgx02) and nothing else. The large-directory cwd penalty (about 50 ms on the Mac) appears the same under both parents. So the launch parent does not explain the #694 gap; the cwd does.

### The runtime start gap (4 ms vs about 36-42 ms), explained first

`bun scripts/measure-hook-calls.ts --startup-gap --runs 15`, p50 ms:

| Case | TMPDIR = jcode scratch (96,087 entries) | TMPDIR = /tmp (2,065 entries) |
|---|---:|---:|
| `bun --smol -e ''` (the #694 form) | 2.83 | 2.79 |
| `bun --smol -e 0` | 4.91 | 4.64 |
| fixture env (private HOME) | 4.70 | 4.32 |
| piped stdin | 4.78 | 4.53 |
| cwd = fixture project | **45.63** | 5.39 |
| cwd = `os.tmpdir()` itself | **46.33** | 5.31 |
| cwd = a small new dir under `os.tmpdir()` | **44.04** | 5.39 |
| cwd = `/tmp` | 5.32 | 5.39 |

Cause: Bun's start cost depends on the child's working directory. With a cwd at or under a directory of about 96,000 entries (this agent session's `TMPDIR`, where `hookFixture` creates its project), one `bun --smol` start costs about 44-46 ms. With a cwd under an ordinary `/tmp` it costs about 5 ms. The environment, the private HOME and piped stdin change nothing measurable. The #694 T1 receipt's "one start about 36-42 ms" measured that fixture artifact, not a hook cost: its starts ran with the fixture project as cwd under the large scratch directory. The #694 4 ms figure ran from an ordinary cwd and is the representative one. A real hook's cwd is the user's repository, so the `/tmp` column below is the representative Mac series. Whether a parent directory's size (not only the cwd's own) drives this was not separated; the small new directory under the large one also paid about 44 ms.

### Stage ranking per event, TMPDIR=/tmp (representative)

`TMPDIR=/tmp bun scripts/measure-hook-calls.ts --runs 15`. Share is the stage p50 divided by the p50 outer wall. Stages are wall-clock intervals inside one process; worker spawn-to-reap overlaps nothing else in the parent, but shares need not sum to 100%. "Project git spawns (ms)" is the part of project resolution spent in git subprocesses, not an extra stage.

| Event | Cache | Outer wall p50 | Stages at or above a quarter | Ranking (stage p50 ms, share) |
|---|---|---:|---|---|
| PreToolUse | miss | 86.27 | worker spawn to reap, project resolution | worker 29.79 (34.5%), project 26.45 (30.7%; git 16.72, 1 spawn), module load 14.76 (17.1%), runtime start 7.05 (8.2%), spool write 1.36, screen 1.03, stdin 0.44 |
| PreToolUse | hit | 58.81 | worker spawn to reap | worker 29.75 (50.6%), module load 14.01 (23.8%), runtime start 6.96 (11.8%), spool write 1.32, screen 1.01, project 0.72 (0 spawns), stdin 0.40 |
| PostToolUse | miss | 84.27 | worker spawn to reap, project resolution | worker 29.10 (34.5%), project 25.97 (30.8%; git 16.77, 1 spawn), module load 14.30 (17.0%), runtime start 6.71 (8.0%), spool write 1.31, screen 1.01, stdin 0.41 |
| PostToolUse | hit | 59.10 | worker spawn to reap | worker 30.08 (50.9%), module load 14.27 (24.1%), runtime start 6.90 (11.7%), spool write 1.35, screen 1.02, project 0.76 (0 spawns), stdin 0.41 |
| UserPromptSubmit | miss | 82.99 | worker spawn to reap, project resolution | worker 28.53 (34.4%), project 25.43 (30.6%; git 16.45, 1 spawn), module load 14.17 (17.1%), runtime start 6.63 (8.0%), spool write 1.35, screen 0.82, stdin 0.40 |
| UserPromptSubmit | hit | 56.61 | worker spawn to reap | worker 28.62 (50.6%), module load 13.56 (24.0%), runtime start 6.67 (11.8%), spool write 1.31, screen 0.81, project 0.73 (0 spawns), stdin 0.40 |
| SessionStart | miss | 58.72 | project resolution, module load | project 25.47 (43.4%; git 10.69, 1 spawn), module load 14.96 (25.5%), runtime start 6.61 (11.3%), exit after output 0.96, screen 0.88, stdin 0.55 |
| SessionStart | hit | 44.25 | module load, project resolution | module load 14.01 (31.7%), project 12.04 (27.2%; git 10.82, 1 spawn), runtime start 6.44 (14.6%), exit after output 1.02, screen 0.86, stdin 0.53 |

Reading:
- Tool and prompt events (PreToolUse, PostToolUse, UserPromptSubmit): the session-brief worker, spawned at src/hooks.ts:198 and reaped before exit, is the largest stage at about 29-30 ms. That is about a third of the wall on a cache miss and half on a hit. Its cost is mostly a second Bun process start plus its imports and drain.
- A project-cache miss adds about 25-26 ms of project resolution, about 16-17 ms of it attributed to git subprocesses (approximate; see Evidence limits) (the `remote get-url` plus prefetched `rev-parse` path at src/hook-project.ts:211). A hit costs under 1 ms and spawns nothing.
- SessionStart shows no worker and no timed spool write on this path (the anchors miss its spool and output paths; see Evidence limits). Project resolution still spawns one git process on a cache hit (about 11 ms), and module load is the largest stage on a hit.
- Module load is about 14 ms on every event, about 17-32% of the wall.
- Runtime start, from exec to the first preload line, is about 6.5-7 ms. The measurement preload itself adds about 2 ms and is listed separately.
- Screen, spool write and stdin intake are each under 1.5 ms.
- Output: tool and prompt events print nothing, so there is no output stage for them. SessionStart's output is inside "exit after output" (about 1 ms).

### The same series with the large TMPDIR (artifact control)

`bun scripts/measure-hook-calls.ts --runs 15` with `TMPDIR` at the 96,087-entry scratch directory: the outer wall rises to about 119 ms for the tool and prompt events (both cache states) and to 83-97 ms for SessionStart. Runtime start alone becomes 42.6-44.9 ms (36-52% of the wall). On a cache hit the worker also rises to about 51 ms, because it is another Bun start in the same cwd. The other stages are unchanged within about 1 ms. This reproduces the #694 T1 figures and shows they came from the fixture location.

## Launch inventory

`bun scripts/measure-hook-calls.ts --inventory` calls `planSetup(target, "preview")` for every `SETUP_TARGETS` entry in a private home (nothing applied). File-written MCP entries come from the apply paths in src/setup.ts:603-615 and src/setup-opencode.ts:14.

| Host | Launch | Carries --smol |
|---|---|---|
| claude | `claude mcp add --scope user --transport stdio amem -- <bun> --smol <entry> mcp` | yes |
| claude | `'<bun>' --smol '<entry>' hook <Event>` for SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, Stop, SessionEnd | yes |
| codex | `codex mcp add amem -- <bun> --smol <entry> mcp` | yes |
| codex | SessionEnd: `'<bun>' --smol '<entry>' ingest codex --json` | yes |
| kimi | MCP entry written to its config: command `<bun>`, args `--smol <entry> mcp` | yes |
| kimi | SessionEnd: `'<bun>' --smol '<entry>' ingest kimi --json` | yes |
| pi | `pi mcp add amem -- <bun> --smol <entry> mcp` | yes |
| pi | session_shutdown: `'<bun>' --smol '<entry>' ingest pi` | yes |
| qwen | `qwen mcp add --scope user --transport stdio amem <bun> -- --smol <entry> mcp` | yes |
| qwen | SessionEnd: `'<bun>' --smol '<entry>' ingest qwen --json` | yes |
| jcode | MCP entry in JCODE_HOME config: command `<bun>`, args `--smol <entry> mcp` | yes |
| jcode | post_tool and turn_end: `'<bun>' --smol '<entry>' hook jcode` | yes |
| gemini | `gemini mcp add --scope user --transport stdio amem <bun> -- --smol <entry> mcp` | yes |
| gemini | SessionEnd (Gemini CLI 0.67.0 and later): `'<bun>' --smol '<entry>' ingest gemini --hook-input --json` | yes |
| opencode | MCP entry in opencode.json: `["<bun>", "--smol", "<entry>", "mcp"]` (no capture hook) | yes |
| agy | MCP entry: command `<bun>`, args `--smol <entry> mcp` (no capture hook) | yes |

Every launch `amem setup` writes carries `--smol`, so `bin/amem.js` never re-execs on an installed path.

## Commands

```
bun scripts/measure-hook-calls.ts --startup-gap --runs 15
TMPDIR=/tmp bun scripts/measure-hook-calls.ts --runs 15
bun scripts/measure-hook-calls.ts --runs 15          # large-TMPDIR control
bun scripts/measure-hook-calls.ts --inventory
```
