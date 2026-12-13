# #878 corrected due-run measurement on main 46f2840 (after #892)

Harness: test/perf/placement-due-progress.ts at this commit, run once under `dot admit` (3 repeats of each scenario, 2026-12-13, Apple Silicon Mac, Bun 1.4.4, 1-minute load 3.9-8.0). Isolated homes, local bare Git remote, production 30 s deadline; the fixture-only `--force` skips the schedule wait only. 25 project realms plus the user realm (13 pairs), 16 measured writer roots (the package plus 15 synthetic installs of 290 x 12 KB files). Synthetic data; not a live-home estimate.

Reading the columns:
- **canonical pairs / cumulative:** each run is mapped to canonical pairs (user first, then key-hash order, two per pair). Cumulative counts the canonical pairs that any run of the scenario confirmed.
- **resumed pair:** a retained reservation that ran first.
- **s per publication with an outcome:** run time divided by the publications that ended with an outcome other than not-run. A pair that started and was stopped before it had an outcome is not counted, so the value is an upper bound on the cost per publication.
- **revalidated / cache hits:** whether a confirmed pair evaluated policy rows (revalidated) or not (no-op cache hit).
- **phase seconds:** time between progress events, charged to the earlier event's phase.

**Bound on the phase columns.** Writer measurement also runs inside later phases (the capture re-check), so `wv` is the writer-verification phase only, not all writer work. Fence checks are interleaved with plan, journal and publication and cannot be separated from the phase they guard. Proofs are the run's complete and fence proof counts.

## Summary (3 repeats each)
- **cold** (empty remote, due runs only): cumulative coverage after 8 runs was 9, 10 and 10 of 13; no run returned ok. After each repeat's first run, 15 pairs were newly confirmed (5+5+5). About half (8) came from a resumed pair that ran first; the other 7 came from cheaper no-op or cache-hit pairs leaving time for new ones (for example cold #2 and #3, due 2 added two pairs and due 3 one, with no resumed pair).
- **warm** (after a plain sync): every repeat reached 9, then 10, then 10 of 13 and stopped. Each run restarts at pair 1 and spends about 3.0 s per cache-hit pair (policy 0 s). Pairs 11-13 are never reached.
- **writer+1** (one more verified writer root, renewed): after 8 runs, 10, 10 and 10 of 13. Pairs 11-13 are never reached.
- **entries2048** (1,800+ empty project directories up to the 2,048-entry cap, #892): every repeat reached 10 of 13 and no more. The directory snapshot adds no visible cost; the stop is the same fixed per-pair cost.
- **plain control** after the cold attempts took 48-53 s; **cold plain** took 82-85 s. Both are ok.
- **Where a warm run's 30 s goes:**

  | Phase | Seconds |
  |---|---:|
  | Remote verification (local Git fetch and ls-remote checks) | 15 |
  | Writer verification | 8.7 |
  | Source capture | 6 |
  | Policy, plan and push | about 0 |

  Remote verification and writer measurement dominate the fixed per-pair cost. Cache hits do not remove them.

Conclusion: on this shape no mechanism guarantees progress. Cold runs move by resuming a stopped pair (about half the new pairs) or by spending less time on already confirmed pairs (the rest), and a warm, changed-writer or 2,048-entry home never reaches the last pairs within the due deadline. The reviewed due-only `nextPair` rotation would give eventual coverage. Lowering the per-pair remote-verification cost is a separate lever, to be measured on its own before any change.

# #878 due-run progress on main, 25 project realms + user, 16 writer roots (15 synthetic x 290 files x 12288 B), 3 repeats, Bun 1.4.4, 2026-12-13T17:27:31.209Z
Canonical pairs: C committed, N not-needed, . not-run, ? unknown, F failed; one character per canonical pair (user first, then key-hash order). Resumed pair: a retained reservation that ran first. Cumulative: canonical pairs confirmed by any run of this scenario. load1: 1-minute load average at the start of the run.

| scenario | run | load1 | ms | ok | pairs done | new | cumulative | canonical pairs | resumed pair | revalidated | cache hits | failures | lastOkAt | stop | s per publication with an outcome | phase s wv/rv/cap/pol/plan/jrnl/push | proofs complete/fence |
|---|---|---:|---:|---|---:|---:|---:|---|---|---:|---:|---:|---|---|---:|---|---|
| cold #1 | due 1 | 6.7 | 30506 | false | 4/13 | 4 | 4/13 | `CCCC?........` | - | 4 | 0 | 1 | none | stopped/publication | 6.1 | 4.4/3.9/1.8/1.6/8.9/1.4/8.1 | 69/1689 |
| cold #1 | due 2 | 6.5 | 30354 | false | 6/13 | 2 | 6/13 | `NNNNCC?......` | 5 | 6 | 0 | 1 | none | stopped/publication-plan | 4.3 | 6.4/9.0/2.6/2.5/4.8/0.5/4.2 | 61/904 |
| cold #1 | due 3 | 6.8 | 30448 | false | 6/13 | 0 | 6/13 | `NNNNNN?......` | - | 6 | 0 | 1 | none | stopped/journal | 4.3 | 7.5/13.0/3.0/2.9/3.7/0.2/0.0 | 53/777 |
| cold #1 | due 4 | 7.2 | 30332 | false | 6/13 | 1 | 7/13 | `NNNNN.C......` | 7 | 6 | 0 | 1 | none | stopped/remote-verification | 5.1 | 7.5/11.1/2.5/2.3/3.7/0.3/2.5 | 50/681 |
| cold #1 | due 5 | 8.0 | 30272 | false | 7/13 | 0 | 7/13 | `NNNNNNN?.....` | - | 2 | 5 | 1 | none | stopped/publication | 3.8 | 7.4/12.9/5.0/1.0/2.8/0.4/0.5 | 52/995 |
| cold #1 | due 6 | 7.7 | 30240 | false | 7/13 | 1 | 8/13 | `NNNNNN.C.....` | 8 | 7 | 0 | 1 | none | stopped/remote-verification | 4.3 | 7.0/11.8/2.6/2.3/3.6/0.2/2.5 | 57/679 |
| cold #1 | due 7 | 7.5 | 30243 | false | 8/13 | 0 | 8/13 | `NNNNNNNN?....` | - | 2 | 6 | 1 | none | stopped/publication | 3.4 | 7.4/12.9/4.6/1.0/2.8/0.4/0.9 | 58/1104 |
| cold #1 | due 8 | 7.2 | 30230 | false | 8/13 | 1 | 9/13 | `NNNNNNN.C....` | 9 | 8 | 0 | 1 | none | stopped/remote-verification | 3.8 | 7.3/11.9/2.7/2.6/3.4/0.2/2.0 | 63/754 |
| cold #1 | plain control | 5.6 | 53243 | true | 13/13 | 13 | 13/13 | `NNNNNNNNNCCCC` | - | 6 | 7 | 0 | set | - | 4.1 | 10.3/16.0/5.9/1.8/9.1/1.8/8.1 | 105/2693 |
| warm #1 | due 1 | 6.0 | 30239 | false | 9/13 | 9 | 9/13 | `NNNNNNNNN....` | - | 9 | 0 | 1 | set | stopped/remote-verification | 3.4 | 7.7/13.9/2.9/2.7/2.7/0.0/0.0 | 66/834 |
| warm #1 | due 2 | 6.3 | 30651 | false | 10/13 | 1 | 10/13 | `NNNNNNNNNN...` | - | 1 | 9 | 1 | set | stopped/artifact-construction | 3.1 | 8.4/15.6/5.6/0.6/0.3/0.0/0.0 | 58/890 |
| warm #1 | due 3 | 6.9 | 30222 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/writer-verification | 3.0 | 8.7/15.1/6.3/0.0/0.0/0.0/0.0 | 51/814 |
| writer+1 #1 | due 1 | 6.7 | 30260 | false | 8/13 | 8 | 8/13 | `NNNNNNNN.....` | - | 8 | 0 | 1 | set | stopped/artifact-construction | 3.8 | 7.6/13.4/3.2/3.0/2.9/0.0/0.0 | 62/763 |
| writer+1 #1 | due 2 | 6.0 | 30251 | false | 9/13 | 1 | 9/13 | `NNNNNNNNN....` | - | 1 | 8 | 1 | set | stopped/remote-verification | 3.4 | 8.8/15.0/5.4/0.4/0.5/0.0/0.0 | 50/805 |
| writer+1 #1 | due 3 | 4.8 | 30242 | false | 9/13 | 0 | 9/13 | `NNNNNNNNN....` | - | 0 | 9 | 1 | set | stopped/artifact-construction | 3.4 | 8.5/15.3/5.8/0.3/0.0/0.0/0.0 | 51/804 |
| writer+1 #1 | due 4 | 4.4 | 30579 | false | 9/13 | 0 | 9/13 | `NNNNNNNNN....` | - | 0 | 9 | 1 | set | stopped/artifact-construction | 3.4 | 8.7/15.2/6.1/0.3/0.0/0.0/0.0 | 51/804 |
| writer+1 #1 | due 5 | 4.8 | 30356 | false | 9/13 | 0 | 9/13 | `NNNNNNNNN....` | - | 0 | 9 | 1 | set | stopped/source-capture | 3.4 | 9.0/15.2/6.0/0.0/0.0/0.0/0.0 | 48/803 |
| writer+1 #1 | due 6 | 5.2 | 30250 | false | 9/13 | 0 | 9/13 | `NNNNNNNNN....` | - | 0 | 9 | 1 | set | stopped/source-capture | 3.4 | 8.8/15.3/5.9/0.0/0.0/0.0/0.0 | 48/803 |
| writer+1 #1 | due 7 | 5.2 | 30448 | false | 10/13 | 1 | 10/13 | `NNNNNNNNNN...` | - | 1 | 9 | 1 | set | stopped/writer-verification | 3.0 | 8.9/14.9/5.8/0.4/0.4/0.0/0.0 | 53/817 |
| writer+1 #1 | due 8 | 4.8 | 30184 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/writer-verification | 3.0 | 9.3/14.8/5.9/0.0/0.0/0.0/0.0 | 52/826 |
| entries2048 #1 | due 1 | 4.3 | 30428 | false | 8/13 | 8 | 8/13 | `NNNNNNNN.....` | - | 8 | 0 | 1 | set | stopped/source-capture | 3.8 | 7.7/13.6/3.4/2.8/2.7/0.0/0.0 | 59/762 |
| entries2048 #1 | due 2 | 4.0 | 30330 | false | 9/13 | 1 | 9/13 | `NNNNNNNNN....` | - | 1 | 8 | 1 | set | stopped/remote-verification | 3.4 | 8.6/15.3/5.6/0.4/0.3/0.0/0.0 | 50/787 |
| entries2048 #1 | due 3 | 4.8 | 30251 | false | 10/13 | 1 | 10/13 | `NNNNNNNNNN...` | - | 1 | 9 | 1 | set | stopped/writer-verification | 3.0 | 8.5/15.0/5.9/0.3/0.3/0.0/0.0 | 53/821 |
| entries2048 #1 | due 4 | 5.1 | 30343 | false | 9/13 | 0 | 10/13 | `NNNNNNNNN....` | - | 0 | 9 | 1 | set | stopped/source-capture | 3.4 | 8.6/15.3/6.2/0.0/0.0/0.0/0.0 | 48/803 |
| entries2048 #1 | due 5 | 5.1 | 30201 | false | 9/13 | 0 | 10/13 | `NNNNNNNNN....` | - | 0 | 9 | 1 | set | stopped/writer-verification | 3.4 | 8.7/15.5/5.9/0.0/0.0/0.0/0.0 | 47/734 |
| entries2048 #1 | due 6 | 6.0 | 30249 | false | 9/13 | 0 | 10/13 | `NNNNNNNNN....` | - | 0 | 9 | 1 | set | stopped/remote-verification | 3.4 | 8.7/15.7/5.7/0.0/0.0/0.0/0.0 | 48/802 |
| entries2048 #1 | due 7 | 4.5 | 30179 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 1 | 9 | 1 | set | stopped/writer-verification | 3.0 | 8.5/14.9/5.9/0.3/0.3/0.0/0.0 | 53/821 |
| entries2048 #1 | due 8 | 4.3 | 30229 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/remote-verification | 3.0 | 8.9/15.1/6.1/0.0/0.0/0.0/0.0 | 52/834 |
| cold #2 | due 1 | 5.3 | 30669 | false | 5/13 | 5 | 5/13 | `CCCCC........` | - | 5 | 0 | 1 | none | stopped/remote-verification | 6.1 | 5.0/4.0/1.6/1.5/7.9/1.2/8.8 | 72/1726 |
| cold #2 | due 2 | 4.1 | 30299 | false | 7/13 | 2 | 7/13 | `NNNNNCC......` | - | 7 | 0 | 1 | none | stopped/artifact-construction | 4.3 | 6.2/9.3/2.7/2.5/5.2/0.6/3.7 | 68/1285 |
| cold #2 | due 3 | 4.2 | 30366 | false | 8/13 | 1 | 8/13 | `NNNNNNNC.....` | - | 8 | 0 | 1 | none | stopped/artifact-construction | 3.8 | 7.0/11.4/2.9/2.7/4.0/0.3/1.9 | 68/1079 |
| cold #2 | due 4 | 4.5 | 30305 | false | 8/13 | 0 | 8/13 | `NNNNNNNN?....` | - | 8 | 0 | 1 | none | stopped/publication | 3.4 | 7.0/12.4/3.0/2.7/4.5/0.4/0.2 | 69/1111 |
| cold #2 | due 5 | 5.8 | 30285 | false | 8/13 | 1 | 9/13 | `NNNNNNN.C....` | 9 | 8 | 0 | 1 | none | stopped/writer-verification | 3.8 | 7.1/11.9/2.9/2.7/3.5/0.2/2.0 | 62/722 |
| cold #2 | due 6 | 5.2 | 30227 | false | 9/13 | 0 | 9/13 | `NNNNNNNNN?...` | - | 2 | 7 | 1 | none | stopped/artifact-construction | 3.0 | 7.9/14.0/4.9/1.0/1.9/0.4/0.0 | 59/1094 |
| cold #2 | due 7 | 4.9 | 30226 | false | 8/13 | 1 | 10/13 | `NNNNNNN..C...` | 10 | 8 | 0 | 1 | none | stopped/remote-verification | 3.8 | 7.0/12.3/2.6/2.5/3.5/0.2/2.1 | 64/843 |
| cold #2 | due 8 | 4.3 | 30178 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 3 | 7 | 1 | none | stopped/writer-verification | 3.0 | 8.5/14.5/4.9/1.0/1.1/0.0/0.0 | 57/827 |
| cold #2 | plain control | 4.8 | 48193 | true | 13/13 | 13 | 13/13 | `NNNNNNNNNNCCC` | - | 3 | 10 | 0 | set | - | 3.7 | 10.0/16.3/6.2/0.9/6.8/1.5/6.3 | 92/2301 |
| warm #2 | due 1 | 4.6 | 30221 | false | 9/13 | 9 | 9/13 | `NNNNNNNNN....` | - | 9 | 0 | 1 | set | stopped/remote-verification | 3.4 | 7.8/13.6/3.0/2.8/2.9/0.0/0.0 | 65/814 |
| warm #2 | due 2 | 4.5 | 30548 | false | 10/13 | 1 | 10/13 | `NNNNNNNNNN...` | - | 1 | 9 | 1 | set | stopped/artifact-construction | 3.1 | 8.4/15.5/5.4/0.6/0.3/0.0/0.0 | 58/890 |
| warm #2 | due 3 | 4.4 | 30229 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/remote-verification | 3.0 | 8.8/15.6/5.6/0.0/0.0/0.0/0.0 | 52/862 |
| writer+1 #2 | due 1 | 4.3 | 30349 | false | 8/13 | 8 | 8/13 | `NNNNNNNN?....` | - | 8 | 0 | 1 | set | stopped/publication-plan | 3.4 | 7.5/13.3/3.2/3.1/3.0/0.0/0.0 | 63/767 |
| writer+1 #2 | due 2 | 4.3 | 30371 | false | 10/13 | 2 | 10/13 | `NNNNNNNNNN...` | - | 2 | 8 | 1 | set | stopped/writer-verification | 3.0 | 8.6/14.7/5.6/0.7/0.6/0.0/0.0 | 54/822 |
| writer+1 #2 | due 3 | 4.5 | 30220 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/remote-verification | 3.0 | 9.0/15.3/5.7/0.0/0.0/0.0/0.0 | 52/854 |
| writer+1 #2 | due 4 | 4.3 | 30224 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/remote-verification | 3.0 | 9.0/15.2/5.9/0.0/0.0/0.0/0.0 | 52/848 |
| writer+1 #2 | due 5 | 4.6 | 30230 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/remote-verification | 3.0 | 9.0/15.2/5.8/0.0/0.0/0.0/0.0 | 52/854 |
| writer+1 #2 | due 6 | 4.7 | 30237 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/remote-verification | 3.0 | 8.8/15.5/5.7/0.0/0.0/0.0/0.0 | 53/869 |
| writer+1 #2 | due 7 | 5.3 | 30217 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/remote-verification | 3.0 | 8.8/15.5/5.8/0.0/0.0/0.0/0.0 | 53/871 |
| writer+1 #2 | due 8 | 5.3 | 30220 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/remote-verification | 3.0 | 8.8/15.3/5.9/0.0/0.0/0.0/0.0 | 52/852 |
| entries2048 #2 | due 1 | 6.0 | 30289 | false | 9/13 | 9 | 9/13 | `NNNNNNNNN....` | - | 9 | 0 | 1 | set | stopped/writer-verification | 3.4 | 7.6/13.2/3.4/3.1/2.9/0.0/0.0 | 64/776 |
| entries2048 #2 | due 2 | 5.8 | 30219 | false | 10/13 | 1 | 10/13 | `NNNNNNNNNN...` | - | 1 | 9 | 1 | set | stopped/writer-verification | 3.0 | 8.9/14.6/5.9/0.3/0.3/0.0/0.0 | 54/831 |
| entries2048 #2 | due 3 | 5.2 | 30225 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/writer-verification | 3.0 | 8.5/15.3/6.3/0.0/0.0/0.0/0.0 | 51/812 |
| entries2048 #2 | due 4 | 4.9 | 30232 | false | 9/13 | 0 | 10/13 | `NNNNNNNNN....` | - | 0 | 9 | 1 | set | stopped/remote-verification | 3.4 | 8.9/14.9/6.2/0.0/0.0/0.0/0.0 | 47/761 |
| entries2048 #2 | due 5 | 5.2 | 30368 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 1 | 9 | 1 | set | stopped/remote-verification | 3.0 | 8.8/14.9/5.8/0.3/0.3/0.0/0.0 | 54/833 |
| entries2048 #2 | due 6 | 5.0 | 30228 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/remote-verification | 3.0 | 8.8/15.2/6.0/0.0/0.0/0.0/0.0 | 52/842 |
| entries2048 #2 | due 7 | 4.8 | 30407 | false | 9/13 | 0 | 10/13 | `NNNNNNNNN....` | - | 0 | 9 | 1 | set | stopped/source-capture | 3.4 | 8.6/15.3/6.4/0.0/0.0/0.0/0.0 | 49/803 |
| entries2048 #2 | due 8 | 4.4 | 30250 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 1 | 9 | 1 | set | stopped/writer-verification | 3.0 | 8.8/14.6/5.9/0.4/0.4/0.0/0.0 | 54/831 |
| cold #3 | due 1 | 3.9 | 30568 | false | 5/13 | 5 | 5/13 | `CCCCC........` | - | 5 | 0 | 1 | none | stopped/remote-verification | 6.1 | 5.0/3.8/1.6/1.5/7.9/1.2/8.9 | 72/1726 |
| cold #3 | due 2 | 4.7 | 30342 | false | 7/13 | 2 | 7/13 | `NNNNNCC......` | - | 7 | 0 | 1 | none | stopped/writer-verification | 4.3 | 6.3/8.9/2.5/2.3/5.4/0.7/4.0 | 64/1237 |
| cold #3 | due 3 | 6.0 | 30291 | false | 8/13 | 1 | 8/13 | `NNNNNNNC.....` | - | 8 | 0 | 1 | none | stopped/remote-verification | 3.8 | 7.2/11.2/2.7/2.4/4.2/0.4/2.0 | 65/1049 |
| cold #3 | due 4 | 6.2 | 30625 | false | 8/13 | 0 | 8/13 | `NNNNNNNN?....` | - | 8 | 0 | 1 | none | stopped/journal | 3.4 | 7.4/12.8/3.2/2.9/3.9/0.2/0.0 | 65/985 |
| cold #3 | due 5 | 5.7 | 30245 | false | 8/13 | 1 | 9/13 | `NNNNNNN.C....` | 9 | 8 | 0 | 1 | none | stopped/remote-verification | 3.8 | 7.3/11.7/2.6/2.5/3.6/0.3/2.1 | 63/836 |
| cold #3 | due 6 | 5.7 | 30249 | false | 9/13 | 0 | 9/13 | `NNNNNNNNN?...` | - | 2 | 7 | 1 | none | stopped/artifact-construction | 3.0 | 8.0/14.0/4.9/0.9/2.0/0.4/0.0 | 59/1097 |
| cold #3 | due 7 | 5.4 | 30226 | false | 8/13 | 1 | 10/13 | `NNNNNNN..C...` | 10 | 8 | 0 | 1 | none | stopped/remote-verification | 3.8 | 7.1/12.2/2.6/2.5/3.4/0.2/2.0 | 63/834 |
| cold #3 | due 8 | 5.9 | 30244 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 3 | 7 | 1 | none | stopped/writer-verification | 3.0 | 8.6/14.7/4.9/0.9/1.0/0.0/0.0 | 58/841 |
| cold #3 | plain control | 5.4 | 49013 | true | 13/13 | 13 | 13/13 | `NNNNNNNNNNCCC` | - | 3 | 10 | 0 | set | - | 3.8 | 10.1/17.0/6.5/0.9/6.5/1.5/6.3 | 92/2301 |
| warm #3 | due 1 | 4.9 | 30223 | false | 9/13 | 9 | 9/13 | `NNNNNNNNN....` | - | 9 | 0 | 1 | set | stopped/remote-verification | 3.4 | 8.0/13.5/2.9/2.7/2.9/0.0/0.0 | 65/802 |
| warm #3 | due 2 | 5.8 | 30227 | false | 10/13 | 1 | 10/13 | `NNNNNNNNNN...` | - | 1 | 9 | 1 | set | stopped/remote-verification | 3.0 | 8.5/15.5/5.4/0.3/0.3/0.0/0.0 | 54/861 |
| warm #3 | due 3 | 5.3 | 30244 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/remote-verification | 3.0 | 8.8/15.5/5.7/0.0/0.0/0.0/0.0 | 52/844 |
| writer+1 #3 | due 1 | 5.5 | 30263 | false | 8/13 | 8 | 8/13 | `NNNNNNNN.....` | - | 8 | 0 | 1 | set | stopped/remote-verification | 3.8 | 7.9/13.5/3.0/2.8/2.9/0.0/0.0 | 58/738 |
| writer+1 #3 | due 2 | 5.4 | 30249 | false | 9/13 | 1 | 9/13 | `NNNNNNNNN....` | - | 1 | 8 | 1 | set | stopped/remote-verification | 3.4 | 8.5/15.4/5.4/0.3/0.4/0.0/0.0 | 50/795 |
| writer+1 #3 | due 3 | 5.9 | 30204 | false | 10/13 | 1 | 10/13 | `NNNNNNNNNN...` | - | 1 | 9 | 1 | set | stopped/writer-verification | 3.0 | 8.7/14.9/5.8/0.4/0.3/0.0/0.0 | 53/819 |
| writer+1 #3 | due 4 | 6.4 | 30484 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/writer-verification | 3.0 | 8.7/15.4/6.2/0.0/0.0/0.0/0.0 | 51/812 |
| writer+1 #3 | due 5 | 6.5 | 30543 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/writer-verification | 3.1 | 8.9/15.3/6.1/0.0/0.0/0.0/0.0 | 50/812 |
| writer+1 #3 | due 6 | 6.2 | 30188 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/writer-verification | 3.0 | 8.8/15.1/6.1/0.0/0.0/0.0/0.0 | 51/816 |
| writer+1 #3 | due 7 | 6.2 | 30227 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/writer-verification | 3.0 | 9.0/15.1/6.0/0.0/0.0/0.0/0.0 | 52/826 |
| writer+1 #3 | due 8 | 5.4 | 30244 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/writer-verification | 3.0 | 9.2/15.0/5.9/0.0/0.0/0.0/0.0 | 52/826 |
| entries2048 #3 | due 1 | 5.5 | 30230 | false | 8/13 | 8 | 8/13 | `NNNNNNNN.....` | - | 8 | 0 | 1 | set | stopped/remote-verification | 3.8 | 7.8/13.0/3.2/3.0/3.0/0.0/0.0 | 58/722 |
| entries2048 #3 | due 2 | 6.2 | 30248 | false | 9/13 | 1 | 9/13 | `NNNNNNNNN....` | - | 1 | 8 | 1 | set | stopped/remote-verification | 3.4 | 8.7/15.0/5.6/0.4/0.4/0.0/0.0 | 50/789 |
| entries2048 #3 | due 3 | 6.4 | 30241 | false | 9/13 | 0 | 9/13 | `NNNNNNNNN....` | - | 0 | 9 | 1 | set | stopped/remote-verification | 3.4 | 8.9/14.9/6.2/0.0/0.0/0.0/0.0 | 47/763 |
| entries2048 #3 | due 4 | 6.2 | 30232 | false | 9/13 | 0 | 9/13 | `NNNNNNNNN....` | - | 0 | 9 | 1 | set | stopped/artifact-construction | 3.4 | 8.4/15.3/6.0/0.3/0.1/0.0/0.0 | 51/805 |
| entries2048 #3 | due 5 | 5.6 | 30493 | false | 10/13 | 1 | 10/13 | `NNNNNNNNNN...` | - | 1 | 9 | 1 | set | stopped/writer-verification | 3.0 | 8.8/14.9/5.9/0.3/0.3/0.0/0.0 | 53/817 |
| entries2048 #3 | due 6 | 5.4 | 30228 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/writer-verification | 3.0 | 8.6/15.0/6.5/0.0/0.0/0.0/0.0 | 51/812 |
| entries2048 #3 | due 7 | 5.4 | 30198 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/writer-verification | 3.0 | 8.5/15.2/6.3/0.0/0.0/0.0/0.0 | 51/812 |
| entries2048 #3 | due 8 | 5.4 | 30181 | false | 10/13 | 0 | 10/13 | `NNNNNNNNNN...` | - | 0 | 10 | 1 | set | stopped/writer-verification | 3.0 | 8.7/15.0/6.2/0.0/0.0/0.0/0.0 | 51/825 |
| cold plain #1 | plain | 6.2 | 83349 | true | 13/13 | 13 | 13/13 | `CCCCCCCCCCCCC` | - | 13 | 0 | 0 | set | - | 6.4 | 10.7/9.9/4.3/4.0/23.8/4.5/25.6 | 182/5344 |
| cold plain #2 | plain | 6.5 | 85095 | true | 13/13 | 13 | 13/13 | `CCCCCCCCCCCCC` | - | 13 | 0 | 0 | set | - | 6.5 | 10.9/9.9/4.4/4.1/25.0/4.8/25.6 | 182/5344 |
| cold plain #3 | plain | 6.6 | 82582 | true | 13/13 | 13 | 13/13 | `CCCCCCCCCCCCC` | - | 13 | 0 | 0 | set | - | 6.4 | 10.6/9.6/4.1/4.0/24.0/4.4/25.4 | 182/5344 |
