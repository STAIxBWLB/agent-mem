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
