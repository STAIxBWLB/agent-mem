# First capture database creation on Linux

**Diagnostic only. Do not merge.** This investigation compares the first UserPromptSubmit on new memory homes. It does not count toward the installed hook proof. Every ordinary check and release gate stays in effect.

## Method

Use Bun 1.5.0 on Linux x64. The probe starts each call with a separate project, memory home and empty spool. Each of 90 rounds rotates the order of the unmodified 0.63.0 release sources, a JIT candidate and the same candidate compiled locally. The unmodified control comes from release commit `d6585605`. No registration, live data or live store is involved.

Only disposable candidate trees receive synchronous time marks. Files in the checkout, transaction boundaries, schema, journal mode, synchronization level, timeouts, file layout and format floors remain unchanged. The marks add I/O. They locate the last phase reached and cannot estimate the natural frequency of a stall. The release control has no phase marks.

The [raw observations](capture-init-1076.json) report milliseconds from command launch. An operation without an end mark is censored. The tables show median, p95 and maximum elapsed times for completed phases only. Opening includes the SQLite connection and file creation. WAL is the initial journal-mode statement. Schema spans the size bound through FTS setup. Append covers the row transaction. A journal observed at return alone does not locate the precise system call.

For a pending first call, a different event is sent once before any database observation. The original pending count is retained. The two counts are the rows for the first and second event after the sequence. A null count means the read-only store was unavailable. A later drain cannot turn a failed first call into a successful one.

## Local Linux, overlayfs

The original local diagnostic used disposable snapshot `89719e75`. It is independent of the hosted candidate. Timing values below are in milliseconds.

| Execution | Open | WAL | Schema | Append | First writes pending |
|---|---|---|---|---|---|
| Release 0.63.0 | Unmarked | Unmarked | Unmarked | Unmarked | 3/90 |
| JIT | 0.316 / 0.334 / 0.436 | 3.860 / 5.152 / 6.243 | 17.114 / 23.158 / 32.192 | 1.559 / 1.865 / 1.933 | 0/90 |
| Compiled | 0.225 / 0.245 / 0.273 | 3.780 / 4.828 / 5.823 | 15.754 / 21.026 / 22.065 | 1.354 / 1.707 / 11.424 | 1/90 |

The release left rollback journals on runs 65, 82 and 83. The next event recovered both rows exactly once on run 65. Runs 82 and 83 still had two pending events after the second call. The first-write problem therefore predates a compiled image. The release observations alone cannot distinguish slow WAL selection from other causes.

Compiled run 83 opened the database in 0.220 ms. WAL selection began at 76.861 ms and never reported completion before exit at 124.725 ms. The next event reached WAL selection at 28.167 ms and also left a journal, with two pending events at return. For these calls there was no schema or append entry mark. Each post-open phase in the compiled table has 89 completed observations.


## Hosted Ubuntu

[Run 50500135845](https://github.com/STAIxBWLB/agent-mem/actions/runs/50500135845/job/155821691252) tested merge tree commit `8d863a62` for candidate `29e643a4`. The reproduction step pins `d94e11cf`, which has the same product sources. The filesystem reported `ext2/ext3`. All compiled calls reported the pair.

| Execution | Open | WAL | Schema | Append | First writes pending |
|---|---|---|---|---|---|
| Release 0.63.0 | Unmarked | Unmarked | Unmarked | Unmarked | 57/90 |
| JIT | 0.412 / 0.514 / 0.565 | 2.282 / 4.146 / 8.221 | 8.921 / 10.064 / 10.117 | 0.942 / 1.053 / 1.078 | 70/90 |
| Compiled | 0.203 / 0.269 / 0.360 | 2.239 / 4.513 / 10.159 | 8.079 / 12.090 / 27.212 | 0.748 / 0.861 / 1.736 | 1/90 |

The release recovered both rows exactly once on the next event in 51 of 57 cases. Six kept one event pending. For JIT the corresponding figures were 61 of 70, with eight still showing one pending and one showing two pending. A pending file alone cannot prove that no row committed.

JIT completed 80 opens, 79 WAL switches, 33 schema setups and 21 appends. Of the 70 pending calls, ten never recorded open, one stopped during WAL selection (run 60, start 103.813 ms, journal present), 30 stopped between schema entry and FTS, 16 during FTS, six after FTS, six after append began and one after commit. WAL latency can exhaust the remaining budget. The larger group ran out of time later. The phase markers cannot distinguish waiting on storage from descheduling or other work within a phase.

Compiled run 71 reached WAL at 44.361 ms, finished it at 46.515 ms and entered schema setup at 46.528 ms. It returned at 124.872 ms with one abandoned child, a pending hook event and no FTS mark. The next event reported two drained and no pending hook files. The read then returned zero matching rows and the trace had no append marks. This is unresolved. A busy schema can cause `CaptureStore.append` to publish to the separate shard spool before entering the marked transaction. The original trace did not observe that spool and cannot establish recovery or loss. Both open and WAL completed in all 90 compiled calls, schema and append in 89.

The diagnostic branch adds a read-only count of shard spool files after each call for future reproductions. The attached two original traces predate that extra field and preserve every mark, including multiple appends on a retry.

## Options and compatibility

- Keeping the current path preserves the spool, recovery semantics and acknowledged-write durability. The immediate capture requirement remains unmet whenever storage takes too long.
- Grouping existing schema statements into one transaction could reduce later synchronization work. It cannot remove an earlier WAL stall. It would need tests for concurrent creation, rollback, lock contention and older writers. Identical resulting tables would preserve the database format.
- Preparing a database outside capture could move the first WAL switch to setup for a known project. It introduces new writes, shard ownership and lifecycle questions. It must coexist with old clients, cleanup and purge. It cannot cover a previously unseen project without a new decision about file creation.
- Relaxing synchronization or switching journal modes risks losing an acknowledged event, changing reader and writer behavior or both. This was neither authorized nor tested. The owner must decide any durability tradeoff.

The diagnostic does not alter the curated index, so no `INDEX_VERSION` change applies. No compatibility floor moves. A storage redesign would require its own plan and proof for append-only records, existing readers, purge and replay.
