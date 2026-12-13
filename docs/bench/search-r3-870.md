# Search R3 memory measurement (#870)

## Result

The Linux measurement did not reproduce an `amem_search` peak above the 200 MiB R3 budget. The largest completed-search RSS sample was 116.53 MiB. Some warm shared searches raised the process peak, but the largest such sample remained below the budget. This run therefore does not identify a Linux phase that lifts search over 200 MiB, and it does not explain the overage reported on macOS in #870.

Broad searches were slow on this fixture: p95 was 10.62-10.88 seconds. Empty-result searches were 14.95-25.15 ms p95. Contention on the synthetic user mutation lock did not increase the measured peak in this run.

## Method

- Linux host running Bun 1.4.4.
- Source commit: `6419e49c78ad80d707fc364c0b83e8d9ddb9314f`.
- The home was created under a temporary directory and deleted when the script exited. No real memory home was read or changed.
- The fixture contained 879,000 capture rows across 242 project realms plus the user realm. Capture databases totaled 331,485,184 bytes. The three largest projects had 248,000, 165,000 and 85,000 rows; the queried project had 248,000 rows.
- Each of four scenarios ran 20 broad and 20 empty queries: warm shared MCP, fresh stdio process, each with and without a held user mutation lock. Searches were sequential. The fresh stdio startup measurement spans child spawn through the `initialize` response; phase samples are the existing content-free MCP telemetry.
- The run took 16m21s. Search wall-time p95 and spread use 20 samples per query. Search RSS p95/max and peak-raised counts pool 40 search telemetry rows per scenario. Phase RSS is the process peak observed at that phase, not phase-private memory; phase p95 uses only phase rows that telemetry emitted.
- Every scenario records load1 before and after. Values below are host load1 on 224 CPUs, not a per-container CPU measurement.
- p95 uses the nearest-rank percentile. Spread shows min-max.

## Scenario results

| Scenario | Load1 start-end | Broad p95 / spread | Empty p95 / spread | Search RSS p95 / max | Search peak raised |
| --- | ---: | ---: | ---: | ---: | ---: |
| Warm shared, clear | 2.99-2.24 | 10,880.66 ms / 10,498.42-11,657.12 ms | 15.65 ms / 11.01-34.09 ms | 113.67 / 115.84 MiB | 6/40 |
| Fresh stdio, clear | 2.24-1.65 | 10,642.10 ms / 10,422.43-10,678.57 ms | 25.10 ms / 23.94-25.53 ms | 110.96 / 116.53 MiB | 0/40 |
| Warm shared, contended | 1.65-3.04 | 10,623.70 ms / 10,460.37-10,685.41 ms | 14.95 ms / 11.10-33.56 ms | 112.35 / 112.35 MiB | 4/40 |
| Fresh stdio, contended | 3.04-3.55 | 10,705.66 ms / 10,476.61-10,810.14 ms | 25.15 ms / 23.61-25.30 ms | 108.59 / 109.23 MiB | 0/40 |

All broad queries returned 20 hits in all 20 samples. All empty queries returned zero hits in all 20 samples.

## Phase measurements

Fresh-process startup includes process creation and MCP initialization. The separate `startup` phase below is the existing in-process telemetry interval. Idle values are RSS and process peak after initialization and the 100 ms idle window.

| Scenario | Startup measurement | Idle RSS / peak p95 | Construct p95 / max RSS | Preload p95 / max RSS | Recall preparation p95 / max RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| Warm shared, clear | 45.25 ms to backend-ready (one sample) | 27.92 / 41.31 MiB | 60.61 ms / 60.96 MiB | no peak sample | 7.32 ms / 65.25 MiB |
| Fresh stdio, clear | 149.11 ms spawn-to-initialize p95; phase 81.13 ms p95 | 62.35 / 62.35 MiB | 48.87 ms / 70.16 MiB | 3.07 ms / 60.57 MiB | 9.78 ms / 70.29 MiB |
| Warm shared, contended | 40.81 ms to backend-ready (one sample) | 26.25 / 32.97 MiB | 48.41 ms / 53.28 MiB | no peak sample | 6.97 ms / 57.26 MiB |
| Fresh stdio, contended | 143.92 ms spawn-to-initialize p95; phase 80.58 ms p95 | 62.10 / 62.10 MiB | 49.15 ms / 63.39 MiB | 3.06 ms / 49.04 MiB | 9.73 ms / 65.18 MiB |

The warm shared search telemetry recorded new search peaks in 6 of 40 clear samples and 4 of 40 contended samples. Fresh stdio search telemetry recorded no new peak after recall preparation. Across all modes, the largest process peak recorded during a completed search was 116.53 MiB.

## Limits

This result attributes the Linux run only. The macOS overage from #870 remains unconfirmed by this measurement and needs a separate macOS run before selecting a production fix. No search, ranking, policy, result-bound or telemetry behavior was changed for this measurement.
