# #878 due-run progress (due resume, fix/878-due-resume ece41d5), 25 project realms + user, 16 writer roots (15 synthetic x 290 files x 12288 B), 1 repeats, Bun 1.4.4, 2026-12-14T00:12:45.173Z
Canonical pairs: C committed, N not-needed, . not-run, ? unknown, F failed; one character per canonical pair (user first, then key-hash order). First pair run: the canonical pair that ran first when it is not pair 1 (a retained reservation, or a due run starting at its resume point). Exit: the child process status, checked before its result; crash means no result document. Re-committed: pairs this scenario had already confirmed that were committed again. Cumulative: canonical pairs confirmed by any run of this scenario. load1: 1-minute load average at the start of the run.

| scenario | run | exit | load1 | ms | ok | re-committed | pairs done | new | cumulative | canonical pairs | first pair run | revalidated | cache hits | failures | lastOkAt | stop | s per publication with an outcome | phase s wv/rv/cap/pol/plan/jrnl/push | proofs complete/fence |
|---|---|---|---:|---:|---|---:|---:|---:|---:|---|---|---:|---:|---:|---|---|---:|---|---|
| cold #1 | due 1 | 0 | 5.0 | 30572 | false | 0 | 4/13 | 4 | 4/13 | `CCCC?........` | - | 4 | 0 | 1 | none | stopped/publication | 6.1 | 4.4/3.8/1.7/1.7/8.8/1.3/8.3 | 69/1707 |
| cold #1 | due 2 | 0 | 5.5 | 30421 | false | 0 | 6/13 | 2 | 6/13 | `NNNNCC?......` | 5 | 6 | 0 | 1 | none | stopped/journal | 4.3 | 6.2/8.5/2.6/2.5/5.8/0.7/4.0 | 63/1120 |
| cold #1 | due 3 | 0 | 6.7 | 30424 | false | 0 | 7/13 | 1 | 7/13 | `NNNNNNC......` | 7 | 7 | 0 | 1 | none | stopped/source-capture | 4.3 | 7.3/11.1/2.9/2.5/3.8/0.3/2.3 | 56/769 |
| cold #1 | due 4 | 0 | 7.0 | 30211 | false | 0 | 4/13 | 4 | 11/13 | `.......CCCC..` | 8 | 4 | 0 | 1 | none | stopped/writer-verification | 7.6 | 4.5/3.4/1.5/1.4/8.7/1.9/8.5 | 59/1831 |
| cold #1 | due 5 | 0 | 7.5 | 30300 | false | 0 | 5/13 | 2 | 13/13 | `NNN........CC` | 12 | 5 | 0 | 1 | none | stopped/remote-verification | 6.1 | 6.2/7.6/2.2/2.1/6.4/1.1/4.6 | 51/1295 |
| cold #1 | due 6 | 0 | 7.4 | 30318 | false | 0 | 7/13 | 0 | 13/13 | `...NNNNNNN...` | 4 | 7 | 0 | 1 | none | stopped/remote-verification | 4.3 | 8.1/12.7/3.2/3.0/3.1/0.0/0.0 | 51/620 |
| cold #1 | due 7 | 0 | 10.0 | 30276 | false | 0 | 9/13 | 0 | 13/13 | `NNNNNN....NNN` | 11 | 3 | 6 | 1 | none | stopped/remote-verification | 3.4 | 8.7/14.7/4.4/1.1/1.2/0.0/0.0 | 53/778 |
| cold #1 | due 8 | 0 | 8.7 | 30301 | false | 0 | 10/13 | 0 | 13/13 | `NNN...NNNNNNN` | 7 | 1 | 9 | 1 | none | stopped/source-capture | 3.0 | 8.5/15.4/5.5/0.4/0.3/0.0/0.0 | 55/889 |
| cold #1 | plain control | 0 | 6.8 | 40121 | true | 0 | 13/13 | 13 | 13/13 | `NNNNNNNNNNNNN` | - | 1 | 12 | 0 | set | - | 3.1 | 11.0/19.8/8.5/0.3/0.3/0.0/0.0 | 67/1060 |
| warm #1 | due 1 | 0 | 6.0 | 30353 | false | 0 | 9/13 | 9 | 9/13 | `NNNNNNNNN....` | - | 0 | 9 | 1 | set | stopped/remote-verification | 3.4 | 8.7/14.9/6.6/0.0/0.0/0.0/0.0 | 47/759 |
| warm #1 | due 2 | 0 | 5.4 | 30197 | false | 0 | 10/13 | 4 | 13/13 | `NNNNNN...NNNN` | 10 | 1 | 9 | 1 | set | stopped/writer-verification | 3.0 | 8.9/14.8/5.7/0.3/0.3/0.0/0.0 | 53/825 |
| warm #1 | due 3 | 0 | 5.1 | 30503 | false | 0 | 10/13 | 0 | 13/13 | `NNN...NNNNNNN` | 7 | 0 | 10 | 1 | set | stopped/writer-verification | 3.1 | 8.7/15.3/6.3/0.0/0.0/0.0/0.0 | 51/812 |
| writer+1 #1 | due 1 | 0 | 6.5 | 30248 | false | 0 | 8/13 | 8 | 8/13 | `...NNNNNNNN..` | 4 | 8 | 0 | 1 | set | stopped/writer-verification | 3.8 | 8.2/12.6/3.3/3.1/2.9/0.0/0.0 | 58/704 |
| writer+1 #1 | due 2 | 0 | 7.3 | 30261 | false | 0 | 8/13 | 5 | 13/13 | `NNNNNN.....NN` | 12 | 5 | 3 | 1 | set | stopped/remote-verification | 3.8 | 8.4/13.5/4.2/2.0/1.9/0.0/0.0 | 52/703 |
| writer+1 #1 | due 3 | 0 | 7.4 | 30269 | false | 0 | 8/13 | 0 | 13/13 | `N.....NNNNNNN` | 7 | 1 | 7 | 1 | set | stopped/writer-verification | 3.8 | 8.9/14.2/6.1/0.4/0.5/0.0/0.0 | 43/655 |
| writer+1 #1 | due 4 | 0 | 7.1 | 30286 | false | 0 | 8/13 | 0 | 13/13 | `.NNNNNNNN....` | 2 | 0 | 8 | 1 | set | stopped/remote-verification | 3.8 | 8.8/15.0/6.3/0.0/0.0/0.0/0.0 | 43/707 |
| writer+1 #1 | due 5 | 0 | 6.5 | 30564 | false | 0 | 9/13 | 0 | 13/13 | `NNNNN....NNNN` | 10 | 1 | 8 | 1 | set | stopped/writer-verification | 3.4 | 8.7/14.6/6.2/0.4/0.4/0.0/0.0 | 47/736 |
| writer+1 #1 | due 6 | 0 | 6.9 | 30230 | false | 0 | 9/13 | 0 | 13/13 | `N....NNNNNNNN` | 6 | 0 | 9 | 1 | set | stopped/remote-verification | 3.4 | 8.9/15.1/6.1/0.0/0.0/0.0/0.0 | 48/794 |
| writer+1 #1 | due 7 | 0 | 6.6 | 30263 | false | 0 | 9/13 | 0 | 13/13 | `.NNNNNNNNN...` | 2 | 1 | 8 | 1 | set | stopped/remote-verification | 3.4 | 8.9/14.6/5.9/0.3/0.4/0.0/0.0 | 49/756 |
| writer+1 #1 | due 8 | 0 | 5.9 | 30284 | false | 0 | 9/13 | 0 | 13/13 | `NNNNNN....NNN` | 11 | 1 | 8 | 1 | set | stopped/remote-verification | 3.4 | 9.1/14.3/5.9/0.4/0.4/0.0/0.0 | 49/760 |
| entries2048 #1 | due 1 | 0 | 5.3 | 30686 | false | 0 | 7/13 | 7 | 7/13 | `......NNNNNNN` | 7 | 7 | 0 | 1 | set | stopped/artifact-construction | 4.4 | 7.6/12.9/3.6/3.4/3.0/0.0/0.0 | 55/677 |
| entries2048 #1 | due 2 | 0 | 5.7 | 30231 | false | 0 | 8/13 | 6 | 13/13 | `NNNNNNNN.....` | - | 6 | 2 | 1 | set | stopped/remote-verification | 3.8 | 7.9/14.0/3.8/2.3/2.2/0.0/0.0 | 55/741 |
| entries2048 #1 | due 3 | 0 | 6.4 | 30220 | false | 0 | 9/13 | 0 | 13/13 | `NNNN....NNNNN` | 9 | 1 | 8 | 1 | set | stopped/remote-verification | 3.4 | 8.8/14.6/5.9/0.4/0.3/0.0/0.0 | 49/774 |
| entries2048 #1 | due 4 | 0 | 6.2 | 30175 | false | 0 | 9/13 | 0 | 13/13 | `....NNNNNNNNN` | 5 | 1 | 8 | 1 | set | stopped/writer-verification | 3.4 | 8.9/14.3/6.1/0.4/0.3/0.0/0.0 | 48/738 |
| entries2048 #1 | due 5 | 0 | 6.3 | 30231 | false | 0 | 9/13 | 0 | 13/13 | `NNNNNNNNN....` | - | 0 | 9 | 1 | set | stopped/remote-verification | 3.4 | 9.1/14.5/6.5/0.0/0.0/0.0/0.0 | 47/761 |
| entries2048 #1 | due 6 | 0 | 6.5 | 30226 | false | 0 | 9/13 | 0 | 13/13 | `NNNNN....NNNN` | 10 | 1 | 8 | 1 | set | stopped/remote-verification | 3.4 | 8.7/14.9/5.7/0.4/0.4/0.0/0.0 | 49/786 |
| entries2048 #1 | due 7 | 0 | 5.9 | 30430 | false | 0 | 9/13 | 0 | 13/13 | `N....NNNNNNNN` | 6 | 1 | 8 | 1 | set | stopped/remote-verification | 3.4 | 8.9/14.5/6.1/0.4/0.4/0.0/0.0 | 49/752 |
| entries2048 #1 | due 8 | 0 | 5.8 | 30376 | false | 0 | 8/13 | 0 | 13/13 | `.NNNNNNNN....` | 2 | 1 | 7 | 1 | set | stopped/source-capture | 3.8 | 8.4/14.8/6.1/0.4/0.4/0.0/0.0 | 46/727 |
| cold plain #1 | plain | 0 | 4.9 | 86534 | true | 0 | 13/13 | 13 | 13/13 | `CCCCCCCCCCCCC` | - | 13 | 0 | 0 | set | - | 6.7 | 11.2/9.8/4.4/4.3/25.6/4.8/26.0 | 182/5344 |

## Reading (one run, `--repeats 1`, synthetic isolated homes and a disposable local bare remote, under `dot admit`)

- Every child exited 0 and returned a result document (no crash rows). No run re-committed a pair that the scenario had already confirmed.
- No scheduled run completed alone. Each stopped at the 30 s deadline with `ok: false` and the failure count held at 1. `lastOkAt` did not move: it stayed `none` in the cold rows and stayed at the earlier plain success (`set`) in the later scenarios. Partial runs were not combined into a success. Only the plain runs succeeded: the cold control took 40.1 s after the due runs and the cold plain baseline 86.5 s.
- Cumulative coverage reached every canonical publication: cold in 5 runs, warm in 2, writer+1 in 2 and entries2048 in 2. On main (results-878-main-46f2840.md) these scenarios stopped at 9 to 10 of 13 and never reached the last ones.
- Cold due 1 stopped with pair 5 unknown, so the hint stayed unchanged and due 2 recovered that retained pair first. The "first pair run" column then shows each later run starting at its stored pair and wrapping.
- Limits: this is one repeat on one machine (load 5 to 10). The per-publication seconds are an average over publications with an outcome. The remote-verification seconds may include the git wrapper's cost and must not be used to justify remote-cost work.
