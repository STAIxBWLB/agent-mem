# Search R3 memory measurement (#870)

## Capture-size fixture

On 2026-12-14 the capture-size fixture on a Linux host did not reproduce the **200 MiB** R3 overage in #870. Its 36 searches did not cover construction on a home with long placement history. The largest observed peak was **117.97 MiB** on the third selective call in the shared process without contention. The call raised the peak with no shared-window flag. The largest fresh stdio reading was 116.82 MiB at search completion and 116.86 MiB after the response. The macOS observations in #870 remain unexplained by this run.

## Fixture and method

- The Linux host ran Bun 1.4.4 and agent-mem 0.62.0. The production base was `3b25179475dbaea8ef72c97cd12d0f621414929f`. The measurement commit was `6fea7f54641d2dbadbf9d5c673864a52b76351be`.
- The script created an isolated temporary home and removed it on exit. It used 242 project realms and one user realm. All 879,000 capture rows were synthetic. The 242 closed `capture.db` files totaled 2,483,871,744 bytes, including the ordinary and MCP FTS5 indexes. The script varied ASCII excerpt lengths from 384 to 1,820 bytes.
- The three largest databases held 248,000 rows (761,315,328 bytes), 165,000 rows (570,236,928 bytes) and 85,000 rows (216,317,952 bytes). The script checked that the bound project had the largest file. File targets use decimal MB and GB. The harness stops before timing if any target differs by more than 5%.
- FTS5 counts in the queried project were 248,000 for broad, 6,200 for selective (one row in 40, 2.5%) and zero for empty. Each broad and selective search returned 20 hits from that project. Each empty search returned zero.
- Each scenario ran three rounds in sequence. Query order rotated from broad/selective/empty to selective/empty/broad to empty/broad/selective. Shared runs used a single backend with two contexts in A/B/A order, including first use. Stdio runs started a new `amem mcp` process for every call. Both used `--smol`. Locked runs held the user realm mutation lock throughout. This models one contention condition without running a live sync.
- Nearest-rank p95 equals the maximum with three observations per query and nine per scenario. These samples describe this run only. The full run took 5m38s.

## Peak RSS by repetition

Each cell gives **completed-search telemetry / process reading after the response**, in MiB. Both readings use Linux `VmHWM`. The second reading comes from the shared child at return or the stdio parent reading the child after the reply. R marks `peakRaised=true` without a shared flag. S marks a shared measurement window, which prevents attribution to search alone. Unmarked calls had neither flag. Nested recall preparation can share a window even with sequential calls.

| Scenario | Query | Round 1 | Round 2 | Round 3 |
| --- | --- | ---: | ---: | ---: |
| Shared, clear | broad | 99.64 / 99.64 S | 110.63 / 110.63 | 111.64 / 111.64 |
| Shared, clear | selective | 106.83 / 106.83 S | 114.31 / 114.31 R | 117.97 / 117.97 R |
| Shared, clear | empty | 107.38 / 107.45 S | 114.39 / 114.39 R | 111.21 / 111.21 |
| Stdio, clear | broad | 113.11 / 113.20 S | 115.50 / 115.54 S | 116.76 / 116.76 S |
| Stdio, clear | selective | 106.49 / 106.52 R | 106.79 / 106.82 S | 107.26 / 107.23 S |
| Stdio, clear | empty | 65.31 / 65.34 S | 66.05 / 66.08 R | 65.48 / 65.54 S |
| Shared, locked | broad | 98.77 / 98.77 S | 112.62 / 112.62 S | 112.62 / 112.62 |
| Shared, locked | selective | 103.77 / 103.77 S | 110.64 / 110.64 R | 113.23 / 113.23 R |
| Shared, locked | empty | 104.21 / 104.21 S | 110.79 / 110.79 S | 112.62 / 112.62 |
| Stdio, locked | broad | 111.87 / 111.91 S | 112.62 / 112.68 S | 116.82 / 116.86 R |
| Stdio, locked | selective | 108.43 / 108.45 S | 109.04 / 109.07 R | 106.19 / 106.22 R |
| Stdio, locked | empty | 65.69 / 65.89 S | 66.26 / 66.27 S | 65.80 / 65.82 S |

Earlier calls can affect later readings in the shared process. These readings cannot establish per-query allocations. In the clear shared process the second empty call reported 114.39 MiB and the immediately following broad call reported 110.63 MiB at both observation points. One clear stdio call also read 107.26 then 107.23 MiB. Both shared processes also reported a lower idle peak than their startup sample. The cause of these unexpected decreases in a lifetime high-water mark is undetermined. The tables preserve the raw readings.

| Scenario | Load1 start-end | Search p95 MiB | Search max MiB | R out of 9 | S out of 9 | Response max MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Shared, clear | 6.41-6.14 | 117.97 | 117.97 | 3 | 3 | 117.97 |
| Stdio, clear | 6.14-5.55 | 116.76 | 116.76 | 2 | 7 | 116.76 |
| Shared, locked | 5.55-5.21 | 113.23 | 113.23 | 2 | 5 | 113.23 |
| Stdio, locked | 5.21-5.26 | 116.82 | 116.82 | 3 | 6 | 116.86 |

## Phase measurements

Ready time covers process start to backend creation for the shared child and spawn to the initialize reply for stdio. Idle RSS and peak follow a 100 ms pause. The remaining columns show telemetry wall p95 in ms / maximum process peak in MiB (sample count). Startup is recorded once per process. Later phase rows appear only when telemetry observes a peak event. A missing row gives no duration estimate. Shared preload used a no-op callback.

| Scenario | Ready p95 ms | Idle RSS / peak p95 MiB | Startup | Preload | Construct | Recall preparation |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Shared, clear | 47.48 | 41.54 / 41.54 | 47.39 / 47.63 (1) | none | 50.07 / 61.22 (1) | 7.45 / 114.43 (4) |
| Stdio, clear | 170.96 | 69.16 / 69.16 | 85.66 / 57.29 (9) | 5.93 / 59.75 (9) | 78.13 / 71.04 (9) | 8.01 / 71.59 (7) |
| Shared, locked | 40.46 | 34.32 / 34.32 | 40.37 / 35.19 (1) | 0.33 / 35.68 (1) | 43.93 / 54.38 (1) | 9.27 / 110.83 (5) |
| Stdio, locked | 231.01 | 62.24 / 62.24 | 82.24 / 48.08 (9) | 3.06 / 49.25 (9) | 136.51 / 63.09 (9) | 7.96 / 63.32 (6) |

The highest uncredited idle-gap sample was 107.69 MiB. No on-emitted phase reported a rise. Of 36 completed calls, 10 raised a peak attributable to search and 21 carried the shared-window flag.

## Separate latency finding

The earlier 331,485,184-byte fixture at `6419e49c78ad80d707fc364c0b83e8d9ddb9314f` measured **10.62-10.88 s** broad-query p95 over 20 repetitions per scenario. The larger fixture measured **16.49-16.99 s** broad-query p95, 320.39-329.71 ms selective p95 and 15.26-23.85 ms empty p95. The fixture, index preparation and repetition count changed, so the two runs cannot isolate a release regression.

The table gives caller wall time in ms as p95 (min-max). The first call on a new shared context includes construction. Stdio search timing starts after initialization and idle.

| Scenario | Broad | Selective | Empty |
| --- | ---: | ---: | ---: |
| Shared, clear | 16486.14 (16240.93-16486.14) | 321.75 (307.10-321.75) | 15.91 (12.64-15.91) |
| Stdio, clear | 16485.04 (16102.79-16485.04) | 320.39 (318.55-320.39) | 23.85 (21.09-23.85) |
| Shared, locked | 16944.03 (16570.19-16944.03) | 329.71 (299.55-329.71) | 15.26 (12.84-15.26) |
| Stdio, locked | 16989.95 (16583.79-16989.95) | 322.80 (320.14-322.80) | 22.98 (21.41-22.98) |

## Reproduction

From a clean checkout at the measurement commit with Bun 1.4.4, run the following on a Linux host. The default run uses the full fixture. Adding `--smoke` runs a small functional check. For a mirror without Git metadata, supply the source checkout's full commit ID in `AMEM_BENCH_COMMIT`.

```sh
bun install --frozen-lockfile
bun scripts/measure-search-r3-870.ts
```

No macOS measurement or production change was made in this step.
