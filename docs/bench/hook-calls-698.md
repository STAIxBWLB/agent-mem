# #698 T1 hook call cost attribution

This experiment measures the installed form, `bun --smol <entry> hook <Event>`, in private fixtures. It changes no product code. The initial stage tables mixed spool occupancy and overlapped marks. The replacement tables at `74d4ba91` are also superseded because project-cache warmup warmed Bun's transpiler cache only for hit samples. The startup controls and launch inventory below remain applicable.

## Startup controls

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

Cause: Bun's start cost depends on the child's working directory. With a cwd at or under a directory of about 96,000 entries (this agent session's `TMPDIR`, where `hookFixture` creates its project), one `bun --smol` start costs about 44-46 ms. With a cwd under an ordinary `/tmp` it costs about 5 ms. The environment, the private HOME and piped stdin change nothing measurable. The #694 T1 receipt's "one start about 36-42 ms" measured that fixture artifact, not a hook cost: its starts ran with the fixture project as cwd under the large scratch directory. The #694 4 ms figure ran from an ordinary cwd and is the representative one. These startup controls are separate from the corrected stage series, which used a fresh, initially empty TMPDIR on each host. Whether a parent directory's size (not only the cwd's own) drives this was not separated; the small new directory under the large one also paid about 44 ms.


## Corrected series

Measured harness commit `b276b548a3388d47b8ffbe1218c8b67e0791dcf2`. Both hosts' summaries were regenerated from the original per-call rows with summarizer commit `90246d642db8598b609889acb7dd540ed7767dfe`. Each host ran 15 samples per event and cache state on 2026-12-01, using Bun 1.4.4 and a fresh TMPDIR with zero initial entries. The launch cwd had 21 entries on dgx02 (Linux container) and 22 on the Mac (one series). Each timed child's cwd had one entry, `.git`. The dgx02 series ran through `dot remote run`.

Every sample started with a fresh fixture, zero active and reserve spool files, and no capture database. Before timing, the harness populates one private Bun transpiler cache for both cache states using untimed installed calls with the same preload in throwaway fixtures. The parent, worker and project-cache warmup all use that directory. The harness requires a nonzero file count and checks that it stays fixed before and after every sample. Hit fixtures also warm their project cache through the resolver. Every timed hit recorded a project-cache hit, and no miss recorded a hit. The self-check uses synthetic interval marks and argv arrays to check overlapping Git intervals, Git versus other native classification, and worker outcome counts. It launches no subprocesses.

The T1 tables show p50 milliseconds. The T2 preload control later in this receipt measures 9.71-14.41 ms of additional wall time in its instrumented runs. T1 module-load shares include measurement overhead and cannot be read as uninstrumented shares. Rankings use stage p50 divided by p50 outer wall. Only stages with both marks in every sample enter the ranking. The Git and other-native columns report counts and elapsed interval unions for supervised calls, including the shell supervisor and its ps ownership check. They are reported alongside the project resolver interval. Native calls and work in the same period can overlap. Unattributed wall is the per-sample wall duration outside the union of recorded intervals, including recorded subprocess intervals. The table gives the median of those per-sample remainders and its share of median outer wall. This leaves unknown work visible without double-counting overlap or subtracting separately calculated stage medians. The 25% column applies to ranked, measured stages. An unattributed share at or above 25% leaves open the possibility of another stage of that size.

SessionStart metadata wait is a containing interval. It includes concurrent project resolution, the ps check, the session-brief import and result checks. It is compared with the 25% threshold without adding its nested stages to it or treating it as a single cause. Brief build runs from the start of brief construction to its completion. Context screen runs from brief completion to context ready. The three intervals enter the per-sample union once, including when they overlap other recorded intervals.

Module load measures the launcher import. Stdin intake starts at reader creation and ends after parsing. Spool write spans the screened publication call through return to the handler. Output measures the launcher write when it emits text. Missing intervals are unmeasured.

Worker timing spans spawn to reap in the parent. The worker can send SIGKILL to its own group during normal cleanup. The signal does not identify its sender or prove a deadline, so the table reports deadline timer firings and capture confirmations separately. Capture confirmed counts accepted complete worker replies reporting capture of the current row. Other samples have no confirmed outcome for that row. These measurements establish the listed intervals on the fixture. For AC1, the SessionStart table shows whether each residual is large enough to hide another stage at the 25% threshold. Internal worker drain time and potential T2 savings remain unverified.

### dgx02 main series

The shared transpiler cache held 63 files for all 120 samples.

| Event | Cache | Wall | Ranked stages (ms, share) | Measured stages at least 25% | Unmeasured | Unattributed wall (ms, share) |
|---|---|---:|---|---|---|---:|
| PreToolUse | miss | 107.79 | worker spawn to reap 53.27 (49.4%), module load 26.14 (24.3%), project resolution 10.17 (9.4%), runtime start 3.44 (3.2%), measurement preload 3.17 (2.9%), spool write 2.23 (2.1%), screen 2.15 (2.0%), exit after launcher 1.45 (1.3%), stdin intake 0.24 (0.2%) | worker spawn to reap | output (0/15) | 5.18 (4.8%) |
| PreToolUse | hit | 101.34 | worker spawn to reap 55.10 (54.4%), module load 25.71 (25.4%), runtime start 3.25 (3.2%), measurement preload 3.05 (3.0%), screen 2.27 (2.2%), spool write 2.25 (2.2%), project resolution 1.79 (1.8%), exit after launcher 1.61 (1.6%), stdin intake 0.24 (0.2%) | worker spawn to reap, module load | output (0/15) | 5.24 (5.2%) |
| PostToolUse | miss | 107.98 | worker spawn to reap 55.51 (51.4%), module load 25.21 (23.3%), project resolution 9.86 (9.1%), runtime start 3.29 (3.0%), measurement preload 3.19 (3.0%), screen 2.12 (2.0%), spool write 2.19 (2.0%), exit after launcher 1.35 (1.3%), stdin intake 0.23 (0.2%) | worker spawn to reap | output (0/15) | 4.96 (4.6%) |
| PostToolUse | hit | 99.61 | worker spawn to reap 54.34 (54.6%), module load 25.54 (25.6%), runtime start 3.29 (3.3%), measurement preload 3.10 (3.1%), screen 2.27 (2.3%), spool write 2.18 (2.2%), project resolution 1.75 (1.8%), exit after launcher 1.44 (1.4%), stdin intake 0.23 (0.2%) | worker spawn to reap, module load | output (0/15) | 5.16 (5.2%) |
| UserPromptSubmit | miss | 107.19 | worker spawn to reap 53.45 (49.9%), module load 25.53 (23.8%), project resolution 10.25 (9.6%), runtime start 3.31 (3.1%), measurement preload 3.04 (2.8%), spool write 2.21 (2.1%), screen 1.95 (1.8%), exit after launcher 1.40 (1.3%), stdin intake 0.22 (0.2%) | worker spawn to reap | output (0/15) | 5.14 (4.8%) |
| UserPromptSubmit | hit | 99.13 | worker spawn to reap 55.04 (55.5%), module load 25.22 (25.4%), runtime start 3.30 (3.3%), measurement preload 3.02 (3.0%), spool write 2.16 (2.2%), screen 1.79 (1.8%), exit after launcher 1.42 (1.4%), project resolution 1.27 (1.3%), stdin intake 0.22 (0.2%) | worker spawn to reap, module load | output (0/15) | 4.93 (5.0%) |
| SessionStart | miss | 67.19 | module load 25.20 (37.5%), metadata wait (containing) 12.70 (18.9%), project resolution 10.78 (16.0%), brief build 10.62 (15.8%), runtime start 3.27 (4.9%), measurement preload 3.11 (4.6%), spool write 2.13 (3.2%), screen 1.99 (3.0%), exit after launcher 1.75 (2.6%), context screen 0.35 (0.5%), stdin intake 0.23 (0.3%), output 0.02 (0.0%) | module load | worker spawn to reap (0/15) | 5.22 (7.8%) |
| SessionStart | hit | 63.12 | module load 24.94 (39.5%), metadata wait (containing) 10.61 (16.8%), brief build 10.47 (16.6%), project resolution 3.59 (5.7%), runtime start 3.17 (5.0%), measurement preload 3.04 (4.8%), spool write 2.08 (3.3%), screen 1.84 (2.9%), exit after launcher 1.27 (2.0%), context screen 0.30 (0.5%), stdin intake 0.22 (0.3%), output 0.02 (0.0%) | module load | worker spawn to reap (0/15) | 4.93 (7.8%) |

| Event | Cache | Git count / union ms | Other native count / union ms | Worker exited / SIGKILL / other signal / unreaped | Deadline timer | Capture confirmed |
|---|---|---|---|---|---:|---:|
| PreToolUse | miss | 2 / 7.01 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| PreToolUse | hit | 0 / 0.00 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| PostToolUse | miss | 2 / 6.86 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| PostToolUse | hit | 0 / 0.00 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| UserPromptSubmit | miss | 2 / 7.07 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| UserPromptSubmit | hit | 0 / 0.00 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| SessionStart | miss | 2 / 7.92 | 1 / 8.93 | 0 / 0 / 0 / 0 | 0 | 0 |
| SessionStart | hit | 0 / 0.00 | 1 / 8.51 | 0 / 0 / 0 / 0 | 0 | 0 |

### Mac series

The shared transpiler cache held 63 files for all 120 samples.

| Event | Cache | Wall | Ranked stages (ms, share) | Measured stages at least 25% | Unmeasured | Unattributed wall (ms, share) |
|---|---|---:|---|---|---|---:|
| PreToolUse | miss | 103.55 | worker spawn to reap 37.91 (36.6%), project resolution 30.45 (29.4%), module load 15.80 (15.3%), runtime start 8.75 (8.5%), measurement preload 2.37 (2.3%), spool write 1.64 (1.6%), exit after launcher 1.23 (1.2%), screen 1.13 (1.1%), stdin intake 0.20 (0.2%) | worker spawn to reap, project resolution | output (0/15) | 3.47 (3.4%) |
| PreToolUse | hit | 76.27 | worker spawn to reap 39.19 (51.4%), module load 15.45 (20.3%), runtime start 8.73 (11.4%), measurement preload 2.36 (3.1%), spool write 1.61 (2.1%), project resolution 1.25 (1.6%), screen 1.16 (1.5%), exit after launcher 1.16 (1.5%), stdin intake 0.19 (0.2%) | worker spawn to reap | output (0/15) | 3.79 (5.0%) |
| PostToolUse | miss | 100.92 | worker spawn to reap 35.77 (35.4%), project resolution 28.68 (28.4%), module load 15.80 (15.7%), runtime start 8.80 (8.7%), measurement preload 2.42 (2.4%), spool write 1.61 (1.6%), screen 1.16 (1.1%), exit after launcher 1.13 (1.1%), stdin intake 0.20 (0.2%) | worker spawn to reap, project resolution | output (0/15) | 3.54 (3.5%) |
| PostToolUse | hit | 70.45 | worker spawn to reap 35.52 (50.4%), module load 15.07 (21.4%), runtime start 8.49 (12.1%), measurement preload 2.25 (3.2%), spool write 1.57 (2.2%), project resolution 1.31 (1.9%), screen 1.11 (1.6%), exit after launcher 0.97 (1.4%), stdin intake 0.19 (0.3%) | worker spawn to reap | output (0/15) | 3.37 (4.8%) |
| UserPromptSubmit | miss | 100.08 | worker spawn to reap 35.59 (35.6%), project resolution 29.72 (29.7%), module load 15.61 (15.6%), runtime start 9.06 (9.1%), measurement preload 2.33 (2.3%), spool write 1.68 (1.7%), exit after launcher 0.99 (1.0%), screen 0.95 (0.9%), stdin intake 0.18 (0.2%) | worker spawn to reap, project resolution | output (0/15) | 3.41 (3.4%) |
| UserPromptSubmit | hit | 70.98 | worker spawn to reap 36.83 (51.9%), module load 15.12 (21.3%), runtime start 8.49 (12.0%), measurement preload 2.28 (3.2%), spool write 1.56 (2.2%), project resolution 1.14 (1.6%), exit after launcher 0.99 (1.4%), screen 0.92 (1.3%), stdin intake 0.19 (0.3%) | worker spawn to reap | output (0/15) | 3.32 (4.7%) |
| SessionStart | miss | 69.67 | metadata wait (containing) 29.44 (42.3%), project resolution 29.27 (42.0%), module load 15.49 (22.2%), runtime start 8.39 (12.0%), brief build 5.54 (8.0%), measurement preload 2.28 (3.3%), spool write 1.58 (2.3%), exit after launcher 1.05 (1.5%), screen 1.01 (1.4%), context screen 0.25 (0.4%), stdin intake 0.19 (0.3%), output 0.02 (0.0%) | metadata wait (containing), project resolution | worker spawn to reap (0/15) | 3.33 (4.8%) |
| SessionStart | hit | 52.75 | module load 15.16 (28.7%), metadata wait (containing) 13.56 (25.7%), runtime start 8.55 (16.2%), brief build 5.64 (10.7%), project resolution 2.48 (4.7%), measurement preload 2.27 (4.3%), spool write 1.52 (2.9%), exit after launcher 1.06 (2.0%), screen 0.96 (1.8%), context screen 0.29 (0.5%), stdin intake 0.19 (0.4%), output 0.02 (0.0%) | module load, metadata wait (containing) | worker spawn to reap (0/15) | 3.51 (6.7%) |

| Event | Cache | Git count / union ms | Other native count / union ms | Worker exited / SIGKILL / other signal / unreaped | Deadline timer | Capture confirmed |
|---|---|---|---|---|---:|---:|
| PreToolUse | miss | 2 / 27.86 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| PreToolUse | hit | 0 / 0.00 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| PostToolUse | miss | 2 / 26.20 | 0 / 0.00 | 0 / 15 / 0 / 0 | 3 | 11 |
| PostToolUse | hit | 0 / 0.00 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| UserPromptSubmit | miss | 2 / 26.88 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| UserPromptSubmit | hit | 0 / 0.00 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| SessionStart | miss | 2 / 27.07 | 1 / 12.29 | 0 / 0 / 0 / 0 | 0 | 0 |
| SessionStart | hit | 0 / 0.00 | 1 / 12.20 | 0 / 0 / 0 / 0 | 0 | 0 |

### SessionStart AC1 coverage

| Host | Cache | Metadata wait, containing (ms, share, samples) | Brief build (ms, share, samples) | Context screen (ms, share, samples) | Unattributed wall (ms, share) | Could hide another stage at or above 25% |
|---|---|---:|---:|---:|---:|---|
| dgx02 main series | miss | 12.70 (18.9%, 15/15) | 10.62 (15.8%, 15/15) | 0.35 (0.5%, 15/15) | 5.22 (7.8%) | No |
| dgx02 main series | hit | 10.61 (16.8%, 15/15) | 10.47 (16.6%, 15/15) | 0.30 (0.5%, 15/15) | 4.93 (7.8%) | No |
| Mac series | miss | 29.44 (42.3%, 15/15) | 5.54 (8.0%, 15/15) | 0.25 (0.4%, 15/15) | 3.33 (4.8%) | No |
| Mac series | hit | 13.56 (25.7%, 15/15) | 5.64 (10.7%, 15/15) | 0.29 (0.5%, 15/15) | 3.51 (6.7%) | No |

### Module-load comparison

| Event | dgx02 miss / hit (ms) | Mac miss / hit (ms) |
|---|---:|---:|
| PreToolUse | 26.14 / 25.71 | 15.80 / 15.45 |
| PostToolUse | 25.21 / 25.54 | 15.80 / 15.07 |
| UserPromptSubmit | 25.53 / 25.22 | 15.61 / 15.12 |
| SessionStart | 25.20 / 24.94 | 15.49 / 15.16 |

The remaining miss/hit differences are unexplained. The experiment assigns no part of those differences to the project cache and does not infer a cause for differences in capture confirmations.

## Launch inventory

`bun scripts/measure-hook-calls.ts --inventory
# T2 worker stages and no-preload controls, with a fresh TMPDIR
run_tmp=$(mktemp -d /tmp/amem505.XXXXXX)
TMPDIR="$run_tmp" bun scripts/measure-hook-calls.ts --worker-stages --runs 15
rmdir "$run_tmp"` calls `planSetup(target, "preview")` for every `SETUP_TARGETS` entry in a private home (nothing applied). File-written MCP entries come from the apply paths in src/setup.ts:603-615 and src/setup-opencode.ts:14.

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

## T2 worker stage measurement

Measured harness commit `846ed11ad419d3916176d129d2514301c435050c`. The Linux series ran on 2026-12-01 with Bun 1.4.4 and a fresh empty TMPDIR. Each event and cache state had 15 instrumented calls and 15 uninstrumented controls. Controls ran the installed command with no preload. The harness alternated order within each pair, used fresh spool and capture stores, and shared a private warmed HOME for the worker and a fixed transpiler cache for the parent. All 45 instrumented hit calls had the project-cache hit mark; miss calls had none. Mac admission deferred the labelled run for memory pressure.

Only the harness forwards its preload to the worker. The worker records timestamps to the fixture trace as each stage starts or ends so SIGKILL cannot erase earlier marks. The wall difference between instrumented and control medians includes both preloads and trace writes. It also includes timing changes caused by instrumentation, such as reaching a deadline sooner. The worker intervals may overlap, especially the capture-module import and stdin read.

Each stage cell is p50 ms with the number of complete intervals out of 15. A missing endpoint leaves the interval unmeasured. Exit is the time from the worker requesting exit to the parent observing reap. A completed reply and a confirmed capture are distinct observations.

| Event | Cache | Wall with / without preload | Wall delta | Spawn to reap | Runtime start | Worker preload | Static module load | Capture module import | Stdin read | Drain and capture write | Reply write | Reply to exit request | Exit request to reap | Deadline timer / capture confirmed |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| PreToolUse | miss | 113.78 / 103.07 | 10.71 | 58.94 (15/15) | 3.63 (15/15) | 3.32 (15/15) | 23.68 (15/15) | 1.47 (15/15) | 2.17 (15/15) | 19.20 (14/15) | 0.04 (14/15) | 0.07 (14/15) | 1.28 (14/15) | 5 / 10 |
| PreToolUse | hit | 105.45 / 95.24 | 10.21 | 58.19 (15/15) | 3.84 (15/15) | 3.30 (15/15) | 23.96 (15/15) | 1.48 (15/15) | 1.84 (15/15) | 18.03 (15/15) | 0.04 (15/15) | 0.07 (15/15) | 1.35 (15/15) | 1 / 14 |
| PostToolUse | miss | 116.33 / 102.74 | 13.59 | 60.09 (15/15) | 3.53 (15/15) | 3.27 (15/15) | 23.52 (15/15) | 1.49 (15/15) | 2.35 (15/15) | 20.27 (11/15) | 0.04 (7/15) | 0.07 (7/15) | 1.22 (7/15) | 9 / 6 |
| PostToolUse | hit | 107.15 / 93.05 | 14.10 | 60.84 (15/15) | 3.81 (15/15) | 3.30 (15/15) | 23.78 (15/15) | 1.49 (15/15) | 2.18 (15/15) | 20.76 (15/15) | 0.04 (15/15) | 0.07 (15/15) | 1.36 (15/15) | 0 / 15 |
| UserPromptSubmit | miss | 115.91 / 105.64 | 10.27 | 60.38 (15/15) | 3.49 (15/15) | 3.27 (15/15) | 23.92 (15/15) | 1.49 (15/15) | 2.26 (15/15) | 20.57 (9/15) | 0.04 (7/15) | 0.07 (7/15) | 1.31 (7/15) | 10 / 5 |
| UserPromptSubmit | hit | 106.75 / 97.04 | 9.71 | 62.05 (15/15) | 3.63 (15/15) | 3.21 (15/15) | 23.32 (15/15) | 1.45 (15/15) | 2.19 (15/15) | 22.44 (15/15) | 0.04 (15/15) | 0.07 (15/15) | 1.37 (15/15) | 0 / 15 |

The worker static module load was 23.32-23.96 ms and drain/capture was 18.03-22.44 ms among completed intervals. The observed exit-to-reap interval was 1.22-1.37 ms. The full preload changed p50 wall by 9.71-14.41 ms. The instrumented miss rows had more deadline firings and fewer observed captures, so their completed drain intervals are a selected subset. These results do not establish savings for a smaller entry or equivalence of an in-process write.

## T2 receipt validation prototype

The worker imports receipt validation through a narrower entry. The resolver and worker share the same binding checks. The source graph trace found two removable modules, the full resolver and native supervisor, before adding the smaller shared receipt module. Most static dependencies remain reachable through the spool and capture paths. The import graph therefore offered little headroom against the roughly 25 ms needed for AC2.

The Linux benchmark host ran a same-checkout comparison with Bun 1.4.4 and fresh small TMPDIRs. Candidate `3120c268` ran first, then the baseline snapshot `846ed11` ran with the same harness and its matching anchors. Wall time is p50 of 15 installed calls with no preload per row. Timing controls ran 15 instrumented calls per row in alternating order with the uninstrumented calls. Deadline timer and accepted capture reply counts come from those instrumented calls. The no-preload calls report durable capture DB rows and pending spool counts. They do not expose the deadline timer.

| Event | Cache | Wall before / after (ms) | Static worker load before / after (ms, instrumented) | Deadline timer before / after | Capture reply before / after | Durable capture before / after (no preload) |
|---|---|---:|---:|---:|---:|---:|
| PreToolUse | miss | 106.76 / 100.37 | 23.75 / 23.71 | 11 / 6 | 4 / 9 | 15/15 / 15/15 |
| PreToolUse | hit | 96.44 / 94.16 | 24.16 / 23.33 | 1 / 0 | 14 / 15 | 15/15 / 15/15 |
| PostToolUse | miss | 107.03 / 101.05 | 23.93 / 23.30 | 8 / 7 | 7 / 8 | 15/15 / 15/15 |
| PostToolUse | hit | 89.78 / 92.73 | 23.60 / 23.00 | 0 / 0 | 15 / 15 | 15/15 / 15/15 |
| UserPromptSubmit | miss | 100.26 / 100.82 | 23.86 / 23.53 | 4 / 6 | 11 / 9 | 15/15 / 15/15 |
| UserPromptSubmit | hit | 93.63 / 94.72 | 23.59 / 23.13 | 0 / 0 | 15 / 15 | 15/15 / 15/15 |

All 90 uninstrumented calls in each variant persisted one capture row, left no pending spool publications, and emitted no stdout. Wall medians improved in three rows and increased in three. No row reached a 25% reduction. AC2 stays open. Reap is too short to close the gap. Further work would need a separately reviewed plan for the drain path and its process isolation and RSS implications.

On the same Linux checkout, the existing seven-event fixture comparator matched the baseline and candidate in both installed launcher and direct modes. Each comparison included 11 file paths, 10 selected capture DB rows and seven stdout results. This compares normalized observations from the fixture. The no-preload per-call sets above had empty active and reserve spools after every call.

Both variants passed the Linux `measure-hooks-budget.ts` R1 and R2 gates. The plain cohort peak was 84.96 MB before and 85.02 MB after, within the unchanged ceiling. This is the owned-process cohort metric, which does not isolate worker RSS. The Mac series was deferred by the resource gate.

## Commands

```
bun scripts/measure-hook-calls.ts --self-check
bun scripts/measure-hook-calls.ts --startup-gap --runs 15
run_tmp=$(mktemp -d /tmp/amem699.XXXXXX)
TMPDIR="$run_tmp" bun scripts/measure-hook-calls.ts --runs 15
rmdir "$run_tmp"
bun scripts/measure-hook-calls.ts --inventory
# T2 worker stages and no-preload controls, with a fresh TMPDIR
run_tmp=$(mktemp -d /tmp/amem505.XXXXXX)
TMPDIR="$run_tmp" bun scripts/measure-hook-calls.ts --worker-stages --runs 15
rmdir "$run_tmp"
```
