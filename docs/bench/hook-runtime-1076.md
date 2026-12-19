# First capture on a seeded home (#1076)

## Failure before the worker reads stdin

On macOS arm64 with Bun 1.5.0, the parent can spend the whole work window waiting for a newly built worker to start. The parent stops the child at the original deadline. The input survives in the spool and the hook exits 0. A check of the exit code alone misses the failed capture.

The [original observations](https://github.com/STAIxBWLB/agent-mem/blob/cc334e44824add0dd0d09a55852bfaad9da424ab/docs/bench/hook-compile-1068.md) included a 122.81 ms compiled `PreToolUse` call with just the seed row and one pending item. Three earlier attempts had the same result. On 2026-12-19 I repeated the check using the packed 0.63.0 tree, the stage builder and the seeded fixture at `cc334e44`. Each invocation got a new project and memory directory under a small temporary directory. The series shared a separate, empty initial HOME. The first three attempts took 122.6, 122.2 and 121.2 ms. Each had one pending record, no new row and no drain-start metric. Run 0 completed on this reproduction. All six JIT controls completed.

I isolated worker startup by opening a pipe, leaving stdin open without sending data and timing the first RSS frame. The worker sends this frame before it requests any input. This experiment needs no project lookup, capture database or replay. The table includes the first invocation of every new build.

| Worker launch | Spawn returned (ms) | First frame (ms) | Second launch, first frame (ms) |
|---|---:|---:|---:|
| New standalone worker | 1.27 | 590.36 | 9.00 |
| New program without the runtime, loaded by the installed Bun | 0.28 | 281.77 | 16.17 |
| Same executable as the running parent, separate child process | 1.66 | 11.90 | Not repeated |

The first standalone launch used 34 ms of CPU in total. The first frame arrived well after the 115 ms work ceiling. Dropping the embedded runtime alone left a 282 ms delay. These observations locate the failure before worker input. They do not identify a particular macOS subsystem.

## One image, two processes

For the diagnostic control I bundled the existing stage hook and worker together and ran the worker as a detached child of the same executable. The diagnostic build was 75,314,530 bytes. On the very first launch the outer process still paid the cold start cost. The worker no longer made a second cold start inside the parent deadline.

| Attempt | Outer wall (ms) | Handler (ms) | Drain start (ms) | Own rows | Pending |
|---|---:|---:|---:|---:|---:|
| First | 728.75 | 65.11 | 57 | 1 | 0 |
| Second | 58.69 | 50.00 | 42 | 1 | 0 |
| Third | 59.39 | 50.47 | 42 | 1 | 0 |
| 0 | 56.02 | 47.60 | 40 | 1 | 0 |
| 1 | 73.45 | 64.84 | 42 | 1 | 0 |
| 2 | 58.81 | 50.20 | 41 | 1 | 0 |

All six attempts preserved the seed and returned immediately readable rows with the expected event and marker. Both output streams were empty. The first outer time exceeds the 300 ms limit for an installed hook. This stage cannot establish the installed timing gate. Setup must verify the actual capture before activation. Each installed invocation must account for the entire dispatcher cost, including any later cold start.

## Linux x64 control

The same scratch experiment on Linux x64 with Bun 1.5.0 at `cc334e44` took 5.81 ms to reach the first frame of the separate worker and 4.82 ms on the next launch. The separate pair completed six of six seeded calls. The combined diagnostic image (91,478,992 bytes) also completed six of six. Outer times in order were 33.97, 32.31, 28.78, 30.51, 29.25 and 29.63 ms. Every call preserved one seed, added exactly one matching row and left no pending items. These are measurements on the diagnostic stage. They exclude installed dispatch.

## Reproducing the failing control

Start at the [original measurement revision](https://github.com/STAIxBWLB/agent-mem/commit/cc334e44824add0dd0d09a55852bfaad9da424ab) with the pinned Bun and installed dependencies. Use a fresh stage outside the installation. The assertion includes the three initial starts. The number of affected starts depends on how long the first worker takes to launch.

```sh
lab=$(mktemp -d)
mkdir "$lab/tmp"
archive=$(npm pack --silent --ignore-scripts --pack-destination "$lab")
tar -xzf "$lab/$archive" -C "$lab"
ln -s "$PWD/node_modules" "$lab/node_modules"
TMPDIR="$lab/tmp" bun scripts/measure-hook-aot.ts --root . --tree "$lab/package" \
  --stage "$lab/stage" --runs 3 --events PreToolUse --out "$lab/pre.json"
bun -e '
const calls = (await Bun.file(process.argv[1]).json()).filter(r =>
  r.arm === "compiled" && r.event === "PreToolUse" &&
  ["equivalence-warmup", "equivalence"].includes(r.kind))
console.table(calls.map(({run, wallMs, ownRow, spoolAfter}) => ({run, wallMs, ownRow, spoolAfter})))
if (calls.length !== 6 || calls.some(r => r.outcome !== "complete" ||
    r.ownRow !== "exactly-one" || r.spoolAfter !== 0)) process.exit(1)
' "$lab/pre.json"
```

For the startup-only control, build a new worker before its first invocation. Start it with piped stdin and stdout and wait for the first complete `{"rss":[0]}` line. End stdin and await exit. Running this on the executable that the seeded control just used would measure a repeat launch.
