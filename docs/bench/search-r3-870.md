# Search R3 memory measurement (#870)

## Findings

On a Linux host, **construction crossed 200 MiB before a search ran** in two synthetic cases. With current indexes and 14,280 distinct journal records frozen in checkpoint 11, shared MCP construction reached 202.56-249.27 MiB. With newly added curated rows, initial indexing reached 245.48 MiB for the project and 311.28 MiB for the user shard. Reopening the unchanged shards for the same empty query brought construction down to 108.22 and 101.80 MiB respectively.

**The first search also matters.** With both indexes current and the earlier ten checkpoints, a curated hit query reached 297.86 MiB after construction at 108.46 MiB. The corresponding empty query reached 106.03 MiB. With the dense journal frozen, the curated call finished at 392.98 MiB. These completion readings include previous process peaks and carry a shared-window flag. The largest readings alone do not establish how many bytes search allocated.

The earlier capture-size fixture did not reproduce the overage. It left long placement history untested. The follow-up below covers synthetic history. Neither the composition of the reported macOS journal nor its index freshness is known, so this identifies reproducible causes of pressure without identifying the cause of any single retained macOS sample.

## What the shared backend reads

The paths below refer to the 0.62.0 production source at `3b25179`.

- **Construction.** `construct` in `src/mcp-session.ts` calls `createMemoryMcp` in `src/mcp-memory.ts`. It fixes the project, resolves aliases, loads policy, registers the reader lease, reads selectors, resolves a user profile and opens the existing project and user stores. Capture opens lazily on a search.
- **Placement admission.** `assertCuratedShardPaths` and the profile resolvers in `src/memory/shard.ts` verify active epoch, activation and fence metadata. In `sync-placement-realm-effective.ts`, `validatedInventory` returns the activation inventory immediately when there are no realm extensions. With an extension it verifies journal and writer anchors, including past revisions. The strict and profile readers differ in their treatment of pending writer evidence. Neither measures installed package trees. Fresh writer pins are checked during activation, renewal and admission setup, outside the timed children.
- **Archive proof and replay.** `resolvePlacementWindow` reads the checkpoint commits, manifests, catalogs, projection and writer seals. `verifyArchive` enumerates and stats every archived member and hashes its bytes on a cold proof. Even a proof hit rebuilds the stamp key. `readPlacementWriterJournalAnchors` takes a journal snapshot. `replayArchive` decodes frozen records into a `PlacementProjection` and checks its digest. The snapshot also applies live records. Publication chunks contribute to the file proof without creating projection rows. Journal and writer reads can each resolve the same window during one admission.
- **Curated stores.** `openExistingShardStore` and the `MemoryStore` constructor in `src/memory/store.ts` open the selected shard indexes, mutation handles and shard-local FTS databases. `GenerationIndex.refresh` compares persisted segment checkpoints. `SegmentReader.read` in `bridge.ts` can skip unchanged bodies on a matching stamp. New or changed segments require source reads, prefix verification and indexing of complete new rows. A legacy home-level `search-*.db` is outside the sharded lookup.
- **First search.** The wrapper in `src/mcp-memory.ts` checks the lease, policy, project and selector. `beginRecallRead({ fenced: false })` probes the import fence under the transport root, fingerprints selected sources, refreshes the generation and checks consistency again. It does not walk the Git object cache. With stable bindings the open stores are reused. The bound capture DB supplies MCP FTS candidates. `MemoryStore.readPage` can resync a stale curated FTS copy and calls `viewRows` for nonempty candidate pages, folding lifecycle metadata from the open stores. The read screens candidates in pages of 256 before `ScreenedSearchIndex` in `search-fts.ts` appends to a per-query SQLite TEMP corpus, ranks, groups and bounds results. The index closes in `finally`.

## Placement history and first-call measurements

The measurement commit was `b21641fc9160837979b76cd3a1b30392c9943ef1`. Each row used one new shared backend child on the Linux host with Bun 1.4.4, one context and one first call. The 27 children ran serially against the same temporary home. The generator ran separately. The table reports individual observations, with no percentile estimate. The full run took 6m39s.

The stages accumulate. The active home began with a user realm, one curated project and 879,000 synthetic capture rows across 242 databases totaling 2,483,871,744 bytes. The selected project had 248,000 capture rows. Broad matched all of them. Empty matched nothing. The curated query matched a marker on every fourth generated note within each added segment and no capture rows. Nonempty queries returned 20 hits each.

| Stage | Change from the preceding stage |
| --- | --- |
| base | Activated placement with the executing package as its sole writer |
| writers | Renewed to 18 measured roots, 5,239 runtime files and 75,000,000 bytes |
| transport | Added a private bare Git cache with synthetic loose objects, 795 files and 7,999,803 bytes in the transport tree |
| legacy | Created a 37,380,096-byte home-level FTS database with the production search index |
| epoch | Sealed unattempted publication plans and terminal unknown outcomes, 254 placement files and 11,588,371 bytes |
| archive | Applied ten checkpoints using the production planner and writer, 1,887 checkpoint files and 81,037,761 bytes. No realm extension yet |
| extension | Admitted one new realm in the same epoch, activating the historical anchor checks |
| project-catch-up / project-indexed | Added 36 canonical project log segments, 19,035,370 bytes. First open applied them. Subsequent calls used the resulting 65,417,216-byte index |
| user-catch-up / user-indexed | Added 36 canonical user log segments, 26,083,645 bytes, largest 8,302,070. First open applied them. Subsequent calls used the resulting 89,640,960-byte index |
| live-journal | Added 14,280 chained hold records with distinct keys in 238 chunks. The checkpoint tree reached 2,125 files and 90,651,375 bytes |
| frozen-journal | Checkpointed those same records, verified replay and kept both indexes current. The checkpoint tree reached 2,130 files and 90,687,988 bytes |

The number and mix of holds are a stress-case assumption. The fixture uses the placement test patterns for synthetic sealed plans, journal records and canonical generation rows. It never publishes a plan, contacts a remote memory store or reads a real home. The Git cache models object volume only.

### First-call peaks

All peaks are process readings in MiB. The construct column precedes the read-tool wrapper. Search time includes recall preparation and excludes construction. All 27 construct samples had `peakRaised=true` with no shared flag. R means the search raised the peak without a shared flag. S means a shared window, including nested preparation. The sole R was the empty project catch-up call, which inherited an already over-budget construct peak. A missing prepare sample means telemetry recorded no separate rise.

| Stage | First query | Construct ms | Construct MiB | Prepare MiB | Search ms | Search MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| base | empty | 47.59 | 56.95 | 59.98 | 21.86 | 62.42 S |
| base | broad | 44.27 | 51.28 | 54.89 | 16379.69 | 94.37 S |
| writers | empty | 42.78 | 50.66 | 54.09 | 20.91 | 56.80 S |
| writers | broad | 42.40 | 51.00 | 53.91 | 16172.78 | 98.14 S |
| transport | empty | 45.23 | 50.85 | 54.05 | 21.61 | 56.61 S |
| transport | broad | 42.55 | 51.42 | 54.18 | 16814.62 | 94.70 S |
| legacy | empty | 46.02 | 51.41 | 54.36 | 20.96 | 57.69 S |
| legacy | broad | 44.93 | 51.49 | 54.63 | 16914.35 | 93.23 S |
| epoch | empty | 43.90 | 50.26 | 53.56 | 21.52 | 56.60 S |
| epoch | broad | 42.99 | 51.14 | 54.09 | 16227.32 | 96.05 S |
| archive | empty | 46.46 | 50.92 | 54.02 | 21.67 | 57.08 S |
| archive | broad | 42.41 | 50.86 | 54.68 | 16796.81 | 95.05 S |
| extension | empty | 1207.87 | 110.13 | 110.88 | 19.78 | 112.97 S |
| extension | broad | 1212.38 | 107.77 | 108.20 | 16482.54 | 142.97 S |
| project-catch-up | empty | 14897.50 | 245.48 | none | 27.13 | 247.60 R |
| project-indexed | empty | 1216.96 | 108.22 | 108.90 | 21.66 | 110.69 S |
| project-indexed | broad | 1205.65 | 113.36 | 114.02 | 16727.83 | 145.17 S |
| project-indexed | curated | 1227.40 | 103.47 | 104.28 | 457.82 | 148.44 S |
| user-catch-up | empty | 18477.94 | 311.28 | 312.59 | 24.09 | 315.64 S |
| user-indexed | empty | 1226.93 | 101.80 | 102.73 | 24.05 | 106.03 S |
| user-indexed | broad | 1257.08 | 104.74 | 105.38 | 16408.56 | 139.43 S |
| user-indexed | curated | 1261.58 | 108.46 | 109.21 | 2221.93 | 297.86 S |
| live-journal | empty | 2375.03 | 193.90 | 194.50 | 24.28 | 196.68 S |
| live-journal | broad | 2448.48 | 185.87 | 186.35 | 17050.02 | 303.25 S |
| frozen-journal | empty | 2499.31 | 249.06 | 249.60 | 24.19 | 251.04 S |
| frozen-journal | broad | 2492.74 | 202.56 | 203.32 | 17323.85 | 324.59 S |
| frozen-journal | curated | 2516.51 | 249.27 | 249.78 | 2251.92 | 392.98 S |

### Placement proof probe

A separate cold process ran the following functions in order. Each cell gives elapsed ms for that step / process peak MiB at its end. Earlier steps warm later ones. These are diagnostic observations, separate from the uninstrumented MCP children above.

| Step | Extension | Live journal | Frozen journal |
| --- | ---: | ---: | ---: |
| readActivePlacementBinding | 4 / 47.94 | 6 / 41.60 | 5 / 41.83 |
| resolvePlacementWindow | 169 / 74.51 | 166 / 69.48 | 187 / 72.98 |
| readPlacementWriterJournalAnchors | 45 / 78.48 | 1055 / 116.04 | 1179 / 168.50 |
| resolveShardProfile (user) | 228 / 86.55 | 247 / 145.46 | 260 / 177.56 |
| openExistingShardStore (project and user) | 872 / 114.56 | 931 / 190.34 | 974 / 206.95 |
| beginRecallRead and consistency check | 8 / 114.89 | 11 / 190.79 | 11 / 207.89 |

The first clear change was admission. The same archive went from 46.46 ms and 50.92 MiB to 1,207.87 ms and 110.13 MiB on empty-query construction when one extension activated verification. The cold window proof alone stayed around 70 MiB. Adding records raised the journal step, especially when `replayArchive` had to recreate and digest the projection. In the frozen probe, subsequent profile and store admission checks took the process above 200 MiB. The live and frozen runs had the same records. Their placement in the replay path changed.

### Curated probe without long placement history

At `c3bf385453919076e64f66bed9aa728ca68f45e0`, a second diagnostic used the full 72 additional log segments, one writer, no extension, no checkpoints and a small capture fixture. Each disposable child sampled process peaks before and after synchronous methods, preserving inputs and return values. This changes timing. Nested measurements overlap.

- **Catch-up.** On first project open, the largest single rise in `GenerationIndex.capture` was 52.42 MiB. The single `GenerationIndex.index` call read 105.45 MiB on entry and 222.41 MiB on return. For the user shard the corresponding capture rise was 79.07 MiB and indexing went from 130.93 to 303.17 MiB. `SegmentReader.read` reads and compares the complete bytes and retains prefix and suffix copies. Indexing splits a segment into lines, validates and applies rows, and updates derived tables and FTS. These measurements isolate the enclosing methods, not individual allocations inside them.
- **Current indexes.** Empty and curated calls with both shards indexed completed at 63.93 and 199.46 MiB. The curated call entered `viewRows` 19 times, with a largest single observed rise of 29.53 MiB. Across 19 `ScreenedSearchIndex.append` calls the largest individual rise was 2.44 MiB. Final `best` showed no rise. This points to repeated metadata folding during paging as a target for a controlled comparison.
- **Measurement limit.** Some method-boundary readings exceeded the later telemetry peak, including 222.41 MiB at index return versus 203.61 MiB at project construction completion. As in the capture-only run, the apparent decreases in Linux `VmHWM` remain unexplained. Preserve both sets of readings and avoid adding their differences together.

## Proposed changes for review

- First isolate read admission from the full publication replay caches. Verify archive members through a bounded buffer. Reuse immutable proof data only within a guarded admission and check membership, stamps, markers, pending intents and writer anchors again at its boundary. Keep strict and profile checks separate. Preserve the complete chain, conflict and projection digest checks. The cheap checkpoint token alone cannot establish archive integrity.
- Bound changed-segment buffers and process complete lines incrementally inside the existing transaction. Retain exact full-prefix verification, concurrent rewrite detection, partial-tail handling and equivalence with a full rebuild.
- Compare the current per-page lifecycle fold with one metadata projection scoped to a single guarded read. Keep policy screening per candidate, the final consistency check, ranking, session grouping, result limits and content-free telemetry. Reject a stale projection on any input change.

These are proposals. No production code or macOS run was part of this measurement. Broad-query latency is a separate finding below.

## Capture-size fixture

On 2026-12-14 the capture-size fixture on a Linux host did not reproduce the **200 MiB** R3 overage in #870. Its 36 searches did not cover construction on a home with long placement history. The largest observed peak was **117.97 MiB** on the third selective call in the shared process without contention. The call raised the peak with no shared-window flag. The largest fresh stdio reading was 116.82 MiB at search completion and 116.86 MiB after the response. The macOS observations in #870 remain unexplained by this run.

### Fixture and method

- The Linux host ran Bun 1.4.4 and agent-mem 0.62.0. The production base was `3b25179475dbaea8ef72c97cd12d0f621414929f`. The measurement commit was `6fea7f54641d2dbadbf9d5c673864a52b76351be`.
- The script created an isolated temporary home and removed it on exit. It used 242 project realms and one user realm. All 879,000 capture rows were synthetic. The 242 closed `capture.db` files totaled 2,483,871,744 bytes, including the ordinary and MCP FTS5 indexes. The script varied ASCII excerpt lengths from 384 to 1,820 bytes.
- The three largest databases held 248,000 rows (761,315,328 bytes), 165,000 rows (570,236,928 bytes) and 85,000 rows (216,317,952 bytes). The script checked that the bound project had the largest file. File targets use decimal MB and GB. The harness stops before timing if any target differs by more than 5%.
- FTS5 counts in the queried project were 248,000 for broad, 6,200 for selective (one row in 40, 2.5%) and zero for empty. Each broad and selective search returned 20 hits from that project. Each empty search returned zero.
- Each scenario ran three rounds in sequence. Query order rotated from broad/selective/empty to selective/empty/broad to empty/broad/selective. Shared runs used a single backend with two contexts in A/B/A order, including first use. Stdio runs started a new `amem mcp` process for every call. Both used `--smol`. Locked runs held the user realm mutation lock throughout. This models one contention condition without running a live sync.
- Nearest-rank p95 equals the maximum with three observations per query and nine per scenario. These samples describe this run only. The full run took 5m38s.

### Peak RSS by repetition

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

### Phase measurements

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

Use a clean checkout of the indicated measurement commit on a Linux host with Bun 1.4.4. For a mirror without Git metadata, pass the source checkout's full commit ID as `AMEM_BENCH_COMMIT`. For the history and curated probes, the executing package must meet the same owner and write-permission checks as any measured writer. This run used a private temporary copy of the runtime, benchmark scripts and inspection helper with the installed dependencies linked. No writer checks were disabled.

After `bun install --frozen-lockfile`, run one command at a time.

| Command | Coverage |
| --- | --- |
| `bun scripts/measure-search-r3-870.ts` | Capture-size matrix with shared and stdio sessions, clear and locked |
| `bun scripts/measure-search-r3-870.ts --history` | Cumulative history matrix and separate placement proof probes |
| `bun scripts/measure-search-r3-870.ts --curated-probe` | Full curated logs with small capture and no long history, synchronous method probes |

Adding `--smoke` to the capture or history command selects a small functional check. The history output prints one JSON object per line. Phase tuples give the name, wall ms, peak MiB, peak-raised flag and shared-window flag, in that order.
