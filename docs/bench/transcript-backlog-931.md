# Transcript backlog after long turns

This synthetic Linux probe measures how far the forward cursor falls behind and which summaries reach the capture cache and the SessionStart brief. It does not read any installed memory home. Refs #931.

## Protocol

Run `AMEM_BACKLOG_RUNS=3 bun test ./scripts/measure-transcript-backlog.ts` from a checkout containing the v0.62.2 commit, with Bun 1.4.4. The driver uses the guard in `test/home.ts`, a new temporary home and Git repository per case, and the actual hook executable. Run all cases serially. Keep three runs per case with no timing-based exclusions. The lines with a `run` field form the raw results. All timing and memory figures are diagnostic. The dedicated transcript and hook budget scripts remain the gates.

- Append exactly 128 KiB (control) or 384 KiB per turn for 20 turns, running Stop after each append. Most lines are 4 KiB. Turns 1, 5, 10 and 15 end in an earlier Recap. Turn 20 ends in one Record, one Compact and the newest Recap. The simulated transcript clock advances one minute per turn. File mtime is the turn end. Ordinary lines have timestamps 3 ms before that end.
- Check storage and cache after turn 20. With no more input, run one more Stop or SessionEnd for the 384 KiB cases, and one more Stop for the control. Check storage and cache again before any display.
- In a separate case, a setup Stop with a functional test deadline must first commit and cache a Compact. Append a later Recap and run no intervening capture hook. This isolates current-session selection from the per-read cap. Setup is outside the timed sample set.
- Run compact SessionStart in the original session, then startup SessionStart in a fresh session in the same directory. Count exact marker occurrences in the actual additional context. Compare the cursor and observed cache and capture counts before and after. Read doctor before any forward catch-up.
- Run up to 32 additional Stops with no writes to the transcript, stopping at EOF. Count copies in storage. Check that each committed forward advance stays within 256 KiB and measured bytes agree with the independent read-only cursor query.
- Outside the timed intervals, verify the archived v0.62.2 reader returns the same samples, reports zero malformed lines, and accepts the new worker's progress when the parent omits the opt-in flag. The v0.62.0 through v0.62.2 metrics readers have the same Git blob.

The probe times the outer process, records the hook's own wall time and uses its owned-image RSS with the same provenance check as the budget driver. It checks for workers from this checkout at exit and after a two-second grace period if necessary. These checks do not measure every descendant's RSS. The measurements describe these fixtures only.

## Stage 1 results

All three runs of each case at `32fa9a8` agreed on bytes, summary selection and final copies. See the [per-call data](transcript-backlog-931.json). At 384 KiB per turn the forward reader handled exactly two thirds of each turn's growth. The two long cases reached 7.5 MiB with a 5 MiB cursor. The next call advanced by one more 256 KiB, leaving 2.25 MiB unread. Doctor reported 21 of 21 measured scans behind, a maximum of 2.5 MiB and a maximum estimated lag of 360,003 ms. The lag is a comparison of synthetic file and row times.

| Fixture | Extra event | Latest Recap in cache before display | Same-session compact showed | Fresh startup showed | Stops to reach EOF after display |
| --- | --- | --- | --- | --- | --- |
| 20 x 128 KiB | Stop | 3/3 | Latest Recap | Latest Recap | 0 |
| 20 x 384 KiB | Stop | 0/3 | Earlier Recap | Latest Recap | 9 |
| 20 x 384 KiB | SessionEnd | 0/3 | Earlier Recap | Latest Recap | 9 |
| Cached Compact, then 185 bytes appended | None | 0/3 | Cached Compact | Latest Recap | 1 |

In all six long cases the final Record, Compact and Recap were absent from storage before display. After sequential replay there was exactly one of each. The short cases had one of each already. Neither display advanced the measured cursor or changed the observed summary counts. The late-append case had a zero-backlog metric from the setup Stop. No later scan had observed the 185 bytes, so that zero could not certify a current brief. The fresh startup found the same session as a sibling and showed the latest Recap once in all 12 cases. The nine stale compact responses gave no history-deferred reason.

The 270 timed calls had zero surviving workers at exit and complete RSS observations. Each coupled measurement of offset and backlog matched the independently read cursor. The maximum handler time was 114.20 ms.

| Timed event | Calls | Outer p95 (ms) | Outer max (ms) | Peak RSS (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Stop, including catch-up | 243 | 100.68 | 117.47 | 92.00 |
| SessionEnd | 3 | 85.37 | 85.37 | 81.35 |
| SessionStart | 24 | 63.64 | 63.90 | 47.91 |

The released v0.62.2 reader returned all 273 samples including the three setup Stops, with zero malformed lines. Its strict progress validator accepted all 12 no-opt-in worker frames. No cursor table, row format, scan budget or capture behavior changed in stage 1.

In a preliminary run a cold native Stop did not establish the required cached Compact. The control now prepares and verifies it with the existing functional hook fixture before starting the timed measurements. The preliminary run and the subsequent smoke test are excluded from the fixed three-run result.

## Budget checks

On the same measured commit the dedicated `measure-transcript-budget.ts` and `measure-hooks-budget.ts` workloads passed R1 and R2 on their first attempts with complete RSS coverage. The transcript workload made 529 calls with zero workers alive at exit. The standard hook workload checked 176 invocations, found no survivors and peaked at 84.34 MiB.

| Transcript workload | Logical runs | Calls | Wall p95 (ms) | Peak RSS (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Stop | 40 | 40 | 102.01 | 95.38 |
| SessionEnd | 40 | 40 | 100.95 | 84.70 |
| StopBurst | 40 | 449 | 115.03 | 99.89 |

StopBurst had just 0.11 MiB of headroom below the 100 MiB target used for this change. The repository R2 driver separately checks its 150 MiB ceiling, regression and wall gates.

## Implications

A larger SessionEnd drain alone cannot help a session with no SessionEnd. A current-transcript display read alone cannot put summaries in the cache. Stage 2 therefore tested a bounded backward search for durable Recap and Compact publication on final hooks, plus a read-only current-session Recap search on compact.

## Stage 2 results

The [second set of raw samples](transcript-backlog-931-after.json) uses the same driver and protocol at `6b3eb51`. The forward offsets, doctor backlog and number of additional Stops to reach EOF were unchanged. All 12 compact starts and all 12 fresh starts displayed the latest Recap exactly once. Neither display changed the cursor or the observed storage and cache counts.

| Fixture | Extra event | Latest Recap in cache before display, before / after | Compact displayed latest, before / after |
| --- | --- | --- | --- |
| 20 x 128 KiB | Stop | 3/3 → 3/3 | 3/3 → 3/3 |
| 20 x 384 KiB | Stop | 0/3 → 3/3 | 0/3 → 3/3 |
| 20 x 384 KiB | SessionEnd | 0/3 → 3/3 | 0/3 → 3/3 |
| Cached Compact, then late Recap | None | 0/3 → 0/3 | 0/3 → 3/3 |

In the six long cases the latest Recap was already cached at turn 20. Storage held exactly one final Recap and one Compact. The final Record still waited for the forward scan. After nine additional Stops there was one copy of each. In the three late-append controls, only the later Stop persisted the new Recap. It appeared exactly once in storage after that Stop.

| Timed event | Calls | Outer p95 ms, before / after | Peak MiB, before / after |
| --- | ---: | ---: | ---: |
| Stop including catch-up | 243 | 100.68 / 98.97 | 92.00 / 92.61 |
| SessionEnd | 3 | 85.37 / 88.30 | 81.35 / 82.34 |
| SessionStart | 24 | 63.64 / 64.63 | 47.91 / 48.36 |

Both overall peaks occurred on turn 1 with only 128 KiB unread, before lookahead could run. Among the 156 long-case scans per version ending more than 256 KiB behind, peak RSS was 83.47 MiB before and 83.77 MiB after. These observations show small increases and cannot establish zero overhead. The maximum new handler time was 111.94 ms. All 270 calls had RSS observations and zero workers alive at exit. The 0.62.2 reader again returned all 273 samples with no malformed lines and accepted all 12 legacy progress frames.
