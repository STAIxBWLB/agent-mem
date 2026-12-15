# Placement sync memory across publications (#925)

Measurement only. No production code, CLI, policy, telemetry or live home changed. All homes are synthetic, every remote is a local bare repository, and the output carries measurements and content-free verification results.

## Reproduce

```sh
bun scripts/measure-placement-memory.ts --matrix --runs 3 --scenario equal-1x,equal-13x
bun scripts/measure-placement-memory.ts --matrix --runs 3 --total 1040 --scenario large-half-first,large-half-last,large-quarter-last,large-0.85-last
bun scripts/measure-placement-memory.ts --matrix --runs 3 --scenario baseline-22x20
bun scripts/measure-placement-memory.ts --matrix --runs 3 --no-sample --scenario baseline-22x20,equal-1x
```

`scripts/measure-placement-inventory.ts` without flags prints the same #450 first and unchanged comparisons followed by the home digest. With `--matrix` it forwards to the new harness. Both entry points keep printing the remaining runs after a failed verification and exit with status 1 if any run, outcome check or final comparison fails.

The commands above use the current harness. To reproduce the original workload shapes and checks in the raw data, use revision `9b423776291d`. Since `fd2c900`, `--total` must be a positive integer. The equal split distributes remaining rows one by one. A large-batch scenario rounds the designated batch once and divides the remaining rows among the other twelve realms in the same way. A scenario fails if the total cannot populate every project realm. The fixed baseline always uses 460 rows.

Each run builds its fixture in its own process (a placement home binds its own path, so a prepared home cannot be copied), then measures three passes, each in a fresh child: the first publication, an unchanged second pass, and one small update appended by a separate child. Neither the fixture builder nor an earlier pass can set a measured child's peak.

## Environment

- The matrix ran serially on one Linux host (`linux-x64`, kernel 6.8.0-147, 224 CPUs) through `dot remote run`. The first combined attempt lost its connection after the baseline on 2026-12-15. The recorded matrix used one scenario per invocation. No recorded run failed a check.
- Bun 1.4.4. Source revision: branch `perf/925-sync-memory` at `9b423776291d` (the mirror carries no Git history, so the harness records an empty revision there).
- Host load (1/5/15-minute loadavg at each invocation): 1.46 to 3.68 on 224 CPUs.
- Raw samples: [`placement-sync-memory-925.jsonl`](placement-sync-memory-925.jsonl), one JSON line per measured pass, per-run check line and per-scenario equivalence line.

## Counters

All memory values are MiB.

- `rss`: current resident set, `process.memoryUsage().rss`.
- `heap`: JS heap in use, `process.memoryUsage().heapUsed`.
- `peak` is the largest reading observed in the measured child through the end of the pass, including imports, close and GC. It excludes separate Git processes. Compare current RSS across publications to assess retention.
  - On Linux the harness reads `/proc/self/status` through `processImageRssKB("self")`. `VmHWM` covers the current process image and resets on exec. Raw `maxRSS` can retain a launcher's earlier peak. A missing or invalid image reading fails the pass, including a failed progress reading. A later kernel reading can be lower, so the harness keeps the highest observed value. A transient peak can still go unreported.
  - On macOS and other non-Linux systems Bun reports `process.resourceUsage().maxRSS` in KiB. The harness compares that high-water mark to `start.peak` before rounding. If it never rises, the pass carries `peakUncertain: true`. Exclude that peak from comparisons because the starting value might belong to the launcher. The flag leaves the sync outcome checks unchanged.
- Readings are taken at process start, after imports, after the store opens, at every sync progress phase entry, at every completed publication (from the package's own `SyncProgress` sink, the same reporter `scripts/bench-placement-sync.ts --phase-timer` uses), at return, after close and after `Bun.gc(true)`. The default run adds a 50 ms interval sampler. `--no-sample` drops only that sampler.
- Instrumentation overhead: with and without the sampler, the medians agree within run-to-run spread (baseline first pass peak 207.9 vs 204.5, wall 142 s vs 150 s; equal-1x first peak 364.4 vs 352.8, wall 302 s vs 308 s).

### Child peak checks (#940)

The [archived #925 matrix](placement-sync-memory-925.jsonl) used raw `maxRSS` on Linux. All 81 final peaks exceeded their own starting values by at least 120.1 MiB, so an inherited starting peak could not have set a reported final peak. The original readings and results are unchanged. Early phase readings can still reflect the launcher.

On 2026-12-15, Linux x86_64 and macOS arm64 each ran the following smoke test with Bun 1.4.4 at `d3c620a`. The comparison on each platform used the same fixture sizes with one run per scenario of the original harness from `e55d728`.

```sh
bun scripts/measure-placement-inventory.ts --matrix --runs 2 --total 26 --scenario equal-1x,equal-13x,large-half-last
```

First-pass publication counts were 1, 7 and 7 respectively. On each platform all 18 measured passes matched the original realm counts, publication counts and outcomes. The first and post-update digests matched the original for each scenario. Both summary checks passed throughout. All 18 final peaks exceeded their start values and covered every intermediate peak. Memory readings vary between runs.

Separate four-row controls checked attribution with sampling off.

- On Linux a launcher touched 192 MiB before executing the first-pass child. In that child raw `maxRSS` was 199.5 MiB, while `peak` rose from 22.9 to 93.8 MiB. A disposable test that made only the fourth image reading unavailable failed the pass as expected.
- On macOS a test preload held `maxRSS` at 192 MiB throughout the pass. The harness reported `peakUncertain: true`. Neither control changed a storage or sync path.

## Workloads

Rows are synthetic notes of `rowBytes` characters (1000 unless noted). Every fixture also publishes the user realm, so realms = project realms + 1. Source bytes are the canonical JSON of all captured rows.

| Scenario | Project realms x notes | Rows | Source bytes |
| --- | --- | --- | --- |
| baseline-22x20 (#450 default, 200-byte rows, 20 shared) | 22 x 20 | 460 | 226,300 |
| equal-1x | 1 x 2600 | 2600 | 3,359,200 |
| equal-13x | 13 x 200 | 2600 | 3,359,200 |
| large-half-first / -last (`--total 1040`) | 1 x 520 + 12 x 43 | 1036 | 1,338,512 |
| large-quarter-last (`--total 1040`) | 1 x 260 + 12 x 65 | 1040 | 1,343,680 |
| large-0.85-last (`--total 1040`) | 1 x 884 + 12 x 13 | 1040 | 1,343,680 |

The batch-size scenarios requested 1040 rows because a 2600-row thirteen-realm first pass takes about 27 minutes per run. In the recorded half-size scenarios, rounding each of the twelve smaller realms to 43 left four rows out. The corrected split is 520 + 4 x 44 + 8 x 43 = 1040. The table retains the measured 1036 rows. The two equal-volume scenarios at 2600 rows are unaffected. `large-half-middle` was not run because publication order does not follow the fixture index (finding 4).

## Results

Median [range] of three fresh processes, sampler on. Publications is the inventory's publication count (realms are grouped into publications).

### First pass

| Scenario | Publications | Wall s | Peak | RSS at return | RSS after GC | Heap at return |
| --- | --- | --- | --- | --- | --- | --- |
| baseline-22x20 | 12 | 142 [142-149] | 207.9 [204.5-209.5] | 194.3 [188.5-201.2] | 168.5 [129.7-172.3] | 28-45 |
| equal-1x | 1 | 302 [297-310] | 364.4 [345.0-378.7] | 357.5 [338.4-364.5] | 205.2 [182.7-213.7] | 91-102 |
| equal-13x | 7 | 1624 [1606-1631] | 332.7 [321.9-342.9] | 276.9 [267.0-310.7] | 218.8 [216.8-225.0] | 38-69 |
| large-half-first | 7 | 353 [351-358] | 268.1 [257.6-283.5] | 227.9 [218.4-239.0] | 174.4 [169.4-178.4] | |
| large-half-last | 7 | 272 [271-273] | 253.5 [244.5-256.7] | 227.7 [223.7-234.4] | 141.9 [139.2-184.0] | |
| large-quarter-last | 7 | 301 [301-322] | 246.1 [243.6-248.3] | 217.0 [208.2-224.9] | 138.0 [134.8-149.2] | |
| large-0.85-last | 7 | 241 [238-252] | 245.6 [240.0-254.0] | 226.8 [218.4-230.4] | 137.9 [136.4-185.8] | |

### Unchanged pass and one small update

| Scenario | No-change wall s | No-change peak | Update wall s | Update peak |
| --- | --- | --- | --- | --- |
| baseline-22x20 | 3.8 | 163.7 [146.7-166.8] | 5.3 | 180.3 [170.6-180.8] |
| equal-1x | 3.0 | 321.9 [320.5-336.9] | 7.3 | 408.1 [402.5-409.1] |
| equal-13x | 6.4 | 253.6 [253.5-284.7] | 7.8 | 310.0 [298.9-322.4] |
| large-* (four scenarios) | 3.3-3.5 | 190-217 | 4.3-5.1 | 200-237 |

### RSS after each completed publication (first pass, one run each)

| Scenario | After publication 1, 2, ... |
| --- | --- |
| baseline-22x20 | 113, 145, 148, 147, 160, 177, 175, 173, 170, 186, 192, 189 |
| equal-13x | 153, 207, 235, 248, 244, 248, 311 |
| large-half-first | 109, 157, 166, 182, 184, 192, 218 |
| large-0.85-last | 89, 241, 202, 210, 212, 220, 230 |

JS heap at the same points stays between 13 and 100 MiB with no upward trend (raw `marks` in the data file); after `Bun.gc(true)` RSS falls 25 to 150 MiB.

### Phase attribution (first pass)

Summing RSS increases between consecutive readings by the phase they fall in: equal-1x gains most in `source-capture` (101-110 MiB), then `acknowledgment`, `journal` and `import`; equal-13x and baseline gain most in `journal` (84-156) and `acknowledgment` (44-158). Wall time is dominated by `journal` and `acknowledgment` in every scenario: 117 s + 181 s for equal-1x, 790 s + 815 s for equal-13x, 65 s + 65 s for baseline.

### Checks (AC3)

All 27 recorded runs passed the original checks. The first pass committed every realm. The unchanged pass committed none. The update committed two realms and marked the rest `not-needed`. The original harness compared sorted counts without ref names. Its `equivalentFinalRecords` field compared first-pass counts across runs, and a failed Git inspection could have produced an empty summary. The publication counts in the table came from the recorded first passes. The original matrix was not rerun.

The current harness checks two independent properties.

- A fresh fixture has no retained reservation. The first pass must report exactly `ceil(realms / 2)` publications because `placementInventoryBatches` groups realms in pairs, including the user realm. That gives one publication for `equal-1x`, seven for each thirteen-project scenario and twelve for `baseline-22x20`. The scenario summary reports the common first-pass count in `publications` and sets `consistentPublications` to true only when every run passes the first-pass checks and agrees on the count. Otherwise the count is null and the matrix exits 1.
- `firstDigest` and `finalDigest` are SHA-256 hashes of JSON arrays of `[ref name, published row count]` pairs sorted by ref name. The user ref is fixed and each project ref depends on its project key. This keeps the comparison stable across fixture homes with different machine identities and timestamps. Moving a count to another ref changes the digest. Changes inside rows that preserve every ref's count are outside this check.

The unchanged pass must preserve the first digest and the update must change it. The harness fails a run if any Git inspection fails or finds no ref. It compares `finalDigest` **after the update** across passing runs and requires all runs to pass for `equivalentFinalRecords` to be true. A failed comparison exits 1.

To exercise both checks on small fixtures, run `bun scripts/measure-placement-inventory.ts --matrix --runs 2 --total 14 --scenario equal-1x,equal-13x`. Check both summary flags and the first-pass counts of one and seven publications respectively.

### Earlier smoke checks

These checks used the intermediate harness with post-update counts. They predate the ref-name and publication-count checks.

Both runs of `bun scripts/measure-placement-memory.ts --matrix --runs 2 --scenario baseline-22x20` passed all three checks on macOS arm64 with Bun 1.4.4. Each ended with a first-pass digest of 23 refs at 20 records and a post-update digest of 23 refs with one ref at 21 (the update note). The post-update digests were equal across runs (`equivalentFinalRecords: true`).

Additional functional checks at `fd2c900` used Bun 1.4.4 on Linux x86_64. These checks are separate from the memory matrix.

- `bun scripts/measure-placement-inventory.ts --matrix --runs 1 --total 27 --scenario equal-1x,equal-13x,large-half-last --sample-ms 20` captured 27 rows and 34,884 bytes in each fixture. All three checks passed per scenario. Each remote contained 27 records before the update and 28 afterward.
- `bun scripts/measure-placement-memory.ts --matrix --runs 2 --total 4 --scenario equal-1x --no-sample` produced matching final counts of five records.
- With Git absent from the test PATH, both entry points reported both failures, printed `equivalentFinalRecords: false` and exited 1. With `--runs 1 --total 4 --scenario equal-13x,equal-1x`, the forwarding path reported the impossible split, finished the valid scenario and still exited 1.

## Findings

1. **Not reproduced within the tested bounds.** Up to 2600 rows, 3.4 MB of source and 23 realms (12 publications), no process exceeded 410 MiB. The macOS observation (928 MiB and 2.02 GiB samples on an operational 13-publication home) is a separate observation on a different platform and home size and is not compared to these numbers.
2. **Equal bytes, different partitioning.** Thirteen realms reach a similar or slightly lower peak than one realm (333 vs 364) but take 5.4x the wall time (1624 s vs 302 s). Journal and acknowledgment time per publication grows with the publication number (equal-13x: about 108 s for the fourth publication up to about 248 s for the seventh).
3. **RSS grows across publications.** RSS after completed publications rises overall (baseline 113 to 189, equal-13x 153 to 311), even on the unchanged pass (baseline 98 to 150). The sampled JS heap shows no comparable trend. Native allocations and allocator reuse need separate measurements to explain the difference.
4. **One large batch.** With 1036 to 1040 rows, a single realm holding 25 to 85 percent of the rows gave median peaks of 246 to 268 MiB. The jump appears at the publication that contains the large realm, and the RSS after it stays near that level for the remaining publications. The placement plan published the large realm second in the `-last` fixtures, so the `first`/`last` suffix identifies the project index only.

## Limits

- One Linux host, three runs per scenario, synthetic rows with plain ASCII text (mem:c390a851 notes that plain-ASCII fixtures overstate screen speedups on real capture).
- No scenario approaches the size of the observed home; a 2600-row thirteen-realm first pass already takes about 27 minutes, so larger shapes need a longer budget or a narrower harness.
- Readings at phase boundaries miss intra-phase peaks; the 50 ms sampler narrows the gap but does not close it: across the 63 sampled passes, `peak` exceeds `sampledRssMax` by 0 to 21.9 MiB, so short peaks between samples remain.

## Recommendation (AC4)

No production change is justified by these numbers. The smallest next measurement is attribution of the per-publication native growth (finding 3): rerun `equal-13x` with the journal and acknowledgment phases split by native consumer (SQLite page cache via its status counters, Git child processes, allocator statistics) on the same host, and add one scaled shape (for example 13 x 1000 rows) with a longer run budget to see whether RSS after each publication keeps rising linearly. Separately, the superlinear journal and acknowledgment wall time per publication (finding 2) is a candidate for its own measured issue. A threshold or optimization should wait for review of that attribution; a cross-platform regression should not be inferred from this single-host run.
