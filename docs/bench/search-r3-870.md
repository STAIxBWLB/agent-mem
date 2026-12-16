# Search R3 memory measurement (#870)

## Paired curated search result

**Reusing lifecycle metadata within one search reduced the median completion peak by 51.56 MiB.** With both indexes current, the median fell from 201.46 to 149.89 MiB. The median time inside `amem_search` fell from 2,193.74 to 642.37 ms. Head used less peak memory in all ten curated pairs. On the empty query the median peak fell 0.23 MiB.

The rule set before the run required a decrease of at least 20 MiB for the curated median and allowed an increase of at most 5 MiB for the empty median. **Both conditions passed.** The table uses all samples from the single decision run.

| First query | Source | Median MiB | Max MiB | Over 200 MiB | Median call ms |
| --- | --- | ---: | ---: | ---: | ---: |
| curated | main | 201.46 | 269.68 | 5 of 10 | 2193.74 |
| curated | head | 149.89 | 152.64 | 0 of 10 | 642.37 |
| empty | main | 62.14 | 62.60 | 0 of 5 | 25.08 |
| empty | head | 61.91 | 63.00 | 0 of 5 | 24.90 |

**Large index catch-ups can still exceed 200 MiB.** The comparison above covers current indexes and a short placement history. In separate synthetic runs, [streaming the projection digest](#streaming-the-projection-digest-922) kept all ten frozen-journal opens below 200 MiB, and [paging capture candidates and grouping writes](#caller-results-under-protocol-v2) cut median broad search time by about 31%. For 0.62.3 the 200 MiB search limit applies to current indexes and small suffixes. In the [one-time catch-up measurements](#one-time-catch-up-and-apply-controls-2026-12-16), first-search peaks reached 219.43 MiB for a 19 MB project suffix and 306.05 MiB for a 26 MB user suffix.

### What changed

The [earlier probe](#small-increments-and-curated-page-allocations) saw 19 pages return 354,293 entry metadata rows and as many generation membership rows to select 4,688 bodies. Each search now keeps one global lifecycle fold across unchanged pages. The expiry function retains the metadata rows until the search releases the fold, including on error. Unfiltered `views()` calls and other MCP tools stay outside that scope.

On each page the store pins a read snapshot on the project, user overlay and aliases before checking their revisions. A different connection, generation, selector, prune input set, SQLite `data_version` or `total_changes()` triggers a new fold. So does reaching the next expiry, including a hidden row's deadline, or moving the clock backwards. Each page still selects candidate bodies in the pinned transactions. Policy screening runs after the transactions end.

### Search samples

On a Linux host, both packages used the scripts from head commit `b4daf708c55183379a9a4e6f74c442814c6e605a`, Bun 1.4.4 and the same dependencies. Main used `src/` from `77774f4c2a0e244d98dc902ddb0769200ce3e17f`. The run verified Git tree IDs for both sources.

One isolated synthetic home held 12,800 capture rows across eight databases. The generator added 36 project segments (19,035,370 bytes) and 36 user segments (26,083,645 bytes). It brought the indexes current outside the timed children. Every sample started a fresh shared backend process with `--smol` and issued exactly one query. The curated query returned 20 curated hits and the empty query returned zero hits. The first version alternated every pair. No method probes ran.

The MiB columns give the raw process peak at search completion. All 30 samples had `shared=true` and `peakRaised=false`. These peaks include earlier work in each child, so the difference cannot be attributed solely to allocations inside search. Call time is telemetry `wallMs` (excluding construction). Caller time includes construction. Medians and differences use the unrounded telemetry, averaging the middle two values for ten samples.

| Query | Pair | First | Main MiB | Head MiB | Main call ms | Head call ms | Main caller ms | Head caller ms |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| curated | 1 | main | 206.9140625 | 150.21484375 | 2142.925 | 663.202 | 2190.40 | 710.58 |
| curated | 2 | head | 203.9296875 | 148.23828125 | 2217.172 | 656.584 | 2265.10 | 703.63 |
| curated | 3 | main | 195.08984375 | 149.22265625 | 2198.032 | 643.139 | 2249.12 | 690.85 |
| curated | 4 | head | 183.49609375 | 148.33203125 | 2188.200 | 641.731 | 2235.21 | 688.61 |
| curated | 5 | main | 196.125 | 151.50390625 | 2190.284 | 636.357 | 2238.50 | 685.39 |
| curated | 6 | head | 198.984375 | 149.39453125 | 2206.639 | 642.126 | 2254.89 | 692.60 |
| curated | 7 | main | 269.68359375 | 149.57421875 | 2227.490 | 640.039 | 2274.31 | 688.16 |
| curated | 8 | head | 217.09765625 | 152.63671875 | 2189.694 | 642.608 | 2237.11 | 690.02 |
| curated | 9 | main | 191.88671875 | 151.6875 | 2197.196 | 648.680 | 2243.31 | 694.86 |
| curated | 10 | head | 227.984375 | 150.9375 | 2155.535 | 628.874 | 2203.67 | 676.49 |
| empty | 1 | main | 61.609375 | 62.99609375 | 25.353 | 25.541 | 73.39 | 71.40 |
| empty | 2 | head | 62.14453125 | 61.9140625 | 25.748 | 24.555 | 71.80 | 71.96 |
| empty | 3 | main | 62.24609375 | 62.48828125 | 24.723 | 24.897 | 70.60 | 71.65 |
| empty | 4 | head | 61.78515625 | 61.7109375 | 24.951 | 24.805 | 70.90 | 72.84 |
| empty | 5 | main | 62.6015625 | 61.34765625 | 25.083 | 25.040 | 72.24 | 70.74 |

## Streaming the projection digest (#922)

**All 15 candidate constructions stayed below 200 MiB on 2026-12-15.** With 14,280 frozen records, the median fell 37.84 MiB and the maximum fell 69.51 MiB. The candidate used less memory in seven of ten frozen pairs. The largest candidate peak was 187.99609375 MiB. The [tagged control and phase study](#frozen-journal-construction-on-v0621-922) below motivated the change.

| Journal | Source | Median MiB | Max MiB | At least 200 MiB | Median ms | Max ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| live | v0.62.1 | 170.18 | 173.68 | 0 of 5 | 2311.12 | 2343.38 |
| live | streaming | 170.65 | 172.38 | 0 of 5 | 2303.67 | 2318.60 |
| frozen | v0.62.1 | 222.54 | 257.51 | 6 of 10 | 2440.86 | 2471.69 |
| frozen | streaming | 184.70 | 188.00 | 0 of 10 | 2435.52 | 2486.46 |

With the same records live, the median increased by 0.47 MiB and the maximum decreased by 1.30 MiB. The live median difference is smaller than the 12.70 MiB difference between two identical release packages in the earlier control. Construction time medians fell by 7.45 ms live and 5.34 ms frozen. The slowest frozen candidate took 14.76 ms longer than the slowest tagged sample. These samples establish the peak result for this synthetic fixture only. Other history sizes and index catch-up remain outside this run.

### What the digest retains

`PlacementProjection.digest()` now sorts the keys of one map at a time and sends each canonical key/value pair directly to SHA-256. This avoids holding all three sorted entry arrays and their combined canonical string. The v1 tag, epoch, sequence, head, state and row identity pairs, and request seals retain their original order and encoding. Both full and compact replay still compare the recomputed digest with the sealed projection.

Tests at `bfcc3f5` compare both modes to `hashJSON` of the original array at ten frontiers, including empty maps and an out-of-order request, and retain the golden digest. The same tests passed before and after streaming. They cover a wrong projection digest, a missing or same-size replaced archive member after warm reads, an invalid record seal, a changed selector and full versus compact evidence.

### Tagged versus streaming samples

The [raw data](search-922.json) separates the paired run (`paired-construction`) from the earlier tagged runs and instrumented probes. Both arms ran the same driver from `3c162ef` on the same Linux x86_64 host with Bun 1.4.4. The candidate also includes the changes from #928 and #929 since the tag. Only the digest changed in placement code. The run checked the packages against the following Git source trees.

| Driver label | Revision | Source tree |
| --- | --- | --- |
| main | v0.62.1, `11789de` | `5d63a3cb0ae70877e8012873cb97dd9bde14d619` |
| head | streaming, `3c162ef` | `948236d4d379bb955e14f2235302632aa1600ce7` |

One disposable home held 879,000 captures across 242 databases, 18 writer roots and 10 checkpoints. The parent primed the project and user indexes (65,433,600 and 89,624,576 bytes). It ran five pairs with the journal live, froze those records in checkpoint 11, verified replay and ran ten frozen pairs. The first arm alternated continuously. One-minute load after each child ranged from 2.94 to 3.33.

Each fresh `--smol` child received one empty first query. The table shows the process peak at construction completion and elapsed time inside construction, before search. Medians and differences use unrounded samples. For ten samples the median averages the middle two.

| Journal | Pair | First | Tag MiB | Streaming MiB | Tag ms | Streaming ms |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| live | 1 | v0.62.1 | 170.18359375 | 172.375 | 2343.38 | 2318.60 |
| live | 2 | streaming | 173.67578125 | 169.91796875 | 2285.81 | 2253.80 |
| live | 3 | v0.62.1 | 153.82421875 | 171.875 | 2304.97 | 2303.67 |
| live | 4 | streaming | 151.30078125 | 155.24609375 | 2316.64 | 2302.17 |
| live | 5 | v0.62.1 | 170.765625 | 170.65234375 | 2311.12 | 2318.40 |
| frozen | 1 | streaming | 224.44921875 | 162.44140625 | 2446.00 | 2453.84 |
| frozen | 2 | v0.62.1 | 226.3984375 | 186.02734375 | 2471.69 | 2486.46 |
| frozen | 3 | streaming | 179.8125 | 162.546875 | 2422.36 | 2446.85 |
| frozen | 4 | v0.62.1 | 255.45703125 | 163.33984375 | 2406.90 | 2405.37 |
| frozen | 5 | streaming | 168.421875 | 184.5625 | 2443.93 | 2413.94 |
| frozen | 6 | v0.62.1 | 172.89453125 | 187.99609375 | 2459.00 | 2458.14 |
| frozen | 7 | streaming | 220.625 | 185.15234375 | 2432.59 | 2411.51 |
| frozen | 8 | v0.62.1 | 154.91796875 | 184.83203125 | 2437.78 | 2430.66 |
| frozen | 9 | streaming | 257.5078125 | 185.77734375 | 2462.38 | 2440.38 |
| frozen | 10 | v0.62.1 | 227.62890625 | 159.265625 | 2415.03 | 2403.40 |

### Validation after streaming

A separate run of the [phase controls](#isolating-projection-validation) at `3c162ef` used 40 fresh children, five per applicable mode and layout (load 3.34 to 3.72). The `streaming-phases` records include every observation. All populated projections still covered 238 chunks, 9,613,614 bytes and 14,280 records. The live digest controls matched the sealed frozen digest. No phase or archive recheck reading reached 200 MiB. The largest reading was 173.438 MiB.

For direct frozen opens, the median VmHWM at replay completion was nearly unchanged. At validation completion it was 27.628 MiB lower. The extra live digest showed a similar decrease. These are separate diagnostic runs, so their medians do not enter the paired result.

| Direct open | Source | After replay MiB | After validation MiB | Validation ms | At open MiB | Max at open MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| frozen | v0.62.1 | 94.094 | 153.523 | 101.012 | 221.699 | 247.977 |
| frozen | streaming | 94.148 | 125.895 | 100.870 | 152.102 | 157.352 |
| live with extra digest | v0.62.1 | 95.629 | 153.703 | 100.986 | 153.180 | 243.809 |
| live with extra digest | streaming | 95.859 | 127.613 | 103.095 | 149.066 | 152.773 |

All five direct frozen opens still made 22 archive rechecks apiece. The highest reading around those checks was 156.375 MiB. The process continued to grow after validation. The measurements do not explain the late rise seen around checks 2 through 5 on the release, or guarantee a bound on other workloads.

### 0.62.3 candidate recheck, 2026-12-16

All 15 constructions on `a4db6ea` stayed below 200 MiB. Only the tagged source crossed the limit, on four of ten frozen opens. The candidate reduced the frozen maximum by 66.45 MiB even though its frozen median was 8.27 MiB higher than the tag's.

| Journal | Source | Median MiB | Max MiB | At least 200 MiB | Median ms | Max ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| live | v0.62.1 | 171.41 | 174.84 | 0 of 5 | 2349.02 | 2381.61 |
| live | candidate | 165.09 | 175.01 | 0 of 5 | 2367.36 | 2486.82 |
| frozen | v0.62.1 | 173.13 | 256.14 | 4 of 10 | 2513.19 | 2599.47 |
| frozen | candidate | 181.40 | 189.69 | 0 of 10 | 2493.76 | 2569.80 |

Compared with #934's streaming arm, the candidate's live median fell 5.57 MiB and the frozen median fell 3.29 MiB. The elapsed medians increased by 63.69 ms live (2.76%) and 58.24 ms frozen (2.39%). In the new paired run the candidate took 18.33 ms longer live and 19.43 ms less frozen than the tag. Load also differed between runs. These samples establish the peak result for this fixture and leave the live timing increase open for review.

We ran `--paired-construct ../main` once on Linux x86_64 with Bun 1.4.4. Both packages used the three benchmark scripts and inspection helper from `a4db6ea124502b43dd003aca6792a091a5601739` with that full ID as `AMEM_BENCH_COMMIT`. We checked the extracted `src/`, `bin/` and manifest against Git before starting.

| Package | Revision | Source tree |
| --- | --- | --- |
| main | v0.62.1, `11789de` | `5d63a3cb0ae70877e8012873cb97dd9bde14d619` |
| head | candidate, `a4db6ea` | `d326c89b1886e2c4657ffb90997671c357282c87` |

The disposable fixture held 879,000 captures across 242 databases, 18 writer roots and 14,280 journal records. The parent primed the project and user indexes (65,425,408 and 89,632,768 bytes), then ran five live pairs after ten checkpoints. Checkpoint 11 froze the same records and replay verified the frontier before the ten frozen pairs. Each observation used a fresh `--smol` process and an empty first query. The one-minute load after each child was 17.05 to 17.56 on 224 logical CPUs, compared with 2.94 to 3.33 in #934. [Raw samples](search-922.json) under `candidate-0.62.3` retain execution order and unrounded construction peaks and times.

| Journal | Pair | First | Tag MiB | Candidate MiB | Tag ms | Candidate ms |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| live | 1 | tag | 173.37 | 153.51 | 2349.02 | 2330.64 |
| live | 2 | candidate | 150.54 | 172.65 | 2304.88 | 2486.82 |
| live | 3 | tag | 171.41 | 175.01 | 2277.01 | 2348.39 |
| live | 4 | candidate | 166.27 | 155.27 | 2381.61 | 2390.83 |
| live | 5 | tag | 174.84 | 165.09 | 2353.01 | 2367.36 |
| frozen | 1 | candidate | 170.85 | 184.33 | 2507.38 | 2538.70 |
| frozen | 2 | tag | 160.32 | 163.29 | 2578.66 | 2510.43 |
| frozen | 3 | candidate | 255.93 | 189.69 | 2441.55 | 2487.55 |
| frozen | 4 | tag | 160.77 | 178.47 | 2473.00 | 2482.12 |
| frozen | 5 | candidate | 158.96 | 155.55 | 2513.46 | 2465.63 |
| frozen | 6 | tag | 172.12 | 185.98 | 2599.47 | 2545.50 |
| frozen | 7 | candidate | 223.44 | 184.50 | 2522.04 | 2569.80 |
| frozen | 8 | tag | 256.14 | 188.91 | 2519.72 | 2466.87 |
| frozen | 9 | candidate | 224.04 | 154.25 | 2512.92 | 2473.50 |
| frozen | 10 | tag | 174.15 | 160.72 | 2498.44 | 2499.97 |

Because the tag crossed 200 MiB, we ran `--construct-phases` separately in the tag package with the same driver. In the five frozen cold-open controls the largest readings through archive verification, replay and projection validation were 75.27, 94.54 and 154.21 MiB respectively. The first three cold opens reached 219.63, 219.37 and 218.61 MiB. Their last readings at recheck 2 were 194.81, 199.17 and 196.79 MiB. All three first showed a reading at or above 200 MiB by the end of archive recheck 3. The other two cold opens ended at 151.37 and 154.91 MiB. The controls locate the rise during repeated archive checks after validation. They cannot identify the allocating function in the uninstrumented pairs. The [separate trace](search-922.json) under `candidate-0.62.3-tag-phases` also records one frozen warm open at 244.98 MiB and one live open with an extra digest at 248.09 MiB.

## Frozen journal construction on v0.62.1 (#922)

**The release reproduced the overage on 2026-12-15.** With 14,280 records live, none of 10 cold constructions reached 200 MiB. After freezing those records in checkpoint 11, 12 of 20 reached that limit. The largest was 255.33 MiB. The median across the two identical copies rose from 159.51 to 224.56 MiB. R3 requires each construction to stay below 200 MiB.

The [individual construction and phase samples](search-922.json) include elapsed milliseconds and Linux one-minute load. The two columns of `--paired-construct` used separate packages with identical `src/` from `v0.62.1` (`11789de`, tree `5d63a3cb0ae70877e8012873cb97dd9bde14d619`). This measures run-to-run variation before a candidate. Driver `e078a86` also reports the existing construct timer and load in the parent. Load after each baseline child ranged from 2.82 to 3.04.

| Journal | Driver label | Calls | Median MiB | Max MiB | At least 200 MiB | Median ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| live | main | 5 | 165.86 | 173.47 | 0 | 2274.28 |
| live | head | 5 | 153.16 | 171.18 | 0 | 2266.17 |
| frozen | main | 10 | 226.33 | 255.33 | 6 | 2418.64 |
| frozen | head | 10 | 224.17 | 253.48 | 6 | 2411.08 |

The three release-only runs used one Linux x86_64 host, Bun 1.4.4 and fresh `--smol` children. The driver created a disposable synthetic home per run with 879,000 captures in 242 databases, 18 writer roots, a post-activation realm extension and 10 checkpoints before freezing the journal. The parent brought both indexes current. The project and user indexes measured 65,425,408 and 89,649,152 bytes in the baseline. The same home served both layouts within each run.

In the baseline, five live pairs and ten frozen pairs alternated starting package continuously across the checkpoint. Each child issued only an empty first query and reported one unshared `construct` rise before query execution. The table uses the raw process peak at that point and the time inside construction.

### Isolating projection validation

**The full projection digest accounts for a rise of about 58 to 60 MiB during validation. The first observed crossings came later in the store open.** Two separate diagnostic runs used the same release source and fixture recipe. The children stopped before search. A benchmark-only loader inserted timers and Linux process readings in memory, preserving all proof checks. Each mode ran five times per applicable layout, rotating the first mode. These samples stay separate from the baseline.

- `window` stopped after `resolvePlacementWindow`. Cold verification enumerated, statted and hashed 2,134 archive members (92,530,318 bytes) live and 2,377 (102,231,089 bytes) frozen. The verify timer ended before hashing the stamp key.
- Every other mode decoded 238 journal chunks (9,613,614 bytes) and checked the compact frontier against 14,280 record seals. Frozen replay ended just before comparing chunk count, sequence, head and projection digest with the checkpoint. Live replay included the empty archived projection check, live tail, fence and inventory checks.
- `anchors` timed `readPlacementWriterJournalAnchors` and then opened the store with those anchors warm. `open` called `openExistingShardStore` directly in a fresh process.
- Two live controls added a full digest of the populated projection. `extra-digest` stopped after reading anchors. `open-digest` continued through a direct store open. The parent compared the added digests with the validated frozen digest for the same records. All matched.

The first run (`204fe64`, 35 children, load 2.89 to 3.58) saw direct open medians of 145.875 MiB live (max 147.934, 0 of 5 at or above 200) and 219.859 MiB frozen (max 229.398, 3 of 5). In the frozen anchor control the median rose from 99.617 MiB after replay to 159.082 after validation and 166.078 after the warm open. The extra live digest reproduced the rise from 101.438 to 160.605 MiB.

The follow-up (`2b1dd29`, 40 children, load 2.86 to 3.18) added `open-digest` and readings around later archive checks. Each phase cell gives **median ms / median process VmHWM in MiB**. Timers nest. The last operation is window resolution, the warm open after a separately timed anchor read, the anchor read alone for `extra-digest`, or a direct open. The final columns use readings at the end of that operation.

| Layout | Mode | Verify | Replay | Validate | Prior anchor read | Last operation | Max MiB | At least 200 MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| live | `window` | 131.67 / 65.273 | - | - | - | 166.07 / 66.219 | 67.555 | 0 |
| live | `anchors` | 131.01 / 64.625 | 1023.53 / 102.180 | - | 1193.91 / 104.336 | 895.23 / 159.969 | 161.660 | 0 |
| live | `extra-digest` | 131.15 / 65.605 | 1026.64 / 101.922 | 98.34 / 159.355 | - | 1302.82 / 161.199 | 162.352 | 0 |
| live | `open` | 131.51 / 65.867 | 992.35 / 95.621 | - | - | 2070.08 / 143.816 | 144.445 | 0 |
| live | `open-digest` | 133.82 / 66.348 | 994.18 / 95.629 | 100.99 / 153.703 | - | 2171.73 / 153.180 | 243.809 | 1 |
| frozen | `window` | 146.24 / 69.219 | - | - | - | 182.94 / 70.047 | 70.297 | 0 |
| frozen | `anchors` | 145.10 / 68.660 | 1025.21 / 99.746 | 98.86 / 157.922 | 1309.74 / 159.410 | 957.92 / 165.293 | 173.156 | 0 |
| frozen | `open` | 146.21 / 68.961 | 999.48 / 94.094 | 101.01 / 153.523 | - | 2207.04 / 221.699 | 247.977 | 4 |

The direct frozen opens reached a median 153.523 MiB at validation. Among the four over budget, the first reading at or above 200 MiB came around archive recheck 2 in one child, recheck 3 in two and recheck 5 in one, out of 22 checks each. One direct live open with the extra digest crossed at recheck 2. The primed opens stayed below the limit through 24 rechecks. Each pair in `rechecks` records VmHWM before enumeration and just before hashing the stamp key. These readings were non-monotonic within some children, falling from 246.117 to 243.809 MiB by the end of the live outlier. This makes the timing around rechecks 2 through 5 indicative only. The paired comparison uses separate construction telemetry. The JSON retains each reading and phase VmRSS.

Process peaks cannot identify individual allocations. The release constructed sorted entry arrays and a full canonical string. These observations motivated the [paired test of incremental hashing](#streaming-the-projection-digest-922). The cause of the later rise during archive rechecks remains open.

## Paired construction result

**Keep compact writer anchors.** On one synthetic fixture on a Linux host, the median construction peak fell **28.27 MiB** with the journal frozen and **37.27 MiB** with the same records live. The decision rule set before the run required at least a 20 MiB decrease in the frozen median and no increase in the live median. Both conditions passed.

| Journal | Source | Median MiB | Max MiB | Over 200 MiB |
| --- | --- | ---: | ---: | ---: |
| live | main | 189.39 | 193.73 | 0 of 5 |
| live | head | 152.13 | 167.82 | 0 of 5 |
| frozen | main | 204.34 | 280.05 | 6 of 10 |
| frozen | head | 176.07 | 255.66 | 4 of 10 |

**R3 remains open.** Four of ten frozen samples at the PR head exceeded 200 MiB. The head was lower in eight frozen pairs and all five live pairs. The largest frozen head reading was 255.66 MiB. The composition of the real journal and its index freshness are unknown. No real memory home or macOS run was used.

### Paired samples

Main used `src/` from `3b25179475dbaea8ef72c97cd12d0f621414929f` and head used `src/` from `36fb5582c976b80cf32c2bb40dfe7466e36b07cb`. The Linux run verified each source tree against its Git tree ID before starting. Both packages ran the same benchmark script from `3ff846c83cdf2400fb000a5fd6c48519e5c2b499`, with Bun 1.4.4, the same dependencies and `--smol`.

The generator prepared the two curated indexes before timing. One home held 879,000 synthetic captures across 242 databases, 18 measured writer roots and 14,280 distinct journal records. Five pairs ran with the records live. The generator then froze the same records in checkpoint 11, verified the replay and ran ten more pairs. The frozen tree held 2,130 files totaling 90,688,747 bytes.

Every sample started a fresh shared backend child and issued a single query with no matches. The table gives the process peak at `construct` completion, before the search. Each child reported exactly one unshared construct rise. The starting version alternated continuously across the checkpoint. Pair numbers restart within each stage. The medians use all unrounded readings per version and stage, averaging the two middle values for ten samples. Differences use those medians before rounding to two decimals.

| Journal | Pair | First | Main MiB | Head MiB |
| --- | ---: | --- | ---: | ---: |
| live | 1 | main | 193.73 | 152.13 |
| live | 2 | head | 188.26 | 151.86 |
| live | 3 | main | 193.39 | 167.82 |
| live | 4 | head | 189.39 | 152.12 |
| live | 5 | main | 185.18 | 155.33 |
| frozen | 1 | head | 199.35 | 254.61 |
| frozen | 2 | main | 279.23 | 255.66 |
| frozen | 3 | head | 280.05 | 165.40 |
| frozen | 4 | main | 205.30 | 223.64 |
| frozen | 5 | head | 250.21 | 225.97 |
| frozen | 6 | main | 203.38 | 176.00 |
| frozen | 7 | head | 278.41 | 153.37 |
| frozen | 8 | main | 199.46 | 164.84 |
| frozen | 9 | head | 199.86 | 172.71 |
| frozen | 10 | main | 199.63 | 176.14 |

## Earlier measurements

The earlier runs below locate the pressure and show its variability. The first two full matrices used one child per case. The writer append follow-up compared two compact implementations. The paired construction comparison above tested compact anchors against the previous main on one home.

In the initial comparison on a Linux host, the highest observed shared MCP construction peak fell **from 249.27 to 173.01 MiB** after compacting writer anchors. With 14,280 synthetic journal records frozen in checkpoint 11, the three fresh children went from 202.56-249.27 to 157.01-173.01 MiB. The two live-journal children went from 185.87-193.90 to 150.86-169.89 MiB. Each case is one observation. The real journal's composition and index freshness are unknown. No real home or macOS run was used.

A [follow-up after the writer append change](#writer-append-regression-and-cold-construction-recheck) measured a frozen construction peak of **256.16 MiB**. Paired runs crossed 200 MiB on both versions, even though every fresh MCP child used the compact path. The initial 173.01 MiB result is specific to that run.

**Five of 27 first calls in the initial compact run still exceeded 200 MiB** at completion. The project and user catch-ups crossed the threshold during construction (236.55 and 315.81 MiB). With indexes current, user-indexed curated search (209.94 MiB), live-journal broad search (221.67 MiB) and frozen-journal curated search (207.69 MiB) crossed it after construction. The separate frozen placement probe also reached **226.90 MiB**. R3 remains open.

The capture-size fixture alone did not reproduce the overage. Its scope excludes long placement history. The history fixture below uses a synthetic mix of records and cannot identify the cause of any single macOS sample. Broad-query latency remains a separate finding.

## Before compact anchors

On a Linux host, **construction crossed 200 MiB before a search ran** in two synthetic cases. With current indexes and 14,280 distinct journal records frozen in checkpoint 11, shared MCP construction reached 202.56-249.27 MiB. With newly added curated rows, initial indexing reached 245.48 MiB for the project and 311.28 MiB for the user shard. Reopening the unchanged shards for the same empty query brought construction down to 108.22 and 101.80 MiB respectively.

**The first search also matters.** With both indexes current and the earlier ten checkpoints, a curated hit query reached 297.86 MiB after construction at 108.46 MiB. The corresponding empty query reached 106.03 MiB. With the dense journal frozen, the curated call finished at 392.98 MiB. These completion readings include previous process peaks and carry a shared-window flag. The largest readings alone do not establish how many bytes search allocated.

## What the shared backend reads

The paths below refer to the 0.62.0 production source at `3b25179`.

- **Construction.** `construct` in `src/mcp-session.ts` calls `createMemoryMcp` in `src/mcp-memory.ts`. It fixes the project, resolves aliases, loads policy, registers the reader lease, reads selectors, resolves a user profile and opens the existing project and user stores. Capture opens lazily on a search.
- **Placement admission.** `assertCuratedShardPaths` and the profile resolvers in `src/memory/shard.ts` verify active epoch, activation and fence metadata. In `sync-placement-realm-effective.ts`, `validatedInventory` returns the activation inventory immediately when there are no realm extensions. With an extension it verifies journal and writer anchors, including past revisions. The strict and profile readers differ in their treatment of pending writer evidence. Neither measures installed package trees. Fresh writer pins are checked during activation, renewal and admission setup, outside the timed children.
- **Archive proof and replay.** `resolvePlacementWindow` reads the checkpoint commits, manifests, catalogs, projection and writer seals. `verifyArchive` enumerates and stats every archived member and hashes its bytes on a cold proof. Even a proof hit rebuilds the stamp key. `readPlacementWriterJournalAnchors` takes a journal snapshot. `replayArchive` decodes frozen records into a `PlacementProjection` and checks its digest. The snapshot also applies live records. Publication chunks contribute to the file proof without creating projection rows. Journal and writer reads can each resolve the same window during one admission.
- **Curated stores.** `openExistingShardStore` and the `MemoryStore` constructor in `src/memory/store.ts` open the selected shard indexes, mutation handles and shard-local FTS databases. `GenerationIndex.refresh` compares persisted segment checkpoints. `SegmentReader.read` in `bridge.ts` can skip unchanged bodies on a matching stamp. New or changed segments require source reads, prefix verification and indexing of complete new rows. A legacy home-level `search-*.db` is outside the sharded lookup.
- **First search.** The wrapper in `src/mcp-memory.ts` checks the lease, policy, project and selector. `beginRecallRead({ fenced: false })` probes the import fence under the transport root, fingerprints selected sources, refreshes the generation and checks consistency again. It does not walk the Git object cache. With stable bindings the open stores are reused. The bound capture DB supplies MCP FTS candidates. `MemoryStore.readPage` can resync a stale curated FTS copy and calls `viewRows` for nonempty candidate pages, folding lifecycle metadata from the open stores. The read screens candidates in pages of 256 before `ScreenedSearchIndex` in `search-fts.ts` appends to a per-query SQLite TEMP corpus, ranks, groups and bounds results. The index closes in `finally`.

## Baseline placement history and first-call measurements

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

### Baseline first-call peaks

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

### Baseline placement proof probe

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

### Baseline curated probe without long placement history

At `c3bf385453919076e64f66bed9aa728ca68f45e0`, a second diagnostic used the full 72 additional log segments, one writer, no extension, no checkpoints and a small capture fixture. Each disposable child sampled process peaks before and after synchronous methods, preserving inputs and return values. This changes timing. Nested measurements overlap.

- **Catch-up.** On first project open, the largest single rise in `GenerationIndex.capture` was 52.42 MiB. The single `GenerationIndex.index` call read 105.45 MiB on entry and 222.41 MiB on return. For the user shard the corresponding capture rise was 79.07 MiB and indexing went from 130.93 to 303.17 MiB. `SegmentReader.read` reads and compares the complete bytes and retains prefix and suffix copies. Indexing splits a segment into lines, validates and applies rows, and updates derived tables and FTS. These measurements isolate the enclosing methods, not individual allocations inside them.
- **Current indexes.** Empty and curated calls with both shards indexed completed at 63.93 and 199.46 MiB. The curated call entered `viewRows` 19 times, with a largest single observed rise of 29.53 MiB. Across 19 `ScreenedSearchIndex.append` calls the largest individual rise was 2.44 MiB. Final `best` showed no rise. This points to repeated metadata folding during paging as a target for a controlled comparison.
- **Measurement limit.** Some method-boundary readings exceeded the later telemetry peak, including 222.41 MiB at index return versus 203.61 MiB at project construction completion. As in the capture-only run, the apparent decreases in Linux `VmHWM` remain unexplained. Preserve both sets of readings and avoid adding their differences together.

## Compact writer anchors

The six writer and realm admission callers need the verified frontier and the seal at each referenced sequence. They now use the ordered seals from `readPlacementWriterJournalAnchors`. A cold read uses the same decoder and verifier as a full snapshot. It applies the archived and live chunks to one projection without cloning it or filling the archive, prefix, tail or full snapshot caches. It checks the sealed archive digest before the live tail and rechecks the inventory before caching the result. Pending append and checkpoint rules still apply.

An exact snapshot-token match lets the reader reuse one compact result or derive seals from a full snapshot already held by sync. On a changed token, a warm writer now reuses verified journal portions as described below. A failed read or explicit cache release discards the compact result. The returned seals are frozen and the activation and epoch are detached. Full transport and recovery keep their records and request receipts.

### First pass with full request receipts

At `996535b0fd23ae13e55fd83522b2b000784b5f53`, the compact result still left one full record per request alive during verification. Construction with live records fell to 159.23 and 159.30 MiB. Frozen construction fell from 249.06, 202.56 and 249.27 MiB to **232.77**, 181.94 and 165.79 MiB in empty, broad and curated order. The median fell 67.12 MiB, but the empty case still crossed 200 MiB. The standalone frozen journal step reached 170.07 MiB versus 168.50 MiB before.

The first pass also exceeded 200 MiB at project and user catch-up (construct/search 262.70/263.45 and 314.62/319.00 MiB), user-indexed curated search (308.60 MiB) and all three frozen searches (234.68, 213.07 and 228.11 MiB). The second pass keeps only the request ID and seal in the anchor projection. Each ID still participates in duplicate detection and each sorted ID/seal pair still participates in the checkpoint digest.

### Second pass with request seals

The production code and benchmark at `1b6c3d0ac06a5182f90202f35c7a1b28c15ac5d2` ran the same 27-child matrix in 6m32s. The capture sizes, hit counts, added log sizes, record counts and file counts matched the baseline. The regenerated epoch tree measured 11,588,439 bytes and the final checkpoint tree 90,688,736 bytes. The resulting project and user indexes measured 65,425,408 and 89,616,384 bytes. The first table uses the same timing, peak and flag conventions as the baseline. A dash indicates that the phase emitted no separate rise. The second table gives the separate cold probe in ms / peak MiB.

| Stage | First query | Construct ms | Construct MiB | Prepare MiB | Search ms | Search MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| base | empty | 43.91 | 55.92 | 59.06 | 20.97 | 61.71 S |
| base | broad | 48.61 | 51.49 | 55.08 | 16045.73 | 96.61 S |
| writers | empty | 45.82 | 50.83 | 53.93 | 21.42 | 57.22 S |
| writers | broad | 45.94 | 50.84 | 53.93 | 17436.47 | 92.86 S |
| transport | empty | 44.00 | 50.84 | 54.33 | 21.00 | 57.17 S |
| transport | broad | 47.68 | 51.43 | 54.43 | 16129.00 | 93.48 S |
| legacy | empty | 43.64 | 50.97 | 54.76 | 21.12 | 57.69 S |
| legacy | broad | 44.69 | 51.29 | 53.99 | 16169.62 | 95.00 S |
| epoch | empty | 42.39 | 52.28 | 55.77 | 21.02 | 58.63 S |
| epoch | broad | 45.45 | 50.99 | 54.15 | 16141.40 | 95.71 S |
| archive | empty | 46.45 | 50.54 | 54.14 | 20.92 | 56.95 S |
| archive | broad | 43.16 | 51.25 | 54.22 | 16379.09 | 94.07 S |
| extension | empty | 1247.76 | 105.05 | 105.50 | 19.77 | 107.47 S |
| extension | broad | 1240.25 | 115.57 | 116.21 | 16553.20 | 147.36 S |
| project-catch-up | empty | 14545.27 | 236.55 | - | 23.78 | 238.64 R |
| project-indexed | empty | 1232.51 | 106.23 | 106.86 | 21.86 | 109.13 S |
| project-indexed | broad | 1232.00 | 108.87 | 109.60 | 16467.34 | 136.27 S |
| project-indexed | curated | 1221.84 | 105.89 | 106.63 | 459.23 | 139.18 S |
| user-catch-up | empty | 18852.51 | 315.81 | 317.04 | 24.03 | 320.20 S |
| user-indexed | empty | 1232.14 | 101.27 | 102.12 | 25.54 | 105.38 S |
| user-indexed | broad | 1220.07 | 106.76 | 107.52 | 16061.29 | 140.80 S |
| user-indexed | curated | 1220.51 | 109.88 | 110.79 | 2151.34 | 209.94 S |
| live-journal | empty | 2271.07 | 150.86 | 151.52 | 24.04 | 154.63 S |
| live-journal | broad | 2320.17 | 169.89 | 170.77 | 16040.30 | 221.67 S |
| frozen-journal | empty | 2409.90 | 157.01 | - | 25.26 | 157.01 |
| frozen-journal | broad | 2472.99 | 173.01 | - | 16190.73 | 189.59 R |
| frozen-journal | curated | 2518.24 | 161.11 | - | 2292.66 | 207.69 R |

| Step | Extension | Live journal | Frozen journal |
| --- | ---: | ---: | ---: |
| readActivePlacementBinding | 4 / 47.35 | 5 / 41.31 | 6 / 42.09 |
| resolvePlacementWindow | 171 / 73.23 | 164 / 71.20 | 179 / 73.23 |
| readPlacementWriterJournalAnchors | 44 / 77.40 | 1052 / 99.61 | 1165 / 155.59 |
| resolveShardProfile (user) | 223 / 86.01 | 235 / 123.35 | 256 / 204.71 |
| openExistingShardStore (project and user) | 868 / 121.33 | 907 / 150.54 | 948 / 225.90 |
| beginRecallRead and consistency check | 8 / 120.34 | 11 / 150.97 | 12 / 226.90 |

The frozen-journal step in the separate probe fell from 168.50 to 155.59 MiB. Its later user profile, store open and recall preparation readings were **204.71, 225.90 and 226.90 MiB**. That sequence calls the diagnostic steps explicitly in a different order from MCP construction. These measurements show that a fresh process can still exceed 200 MiB during admission. The user-indexed curated case changed substantially before the dense journal was added. The measurements cannot attribute that entire difference to compact anchors.

The live broad call read 221.68 MiB after the response. The other four over-budget calls had the same over-budget reading at search completion and response. Frozen curated raised the process peak without a shared flag. Project catch-up also raised it, after an already high construct. User catch-up, user-indexed curated and live broad were shared windows.

### Writer append regression and cold construction recheck

At `46943c646e03a6e387ca5675525b4aa031c8a018`, changing the inventory token inside a single append made the writer re-run cold verification at each change. With one existing record and a full read before append, the regression tests counted four cold proofs in window 0 and five after checkpointing that record. The latter case creates a new live chunk.

At `aa56360184dbf04d43e0f13f2e56d5aae9fd064b`, both tests counted **zero cold proofs**. After a token change, an existing tail, prefix or archive projection for the same epoch selects the incremental snapshot path. Each cache still has to satisfy its own validation checks. The reader derives seals from the newly verified snapshot. A full read of a different epoch leaves cold admission compact.

On a Linux host with Bun 1.4.4, `--history --journal-only` rebuilt the same synthetic history and primed each curated index with an untimed store open and empty page read. Only the five live and frozen children ran. The 14,280 journal records and 90,688,736-byte final checkpoint tree matched the earlier sizes. The following are individual process peaks in MiB. Each child ran its first query after construction.

| Stage | First query | Earlier construct at `1b6c3d0` | Construct at `aa56360` | Search at `aa56360` |
| --- | --- | ---: | ---: | ---: |
| Live | empty | 150.86 | 169.75 | 173.47 S |
| Live | broad | 169.89 | 120.88 | 165.67 S |
| Frozen | empty | 157.01 | 165.30 | 165.30 |
| Frozen | broad | 173.01 | 256.16 | 389.02 S |
| Frozen | curated | 161.11 | 226.20 | 345.74 S |

The live maximum was similar. **Frozen construction exceeded 200 MiB twice**, with both calls above the threshold in recall preparation (257.59 and 227.38 MiB) and at completion. The earlier frozen maximum of 173.01 MiB did not hold on this run.

A separate paired diagnostic used the same five cases on one regenerated fixture. The runner used two private copies of the `aa56360` package. In one it restored `src/memory/sync-placement-journal-storage.ts` from `46943c6`, the only difference under `src/`. For each case it started a fresh child per version, in reviewed/updated, updated/reviewed, then reviewed/updated order. A temporary runner read `placementAnchorDecodes.cold` and `placementStorageDecodes.snapshot` after each response. All 30 children recorded one cold anchor proof and zero full snapshot decodes. Each cell shows construct / search completion MiB.

| Journal | Query | Version | Pair 1 | Pair 2 | Pair 3 |
| --- | --- | --- | ---: | ---: | ---: |
| live | empty | `46943c6` | 154.80 / 158.73 S | 153.18 / 156.83 S | 154.43 / 158.40 S |
| live | empty | `aa56360` | 155.63 / 159.33 S | 169.93 / 175.06 S | 163.57 / 167.15 S |
| live | broad | `46943c6` | 169.38 / 205.89 S | 165.39 / 205.33 S | 152.22 / 192.46 S |
| live | broad | `aa56360` | 168.07 / 205.75 S | 154.18 / 191.31 S | 151.61 / 191.01 S |
| frozen | empty | `46943c6` | 254.96 / 257.32 S | 175.44 / 176.31 R | 255.68 / 257.95 S |
| frozen | empty | `aa56360` | 166.58 / 166.58 | 176.41 / 176.41 | 253.98 / 256.59 S |
| frozen | broad | `46943c6` | 254.94 / 388.09 S | 172.64 / 206.25 S | 150.47 / 177.00 R |
| frozen | broad | `aa56360` | 225.29 / 335.36 S | 252.88 / 390.09 S | 173.63 / 200.03 S |
| frozen | curated | `46943c6` | 254.41 / 403.02 R | 153.49 / 200.52 R | 170.99 / 302.36 R |
| frozen | curated | `aa56360` | 252.61 / 405.88 S | 225.74 / 336.75 S | 159.98 / 244.77 R |

Live construction stayed below 200 MiB in all pairs. Frozen construction exceeded it in **4 of 9** reviewed children and **5 of 9** updated children. The respective frozen medians were 175.44 and 225.29 MiB, with maxima of 255.68 and 253.98 MiB. Both versions showed substantial variation on the same inputs. The counters confirm that the warm writer path stayed out of cold MCP construction. These samples do not establish equal memory use or explain the variability.

### Small increments and curated page allocations

The extended `--curated-probe` at `1b6c3d0ac06a5182f90202f35c7a1b28c15ac5d2` used the same small capture, one writer and no long placement history. Each empty-query child opened the store with the indicated change. The suffix column sums complete bytes returned by `SegmentReader.read` for indexing. Construct and completion peaks are in MiB.

| Change | Suffix bytes | Construct | Search |
| --- | ---: | ---: | ---: |
| 36 new project segments | 19,035,370 | 205.97 | 210.46 |
| Project unchanged | 0 | 54.33 | 58.81 |
| 36 new user segments | 26,083,645 | 251.65 | 254.84 |
| Both unchanged | 0 | 54.40 | 64.43 |
| One row appended to 1,500,755 project bytes | 2,416 | 58.95 | 66.77 |
| One row appended to 8,302,070 user bytes | 2,415 | 76.86 | 84.80 |

The 19 and 26 MB steps index the entire new source in one open. A normal incremental refresh skips unchanged stamps and indexes only newly completed lines. Even the one-row case reads and verifies the entire changed prefix. It models the indexing work of a small sync increment, with no transport, and cannot establish a typical sync size. Large catch-up remains a separate gap.

With both indexes current, the first curated call finished at **209.82 MiB** versus 64.43 MiB for empty. The 19 pages ran the global lifecycle fold 19 times. The entry and generation metadata queries each returned 18,647 rows per page. The largest measured increase among the SQL reads occurred while `MemoryStore.readRows` materialized, deduplicated and sorted entry metadata.

| Measured operation | Rows returned across pages | First call heap change MiB | Largest single peak rise MiB |
| --- | ---: | ---: | ---: |
| Entry metadata | 354,293 | 7.86 | 12.63 |
| Generation membership | 354,293 | 2.29 | 6.56 |
| Selected candidate bodies | 4,688 | 0.00 | 1.03 |
| Enclosing `viewRows` | - | 10.16 | 28.81 |

The probe also observed method-boundary peaks of 211.88 MiB for project catch-up and 262.06 MiB for user catch-up. The largest single peak rises in screened append and final selection were 2.71 and 0.00 MiB. The heap column samples `process.memoryUsage().heapUsed` around the first synchronous call. It includes garbage collection and allocator effects. A zero reading cannot rule out an allocation. The enclosing operation includes the SQL reads, map construction and global relation fold. Its method-boundary peak reached 224.91 MiB. These probes cannot partition the remaining peak among those operations. Cross-project and promoted-copy relations require the global fold. Neither indexing nor lifecycle code changed in this comparison.

## Opening a large unindexed suffix (#923)

**The candidate was withdrawn.** All 20 large refreshes exceeded 200 MiB at both construction and first search. The 36-file project regressed from a first-search median of 197.47 MiB to 213.02 MiB. Decoding the 26 MB user suffix across 36 files reached 214.75 MiB even without SQLite. The production reader and index remain unchanged. The regression tests and [measurements](search-923.json) remain available, and #923 stays open.

The original v0.62.1 `--curated-probe` reproduced the user overage. With 36 segments, the project open and first empty search reached 189.91 and 193.13 MiB. The corresponding user peaks were 295.35 and 299.58 MiB. The largest one-row completion was 87.93 MiB. This probe instruments synchronous methods. The paired runs below use separate children for attribution.

### Tagged measurements

Both packages used v0.62.1 (`11789deba6cd40f50d052946e134b3abfd88a821`, source tree `5d63a3cb0ae70877e8012873cb97dd9bde14d619`) on one Linux x86_64 host with 224 CPUs and Bun 1.4.4. [All samples](search-923.json) include process peaks, elapsed times, load, fixture counts and driver revisions. The load arrays give one-, five- and fifteen-minute averages at the command boundaries. Each paired sample records the one-minute average before launch. Across the 120 paired children it ranged from 1.32 to 2.42.

- The driver at `c4b544e` used the small #870 capture (12,800 rows in eight shards), one writer, no long placement history and initially current project and user indexes. All homes were disposable. The first FTS5 query matched no rows.
- The project suffix contained 7,865 notes in 19,035,370 bytes. The user suffix contained 10,780 notes in 26,083,645 bytes. The single-segment fixture kept the original text, row order and lengths, using one fixed-width writer ID per scope and recomputing entry IDs. The unchanged open followed each large refresh. With both indexes current the driver appended one project row (2,416 bytes), then one user row (2,415 bytes) to the first file in each scope.
- Before every child the parent restored the closed curated and search databases for the affected shard. Source bytes and stamps stayed in place. The driver checked the empty response and the counts in `entries` and FTS `refs` after every child. The two arms alternated first position across five pairs per case. Only the second arm (`head`) traced large refreshes. The table uses `main` throughout, with no phase probes.
- Peak cells give median / maximum / count at or above 200 MiB, from the construct and completed search telemetry respectively. Each reading covers the whole process to that point. Times are median milliseconds. Caller time includes construction. The JSON also retains the tool duration and response-time peak.

| Scope / files | Change | Construct MiB | First search MiB | Construct ms | Caller ms |
| --- | --- | ---: | ---: | ---: | ---: |
| project / 36 | catch-up | 194.51 / 198.27 / 0 | 195.46 / 202.11 / 1 | 12674.30 | 12698.17 |
| project / 36 | indexed | 52.51 / 52.83 / 0 | 57.64 / 58.29 / 0 | 45.54 | 69.45 |
| user / 36 | catch-up | 293.03 / 295.69 / 5 | 297.03 / 299.57 / 5 | 17998.29 | 18025.15 |
| user / 36 | indexed | 53.33 / 54.14 / 0 | 61.89 / 62.74 / 0 | 44.90 | 70.62 |
| project / 36 | increment | 57.64 / 58.27 / 0 | 67.11 / 68.21 / 0 | 56.31 | 82.69 |
| user / 36 | increment | 76.29 / 76.90 / 0 | 83.56 / 87.85 / 0 | 71.48 | 94.75 |
| project / 1 | catch-up | 252.97 / 255.17 / 5 | 255.39 / 257.94 / 5 | 13127.93 | 13150.19 |
| project / 1 | indexed | 52.04 / 52.64 / 0 | 57.44 / 58.14 / 0 | 45.57 | 67.98 |
| user / 1 | catch-up | 316.24 / 341.55 / 5 | 319.27 / 344.31 / 5 | 17968.97 | 17990.57 |
| user / 1 | indexed | 52.41 / 53.45 / 0 | 58.76 / 59.73 / 0 | 44.69 | 67.85 |
| project / 1 | increment | 106.66 / 108.03 / 0 | 110.37 / 111.93 / 0 | 91.03 | 111.50 |
| user / 1 | increment | 126.56 / 126.77 / 0 | 131.61 / 131.91 / 0 | 106.41 | 126.65 |

**The 200 MiB target failed on both layouts.** At the same byte and row counts, the single file raised median construction by 58.46 MiB for the project and 23.21 MiB for the user. Both unchanged and one-row controls stayed below 132 MiB. The single-file one-row case still verifies a much larger committed prefix. These fixtures do not estimate normal sync sizes or establish a release regression.

### What drives the peak

The second arm records timings inside the tagged source. The first five numeric columns are median Linux VmHWM readings in MiB before and after input capture, at the highest RSS observed after a block of 512 rows, at the end of `GenerationIndex.index` and after its transaction. The kernel readings at successive boundaries sometimes fell, so the data retains each one. The last six columns are median milliseconds. The apply interval starts after canonicalization and includes `MemoryStore.apply`, FTS writes and generation row bookkeeping. The FTS interval is nested within apply. Commit measures the return from the transaction callback through completion of `.immediate()`.

| Scope / files | Start | Read | Applying | Indexed | Committed | Read ms | Split ms | Decode ms | Apply ms | FTS ms | Commit ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| project / 36 | 49.69 | 101.16 | 177.58 | 212.14 | 205.12 | 46.02 | 15.82 | 527.90 | 12677.63 | 12078.40 | 209.76 |
| user / 36 | 48.38 | 136.42 | 239.71 | 272.60 | 265.38 | 68.93 | 19.04 | 720.49 | 17313.43 | 16522.56 | 282.25 |
| project / 1 | 49.81 | 105.30 | 225.64 | 252.51 | 251.76 | 43.13 | 12.07 | 527.96 | 11365.43 | 10774.40 | 206.03 |
| user / 1 | 48.40 | 124.27 | 285.10 | 315.63 | 314.43 | 62.32 | 17.09 | 738.72 | 16491.48 | 15658.76 | 276.35 |

The largest increase came during the interleaved decode and application loop. Median RSS growth from capture to the highest sampled post-apply boundary was 76.28 and 103.30 MiB for 36 project and user files, and 120.41 and 160.84 MiB for single files. FTS writes took 87.79% to 88.80% of construction time by median per-child share. Timing alone cannot identify which allocations remained resident.

### Decoding and validation controls

The follow-up at `78b9bca` ran two more fresh processes per case. The first opened no SQLite database. It read the new segments through `SegmentReader`, kept the captured buffers, split lines and exercised the tagged note parser, ID checks and canonicalization. The second ran a full instrumented open with additional readings around `snapshot(false)` and `reducePruneRows`. The first two columns of figures are from the independent decoder. The remaining columns are from the full open. Peaks are MiB, with one observation per boundary.

| Scope / files | Read only | After decoding | After applying | Snapshot | Reduction | Snapshot ms | Reduction ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| project / 36 | 97.20 | 171.51 | 169.69 | 197.55 | 221.13 | 40.39 | 65.56 |
| user / 36 | 112.97 | 249.86 | 264.19 | 289.26 | 293.95 | 50.21 | 80.76 |
| project / 1 | 101.68 | 214.65 | 252.88 | 272.43 | 273.94 | 34.40 | 60.24 |
| user / 1 | 136.29 | 303.73 | 318.69 | 347.94 | 349.63 | 53.45 | 89.21 |

**Reading and decoding alone crossed 200 MiB in three of four cases.** The tagged reader reads the whole file, compares a second read of its complete prefix, caches a copy and returns a separate suffix copy. The index then splits a whole decoded segment and, for each ordinary note, re-encodes the line and validates it through a one-row legacy segment. In the full trace the single-file split alone raised current RSS by about 19 MiB for the project and 25 MiB for the user. These observations point to input copies and temporary decoding allocations. They do not identify an exact live heap size or a separate SQLite share.

After application the large batch also triggered a snapshot of all 7,866 project or 10,781 user rows. Even with zero prune rows, the reducer validated source identities. This raised peaks further before commit.

### Release and candidate comparison

**The candidate missed the 200 MiB target in all 20 large refreshes, at both construction and first search.** The largest candidate peaks were 274.96 MiB at construction and 278.72 MiB at search completion. Project catch-up across 36 files regressed from 197.47 to 213.02 MiB at first search by median. Median completion peaks fell for the other three large cases. All 40 candidate controls stayed below 84 MiB.

The withdrawn candidate read one physical line at a time from the captured suffix. Ordinary generation rows reused the parsed value for `checkedEntry`. The reader compared every complete byte again with a 64 KiB buffer and kept the first allocation in its private prefix cache only for a complete, mutable file. The returned suffix remained a separate copy. The cache and the captured suffix still scaled with input size. The index format and atomic transaction stayed unchanged.

The driver at `894ff918dd3a8b12e9eab280a19c1744d32daf50` used v0.62.1 as `main` and the candidate (source tree `c8783db34943a25d91f8a636db64d509f7f9e9ac`) as `head`. Both source trees were checked against Git. This compares the release and the branch, including intervening changes on main. Both arms ran without tracing. Each case used five alternating pairs on the same host with the same fixture and restoration procedure as above. One-minute load ranged from 3.07 to 4.19. Every peak and elapsed time is in [the raw records](search-923.json) under `candidate.paired`.

Peak cells again show median / maximum / count at or above 200 MiB. Caller times are release / candidate medians. The largest increase in control time was 2.49 ms for the unchanged 36-file project. The single-file user catch-up took 5.89% longer by median. These are observations from five pairs.

| Scope / files | Change | Release open MiB | Candidate open MiB | Release search MiB | Candidate search MiB | Caller ms | Change in time |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| project / 36 | catch-up | 194.10 / 204.80 / 1 | 209.32 / 210.00 / 5 | 197.47 / 204.80 / 1 | 213.02 / 213.55 / 5 | 13740.97 / 13466.98 | -1.99% |
| project / 36 | indexed | 53.16 / 53.29 / 0 | 52.81 / 53.61 / 0 | 57.90 / 58.73 / 0 | 57.91 / 58.70 / 0 | 69.42 / 71.91 | +3.59% |
| user / 36 | catch-up | 293.87 / 294.73 / 5 | 271.06 / 274.96 / 5 | 297.62 / 298.36 / 5 | 275.07 / 278.72 / 5 | 17902.03 / 17735.28 | -0.93% |
| user / 36 | indexed | 53.48 / 54.35 / 0 | 53.30 / 53.84 / 0 | 62.27 / 63.25 / 0 | 62.09 / 62.23 / 0 | 74.93 / 72.72 | -2.95% |
| project / 36 | increment | 57.93 / 58.60 / 0 | 54.80 / 55.28 / 0 | 66.13 / 67.28 / 0 | 65.50 / 65.77 / 0 | 87.02 / 84.39 | -3.02% |
| user / 36 | increment | 76.25 / 76.50 / 0 | 60.65 / 60.95 / 0 | 83.25 / 88.63 / 0 | 71.17 / 71.69 / 0 | 99.45 / 94.93 | -4.54% |
| project / 1 | catch-up | 252.51 / 255.49 / 5 | 217.22 / 219.80 / 5 | 255.11 / 257.92 / 5 | 219.92 / 222.34 / 5 | 13806.76 / 13384.64 | -3.06% |
| project / 1 | indexed | 52.36 / 52.42 / 0 | 52.50 / 52.98 / 0 | 57.72 / 58.14 / 0 | 57.65 / 57.86 / 0 | 66.01 / 65.93 | -0.12% |
| user / 1 | catch-up | 315.46 / 315.79 / 5 | 273.09 / 274.68 / 5 | 318.59 / 318.83 / 5 | 276.04 / 277.70 / 5 | 17567.21 / 18601.15 | +5.89% |
| user / 1 | indexed | 51.93 / 52.15 / 0 | 52.40 / 52.67 / 0 | 58.07 / 58.34 / 0 | 58.63 / 59.21 / 0 | 69.39 / 69.55 | +0.23% |
| project / 1 | increment | 107.34 / 108.43 / 0 | 70.90 / 71.49 / 0 | 111.64 / 111.86 / 0 | 75.86 / 76.30 / 0 | 119.98 / 105.04 | -12.45% |
| user / 1 | increment | 125.73 / 126.35 / 0 | 76.81 / 77.31 / 0 | 131.19 / 131.64 / 0 | 82.86 / 83.52 / 0 | 135.16 / 111.00 | -17.88% |

### Remaining memory use

A separate `--catch-up-detail` run used the candidate's line decoder and sampled the peak before and after one FTS call every 512 rows, starting at the first. The decode-only process opened no database. The full process measured the end of capture, the end of row application just before `snapshot(false)`, the snapshot, `reducePruneRows` and the return from the transaction. The FTS rise column is the largest observed increase across a single sampled call. FTS time includes every call. All memory readings are in MiB. These four diagnostic opens are separate from the paired results.

| Scope / files | Decode only | Capture | Applied | Snapshot | Reduced | Committed | FTS rise | FTS ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| project / 36 | 179.75 | 90.21 | 193.60 | 219.45 | 220.10 | 211.50 | 0.04 | 11316.54 |
| user / 36 | 214.75 | 99.91 | 236.28 | 269.26 | 271.30 | 270.41 | 0.16 | 15707.44 |
| project / 1 | 182.51 | 89.50 | 191.57 | 219.83 | 220.54 | 218.40 | 0.05 | 12293.21 |
| user / 1 | 160.50 | 99.31 | 234.92 | 275.39 | 300.70 | 299.86 | 0.02 | 17041.88 |

- In both project traces the snapshot crossed 200 MiB. It materialized 7,866 rows and added 25.85 MiB across 36 files or 28.27 MiB for one file. Reduction added less than 1 MiB in each case.
- Both user traces already exceeded 200 MiB during row processing. The 10,781-row snapshot added another 32.98 or 40.46 MiB. Reduction then added 2.04 or 25.31 MiB, respectively. There were no prune rows. Source identity checks still ran.
- The 36-file user decoder alone reached 214.75 MiB. The sample across individual FTS calls cannot rule out cumulative FTS or allocator effects. The full traces cannot partition the row-processing peak between decoding and application.

Both project traces crossed the limit during the snapshot. Both user traces were already above it during application, so removing the snapshot increase alone would leave the user overage. The experiment stopped here. The production changes in `e19b241` and `19cb9d2` were reverted. The benchmark's decoder and timing hooks again follow the original reader.

### What survives a large refresh (#923)

**The reader holds two copies of the new bytes. The snapshot briefly adds two more representations.** After application, none of the decoded note objects survived collection. The largest RSS increase happened even in a decoder without SQLite. In the parked 36-file user case, RSS reached 221.20 MiB after collection and fell to 99.40 MiB after a 200 ms wait and another collection, while both input buffers were still live. The 200 MiB goal remains open.

On 2026-12-15 the [retention runs](search-923.json) used the same synthetic project and user suffixes on one Linux x86_64 host with Bun 1.4.4 and `--smol`. Main was the 0.62.2 source at `ee056d0`. Parked was the withdrawn candidate at `894ff91`. Each layout used a fresh fixture and one child per control per scope. The one-minute load ranged from 1.53 to 1.92. The data includes a separate exploratory 36-file run before adding the isolation controls, excluded from these tables.

These are diagnostic samples. The preload counts allocations and checks references during the ordinary refresh. It leaves the transaction, validation, FTS writes and reduction in place. Each boundary releases the synchronous job's weak-reference protections and calls JavaScriptCore's `gcAndSweep()`. The tables report post-collection live heap (`heapStats().heapSize`, including external string and buffer storage) and current Linux `VmRSS` in MiB. Forced collections, probes and waiting change the timing and reuse of memory. Use the earlier uninstrumented pairs for the budget decision.

#### Decoding without SQLite

To measure a decoded row, the decoder child first finishes its normal scan. It then parses all the same lines again, keeps one array of rows, collects, drops the array elements and collects again. The difference includes the row objects, arrays and their strings. Across both layouts and runtimes the project set occupied 18.07 MiB for 7,865 rows (2,409 bytes per row vs 2,420 raw including newline). The user set occupied 24.74 MiB for 10,780 rows (2,406 vs 2,420 bytes). The note text alone accounted for 16.06 and 22.02 MiB of UTF-8 payload. These synthetic notes contain long ASCII text.

The first six columns give independent RSS changes from capture to the end of each scan. Text decodes individual lines. Parse adds `JSON.parse`. Hash computes SHA-256 on the decoded line without parsing it. Serialize and ID each start from Parse and call `generation.ts:canonicalJSON` on the row or `store.ts:entryId` on its body, respectively. Full follows the matching runtime's decode and validation path. The last three columns show the full decoder's heap increase and absolute RSS immediately and after the wait, before calibration.

| Runtime / scope / files | Text | Parse | Hash | Serialize | ID | Full | Heap rise | RSS | RSS after 200 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| main / project / 36 | 21.67 | 46.99 | 48.14 | 99.39 | 96.11 | 99.31 | 0.28 | 189.64 | 94.80 |
| main / user / 36 | 32.68 | 63.19 | 64.57 | 123.10 | 126.21 | 117.36 | 0.28 | 230.53 | 105.96 |
| main / project / 1 | 23.13 | 33.61 | 35.45 | 86.22 | 83.86 | 101.23 | 0.29 | 192.39 | 84.20 |
| main / user / 1 | 12.94 | 44.26 | 44.18 | 113.15 | 109.66 | 133.39 | 0.29 | 243.73 | 102.25 |
| parked / project / 36 | 23.54 | 46.79 | 48.71 | 99.38 | 97.04 | 102.77 | 0.20 | 177.36 | 85.55 |
| parked / user / 36 | 32.81 | 62.95 | 65.05 | 134.38 | 127.54 | 132.55 | 0.20 | 221.20 | 99.40 |
| parked / project / 1 | 24.09 | 47.96 | 49.37 | 102.57 | 98.80 | 101.85 | 0.20 | 174.48 | 82.71 |
| parked / user / 1 | 33.99 | 63.54 | 66.61 | 134.09 | 129.60 | 132.89 | 0.20 | 219.67 | 97.13 |

For the parked 36-file user input, parsing raised RSS by 62.95 MiB. Serializing the parsed rows reproduced 134.38 MiB of growth and recomputing their IDs reproduced 127.54 MiB. Either path alone approached the full decoder's 132.55 MiB increase. They share work and those numbers cannot be added. Only 0.20 MiB of extra live heap remained. The controls locate transient pressure in canonical string construction and ID verification, but do not identify which native allocator or runtime pages stayed resident. The same samples show why collecting garbage synchronously does not guarantee a lower peak.

#### Application, snapshot and reduction

The first table gives absolute live heap by stage. SQL is just after `.all()`. Overlap is the last `.map()` callback with the input array and parsed rows present. Sources is inside the reducer with its map live. Settled is 200 ms after the first empty search, before the shared session closes.

| Runtime / scope / files | Captured | Applied | SQL | Overlap | Snapshot | Sources | Reduced | Settled |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| main / project / 36 | 39.81 | 41.21 | 60.06 | 78.61 | 59.80 | 60.44 | 60.44 | 22.98 |
| main / user / 36 | 53.11 | 54.06 | 79.84 | 105.27 | 79.51 | 80.13 | 79.50 | 29.29 |
| main / project / 1 | 39.69 | 41.10 | 59.95 | 78.48 | 59.67 | 60.31 | 60.31 | 22.82 |
| main / user / 1 | 52.99 | 54.01 | 79.80 | 105.20 | 79.45 | 80.06 | 79.43 | 29.21 |
| parked / project / 36 | 39.88 | 41.20 | 60.05 | 78.60 | 59.79 | 60.43 | 60.44 | 23.00 |
| parked / user / 36 | 53.18 | 54.05 | 79.84 | 105.26 | 79.51 | 80.12 | 79.50 | 29.29 |
| parked / project / 1 | 39.76 | 41.09 | 59.93 | 78.47 | 59.66 | 60.30 | 60.30 | 22.82 |
| parked / user / 1 | 53.06 | 53.93 | 79.71 | 105.11 | 79.36 | 79.97 | 79.35 | 29.17 |

Current RSS at the same boundaries shows where resident memory diverged from live heap.

| Runtime / scope / files | Captured | Applied | Overlap | Snapshot | Sources | Settled |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| main / project / 36 | 105.43 | 196.95 | 197.91 | 197.95 | 239.59 | 125.26 |
| main / user / 36 | 127.28 | 249.13 | 249.64 | 249.71 | 286.06 | 113.04 |
| main / project / 1 | 107.12 | 210.34 | 211.39 | 211.50 | 231.64 | 123.04 |
| main / user / 1 | 124.67 | 261.34 | 261.70 | 261.82 | 290.45 | 112.95 |
| parked / project / 36 | 89.11 | 192.72 | 193.45 | 193.58 | 230.89 | 123.95 |
| parked / user / 36 | 100.04 | 237.34 | 238.91 | 238.96 | 290.85 | 114.04 |
| parked / project / 1 | 88.70 | 191.56 | 192.35 | 192.40 | 230.90 | 122.43 |
| parked / user / 1 | 99.62 | 236.43 | 237.10 | 237.17 | 290.40 | 112.25 |

- **Capture.** `bridge.ts:SegmentReader.read` retains a private prefix cache and returns a separate suffix to `generation-index.ts:GenerationIndex.capture`. The probe counted distinct backing buffers. With all-new files each copy held 18.15 MiB for project or 24.88 MiB for user (36.31 or 49.75 MiB together). After the search the sampled prefix was still live in all eight runs. The sampled suffix was gone.
- **Apply.** The probe watched every row parsed in `generation-index.ts:GenerationIndex.index`, every additional validated object returned by `bridge.ts:legacyEntries` on main, and every row parsed by `store.ts:MemoryStore.apply`. All weak references cleared before the snapshot. The parked decoder validated the original object. After removing the probe's weak references, the heap increase over capture was 0.87 to 1.41 MiB. The `touched` set held 7,865 or 10,780 IDs (0.24 or 0.33 MiB of ID text). The original input buffers dominated. The parent checked both the derived entry count and FTS reference count after close.
- **Snapshot.** `generation-index.ts:GenerationIndex.snapshot(false)` reads every canonical line from SQLite's `generation_rows`, including one seed row. The query copied 18.15 or 24.87 MiB of line text into JS. The SQL result added 18.84 to 18.85 or 25.78 to 25.79 MiB of live heap. Mapping it into fresh parsed entries and placement wrappers brought the increase over applied to 37.38 to 37.40 or 51.19 to 51.21 MiB. After return, the parsed snapshot still held about 18.6 or 25.4 MiB above applied. There were no explicit expiries.
- **Reduction.** More than 64 touched IDs forced a proof check through `GenerationIndex.foreignBatchSatisfied`. Even with zero prune rows, `prune.ts:reducePruneRows` called `sources` to validate every identity. All 7,866 or 10,781 map values were the exact snapshot wrappers. The map stage added only 0.61 to 0.64 MiB of live heap. RSS still rose by 51.88 MiB at this step in the parked 36-file user run. The probe found no second set of copied note objects here. Neither the SQL array nor the snapshot array survived until the settled reading.

#### Bounded designs for review

The estimates below describe live storage that could be avoided on these inputs. A smaller live heap may reuse resident pages without lowering the process peak. In particular, the user decoder already crosses the target on its own.

- **Cap cached prefixes first.** Give each `SegmentReader` a 1 MiB total prefix payload budget. On a miss, verify the entire previous prefix against its checkpoint by hashing again. Keep the independent suffix, second read, stamp and file identity checks, and the existing byte accounting. At the cap this would save about 17.15 MiB for project or 23.88 MiB for user while applying and after the search, at the cost of extra hashing on later appends. Leave the transaction unchanged. Test eviction followed by rewrite, shrink, append, interruption and full rebuild equality.
- **Stream the refresh-only proof.** Within the same transaction, validate every source row in order with a cursor. Use indexed target and basis lookups for each prune instead of building a public snapshot and a second lookup map. Preserve duplicate and public-witness rules, identity checks even with no prunes, pending and invalid results, foreign replay and atomic replacement of targets. Leave public snapshots and full-prefix capture intact. On this fixture the potential saving is about 37 or 51 MiB at overlap and about 19 or 26 MiB during reduction, less cursor and proof scratch space. These are different moments. Compare every derived table with rebuild and interrupt both the scan and target replacement to verify rollback.

### One-time catch-up and apply controls, 2026-12-16

R3 still requires a peak below 200 MiB for search with a current index or a small suffix. Under the revised #923 AC1, a large unindexed suffix has a separate measured ceiling. With 36 new files, the highest first-search completion readings were **219.43 MiB for project** and **306.05 MiB for user**. These are maxima on the fixtures below. A different file layout or suffix can exceed them.

Five serial runs of `bun scripts/measure-search-r3-870.ts --curated-probe` used the main revision at the start of the study, `a4db6ea124502b43dd003aca6792a091a5601739`. The primary driver and runtime came from that commit. Both it and the diagnostic driver `82ec4b967831b7af5bad462247fe4a9d07b44860` used source tree `d326c89b1886e2c4657ffb90997671c357282c87`. Each package's extracted `src`, `bin` and manifest matched Git. All runs used the same Linux x86_64 host (224 logical CPUs), Bun 1.4.4, disposable homes, eight capture shards with 12,800 rows, one writer and no long journal history.

Each suffix opened in a fresh `--smol` shared child. The first query returned zero hits. Project added 7,865 rows (19,035,370 bytes), user 10,780 (26,083,645 bytes). Peaks are process high-water readings in MiB at construction, search completion and caller response. Tool time excludes construction. Caller time includes it. Load is the one-minute average before and after the whole driver run, shared by the two rows. The [samples](search-923.json) under `applyStudy` include all load averages, controls and timings.

| Run | Scope | Open MiB | Search MiB | Response MiB | Open ms | Tool ms | Caller ms | Load before / after |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | project | 216.30 | 219.43 | 219.44 | 6080.35 | 27.51 | 6109.43 | 20.18 / 20.79 |
| 1 | user | 300.08 | 304.51 | 304.52 | 9080.64 | 33.43 | 9115.82 | 20.18 / 20.79 |
| 2 | project | 190.26 | 193.40 | 193.42 | 6230.99 | 30.80 | 6263.41 | 20.79 / 20.50 |
| 2 | user | 299.19 | 303.40 | 303.40 | 9947.67 | 34.83 | 9984.20 | 20.79 / 20.50 |
| 3 | project | 198.67 | 201.75 | 201.78 | 7050.91 | 25.93 | 7078.43 | 20.50 / 20.13 |
| 3 | user | 296.76 | 301.11 | 301.11 | 9484.06 | 29.67 | 9515.25 | 20.50 / 20.13 |
| 4 | project | 187.23 | 190.57 | 190.65 | 7176.92 | 26.85 | 7205.51 | 20.13 / 22.98 |
| 4 | user | 300.98 | 305.33 | 305.34 | 9740.92 | 32.31 | 9774.71 | 20.13 / 22.98 |
| 5 | project | 215.55 | 218.32 | 218.37 | 6809.00 | 27.50 | 6838.12 | 22.98 / 22.27 |
| 5 | user | 301.68 | 306.05 | 306.05 | 10597.66 | 33.51 | 10632.96 | 22.98 / 22.27 |

Median open / search peaks were 198.67 / 201.75 MiB for project and 300.08 / 304.51 MiB for user. Median caller times were 6,838.12 and 9,774.71 ms. Three project and five user completions reached 200 MiB. All indexed searches (including the curated match) and one-row increments stayed below the gate. Their largest completion readings were 146.30 and 91.13 MiB respectively.

#### Apply measurements

Run `bun scripts/measure-search-r3-870.ts --catch-up-detail --apply-probe=decode`, then repeat with `verify`, `insert` and `sweep`. Five rounds rotated the first mode by one each round. Each invocation measured the same two suffixes in separate children. Development smoke runs are excluded. The benchmark preload instruments `GenerationIndex.index` in memory after the full prefix checks. Every child still ran the real refresh, committed, checked the entries and FTS counts, and returned an empty result.

- `decode` splits new generation segments and reproduces the note fixture's three parses, UTF-8 conversion, line hashes and touched-ID set.
- `verify` adds bridge validation, canonical serialization and entry ID checks. Both dry passes run before the real loop and supply no rows to it.
- `insert` measures the real loop through the final row before checkpoint and snapshot work. It includes validation, existing-row checks, SQLite and FTS writes. Differences between these cumulative controls are estimates. They cannot isolate SQLite allocations exactly.
- `sweep` adds a synchronous collection request every 1,024 touched IDs to the same loop (seven times for project and ten for user). Transaction boundaries, prefix reads and verification stay intact.

Memory columns show median MiB across five children. Start RSS follows an initial collection. End RSS precedes the final collection. Peak is the highest process `VmHWM` seen through this stage, sampled every 1,024 rows and at the end. The end RSS read immediately after the peak sample can exceed it slightly. Live heap uses JSC `heapSize` after collection at each boundary. It excludes native storage outside that accounting. Stage time includes any periodic collections and excludes the boundary collections. These controls add instrumentation and have separate peaks from the primary measurement.

| Scope | Through | Start RSS | End RSS | Peak | RSS after GC | Start live | End live | Stage ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| project | decode | 107.25 | 188.37 | 188.36 | 187.88 | 39.90 | 40.86 | 88.60 |
| project | verify | 108.75 | 198.30 | 203.64 | 197.90 | 39.90 | 41.01 | 251.00 |
| project | insert | 111.20 | 198.07 | 198.07 | 197.58 | 39.90 | 41.26 | 6933.40 |
| project | sweep | 108.88 | 146.71 | 169.65 | 146.29 | 39.90 | 41.25 | 7325.53 |
| user | decode | 127.55 | 231.52 | 233.19 | 231.21 | 53.19 | 54.28 | 120.23 |
| user | verify | 127.30 | 243.21 | 246.68 | 243.39 | 53.19 | 54.44 | 362.02 |
| user | insert | 127.18 | 248.59 | 248.59 | 248.14 | 53.19 | 54.70 | 9431.56 |
| user | sweep | 127.28 | 145.78 | 184.31 | 145.45 | 53.19 | 54.69 | 9671.81 |

The one-minute load before each diagnostic child ranged from 26.50 to 41.80. The user decode control alone reached a median peak of 233.19 MiB. Adding canonical serialization and ID verification raised the median peak by 15.28 MiB for project and 13.49 MiB for user. The live heap at the end differed by only 0.15 and 0.16 MiB respectively. Most of the difference is transient or outside the measured live heap. The project insert median peak was lower than the verification median. The different allocation and collection schedules prevent assigning an exact RSS cost to SQLite by subtraction.

Periodic collection lowered the median apply peak by 28.42 MiB for project and 64.28 MiB for user. End RSS fell by 51.36 and 102.81 MiB while live heap changed by about 0.01 MiB. Median stage times rose 5.7% and 2.5% in these runs. The FTS portion alone took about 6.0 and 8.1 seconds in the regular insert runs. These timings include host variation.

**The reduction phase still matters.** In the sweep control the median readings after reduction were 200.92 and 238.31 MiB. The later construction telemetry reported 192.66 and 225.32 MiB. As in earlier measurements, some Linux `VmHWM` readings fell between observations. The cause remains unexplained. The table keeps the largest reading sampled through apply, and the JSON preserves the later readings separately. The probe shows a smaller apply transient, with no guarantee on the full open. No production code or R3 limit changed.

## Capture-size fixture

On 2026-12-14 the original capture-size fixture on a Linux host did not reproduce the **200 MiB** R3 overage in #870. Its 36 searches did not cover construction on a home with long placement history. The largest observed peak was **117.97 MiB** on the third selective call in the shared process without contention. The call raised the peak with no shared-window flag. The largest fresh stdio reading was 116.82 MiB at search completion and 116.86 MiB after the response. The macOS observations in #870 remain unexplained by this run.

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

### Capture-size rerun with compact anchors

At `1b6c3d0ac06a5182f90202f35c7a1b28c15ac5d2`, the 36-call control took 5m31s. The same capture sizes and match counts yielded a maximum search reading of 117.73 MiB and a maximum response reading of 117.78 MiB. The tables use the same units, flags and phase definitions as above.

| Scenario | Query | Round 1 | Round 2 | Round 3 |
| --- | --- | ---: | ---: | ---: |
| Shared, clear | broad | 99.66 / 99.66 S | 110.09 / 110.09 | 109.05 / 109.05 |
| Shared, clear | selective | 105.79 / 105.79 S | 115.95 / 115.95 R | 117.54 / 117.54 R |
| Shared, clear | empty | 106.45 / 106.46 S | 116.02 / 116.02 R | 110.68 / 110.68 |
| Stdio, clear | broad | 115.51 / 115.55 R | 113.07 / 113.07 S | 112.46 / 112.46 R |
| Stdio, clear | selective | 108.91 / 108.95 S | 109.16 / 109.19 S | 106.64 / 106.66 S |
| Stdio, clear | empty | 66.11 / 66.13 S | 65.84 / 65.94 R | 65.46 / 65.51 S |
| Shared, locked | broad | 95.89 / 95.90 S | 106.91 / 106.91 | 106.91 / 106.91 |
| Shared, locked | selective | 101.70 / 101.70 S | 110.93 / 110.93 R | 113.91 / 113.91 R |
| Shared, locked | empty | 102.46 / 102.52 S | 111.05 / 111.05 S | 106.91 / 106.91 |
| Stdio, locked | broad | 117.73 / 117.78 S | 116.54 / 116.60 S | 115.45 / 115.47 S |
| Stdio, locked | selective | 105.73 / 105.75 R | 107.68 / 107.71 S | 105.96 / 106.00 S |
| Stdio, locked | empty | 65.71 / 65.75 S | 65.68 / 65.70 S | 66.85 / 66.88 S |

| Scenario | Ready p95 ms | Idle RSS / peak p95 MiB | Startup | Construct | Recall preparation |
| --- | ---: | ---: | ---: | ---: | ---: |
| Shared, clear | 47.91 | 41.41 / 41.41 | 47.82 / 45.35 (1) | 49.34 / 60.80 (1) | 7.96 / 116.05 (4) |
| Stdio, clear | 151.90 | 68.99 / 68.99 | 86.03 / 56.28 (9) | 48.81 / 70.85 (9) | 8.03 / 62.89 (6) |
| Shared, locked | 40.28 | 34.38 / 34.38 | 40.20 / 34.57 (1) | 46.66 / 54.22 (1) | 9.79 / 111.08 (5) |
| Stdio, locked | 144.22 | 62.21 / 62.21 | 80.42 / 47.56 (9) | 49.33 / 62.81 (9) | 8.21 / 63.09 (8) |

## Separate latency finding

The capture-size rerun measured broad p95 of 16.49-16.71 s, selective p95 of 320.18-324.22 ms and empty p95 of 15.47-23.51 ms. The final history matrix measured **16.04-17.44 s** for the eleven broad first searches, excluding construction. Anchor compaction leaves the broad scan and ranking work unchanged.

The earlier 331,485,184-byte fixture at `6419e49c78ad80d707fc364c0b83e8d9ddb9314f` measured **10.62-10.88 s** broad-query p95 over 20 repetitions per scenario. The larger fixture measured **16.49-16.99 s** broad-query p95, 320.39-329.71 ms selective p95 and 15.26-23.85 ms empty p95. The fixture, index preparation and repetition count changed, so the two runs cannot isolate a release regression.

The table gives caller wall time in ms as p95 (min-max). The first call on a new shared context includes construction. Stdio search timing starts after initialization and idle.

| Scenario | Broad | Selective | Empty |
| --- | ---: | ---: | ---: |
| Shared, clear | 16486.14 (16240.93-16486.14) | 321.75 (307.10-321.75) | 15.91 (12.64-15.91) |
| Stdio, clear | 16485.04 (16102.79-16485.04) | 320.39 (318.55-320.39) | 23.85 (21.09-23.85) |
| Shared, locked | 16944.03 (16570.19-16944.03) | 329.71 (299.55-329.71) | 15.26 (12.84-15.26) |
| Stdio, locked | 16989.95 (16583.79-16989.95) | 322.80 (320.14-322.80) | 22.98 (21.41-22.98) |

## Capture latency protocol (#924)

The [protocol v2 caller results](#caller-results-under-protocol-v2) decide which changes to retain. The following baselines and component measurements document how the candidates were chosen.

Use the 879,000-row capture fixture above on one Linux host with Bun 1.4.4. Run the original matrix at `v0.62.1` first. Then measure the same source with phase timers in disposable benchmark children. The timers add work to every candidate. Use the instrumented run to locate costs and the original run to describe caller latency.

The comparison protocol was revised after stage 1 and before the first feasibility run. Use **3 paired rounds for broad and 15 each for selective and empty** in each scenario. The first two shared clear empty medians were 12.12 and 14.71 ms. Three samples gave too little precision for a 10% margin. Alternate which revision goes first. Use one synthetic corpus and the same scoring instant on both sides. Rotate broad/selective/empty, selective/empty/broad and empty/broad/selective, then alternate the two remaining queries. Use fresh stdio processes and shared contexts alternating A and B. Hold the user mutation lock throughout each locked scenario. Retain all samples. Nearest-rank p95 is the maximum for both sample counts.

The milestone requires the broad median to fall by at least 30% in **each** clear scenario. Neither the selective nor the empty median may rise by more than 10% in either clear scenario. Each process peak must stay below 200 MiB. Report locked results separately. Compare ordered responses against exhaustive screening before evaluating a candidate. Keep these thresholds fixed.

### Tagged baseline

On 2026-12-15 the broad query took about 16 seconds at the median in both clear scenarios. The largest response-time peak was 118.52 MiB. This measures the generated ASCII corpus only. Its text distribution and screening costs can differ from those of a working memory home.

The unmodified driver ran at `v0.62.1` (`11789deba6cd40f50d052946e134b3abfd88a821`) on Linux x86_64 with Bun 1.4.4. The 242 capture databases totaled 2,483,871,744 bytes. The largest held 248,000 rows. The three queries matched 248,000, 6,200 and zero candidates and returned 20, 20 and zero hits. The one-minute host load at scenario boundaries ranged from 2.87 to 3.45. No live home was used.

Each row reports three observations in round order. Time runs from the caller's search request to its return. Shared calls include context construction on first use. Each fresh stdio call starts after initialization and 100 ms idle. Peak is the process `VmHWM` reading at the response, in MiB. It includes earlier work in that process. The shared readings sometimes decreased between calls, so the table preserves the readings as observed and uses their maximum without assigning increases to individual calls.

| Scenario | Query | Caller ms, rounds 1 / 2 / 3 | Median ms | p95 ms | Peak MiB, rounds 1 / 2 / 3 | Max MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Shared, clear | broad | 16195.26 / 16026.24 / 15810.56 | 16026.24 | 16195.26 | 94.30 / 105.97 / 110.85 | 110.85 |
| Shared, clear | selective | 299.15 / 320.76 / 298.99 | 299.15 | 320.76 | 103.89 / 109.56 / 116.80 | 116.80 |
| Shared, clear | empty | 12.09 / 12.12 / 19.36 | 12.12 | 19.36 | 104.46 / 109.70 / 106.57 | 109.70 |
| Stdio, clear | broad | 15905.32 / 16031.60 / 15982.24 | 15982.24 | 16031.60 | 114.69 / 118.52 / 118.11 | 118.52 |
| Stdio, clear | selective | 321.11 / 318.82 / 313.09 | 318.82 | 321.11 | 106.40 / 107.58 / 105.86 | 107.58 |
| Stdio, clear | empty | 23.43 / 23.47 / 22.52 | 23.43 | 23.47 | 65.71 / 66.14 / 65.38 | 66.14 |
| Shared, locked | broad | 16118.05 / 15957.24 / 15992.06 | 15992.06 | 16118.05 | 97.08 / 106.51 / 108.57 | 108.57 |
| Shared, locked | selective | 307.32 / 316.32 / 303.97 | 307.32 | 316.32 | 101.97 / 111.51 / 114.93 | 114.93 |
| Shared, locked | empty | 14.01 / 12.08 / 14.89 | 14.01 | 14.89 | 102.41 / 111.98 / 106.51 | 111.98 |
| Stdio, locked | broad | 15976.19 / 15978.45 / 15971.66 | 15976.19 | 15978.45 | 112.90 / 112.70 / 114.93 | 114.93 |
| Stdio, locked | selective | 314.73 / 317.38 / 318.52 | 317.38 | 318.52 | 108.19 / 107.54 / 107.04 | 108.19 |
| Stdio, locked | empty | 20.49 / 22.40 / 22.18 | 22.18 | 22.40 | 65.51 / 66.01 / 65.30 | 66.01 |

The largest observed peak was below 200 MiB in all four scenarios. A 30% reduction relative to these clear medians would require about 11.22 s shared and 11.19 s stdio. The latency decision requires a paired candidate run.

### Capture phase measurements

**Candidate reads and policy checks together account for about 69% of the broad tool time.** The two clear scenarios spent 5.42-5.46 s reading candidates, 5.55-5.67 s on policy and 3.29-3.37 s inserting screened rows into SQLite TEMP. The two ranking passes together took about 1.5 s. The largest measured inner encoding time was 0.107 ms.

The phase driver at `a5336de8a1e57e106c769d926a96ce34ff33b886` and the tag share `src/` tree `5d63a3cb0ae70877e8012873cb97dd9bde14d619`. The second run used the same host and runtime, with a fresh synthetic home of the same sizes. One-minute load ranged from 3.58 to 4.53 at scenario boundaries. The scoring clock was 2026-12-15 00:00 UTC. Generated capture times start one minute earlier. The original driver used its normal wall clock. The two runs are independent baselines.

Every broad call read 970 pages including the final empty page, screened all 248,000 candidates and appended all of them in 969 batches. Selective calls read 26 pages and screened and appended 6,200 rows in 25 batches. Empty calls read one page and appended nothing. All 36 calls returned the expected hit counts. The child wrote durations and counts on exit in the disposable fixture. The production telemetry format and memory home received no phase records from the probe.

- **Read** covers capture lookup, FTS5 page reads and row conversion. **Policy** sums elapsed time awaiting the per-row screen in `permittedRows`, excluding the query check.
- **Append** covers `ScreenedSearchIndex.append`. **Best** covers the first ranked window. **Groups** covers the weighted capture fill, including session grouping. **Encode** times the inner JSON byte accounting in `boundedSearchResult`. Transport framing and network costs are outside that timer.
- **Tool** is the completed `amem_search` telemetry span. It includes recall preparation, guards, batch assembly, task folding and cleanup as well as the timed phases. **Build** measures `createMemoryMcp` separately. It runs before the stdio request and within the first shared request for each context. A zero build time means the context was reused.

Each row summarizes three calls. All durations are milliseconds. The phase and tool columns show independent medians. The peak column shows the maximum observed process peak at response in MiB.

| Scenario | Query | Caller median | Caller p95 | Peak | Tool | Read | Policy | Append | Best | Groups | Encode |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Shared, clear | broad | 16212.47 | 16484.97 | 120.51 | 16163.12 | 5460.81 | 5674.28 | 3289.87 | 561.03 | 996.48 | 0.060 |
| Shared, clear | selective | 320.28 | 339.84 | 120.51 | 320.23 | 29.06 | 155.85 | 69.42 | 13.36 | 24.82 | 0.027 |
| Shared, clear | empty | 14.71 | 17.17 | 120.51 | 14.68 | 0.44 | 0.00 | 0.00 | 0.12 | 0.00 | 0.007 |
| Stdio, clear | broad | 15989.66 | 16243.37 | 119.97 | 15988.24 | 5415.85 | 5553.21 | 3368.36 | 534.14 | 954.57 | 0.099 |
| Stdio, clear | selective | 325.78 | 330.58 | 103.91 | 324.42 | 30.92 | 156.69 | 69.67 | 13.78 | 25.10 | 0.072 |
| Stdio, clear | empty | 25.47 | 25.84 | 66.84 | 24.30 | 2.80 | 0.00 | 0.00 | 0.18 | 0.00 | 0.046 |
| Shared, locked | broad | 16103.33 | 16152.55 | 120.18 | 16103.29 | 5409.79 | 5551.74 | 3286.83 | 533.94 | 963.68 | 0.054 |
| Shared, locked | selective | 317.97 | 321.24 | 120.18 | 312.49 | 29.61 | 155.25 | 67.22 | 13.04 | 24.13 | 0.023 |
| Shared, locked | empty | 12.39 | 15.09 | 120.18 | 12.36 | 0.34 | 0.00 | 0.00 | 0.11 | 0.00 | 0.005 |
| Stdio, locked | broad | 16088.76 | 16594.51 | 118.11 | 16087.21 | 5478.59 | 5549.72 | 3392.20 | 538.98 | 951.43 | 0.096 |
| Stdio, locked | selective | 323.95 | 326.10 | 103.40 | 322.60 | 29.60 | 153.52 | 70.71 | 13.74 | 25.13 | 0.070 |
| Stdio, locked | empty | 25.37 | 25.48 | 66.47 | 24.16 | 2.72 | 0.00 | 0.00 | 0.18 | 0.00 | 0.045 |

### Capture phase samples

Query numbers indicate the round. Units are milliseconds except for the response peak in MiB.

| Scenario | Query | Caller | Peak | Build | Tool | Read | Policy | Append | Best | Groups | Encode |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Shared, clear | broad 1 | 16212.47 | 102.32 | 47.95 | 16163.12 | 5461.71 | 5674.28 | 3289.87 | 528.21 | 942.05 | 0.107 |
| Shared, clear | broad 2 | 16484.97 | 120.51 | 0.00 | 16484.93 | 5460.81 | 5722.25 | 3487.78 | 563.13 | 1006.25 | 0.060 |
| Shared, clear | broad 3 | 16067.43 | 120.51 | 0.00 | 16067.40 | 5388.61 | 5599.04 | 3275.27 | 561.03 | 996.48 | 0.038 |
| Shared, clear | selective 1 | 320.28 | 106.11 | 0.00 | 320.23 | 29.06 | 161.38 | 69.18 | 13.36 | 25.06 | 0.029 |
| Shared, clear | selective 2 | 339.84 | 115.36 | 19.15 | 320.43 | 32.39 | 155.85 | 72.41 | 13.43 | 24.82 | 0.027 |
| Shared, clear | selective 3 | 300.94 | 120.51 | 0.00 | 300.90 | 25.89 | 147.41 | 69.42 | 13.18 | 23.74 | 0.026 |
| Shared, clear | empty 1 | 13.42 | 106.89 | 0.00 | 13.39 | 0.44 | 0.00 | 0.00 | 0.12 | 0.00 | 0.005 |
| Shared, clear | empty 2 | 14.71 | 114.44 | 0.00 | 14.68 | 0.40 | 0.00 | 0.00 | 0.10 | 0.00 | 0.008 |
| Shared, clear | empty 3 | 17.17 | 120.51 | 0.00 | 17.11 | 0.54 | 0.00 | 0.00 | 0.12 | 0.00 | 0.007 |
| Stdio, clear | broad 1 | 16243.37 | 119.97 | 43.90 | 16241.79 | 5437.84 | 5560.62 | 3497.45 | 539.10 | 954.57 | 0.096 |
| Stdio, clear | broad 2 | 15989.66 | 116.99 | 45.69 | 15988.24 | 5411.24 | 5553.21 | 3288.75 | 534.14 | 956.41 | 0.099 |
| Stdio, clear | broad 3 | 15985.66 | 118.23 | 44.75 | 15983.96 | 5415.85 | 5479.41 | 3368.36 | 528.37 | 943.57 | 0.103 |
| Stdio, clear | selective 1 | 330.58 | 102.84 | 46.97 | 329.15 | 31.95 | 157.02 | 69.67 | 14.86 | 26.03 | 0.075 |
| Stdio, clear | selective 2 | 325.78 | 102.62 | 44.59 | 324.42 | 29.89 | 156.69 | 69.85 | 13.78 | 25.10 | 0.072 |
| Stdio, clear | selective 3 | 320.18 | 103.91 | 46.74 | 318.71 | 30.92 | 156.40 | 66.92 | 13.70 | 25.00 | 0.068 |
| Stdio, clear | empty 1 | 25.34 | 66.84 | 43.28 | 24.15 | 2.74 | 0.00 | 0.00 | 0.18 | 0.00 | 0.046 |
| Stdio, clear | empty 2 | 25.84 | 66.21 | 45.77 | 24.64 | 2.80 | 0.00 | 0.00 | 0.18 | 0.00 | 0.046 |
| Stdio, clear | empty 3 | 25.47 | 65.99 | 43.53 | 24.30 | 3.03 | 0.00 | 0.00 | 0.17 | 0.00 | 0.046 |
| Shared, locked | broad 1 | 16039.61 | 102.75 | 44.87 | 15993.36 | 5423.47 | 5551.74 | 3270.79 | 533.39 | 963.68 | 0.094 |
| Shared, locked | broad 2 | 16152.55 | 120.18 | 0.00 | 16152.52 | 5407.92 | 5533.52 | 3479.44 | 533.94 | 957.17 | 0.039 |
| Shared, locked | broad 3 | 16103.33 | 120.18 | 0.00 | 16103.29 | 5409.79 | 5640.39 | 3286.83 | 543.42 | 964.21 | 0.054 |
| Shared, locked | selective 1 | 312.53 | 102.75 | 0.00 | 312.49 | 29.61 | 158.30 | 67.22 | 13.04 | 24.13 | 0.023 |
| Shared, locked | selective 2 | 317.97 | 111.45 | 16.99 | 300.75 | 28.12 | 151.29 | 66.39 | 12.54 | 23.64 | 0.022 |
| Shared, locked | selective 3 | 321.24 | 120.18 | 0.00 | 321.19 | 30.62 | 155.25 | 70.87 | 14.31 | 25.74 | 0.027 |
| Shared, locked | empty 1 | 12.39 | 102.75 | 0.00 | 12.36 | 0.34 | 0.00 | 0.00 | 0.11 | 0.00 | 0.004 |
| Shared, locked | empty 2 | 12.11 | 112.20 | 0.00 | 12.09 | 0.33 | 0.00 | 0.00 | 0.09 | 0.00 | 0.005 |
| Shared, locked | empty 3 | 15.09 | 120.18 | 0.00 | 15.05 | 0.50 | 0.00 | 0.00 | 0.11 | 0.00 | 0.005 |
| Stdio, locked | broad 1 | 16594.51 | 114.86 | 46.04 | 16593.00 | 5481.68 | 5687.56 | 3663.44 | 543.11 | 965.84 | 0.095 |
| Stdio, locked | broad 2 | 16063.05 | 118.02 | 45.91 | 16061.05 | 5478.59 | 5549.72 | 3295.33 | 534.19 | 950.20 | 0.096 |
| Stdio, locked | broad 3 | 16088.76 | 118.11 | 43.34 | 16087.21 | 5408.35 | 5548.78 | 3392.20 | 538.98 | 951.43 | 0.105 |
| Stdio, locked | selective 1 | 326.10 | 103.40 | 44.16 | 324.70 | 30.98 | 154.82 | 72.02 | 13.74 | 25.31 | 0.070 |
| Stdio, locked | selective 2 | 323.95 | 102.37 | 44.82 | 322.60 | 28.85 | 153.52 | 70.71 | 13.93 | 25.13 | 0.072 |
| Stdio, locked | selective 3 | 319.95 | 102.22 | 45.37 | 318.59 | 29.60 | 153.09 | 68.65 | 13.61 | 24.90 | 0.068 |
| Stdio, locked | empty 1 | 25.48 | 66.08 | 45.47 | 24.23 | 2.77 | 0.00 | 0.00 | 0.18 | 0.00 | 0.054 |
| Stdio, locked | empty 2 | 25.37 | 66.47 | 45.66 | 24.16 | 2.72 | 0.00 | 0.00 | 0.18 | 0.00 | 0.045 |
| Stdio, locked | empty 3 | 24.26 | 65.77 | 45.21 | 23.12 | 2.71 | 0.00 | 0.00 | 0.17 | 0.00 | 0.044 |

### Stage 2 feasibility protocol

The broad scan had 40 times as many candidates as the selective scan, yet its median read time was 175-188 times higher in the clear scenarios. This points to repeated FTS5 page work as a hypothesis. The read timer also covers row fetching and conversion, so it cannot isolate the cause. Ranking accounts for about 9-10% of broad tool time. A ranking change alone cannot deliver the proposed 30% reduction.

Use a fresh isolated child for each component sample on the same synthetic home. Pair the original read and append with each alternative using the counts and alternating order above. Include a broad diagnostic with 256 IDs per MATCH to separate lookup, body fetch and conversion at the original page size. Test the 8,192-ID window and the 32-batch TEMP commit independently. Keep 256 bodies per page and 256 rows per append. Compare both ordered rank passes and the bounded response, and measure process peaks and TEMP storage. Project read-only, append-only and combined savings from paired phase differences against the stage 1 caller medians. These projections cannot establish an end-to-end pass. If only the combination reaches the target, stop for a scope decision.

Any production paging plan must preserve these conditions.

- Bind the window to one search call and one `CaptureStore`. Discard it when `currentCapture()` returns another instance. Neither a store nor a shared session retains pending IDs between searches.
- Read `data_version` and `total_changes()` in the same read transaction as the bodies. Discard pending IDs on a change and resume after the last consumed body page, never after the end of a prefetched window. Finish the transaction before a policy await.
- A short or empty body page can have more IDs behind it. Stop only on an empty ID window. Check for later appends after the final consumed page.
- Keep `checkReadBinding` on every page, including pending purge and alias checks. Preserve project and since filters, the guard after each policy await, exhaustive screening, both rank passes, score explanations, grouping and byte limits. Leave the substring fallback and chronological readers unchanged.

The clear read phase occupies about 34% of tool time. A read-only improvement would have to remove roughly 89% of that cost to meet the proposed target on its own. Check the feasibility first and keep the decision open until a paired run and the exhaustive differential tests.

### Stage 2 results

**Only the combined projection reaches 30% in both clear scenarios.** Reading 8,192 IDs at a time projects a 28.54-28.62% reduction in caller time. Grouping TEMP commits alone projects 3.40-3.41%. Together they project 31.87-31.96%, with one of the three rounds below 30%. Stage 2 measured each component separately. The scope of #924 was then expanded to allow testing both together.

The [102 component samples and query plans](search-924-feasibility.json) come from `0a814fd36f2253a267c73a4f20ea58a673ffd0e8` after the protocol commit `42ef409`. This used the same tagged source tree, synthetic fixture sizes, Linux host, Bun version and scoring instant as the phase run. One-minute load was 4.32 at the start and 4.43 at the end. Each sample used a fresh `--smol` process calling the shared backend once, without a mutation lock. A preload substituted the measured functions in memory in that child only.

- **control** uses the original joined query and one TEMP commit per append.
- **split** separates ID-only MATCH from primary-key body retrieval, both limited to 256 rows. This isolates the cost of repeated MATCH at the original page size.
- **window** raises the ID limit to 8,192. Both split and window keep the 256-body limit, check the store instance and read both revisions with the bodies in one transaction per page. The read transaction ends before screening.
- **batch** keeps the joined query and groups 32 calls to `ScreenedSearchIndex.append` per TEMP transaction, committing the remainder at the known fixture count. Only the disposable index holds a transaction across policy awaits. A production implementation would need to finish on scan completion and handle early exit without knowing the count.

All samples matched the first control for their query on ordered candidate IDs per page, both ordered rank passes including scores, and the bounded JSON response. The driver compared digests in memory. Every candidate passed policy on this synthetic ASCII corpus. Denied rows, changing policy or bindings, concurrent mutation and fallback still need differential tests.

Times are medians in ms. Rank includes both passes. Peak is the largest Linux `VmHWM` in MiB after the call and close. All 102 peaks were below 200 MiB.

| Query | Mode | Calls | Read | Append | Rank | Peak |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| broad | control | 3 | 5412.033 | 3691.276 | 1492.469 | 98.059 |
| broad | split | 3 | 5477.294 | 3490.006 | 1509.529 | 95.895 |
| broad | window | 3 | 840.944 | 3303.826 | 1484.009 | 95.242 |
| broad | batch | 3 | 5399.587 | 3157.923 | 1469.732 | 96.742 |
| selective | control | 15 | 29.549 | 70.982 | 38.142 | 95.348 |
| selective | window | 15 | 28.168 | 71.117 | 38.077 | 94.637 |
| selective | batch | 15 | 30.303 | 63.023 | 38.181 | 94.461 |
| empty | control | 15 | 2.907 | 0.000 | 0.168 | 56.234 |
| empty | window | 15 | 2.927 | 0.000 | 0.174 | 56.848 |
| empty | batch | 15 | 2.935 | 0.000 | 0.173 | 56.641 |

#### Broad reads by cursor position

With 256 IDs per query, the MATCH median grew from 1,003 to 1,439 ms per quarter while body retrieval stayed near 120 ms. Across a full scan the median MATCH cost fell from 4,862.910 ms for 970 probes to 209.066 ms for 32 probes with the larger window. The window spent 491.629 ms fetching bodies, 64.930 ms converting them, 2.106 ms in `currentCapture()` and 6.216 ms checking revisions. At 840.944 ms for 248,000 candidates the full read took 3.39 microseconds per row, above the roughly 2.5-2.6 needed for reads alone.

The quarter is determined by the number of bodies consumed at the start of each page. A window's entire MATCH cost goes to its first page. Counts include the final empty probe. The remaining columns give independent medians in ms. The enclosing read also includes binding checks, transaction setup and completion, argument preparation, first-use plan inspection and ID digest work. Median columns need not sum to the full read median.

| Mode | Quarter | Pages | ID probes | Joined | MATCH | Body | Convert | currentCapture | Revisions |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| control | 1 | 243 | 0 | 1117.447 | - | - | 16.978 | 1.747 | - |
| control | 2 | 242 | 0 | 1244.431 | - | - | 16.506 | 0.097 | - |
| control | 3 | 242 | 0 | 1389.238 | - | - | 16.767 | 0.096 | - |
| control | 4 | 243 | 0 | 1549.065 | - | - | 16.346 | 0.093 | - |
| split | 1 | 243 | 243 | - | 1002.512 | 120.555 | 16.842 | 1.770 | 1.990 |
| split | 2 | 242 | 242 | - | 1136.117 | 120.187 | 16.933 | 0.083 | 1.446 |
| split | 3 | 242 | 242 | - | 1285.355 | 117.651 | 17.615 | 0.086 | 1.413 |
| split | 4 | 243 | 243 | - | 1438.926 | 118.960 | 17.134 | 0.096 | 1.466 |
| window | 1 | 243 | 8 | - | 45.131 | 122.270 | 16.622 | 1.822 | 2.031 |
| window | 2 | 242 | 8 | - | 50.069 | 120.334 | 16.318 | 0.087 | 1.408 |
| window | 3 | 242 | 7 | - | 47.778 | 124.050 | 15.598 | 0.086 | 1.372 |
| window | 4 | 243 | 9 | - | 65.218 | 120.781 | 15.634 | 0.088 | 1.448 |

`EXPLAIN QUERY PLAN` showed `SCAN mcp_fts VIRTUAL TABLE INDEX 64:M1` on the first joined page and `64:M1>` on subsequent pages, followed by an integer primary-key lookup on `rows`. The ID query used only `64:M1>`. Body retrieval used the integer primary key and two `json_each` lists for IDs and projects. No plan showed a temporary sort. The measurements locate the growing cost in repeated MATCH calls. They do not identify which internal FTS5 operations repeat.

#### TEMP writes

Grouping 969 broad appends into 31 commits reduced final distinct `temp.docs_idx` segment IDs from 19 to 13. Final segment counts cannot establish a flush on each commit. Logical TEMP allocation grew from 222,827 to 223,322 pages of 4,096 bytes (870.418 to 872.352 MiB). Both used file-backed TEMP, a 2,048 KiB cache and a 495-page spill threshold. Each broad child had two new unlinked mode-0600 files before close and none left afterward.

#### Projected caller times

For each round subtract the window read from the control read and the batch append from the control append. Use the median of each paired saving, and for both use the median of their within-round sums. Subtract these from the tagged caller median, holding policy, ranking and all other phases fixed. This assumes independent effects and the same absolute savings across transports and lock states. A negative percentage means a slowdown.

| Broad savings in ms | Round 1 | Round 2 | Round 3 | Median |
| --- | ---: | ---: | ---: | ---: |
| Read | 4562.468 | 4595.669 | 4574.166 | 4574.166 |
| Append | 544.952 | -17.970 | 738.961 | 544.952 |
| Both | 5107.420 | 4577.699 | 5313.127 | 5107.420 |

The second round shows how much the projection depends on variable append savings. Including the paired change in ranking time after batching raises the median combined saving to 5,142.542 ms (32.09% shared and 32.18% stdio, clear). It leaves the scope decision unchanged.

**Clear projections** give ms and percent saved. The small-query deltas use 15 paired component rounds each, applied to the original three-call medians. The projected changes are within the 10% limit. The comparison protocol still requires paired caller measurements.

| Scenario | Query | Tagged ms | Read only | Append only | Both |
| --- | --- | ---: | ---: | ---: | ---: |
| Shared, clear | broad | 16026.24 | 11452.074 (28.54%) | 15481.288 (3.40%) | 10918.820 (31.87%) |
| Shared, clear | selective | 299.15 | 297.321 (0.61%) | 291.627 (2.51%) | 289.178 (3.33%) |
| Shared, clear | empty | 12.12 | 12.138 (-0.15%) | 12.120 (0.00%) | 12.138 (-0.15%) |
| Stdio, clear | broad | 15982.24 | 11408.074 (28.62%) | 15437.288 (3.41%) | 10874.820 (31.96%) |
| Stdio, clear | selective | 318.82 | 316.991 (0.57%) | 311.297 (2.36%) | 308.848 (3.13%) |
| Stdio, clear | empty | 23.43 | 23.448 (-0.08%) | 23.430 (0.00%) | 23.448 (-0.08%) |

**Locked projections** apply the same deltas to the separately measured locked baselines. Stage 2 collected no new locked timings.

| Scenario | Query | Tagged ms | Read only | Append only | Both |
| --- | --- | ---: | ---: | ---: | ---: |
| Shared, locked | broad | 15992.06 | 11417.894 (28.60%) | 15447.108 (3.41%) | 10884.640 (31.94%) |
| Shared, locked | selective | 307.32 | 305.491 (0.60%) | 299.797 (2.45%) | 297.348 (3.24%) |
| Shared, locked | empty | 14.01 | 14.028 (-0.13%) | 14.010 (0.00%) | 14.028 (-0.13%) |
| Stdio, locked | broad | 15976.19 | 11402.024 (28.63%) | 15431.238 (3.41%) | 10868.770 (31.97%) |
| Stdio, locked | selective | 317.38 | 315.551 (0.58%) | 309.857 (2.37%) | 307.408 (3.14%) |
| Stdio, locked | empty | 22.18 | 22.198 (-0.08%) | 22.180 (0.00%) | 22.198 (-0.08%) |

### Three-arm caller protocol v1 (interrupted)

The revised #924 scope allows paging and TEMP grouping together. Before the first candidate measurement, fix **9 broad rounds and 15 selective and empty rounds per scenario**, with no extensions after observing results. Run on one Linux host with Bun 1.4.4. Keep one synthetic 879,000-row fixture and the phase run's fixed scoring instant. Use identical drivers and only the clock substitution in all arms. The small smoke fixture checks the harness separately and contributes no decision samples.

- Use A for tagged v0.62.1, B for paging only and C for paging with grouped commits. Cycle ABC, BCA, CAB by round. Within each round call the three arms serially for each query in the same rotated query order as above. After round 9 alternate selective/empty and empty/selective. This yields 468 caller samples.
- Run shared clear, fresh stdio clear, shared locked and fresh stdio locked. Keep one process per arm in each shared scenario, alternating two contexts by round. Include first use. Start each stdio call in a new process after initialization and 100 ms idle. Hold the user mutation lock for each locked scenario.
- Time the request through the response at the caller. Check ordered JSON against the reference at a fixed scoring instant outside the timer. Record each latency, hit count and process VmHWM at the response. Report median, nearest-rank p95, count and maximum peak by arm, scenario and query. Keep locked results separate.
- Require at least 30% lower broad median and at most 10% higher selective and empty medians against A in each clear scenario, with process peaks below 200 MiB. Keep B if it passes all gates, otherwise C if it passes. If neither passes, stop for the owner decision with the PR in draft.

### Caller validation and interruption

The paging source is `69a6cbe` and the grouped source is `6026ead`. Before the caller run, 69 tests across eight search-related files passed on Linux. The new differential tests compare the ordered bounded JSON, including scores and explanations, with the original joined reader and a TEMP commit per batch. They cover denied leaders, a late allowed row, equal scores, grouped tasks and sessions, mixed curated and capture hits, time filters, and substring fallback. Other tests check both write connections, store replacement, a full window of filtered pages, policy changes, and cancellation while anonymous TEMP files are open. The phase smoke completed 36 calls and the three-arm smoke completed 108.

The first full attempt at `dc5c061` produced [three complete shared clear rounds](search-924-paired.json). The tagged arm refused the first call of round 4 with `read_busy` because the recall revision changed. The driver stopped before collecting a response for that call. The 27 recorded samples alone cannot decide the milestone.

Each shared process can retire contexts after 60 seconds idle. Interleaving three processes and alternating contexts can exceed that gap. Closing a store checkpoints its WAL. In a separate two-handle synthetic Linux check, closing the second handle between preparation and the first handle's final check changed its `data_version` from 2 to 3 while `total_changes()` stayed at zero. The final check refused with the same reason. The interrupted run did not trace individual closes, so the exact cause remains unconfirmed.

### Three-arm caller protocol v2

**Restart the entire matrix with 9 broad, 18 selective and 18 empty rounds per arm in every scenario.** This protocol supersedes v1 before inspecting the interrupted timings. Retain the 27 v1 samples in their original file and exclude them from all statistics and decisions. They may include reopened contexts after an idle timeout. Regenerate the same 879,000-row fixture on one Linux host with Bun 1.4.4. Use the same three source revisions, fixed scoring instant, caller timers, ordered response checks and query rotation. There are 540 timed calls. No extensions or retries are allowed.

- For shared clear and shared locked, run six blocks of three rounds. Start one process per arm per block and wait for it to exit before starting the next. Use ABC, BCA, CAB, ABC, BCA, CAB by block. Pair each arm's calls by round within the block. This balances each arm's position over the three broad blocks and over all six blocks for the smaller queries.
- For each shared process, run one unrecorded empty search in each of two contexts before measurement. This replaces v1's inclusion of first use. Alternate contexts by round. Check elapsed idle time for both contexts through the end of the block and fail if either reaches 60 seconds. Leave production timeouts unchanged.
- For fresh stdio clear and fresh stdio locked, continue to rotate ABC, BCA, CAB by round for each query. Use one initialized child at a time with 100 ms idle. In both modes rotate broad/selective/empty for the first nine rounds, then alternate selective/empty and empty/selective. Hold the same user mutation lock throughout the locked scenarios.
- Stop and report any refusal in any arm. Record each timed sample and report each arm's median, nearest-rank p95, count and maximum process peak. Measure the clear scenarios against A separately. Keep B if it reduces both broad medians by at least 30%, increases no selective or empty median by more than 10% and stays below 200 MiB in every process. Otherwise keep C only if it meets the same gates. Report locked timings separately. If neither passes, leave the PR in draft for the owner.

### Caller results under protocol v2

**Keep paging and grouped TEMP commits together.** Paging alone reduced the broad median by 29.70% shared and 29.64% stdio in the clear scenarios. Both changes reduced it by 30.72% and 30.93%, respectively. The largest clear median increase with both was 0.19% for empty stdio (0.045 ms). The combined arm peaked at 122.45 MiB across all scenarios. No response-time process peak reached 200 MiB in any arm. The broad margin over the target was under one percentage point in both clear scenarios. These results apply to this synthetic ASCII corpus.

Both changes target FTS paging and TEMP commits, so the tendency of plain ASCII to overstate screening speedups is less relevant here, though costlier screening on mixed text could still reduce the overall gain.

The [540 timed calls in execution order](search-924-v2.json) use the protocol committed at `3dabe68` and driver `06a94fa` on Linux x86_64 with Bun 1.4.4. The regenerated 242 databases had the same 2,483,871,744 bytes and 248,000 / 6,200 / 0 matches as the tagged baseline. The 27 interrupted samples, the separate 108-call smoke and 72 shared warm-up calls are excluded. No v2 calls were refused or retried. Every timed response matched the tagged reference for its query, including order. The longest observed shared idle interval was 17,236.60 ms. The sample file records the running maximum in each shared process and null for stdio.

| Arm | Revision | Source tree |
| --- | --- | --- |
| A, v0.62.1 | `11789de` | `5d63a3cb0ae70877e8012873cb97dd9bde14d619` |
| B, paging | `69a6cbe` | `28884fa4d136fc931fae69d14ebdbd3e078546d2` |
| C, both | `6026ead` | `05c15d27bc0eca80fbc72dc407b45a4bb755b5d2` |

Times are caller **median / p95** in ms. The median for 18 samples averages the two middle times. At these counts nearest-rank p95 is the maximum. Savings compare each median with A, so a negative value means an increase. Peak is the highest process VmHWM at response for each query and includes earlier work in the same process.

#### Clear

| Mode | Query | n per arm | A ms | B ms | C ms | B saved | C saved | Peak MiB (A / B / C) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| shared | broad | 9 | 16059.790 / 16883.86 | 11289.660 / 11507.40 | 11126.410 / 11539.60 | 29.70% | 30.72% | 122.98 / 122.54 / 119.47 |
| shared | selective | 18 | 302.945 / 323.86 | 294.185 / 305.40 | 288.095 / 300.82 | 2.89% | 4.90% | 122.98 / 122.54 / 119.47 |
| shared | empty | 18 | 12.590 / 15.33 | 11.800 / 16.94 | 12.500 / 15.76 | 6.27% | 0.71% | 122.98 / 122.54 / 119.47 |
| stdio | broad | 9 | 15952.940 / 16503.32 | 11224.370 / 11365.28 | 11018.820 / 11083.10 | 29.64% | 30.93% | 118.59 / 114.41 / 110.11 |
| stdio | selective | 18 | 316.145 / 323.57 | 311.150 / 320.05 | 303.695 / 309.85 | 1.58% | 3.94% | 104.84 / 106.27 / 107.04 |
| stdio | empty | 18 | 24.055 / 25.80 | 23.800 / 25.41 | 24.100 / 24.69 | 1.06% | -0.19% | 63.42 / 62.99 / 63.12 |

#### Locked

| Mode | Query | n per arm | A ms | B ms | C ms | B saved | C saved | Peak MiB (A / B / C) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| shared | broad | 9 | 15886.270 / 15984.16 | 11236.040 / 11378.71 | 10946.440 / 11034.53 | 29.27% | 31.09% | 125.38 / 120.19 / 122.45 |
| shared | selective | 18 | 298.095 / 306.77 | 291.640 / 304.19 | 283.105 / 298.45 | 2.17% | 5.03% | 125.38 / 120.19 / 122.45 |
| shared | empty | 18 | 12.960 / 16.31 | 12.275 / 15.49 | 11.630 / 15.49 | 5.29% | 10.26% | 125.38 / 120.19 / 122.45 |
| stdio | broad | 9 | 15965.360 / 16245.12 | 11174.890 / 11634.72 | 10849.340 / 10968.60 | 30.01% | 32.04% | 119.13 / 115.96 / 111.41 |
| stdio | selective | 18 | 318.190 / 325.66 | 311.870 / 322.35 | 304.910 / 307.33 | 1.99% | 4.17% | 105.04 / 106.21 / 105.32 |
| stdio | empty | 18 | 23.555 / 25.34 | 23.750 / 24.97 | 23.780 / 25.47 | -0.83% | -0.96% | 63.20 / 63.09 / 63.21 |

## Reproduction

Use a clean checkout of the indicated measurement commit on a Linux host with Bun 1.4.4. For a mirror without Git metadata, pass the source checkout's full commit ID as `AMEM_BENCH_COMMIT`. For the history and curated probes, the executing package must meet the same owner and write-permission checks as any measured writer. This run used a private temporary copy of the runtime, benchmark scripts and inspection helper with the installed dependencies linked. No writer checks were disabled.

For paired search, use `b4daf70` as the head package and prepare a separate sibling package named `main` with the same scripts, package files and dependencies. Replace only the sibling's `src/` with the source from `77774f4`. The source tree IDs (`git rev-parse 77774f4:src b4daf70:src`) were `9aae9f18042eaac11fd4e4ad7809bd7b8cb890c8` for main and `5d63a3cb0ae70877e8012873cb97dd9bde14d619` for head. Run the paired search command once from the head package. It prints one JSON record per child and a summary per query.

To reproduce the paired construction comparison, use a clean checkout at `3ff846c` as the head package. Its `src/` is identical to `36fb558`. Prepare a separate sibling package named `main` with the same script, package files and dependencies and with `src/` from `3b25179`. The source tree IDs (`git rev-parse 3b25179:src 36fb558:src`) were `fffca4e8767344929ae90d2a8bdf7414127e92b9` for main and `9aae9f18042eaac11fd4e4ad7809bd7b8cb890c8` for head. Run the paired command once from the head package. It prints each construct peak in MiB and a summary per stage.

For the #924 caller comparison, use the measurement checkout for C. Prepare sibling packages `tag` and `paging` with `src/`, `bin/` and `package.json` from `11789de` and `69a6cbe` respectively. Give them the two `measure-search-r3-870*.ts` scripts from C and link the same installed dependencies. The driver uses a private home, checks the ordered responses by digest and emits one numeric record per timed call in execution order. The stage 2 injection script depends on the earlier source layout and is available at `0a814fd` only for reproduction.

For the #922 baseline, give both `head` and `main` the tagged `src/`, `bin/` and `package.json` from `11789de`. Copy both `scripts/measure-search-r3-870*.ts` files and `test/fakes/sync-placement-inspection.ts` from `e078a86`, link the same installed dependencies and run the paired construction command from `head`. For each phase run, prepare only `head` with the same tagged files and include `scripts/measure-construct-922.ts`. Use scripts and helper from `204fe64` for the first run or `2b1dd29` for the follow-up. Set `AMEM_BENCH_COMMIT` to the full driver commit ID in these temporary packages. Verify the tagged source against `git rev-parse v0.62.1:src` before running.

For the #922 streaming comparison, use the same layout with `src/`, `bin/` and `package.json` from `11789de` in `main` and `3c162ef` in `head`. Give both packages the three benchmark scripts and inspection helper from `3c162ef`. Verify both packages against their Git revisions and set `AMEM_BENCH_COMMIT` to the full ID of `3c162ef`. Run `--paired-construct ../main` once from `head`. Run `--construct-phases` separately from `head` for the diagnostic controls.

For the #923 baseline, replay `--curated-probe` with the release scripts. Use the two tagged packages from the #922 baseline with the #923 driver and helper from `c4b544e` for the paired run. For the additional diagnostic run use `78b9bca` in a tagged package. The diagnostic source anchors match the runtime in each of those runs.

For the #923 candidate run, use the tagged runtime in `main` and the runtime from `894ff91` in `head`. Copy both `scripts/measure-search-r3-870*.ts` files and the inspection helper from `894ff91` into both packages. Run `--paired-catch-up ../main` without tracing from `head`. Run `--catch-up-detail` separately from `head`. For both the baseline and candidate repeat each new command with `--single` for the one-file fixture.

For the #923 retention controls, prepare private packages from `ee056d0` and `894ff91` using the same layout. Verify each source tree against `retention.main.srcTree` or `retention.parked.srcTree` in [the JSON](search-923.json). Give each package both benchmark scripts and the inspection helper from `c5018321904dcb65d37eaf84bfa8c2b97e191096`. Set `AMEM_BENCH_COMMIT` to that full driver ID. Run `--catch-up-detail --retention` once per package and repeat with `--single`. Each command prints the controls and full trace in execution order. The nested `retention.live` readings are in bytes. Subtract unrounded readings before converting to MiB.

The data preserves the IDs used for measurement. After the rebase onto #937, the corresponding revisions for `e078a86`, `204fe64`, `2b1dd29` and `3c162ef` are `8d15cd3`, `0f9c737`, `c1400b2` and `4b20c83` respectively. Their benchmark scripts and measured source trees are identical to the originals. When reproducing from a rebased revision, record the ID actually used.

After `bun install --frozen-lockfile`, run one command at a time.

| Command | Coverage |
| --- | --- |
| `bun scripts/measure-search-r3-870.ts --paired-search ../main` | Completion peaks and call times for ten curated pairs and five empty pairs with current indexes |
| `bun scripts/measure-search-r3-870.ts --paired-construct ../main` | Paired construct peaks for five live and ten frozen pairs, empty first query only |
| `bun scripts/measure-search-r3-870.ts --construct-phases` | Archive verification, compact replay, projection digest and store open in fresh children (#922). Add `--smoke` for a small fixture. |
| `bun scripts/measure-search-r3-870.ts` | Capture-size matrix with shared and stdio sessions, clear and locked |
| `bun scripts/measure-search-r3-870.ts --capture-phases` | Same capture matrix with fixed scoring time and per-call phase timers (#924) |
| `bun scripts/measure-search-r3-870.ts --capture-feasibility` | Check out `0a814fd` first for the isolated read and TEMP commit measurements (#924) |
| `bun scripts/measure-search-r3-870.ts --paired-capture ../tag ../paging` | Rotated comparison of three revisions using caller times (#924) |
| `bun scripts/measure-search-r3-870.ts --history` | Cumulative history matrix and separate placement proof probes |
| `bun scripts/measure-search-r3-870.ts --history --journal-only` | Live and frozen first calls only, with current indexes, from `aa56360` onward |
| `bun scripts/measure-search-r3-870.ts --curated-probe` | Full curated logs with small capture and no long history, synchronous method probes and, on the second pass, single-row increments |
| `bun scripts/measure-search-r3-870.ts --paired-catch-up ../main --trace` | Five fresh pairs per case, tagging only the head arm's large refreshes for phase timing (#923) |
| `bun scripts/measure-search-r3-870.ts --catch-up-detail` | Independent decoder and instrumented validation boundaries on the matching runtime (#923) |
| `bun scripts/measure-search-r3-870.ts --catch-up-detail --retention` | Isolated decoder controls, calibrated row size and live objects during refresh (#923) |
| `bun scripts/measure-search-r3-870.ts --paired-catch-up ../main` | Five uninstrumented release and candidate pairs per case (#923) |

Adding `--smoke` to the capture or history command selects a small functional check. The history output prints one JSON object per line. Phase tuples give the name, wall ms, peak MiB, peak-raised flag and shared-window flag, in that order.
