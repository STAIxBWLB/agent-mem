# #878 due-run progress on main b578a1d

**Superseded reading (2026-12-13 review).** This first table is kept as recorded, but its `per publication` column and `newly reached` count use the position inside each run, not the canonical pair. A retained (resumed) reservation runs first, so a leading `C` after cold run 1 is the resumed pair. Mapped to canonical pairs, the cold runs give cumulative coverage 4, 5, 6, 7, 8, 8, 9, 9 of 13, and the plain control agrees (nine pairs done, four committed). The cold runs advanced, mostly because a publication stopped midway is resumed first. The conclusion that holds: no mechanism guarantees progress. The warm and writer+1 rows have no resumed pair and never reach pairs 11-13. These are single samples without host load; the harness now maps canonical pairs, records the 1-minute load and repeats each scenario three times. Corrected measurements are in `test/perf/results-878-main-46f2840.md`.

Harness: test/perf/placement-due-progress.ts (isolated homes, local bare remote, production 30 s deadline, --force skips only the schedule). One sample per row on an Apple Silicon Mac under `dot admit`; synthetic data, not a live-home estimate.

# #878 due-run progress, 25 project realms + user, 16 writer roots (15 synthetic x 290 files x 12288 B), Bun 1.4.4, 2026-12-13T15:26:08.159Z
Positions: C committed, N not-needed, . not-run, ? unknown, F failed; one character per publication in canonical order.

| scenario | run | ms | ok | confirmed/total | newly reached | per publication | revalidated | cache hits | failures | lastOkAt | stop |
|---|---|---:|---|---:|---:|---|---:|---:|---:|---|---|
| cold | due 1 | 30547 | false | 4/13 | 4 | `CCCC.` | 4 | 0 | 1 | none | stopped/remote-verification |
| cold | due 2 | 31104 | false | 5/13 | 1 | `NNNNC?` | 5 | 0 | 1 | none | stopped/publication |
| cold | due 3 | 30505 | false | 6/13 | 1 | `CNNNNN?` | 6 | 0 | 1 | none | stopped/publication-plan |
| cold | due 4 | 30662 | false | 7/13 | 1 | `CNNNNNN?` | 7 | 0 | 1 | none | stopped/publication-plan |
| cold | due 5 | 30278 | false | 7/13 | 0 | `CNNNNNN.` | 7 | 0 | 1 | none | stopped/remote-verification |
| cold | due 6 | 30408 | false | 8/13 | 1 | `NNNNNNNN?` | 2 | 6 | 1 | none | stopped/journal |
| cold | due 7 | 30250 | false | 7/13 | 0 | `CNNNNNN.` | 7 | 0 | 1 | none | stopped/remote-verification |
| cold | due 8 | 30275 | false | 7/13 | 0 | `NNNNNNN?` | 1 | 6 | 1 | none | stopped/publication-plan |
| cold | plain control | 65295 | true | 13/13 | 13 | `NNNNNNNNNCCCC` | 6 | 7 | 0 | set | - |
| warm | due 1 | 30209 | false | 7/13 | 7 | `NNNNNNN.` | 7 | 0 | 1 | set | stopped/writer-verification |
| warm | due 2 | 30528 | false | 8/13 | 1 | `NNNNNNNN.` | 1 | 7 | 1 | set | stopped/writer-verification |
| writer+1 | due 1 | 30277 | false | 6/13 | 6 | `NNNNNN.` | 6 | 0 | 1 | set | stopped/remote-verification |
| writer+1 | due 2 | 30250 | false | 9/13 | 3 | `NNNNNNNNN.` | 3 | 6 | 1 | set | stopped/remote-verification |
| writer+1 | due 3 | 30389 | false | 10/13 | 1 | `NNNNNNNNNN.` | 1 | 9 | 1 | set | stopped/writer-verification |
| writer+1 | due 4 | 30231 | false | 9/13 | 0 | `NNNNNNNNN.` | 0 | 9 | 1 | set | stopped/remote-verification |
| writer+1 | due 5 | 30300 | false | 8/13 | 0 | `NNNNNNNN.` | 0 | 8 | 1 | set | stopped/source-capture |
| writer+1 | due 6 | 30316 | false | 7/13 | 0 | `NNNNNNN.` | 0 | 7 | 1 | set | stopped/remote-verification |
| writer+1 | due 7 | 30330 | false | 7/13 | 0 | `NNNNNNN.` | 0 | 7 | 1 | set | stopped/remote-verification |
| writer+1 | due 8 | 30289 | false | 7/13 | 0 | `NNNNNNN.` | 0 | 7 | 1 | set | stopped/writer-verification |
| cold plain | plain | 102156 | true | 13/13 | 13 | `CCCCCCCCCCCCC` | 13 | 0 | 0 | set | - |
