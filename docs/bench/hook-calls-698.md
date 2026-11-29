# #698 T1: per-call hook cost attribution with the installed command line (one Mac run)

Status: measurement only, no product change. Machine: one Mac run (Apple silicon, macOS, Bun 1.4.4), 2026-11-29, 15 runs per row. The main series runs on dgx02 through `dot remote` once it is reachable (2026-11-30); until then these numbers are labelled one Mac run.

Harness: `bun scripts/measure-hook-calls.ts` (marks in `scripts/hook-call-marks.ts`). Each call runs the exact command `amem setup` installs, `bun --smol <entry> hook <Event>` (src/setup.ts:268), in a private fixture home, with a BUN_OPTIONS preload that records numeric marks only. Every literal anchor is validated to occur exactly once before any run.

## The runtime start gap (4 ms vs about 36-42 ms), explained first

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

## Stage ranking per event, TMPDIR=/tmp (representative)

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
- A project-cache miss adds about 25-26 ms of project resolution, about 16-17 ms of it in one git subprocess (the `remote get-url` plus prefetched `rev-parse` path at src/hook-project.ts:211). A hit costs under 1 ms and spawns nothing.
- SessionStart has no spool write or worker on this path. Project resolution still spawns one git process on a cache hit (about 11 ms), and module load is the largest stage on a hit.
- Module load is about 14 ms on every event, about 17-32% of the wall.
- Runtime start, from exec to the first preload line, is about 6.5-7 ms. The measurement preload itself adds about 2 ms and is listed separately.
- Screen, spool write and stdin intake are each under 1.5 ms.
- Output: tool and prompt events print nothing, so there is no output stage for them. SessionStart's output is inside "exit after output" (about 1 ms).

## The same series with the large TMPDIR (artifact control)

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
