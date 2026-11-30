# #698 T1 hook call cost attribution

This experiment measures the installed form, `bun --smol <entry> hook <Event>`, in private fixtures. It changes no product code. The earlier stage tables are superseded because they mixed spool occupancy, overlapped marks, and counted non-Git native subprocesses as Git. The startup controls and launch inventory below remain applicable.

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

Cause: Bun's start cost depends on the child's working directory. With a cwd at or under a directory of about 96,000 entries (this agent session's `TMPDIR`, where `hookFixture` creates its project), one `bun --smol` start costs about 44-46 ms. With a cwd under an ordinary `/tmp` it costs about 5 ms. The environment, the private HOME and piped stdin change nothing measurable. The #694 T1 receipt's "one start about 36-42 ms" measured that fixture artifact, not a hook cost: its starts ran with the fixture project as cwd under the large scratch directory. The #694 4 ms figure ran from an ordinary cwd and is the representative one. A real hook's cwd is the user's repository, so the `/tmp` column below is the representative Mac series. Whether a parent directory's size (not only the cwd's own) drives this was not separated; the small new directory under the large one also paid about 44 ms.


## Corrected series

Measured harness commit `dfa2b0cec578594a9a153dbb54a40d6d0dbfd1a1`. Each host ran 15 samples per event and cache state on 2026-12-01, using Bun 1.4.4 and a fresh TMPDIR with zero initial entries. The launch cwd had 21 entries on dgx02 (Linux container) and 22 on the Mac (one series). Each timed child's cwd had one entry, `.git`. The dgx02 series ran through `dot remote run`.

Every sample started with a fresh fixture and zero active plus zero reserve spool files. Hit fixtures warmed only project identity through the resolver before timing. All hit samples recorded a project cache hit, and no miss sample recorded a hit. The marks self-check verified two overlapping Git subprocesses, a separate native subprocess, and distinct exited and killed worker outcomes before the series.

The tables show p50 milliseconds. Rankings use stage p50 divided by p50 outer wall. Only stages with both marks in every sample enter the ranking. Git and other native durations are unions of their respective subprocess intervals, reported alongside the project resolver interval. Native calls and work in the same period can overlap.

Module load measures the launcher import. Stdin intake starts at reader creation and ends after parsing. Spool write spans the screened publication call through return to the handler. Output measures the launcher write when it emits text. Missing intervals are unmeasured.

Worker timing spans spawn to reap in the parent. A SIGKILL may occur during cleanup even after the worker returned a complete response, so deadline timer firings are counted separately. Capture confirmed counts accepted complete worker replies reporting capture of the current row. Other samples have no confirmed outcome for that row. These measurements establish observed stage intervals on the fixture. They leave internal worker drain time and potential T2 savings unverified.

### dgx02 main series

| Event | Cache | Wall | Ranked stages (ms, share) | At least 25% | Unmeasured |
|---|---|---:|---|---|---|
| PreToolUse | miss | 110.70 | module load 48.39 (43.7%), worker spawn to reap 32.15 (29.0%), project resolution 10.68 (9.6%), runtime start 3.66 (3.3%), measurement preload 3.58 (3.2%), spool write 2.28 (2.1%), screen 2.24 (2.0%), exit after output 1.60 (1.4%), stdin intake 0.26 (0.2%) | module load, worker spawn to reap | output (0/15) |
| PreToolUse | hit | 108.91 | worker spawn to reap 56.22 (51.6%), module load 32.29 (29.6%), runtime start 3.51 (3.2%), measurement preload 3.52 (3.2%), screen 2.36 (2.2%), spool write 2.23 (2.0%), project resolution 1.82 (1.7%), exit after output 1.54 (1.4%), stdin intake 0.26 (0.2%) | worker spawn to reap, module load | output (0/15) |
| PostToolUse | miss | 111.71 | module load 48.24 (43.2%), worker spawn to reap 33.60 (30.1%), project resolution 10.68 (9.6%), runtime start 3.62 (3.2%), measurement preload 3.62 (3.2%), screen 2.27 (2.0%), spool write 2.23 (2.0%), exit after output 1.62 (1.5%), stdin intake 0.26 (0.2%) | module load, worker spawn to reap | output (0/15) |
| PostToolUse | hit | 107.00 | worker spawn to reap 53.90 (50.4%), module load 32.04 (29.9%), runtime start 3.57 (3.3%), measurement preload 3.55 (3.3%), screen 2.34 (2.2%), spool write 2.26 (2.1%), project resolution 1.81 (1.7%), exit after output 1.61 (1.5%), stdin intake 0.26 (0.2%) | worker spawn to reap, module load | output (0/15) |
| UserPromptSubmit | miss | 110.80 | module load 47.58 (42.9%), worker spawn to reap 33.91 (30.6%), project resolution 10.67 (9.6%), measurement preload 3.56 (3.2%), runtime start 3.49 (3.1%), spool write 2.25 (2.0%), screen 1.98 (1.8%), exit after output 1.61 (1.5%), stdin intake 0.25 (0.2%) | module load, worker spawn to reap | output (0/15) |
| UserPromptSubmit | hit | 107.61 | worker spawn to reap 57.58 (53.5%), module load 31.04 (28.8%), runtime start 3.51 (3.3%), measurement preload 3.43 (3.2%), spool write 2.20 (2.0%), screen 1.92 (1.8%), exit after output 1.45 (1.3%), project resolution 1.30 (1.2%), stdin intake 0.24 (0.2%) | worker spawn to reap, module load | output (0/15) |
| SessionStart | miss | 91.68 | module load 46.70 (50.9%), project resolution 16.01 (17.5%), measurement preload 3.46 (3.8%), runtime start 3.38 (3.7%), spool write 2.14 (2.3%), screen 2.04 (2.2%), exit after output 1.59 (1.7%), stdin intake 0.25 (0.3%), output 0.02 (0.0%) | module load | worker spawn to reap (0/15) |
| SessionStart | hit | 73.08 | module load 30.91 (42.3%), project resolution 5.16 (7.1%), runtime start 3.45 (4.7%), measurement preload 3.46 (4.7%), spool write 2.12 (2.9%), screen 1.99 (2.7%), exit after output 1.47 (2.0%), stdin intake 0.25 (0.3%), output 0.02 (0.0%) | module load | worker spawn to reap (0/15) |

| Event | Cache | Git count / union ms | Other native count / union ms | Worker exited / SIGKILL / other signal / unreaped | Deadline timer | Capture confirmed |
|---|---|---|---|---|---:|---:|
| PreToolUse | miss | 2 / 7.39 | 0 / 0.00 | 0 / 15 / 0 / 0 | 1 | 0 |
| PreToolUse | hit | 0 / 0.00 | 0 / 0.00 | 0 / 15 / 0 / 0 | 1 | 14 |
| PostToolUse | miss | 2 / 7.36 | 0 / 0.00 | 0 / 15 / 0 / 0 | 2 | 0 |
| PostToolUse | hit | 0 / 0.00 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| UserPromptSubmit | miss | 2 / 7.29 | 0 / 0.00 | 0 / 15 / 0 / 0 | 1 | 0 |
| UserPromptSubmit | hit | 0 / 0.00 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| SessionStart | miss | 2 / 13.47 | 1 / 11.72 | 0 / 0 / 0 / 0 | 0 | 0 |
| SessionStart | hit | 0 / 0.00 | 1 / 11.57 | 0 / 0 / 0 / 0 | 0 | 0 |

### Mac series

| Event | Cache | Wall | Ranked stages (ms, share) | At least 25% | Unmeasured |
|---|---|---:|---|---|---|
| PreToolUse | miss | 114.56 | module load 33.36 (29.1%), worker spawn to reap 32.05 (28.0%), project resolution 27.84 (24.3%), runtime start 8.45 (7.4%), measurement preload 2.72 (2.4%), spool write 1.54 (1.3%), screen 1.10 (1.0%), exit after output 1.10 (1.0%), stdin intake 0.18 (0.2%) | module load, worker spawn to reap | output (0/15) |
| PreToolUse | hit | 78.88 | worker spawn to reap 36.91 (46.8%), module load 18.42 (23.4%), runtime start 8.37 (10.6%), measurement preload 2.51 (3.2%), spool write 1.58 (2.0%), project resolution 1.31 (1.7%), screen 1.07 (1.4%), exit after output 0.98 (1.2%), stdin intake 0.18 (0.2%) | worker spawn to reap | output (0/15) |
| PostToolUse | miss | 112.93 | worker spawn to reap 36.65 (32.5%), module load 29.84 (26.4%), project resolution 27.52 (24.4%), runtime start 8.10 (7.2%), measurement preload 2.62 (2.3%), spool write 1.50 (1.3%), screen 1.08 (1.0%), exit after output 1.01 (0.9%), stdin intake 0.18 (0.2%) | worker spawn to reap, module load | output (0/15) |
| PostToolUse | hit | 73.52 | worker spawn to reap 36.77 (50.0%), module load 17.91 (24.4%), runtime start 8.08 (11.0%), measurement preload 2.36 (3.2%), spool write 1.43 (1.9%), project resolution 1.12 (1.5%), screen 1.06 (1.4%), exit after output 0.98 (1.3%), stdin intake 0.19 (0.3%) | worker spawn to reap | output (0/15) |
| UserPromptSubmit | miss | 111.20 | worker spawn to reap 35.81 (32.2%), module load 29.86 (26.9%), project resolution 27.00 (24.3%), runtime start 8.27 (7.4%), measurement preload 2.55 (2.3%), spool write 1.51 (1.4%), exit after output 1.01 (0.9%), screen 0.90 (0.8%), stdin intake 0.19 (0.2%) | worker spawn to reap, module load | output (0/15) |
| UserPromptSubmit | hit | 71.43 | worker spawn to reap 35.76 (50.1%), module load 17.60 (24.6%), runtime start 8.02 (11.2%), measurement preload 2.33 (3.3%), spool write 1.46 (2.0%), project resolution 1.08 (1.5%), exit after output 0.90 (1.3%), screen 0.89 (1.2%), stdin intake 0.18 (0.3%) | worker spawn to reap | output (0/15) |
| SessionStart | miss | 80.19 | module load 29.97 (37.4%), project resolution 26.91 (33.6%), runtime start 8.18 (10.2%), measurement preload 2.62 (3.3%), spool write 1.47 (1.8%), exit after output 1.08 (1.3%), screen 0.97 (1.2%), stdin intake 0.18 (0.2%), output 0.02 (0.0%) | module load, project resolution | worker spawn to reap (0/15) |
| SessionStart | hit | 54.48 | module load 18.01 (33.1%), runtime start 8.38 (15.4%), project resolution 3.07 (5.6%), measurement preload 2.50 (4.6%), spool write 1.45 (2.7%), exit after output 1.07 (2.0%), screen 0.93 (1.7%), stdin intake 0.18 (0.3%), output 0.02 (0.0%) | module load | worker spawn to reap (0/15) |

| Event | Cache | Git count / union ms | Other native count / union ms | Worker exited / SIGKILL / other signal / unreaped | Deadline timer | Capture confirmed |
|---|---|---|---|---|---:|---:|
| PreToolUse | miss | 2 / 25.27 | 0 / 0.00 | 0 / 15 / 0 / 0 | 6 | 2 |
| PreToolUse | hit | 0 / 0.00 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| PostToolUse | miss | 2 / 25.08 | 0 / 0.00 | 0 / 15 / 0 / 0 | 1 | 14 |
| PostToolUse | hit | 0 / 0.00 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| UserPromptSubmit | miss | 2 / 24.55 | 0 / 0.00 | 0 / 15 / 0 / 0 | 1 | 14 |
| UserPromptSubmit | hit | 0 / 0.00 | 0 / 0.00 | 0 / 15 / 0 / 0 | 0 | 15 |
| SessionStart | miss | 2 / 24.87 | 1 / 11.12 | 0 / 0 / 0 / 0 | 0 | 0 |
| SessionStart | hit | 0 / 0.00 | 1 / 11.45 | 0 / 0 / 0 / 0 | 0 | 0 |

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
bun scripts/measure-hook-calls.ts --self-check
bun scripts/measure-hook-calls.ts --startup-gap --runs 15
TMPDIR=/tmp bun scripts/measure-hook-calls.ts --runs 15
bun scripts/measure-hook-calls.ts --runs 15          # large-TMPDIR control
bun scripts/measure-hook-calls.ts --inventory
```
