# Large-home CLI search benchmark

A remote Linux development host with Bun 1.4.4 searched 700,000 synthetic capture rows across 190 shards. The capture databases occupied 503,463,936 bytes, averaging 2.65 MB per shard. The workstation in #733 reported 638 MB across 192 shards, or 3.32 MB per shard in its reported units. Rows combined Korean and English notes, code, paths, timestamps, events and session IDs. The fixture used the production SQLite schema and FTS trigger. It held capture data without a large curated corpus. The fixture configured two deny paths and two PII phrases on top of the default screen. Rows matching those rules were seeded, and the marked workloads checked that denied values stayed out of returned hits.

Each workload ran the real CLI entry in a fresh process. Peak RSS came from that process's Linux `VmHWM`. Each p95 is the nearest rank across 20 repeated invocations after one initial invocation. Seeding preceded the measurements and the host retained its filesystem cache.

| CLI workload | First wall time | Repeated p95 | Peak RSS |
| --- | ---: | ---: | ---: |
| All projects, `capture checkpoint` | 933.56 ms | 931.10 ms | 129.24 MiB |
| All projects, `waypointfixture` | 197.61 ms | 198.60 ms | 58.63 MiB |
| Screened current project, `capture` | 354.36 ms | 305.24 ms | 87.29 MiB |
| Screened current project, `waypointfixture` | 120.19 ms | 119.24 ms | 54.65 MiB |
| Screened current project, `검색` | 150.31 ms | 151.91 ms | 67.61 MiB |
| Screened current project, `entry-17` | 299.41 ms | 304.04 ms | 88.95 MiB |

Each observed peak fit the R3 search peak limit of 200 MiB. The p95 is descriptive. R3 specifies idle and peak RSS, and these one-shot CLI runs measure peak only. The capacity advisor's named `amem_search` samples describe MCP tool calls, so this benchmark does not reproduce or explain the workstation's reported 290 MB and 5.8 s MCP readings.

## Cross-project phase probe

A second process ran the production cross-project search core and separately replayed its capture SQLite query per shard. The timed replay combines FTS execution and Bun fetching SQLite rows. Its timings are estimates from a separate pass and cannot be added to the end-to-end CLI results.

| Probe | Common query | Rare query |
| --- | ---: | ---: |
| Capture candidates fetched | 38,000 | 1,330 |
| FTS and row fetch | 690.05 ms | 33.42 ms |
| Shard open, setup and close | 59.26 ms | 42.26 ms |
| Decode captured path arrays | 4.99 ms | 0.51 ms |
| Serialize final 50 hits | 0.20 ms | 0.22 ms |
| Production search-core peak RSS | 122.36 MiB | 55.50 MiB |

FTS and fetching candidates dominate the measured work for the common query. Production search also constructs and merges the candidates before limiting the returned hits. The larger candidate pool coincides with a higher peak, but this probe cannot divide that peak between SQLite and JavaScript or isolate merge time. Person-mode all-projects JSON does not perform per-hit policy screening. The marked current-project mix uses the screened MCP read handler over the selected project's 3,685 capture rows. Its screening cost is included in the end-to-end timing.

Run on a remote Linux development host:

```sh
bun scripts/measure-cli-search-budget.ts
```

The script creates and removes its own fixture. The optional positional arguments are shard count, row count and repeated runs. The smoke check uses `3 300 2`.
