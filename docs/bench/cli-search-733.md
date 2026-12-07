# Large-home CLI search benchmark

A remote Linux development host with Bun 1.4.4 searched 700,000 synthetic capture rows across 190 shards. The capture databases occupied 503,463,936 bytes, averaging 2.65 MB per shard. The workstation in #733 reported 638 MB across 192 shards, or 3.32 MB per shard in its reported units. Rows combined Korean and English notes, code, paths, timestamps, events and session IDs. The fixture used the production SQLite schema and FTS trigger. It held capture data without a large curated corpus. The fixture configured two deny paths and two PII phrases on top of the default screen. Rows matching those rules were seeded, and the marked workloads checked that denied values stayed out of returned hits.

Each workload ran the real CLI entry in a fresh process. Peak RSS came from that process's Linux `VmHWM`. Each p95 is the nearest rank across 20 repeated invocations after one initial invocation. Seeding preceded the measurements and the host retained its filesystem cache.

| CLI workload | First wall time | Repeated p95 | Peak RSS |
| --- | ---: | ---: | ---: |
| All projects, `capture checkpoint` | 958.20 ms | 936.51 ms | 129.98 MiB |
| All projects, `waypointfixture` | 198.61 ms | 200.99 ms | 58.71 MiB |
| Screened current project, `capture` | 355.32 ms | 310.27 ms | 87.28 MiB |
| Screened current project, `waypointfixture` | 122.84 ms | 124.27 ms | 54.90 MiB |
| Screened current project, `검색` | 151.65 ms | 155.96 ms | 67.65 MiB |
| Screened current project, `entry-17` | 304.45 ms | 312.72 ms | 87.48 MiB |

Each observed peak fit the R3 search peak limit of 200 MiB. The p95 is descriptive. R3 specifies idle and peak RSS, and these one-shot CLI runs measure peak only. The capacity advisor's named `amem_search` samples describe MCP tool calls, so this benchmark does not reproduce or explain the workstation's reported 290 MB and 5.8 s MCP readings.

## MCP stdio on the same fixture

A single production `amem mcp` process served 80 sequential `amem_search` calls for the same four screened queries after the CLI measurements. The search was bound to the selected project's 3,685 capture rows. All 80 production search samples appeared in the temporary home's metrics. Handler p95 was **122.58 ms** and the largest recorded lifetime maxRSS was **129.59 MiB**. Handler timing comes from the tool telemetry and excludes transport and process startup. This is a diagnostic result. The live capacity advisor uses the 320 MB threshold accepted in #565. The CI fixture gate remains 200 MB.

## Cross-project phase probe

A second process ran the production cross-project search core and separately replayed its capture SQLite query per shard. The timed replay combines FTS execution and Bun fetching SQLite rows. Its timings are estimates from a separate pass and cannot be added to the end-to-end CLI results.

| Probe | Common query | Rare query |
| --- | ---: | ---: |
| Capture candidates fetched | 38,000 | 1,330 |
| FTS and row fetch | 696.62 ms | 33.13 ms |
| Shard open, setup and close | 59.06 ms | 41.68 ms |
| Decode captured path arrays | 4.86 ms | 0.49 ms |
| Serialize final 50 hits | 0.18 ms | 0.20 ms |
| Production search-core peak RSS | 121.93 MiB | 56.07 MiB |

FTS and fetching candidates dominate the measured work for the common query. Production search also constructs and merges the candidates before limiting the returned hits. The larger candidate pool coincides with a higher peak, but this probe cannot divide that peak between SQLite and JavaScript or isolate merge time. Person-mode all-projects JSON does not perform per-hit policy screening. The marked current-project mix uses the screened MCP read handler over the selected project's 3,685 capture rows. Its screening cost is included in the end-to-end timing.

Run on a remote Linux development host:

```sh
bun scripts/measure-cli-search-budget.ts
```

The script creates and removes its own fixture. The optional positional arguments are shard count, row count and repeated runs. The smoke check uses `3 300 2`.
