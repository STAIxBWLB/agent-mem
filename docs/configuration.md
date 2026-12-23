# Configuration

The machine's memory home contains `amem.config.json`. A repository's `.amem/config` can narrow its privacy policy. See [setup](setup.md) for the home and policy rules.

## Machine settings

Run `amem config show` for effective values, sources, ranges and fixed limits. The machine file is `settings.json` in the memory home. It contains a JSON object with one numeric value per supported key. A repository can lower only repository-narrow keys in `.amem/settings.json`.

If this version does not recognize a key, it ignores that entry and applies the other settings. Check the spelling before relying on the setting. A save preserves unknown keys and their JSON values. Numbers beyond double precision are rounded on save. You can only set a key this version knows. Invalid JSON, a non-object, an unreadable file, a known key outside its range or repository scope, and incompatible values still invalidate the file.

`amem config show` (including `--json`) and the `config set` preview report ignored keys from the memory home and current repository. `amem doctor`, `amem status` and the console Settings panel report only the home file. Personal CLI output names the keys. Agent-marked output, MCP text and the console can show only a count. Hooks and ingest stay silent.

**Shared homes with amem 0.66.0.** That release refuses the entire file when it finds a key added later. Its hooks fall back to built-in settings, which can shorten a configured tool retention window to 14 days. Upgrade every amem sharing the home and restart its sessions before adding a newer key. Both CLI and console previews warn about this and still allow confirmation.

Run `amem config set decay.days 60` to preview a change. Check the current and proposed values, then run the printed command with `--confirm --fingerprint` and the exact fingerprint. A changed proposal requires a fresh preview. To restore a built-in default, remove the key by hand. If validation fails, open the named file, correct its JSON and remove or correct the offending key. Retry `amem config show` after saving.

CLI flags override the corresponding setting for one invocation. `capacity.disk_share`, `gc.batches`, `decay.days` and `brief.bytes` default to 0.02, 1, 90 and 2048. For socket listeners, omitting `mcp.idle_exit_ms` and `--idle-exit-ms` starts no idle timer. An explicit zero requests immediate exit when idle.

Each command, and each console action, reads `settings.json` once, when it first needs a setting, and uses those values to the end. An edit made while it runs applies to the next command. If that first read refuses an invalid file, the command stops before it changes anything, even if the file is repaired meanwhile. The same holds for a repository's `.amem/settings.json` when the command uses that repository's limits: `amem import claude-mem --capture-days` checks the current repository, and `amem spool replay --apply` checks every checkout it will replay. `amem config set --confirm` is the exception: it reads the file again under its lock, so it cannot overwrite another edit.

The limit keys are `list.limit`, `search.limit`, `usage.limit`, `vault_candidates.limit`, `review.targets_limit`, `review.list_limit`, `import.claude_mem_limit` and `project.export_page_limit`. Omit a key to keep the handler's existing default, including the MCP default for marked reads. Read-only project export uses the page default only for paged requests. The group C whole-export safety bound (`READ_ONLY_PROJECT_EXPORT_MAX_ROWS`, 20,000 rows) also caps the page size.

## Console, MCP sessions and skills

These machine settings take whole numbers. The console gives each inbox job its result limits and discards cached rows when the limits change. An invalid settings file restores the built-in inbox limits so the console can show the settings alert. Worker cleanup deadlines stay fixed. Existing undo and prune confirmations keep their original expiry.

| Setting | Default | Range | Effect |
| --- | ---: | --- | --- |
| `ui.inbox.max_items` | 50 | 1 to 50 | Rows per inbox result, including the overflow hint |
| `ui.inbox.max_bytes` | 65536 | 4096 to 65536 | Bytes per inbox result, including 512 reserved bytes |
| `ui.inbox.work_ms` | 30000 | 1000 to 30000 | Worker time budget in milliseconds, excluding cleanup |
| `ui.inbox.min_start_ms` | 30000 | 30000 to 300000 | Minimum milliseconds between worker starts |
| `ui.inbox.max_backoff_ms` | 300000 | 30000 to 900000 | Maximum failure backoff in milliseconds |
| `ui.undo_ms` | 60000 | 1000 to 60000 | Milliseconds to undo a new reversible review action |
| `ui.plan_ms` | 120000 | 1000 to 120000 | Milliseconds to confirm a new prune preview |
| `mcp.max_sessions` | 64 | 1 to 64 | Concurrent sessions per MCP listener |
| `skills.max_files` | 256 | 1 to 256 | Files per packaged skill, including the adapter |
| `skills.max_file_bytes` | 1048576 | 1024 to 1048576 | Bytes per packaged skill file |

The MCP listener reads its session limit from its own memory home at startup. Restart it to apply a new limit. At capacity it refuses new sessions and continues serving existing ones.

Skill limits apply to package input during setup preview, installation and export. Lowering them leaves ownership checks and removal of previously installed skills unchanged.

## Import and ingest limits

Each operation reads the machine settings once. Set whole numbers in the memory home's `settings.json`. For example, `amem config set ingest.max_records 500` previews a lower per-call limit. Run the confirmation command from the preview to apply it.

| Setting | Default | Range | Effect |
| --- | ---: | --- | --- |
| `import.max_files` | 256 | 1 to 100000 | Files per external import, shared across both Codex roots |
| `import.max_depth` | 16 | 1 to 64 | Codex memory directory depth below the root. Claude uses its fixed project layout. |
| `import.max_file_bytes` | 1048576 | 1024 to 67108864 | Bytes read per external file. The receipt counts truncated files. |
| `import.max_candidates_per_run` | 100 | 1 to 10000 | New candidates per import, subject to queue capacity |
| `ingest.max_files` | 128 | 1 to 128 | Ceiling on transcript source attempts, including trusted library calls. The ordinary invocation attempts up to 32. |
| `ingest.max_records` | 4096 | 1 to 4096 | Physical transcript records per call, including headers and skipped records |
| `ingest.max_depth` | 8 | 1 to 8 | Recursive transcript discovery depth. It does not change indexed discovery or the fixed Qwen layout. |
| `capture_export.max_rows` | 1000 | 1 to 1000 | Session rows examined before screening |
| `capture_export.max_output_bytes` | 4194304 | 1024 to 4194304 | Encoded JSONL capture lines including their newlines, excluding the trailer |

Both manual and session-end `amem ingest` runs treat an invalid `settings.json` as unset and use built-in defaults. `amem config show` still refuses the file and reports the error.

The ingest settings apply to Codex, Kimi, Pi and Qwen. Run ingest again when a file or record budget leaves work outstanding. A deeper directory stays outside discovery until the depth limit changes. Exceeding an export limit returns only an incomplete trailer with reason `bounds`. These limits do not change internal handoff reads.

The following group C values are read-only in `amem config show`.

- `import.max_directories` (512) bounds traversal per root and `import.max_entries_per_directory` (512) bounds enumeration. `import.candidate_text_chars` (3000) and `import.title_chars` (200) keep chunks and titles within writer limits.
- `ingest.default_files` (32) and `ingest.default_bytes` (4 MiB) preserve the ordinary per-call budgets. Trusted callers can request up to 128 files and `ingest.max_bytes` (16 MiB), subject to the configured file ceiling. The byte ceiling bounds source I/O.
- `ingest.max_record_bytes` (256 KiB) bounds parser and header allocations. `ingest.max_discovery` (4096) bounds directory and index scans. `ingest.max_cursor_bytes` (128 KiB) bounds cursor and sidecar reads. `ingest.anchor_bytes` (1024) preserves the identity check on previously consumed input.
- `capture_export.max_database_bytes` (512 MiB) limits scans of native databases that may lack a session index.

## Capacity advisor

`amem capacity`, `amem capacity apply`, the MCP tool `amem_capacity` and the console read these settings and refuse an invalid file. They change proposals only. Capture limits change after you confirm.

| Key | Default | Range | Effect |
| --- | --- | --- | --- |
| `capacity.disk_share` | 0.02 | above 0, up to 1 | Share of free disk the capture budget may use. `--disk-share` overrides it for one run. |
| `capacity.growth_days` | 7 | 1 to 365 | Recent days used to measure capture growth |
| `capacity.hook_rss_mb` | 100 | 1 to 150 | Hook p95 memory above this halves the proposed cap |
| `capacity.hook_p95_ms` | 150 | 1 to 150 | Hook p95 time above this halves the proposed cap |
| `capacity.retention_ceiling_days` | 45 | 1 to 365 | Longest authored window proposed |
| `capacity.split_retention_floor_days` | candidate floor (37) | 1 to 3650 | Shortest authored window in a split. It can only raise the floor. |
| `capacity.activity_half_life_days` | 14 | 1 to 3650 | Idle days that halve a shard's weight in a split |
| `capacity.activity_floor` | 0.02 | 0 to 1 | Weight every shard keeps, however long it is idle |
| `capacity.split_horizon_days` | 30 | 1 to 3650 | Days of growth a split leaves room for |

The candidate floor is `candidates.age_days` plus `candidates.shown_grace_days`. Only that floor and a quiet shard's idle time can take a proposed window above the ceiling. A split floor above both the ceiling and the candidate floor is refused. A ceiling or split floor below the candidate floor gives the candidate floor. `amem config show` and the `amem config set` preview show that value, and the capacity report names a split floor that is too low. Proposed tool windows are at most 14 days, or the authored ceiling when that is shorter. A quiet shard's idle time is added to both windows.

## Search ranking, briefs and recall

These settings apply only to this machine. An explicit argument, such as a tool call's `limit`, wins over a configured default size. Searches and MCP recall refuse an invalid settings file; hooks use the built-in defaults.

| Key | Default | Range | Effect |
| --- | --- | --- | --- |
| `ranking.tier_long_weight` | 1 | 0.1 to 10 | Search weight of long-tier notes |
| `ranking.tier_default_weight` | 0.9 | 0.1 to 10 | Search weight of short-tier notes |
| `ranking.tier_capture_weight` | 0.5 | 0.1 to 10 | Search weight of capture rows |
| `ranking.conversation_weight` | 1.25 | 0.1 to 10 | Extra factor for conversation rows in capture search |
| `ranking.record_weight` | 1.5 | 0.1 to 10 | Extra factor for Record rows in capture search |
| `ranking.month_days` | 30 | 1 to 365 | Recency scale in days |
| `brief.session_tokens` | 1200 | 256 to 8192 | SessionStart brief size; the hook also applies its own 1200-byte limit |
| `brief.session_pages` | 4 | 1 to 32 | Pages of notes the SessionStart brief reads; a cached brief changes when it is rebuilt |
| `brief.handoff_bytes` | 4096 | 512 to 16384 | Handoff brief size |
| `brief.work_bytes` | 16384 | 4096 to 65536 | Work snapshot size |
| `brief.intent_bytes` | 2048 | 256 to 8192 | Default size of the MCP tool `amem_brief`; the `amem brief` command uses `brief.bytes` |
| `evidence.default_bytes` | 4096 | 256 to 8192 | Default size of `amem_evidence` |
| `evidence.default_limit` | 10 | 1 to 20 | Default rows of `amem_evidence`; at most `recall.max_limit` when the file sets both |
| `recall.default_limit` | 20 | 1 to 100 | Default rows of an MCP recall tool; at most `recall.max_limit` |
| `recall.max_limit` | 100 | 1 to 100 | Most rows an MCP recall tool returns, `amem_evidence` included, even when a call asks for more; can only be lowered. Below 20, set `recall.default_limit` too |
| `store.list_limit` | 200 | 1 to 5000 | Default rows of the library list and search calls |
### Logs, housekeeping, doctor and sync

The following settings apply only to this machine. For example, `{ "sync.interval_ms": 7200000 }` sets a two-hour interval.

A known value outside its range makes the file invalid. Commands that use these settings (`amem doctor`, `amem gc --empty-shards`, `amem sync`, including `--if-due`) then refuse and name the file, key and range. Sync and doctor each read the settings once before acting. `amem sync --status` reads no settings. Hooks and MCP telemetry use built-in defaults when the file is invalid.

| Key | Default | Range | Effect |
| --- | --- | --- | --- |
| `metrics.max_bytes` | 131072 (128 KiB) | 16384 to 8388608 | Size at which `metrics.jsonl` is trimmed |
| `empty_shards.idle_ms` | 86400000 (24 h) | 60000 to 31536000000 | Idle time before an empty shard can be retired |
| `empty_shards.retired_grace_ms` | 600000 (10 min) | 60000 to 604800000 | Wait before a retired shard can be deleted |
| `doctor.old_scratch_age_ms` | 86400000 (24 h) | 3600000 to 31536000000 | Age at which doctor clears leftover scratch directories |
| `doctor.capture_stale_ms` | 604800000 (7 d) | 3600000 to 31536000000 | Age at which doctor reports capture as stale |
| `doctor.sync_stale_ms` | 604800000 (7 d) | 3600000 to 31536000000 | Time without a successful sync before doctor reports it |
| `doctor.session_coverage_days` | 30 | 1 to 365 | Days covered by doctor's session coverage |
| `sync.if_due_deadline_ms` | 30000 (30 s) | 1000 to 600000 | Deadline for scheduled sync, including `--if-due --force` |
| `sync.interval_ms` | 3600000 (1 h) | 60000 to 604800000 | Wait after a successful sync |
| `sync.backoff_base_ms` | 900000 (15 min) | 60000 to 86400000 | First wait after a failed sync, doubled per further failure |
| `sync.backoff_cap_ms` | 86400000 (24 h) | 60000 to 2592000000 | Longest wait after failures |
| `sync.max_failures` | 30 | 1 to 1000 | Highest failure count kept; doctor reports repeated failure at three, or at this value when lower |

The Record variant journal keeps eight days within 4 MiB so the report can read it in full. The lifecycle log has a fixed 8 MiB read limit (`MAX_LOG_BYTES`). A larger log is refused because a partial read could expose a forgotten project.

## Capture limits and lock waits

These settings can only lower the built-in value, which is also the largest allowed one. The lowest configured value wins.

| Key | Default | Effect |
| --- | ---: | --- |
| `capture.max_excerpt` | 2000 | Stored characters of a capture row, counted as UTF-16 code units. A repository can lower it. |
| `capture.max_paths` | 32 | Stored paths of a capture row. A repository can lower it. |
| `hook.context_bytes` | 1200 | Bytes of context a hook adds, and of the recap it shows. A repository can lower it. |
| `hook.handler_ms` | 140 | Time one hook may take. It must be at least the three `capture` times below added together. |
| `capture.busy_timeout_ms` | 25 | Wait for a capture database lock before the row goes to the spool, and for a shard that `amem gc --empty-shards` checks. MCP reads of capture rows use it too, see below. |
| `capture.evict_max_ms` | 25 | Time one capture write or `amem gc` batch may spend removing old rows |
| `capture.spool_drain_ms` | 25 | Time one capture write may spend storing spooled rows |
| `read.budget_ms` | 500 | Lock wait a search, list, show or other display read may use in total, except for MCP reads of capture rows |
| `sqlite.busy_timeout_ms` | 3000 | Lock wait of the note, work list, catalog and capture report databases |
| `candidates.busy_timeout_ms` | 3000 | Lock wait of the candidate queue |

Two kinds of row apply `capture.max_excerpt` as a number of UTF-8 bytes, so they can hold fewer characters of non-ASCII text: tool rows staged by a hook, and the titles, recaps and compaction summaries a hook reads from a session transcript. A session Record over the limit is dropped, not shortened. Its length counts in bytes too, except for Gemini, OpenCode and agy, where it counts in characters. Prompt and final-message rows, and the other rows of `amem ingest`, count characters.

A short wait makes commands report a busy store sooner and sends more capture rows to the spool. Placement, purge and sync import keep their fixed waits.

`amem_search` and `amem_timeline`, and `amem_show` and `amem show` with a `capture:` ID, read `capture.db`. Each lock wait there lasts up to `capture.busy_timeout_ms`, whatever is left of `read.budget_ms`. One call can wait more than once: when it opens the database, when a search prepares its index and when it reads the rows. Such a call can therefore wait longer than `read.budget_ms`. `amem_brief` does not read capture rows.

Restart running MCP servers after you change a lock wait. Only a restart guarantees that a running server uses the new value:

- `sqlite.busy_timeout_ms`: note and work list waits stay as they were when the server opened its session.
- `candidates.busy_timeout_ms`: the wait stays as it was when the session first used the candidate queue.
- `read.budget_ms`: search, evidence, show, timeline, graph, brief and vault candidate calls read the new value each time. The similar-note lookup of `amem_remember` keeps the old one. Reads of capture rows wait with `capture.busy_timeout_ms` instead.

If `capture.max_excerpt` is too small for the marker that replaces screened text (17 characters), the stored excerpt is empty.

If `settings.json` is invalid, `amem status`, `amem projects` and `amem sync --status` keep working on the built-in values, and `amem status` names the problem. Commands that open a store refuse until the file is fixed. Hooks and `amem ingest` use the built-in values.

## Capture export

The machine's `amem.config.json` can opt in up to 64 canonical project keys through `captureExportProjects`. It defaults to an empty list. Repository configuration cannot enable capture export and continues to narrow the configured privacy policy. Run the export from the opted-in project so its repository policy applies. See [the finished-session contract](contracts.md#finished-session-capture-export-772).

## Capture offload hold

Set `"offload_hold": true` in the memory home's `capture-config.json`. A shard can override it with a boolean in `projects/<key-hash>/machine/<machine-id>/capture-config.json`. Keep the setting in these files so older versions can still parse `amem.config.json`.

While the hold is on, ordinary age eviction waits for the shard's offload watermark. The size cap can still remove rows above that watermark. It trims only enough to meet the cap, taking rows without a pending candidate hold first and held Records last, oldest first within each group. Check `amem status` for the effective hold, pending count and cap loss. Current versions of `amem capacity apply` preserve the setting. Older readers ignore it and evict by age as usual. Version 0.64.1 rewrites the home config without `offload_hold` when running `amem capacity apply`. After running that command with 0.64.1, recheck the effective hold with 0.65.0 `amem status` and restore the intended setting if needed.

## Candidate review

Set `candidates.retention_count` to 1 through 500 in the memory home's `settings.json`. Older writers prune above 500. Lowering the limit preserves unshown pending and accepting rows and blocks new admissions while those rows fill the queue. The public list limit stays at 500.

Pending and accepting candidates have an age window (`candidates.age_days`, default 30) and a grace period after first display (`candidates.shown_grace_days`, default 7). The warning window (`candidates.due_days`, default 7) must be shorter than the age window. Status and doctor retain the JSON key `dueWithin7Days` for the configured warning count. Decided candidates use `candidates.retention_days` and imported decisions use `review_import.decided_days`, both 30 by default. Counter retention defaults to 10,000 entries and 90 days through `counters.retention_count` and `counters.retention_days`.

Explicit `review` fields in `amem.config.json` override the corresponding `review.recheck_days`, `review.unused_rendered` and `review.unused_days` settings individually. Their defaults are 30 days, 20 renderings and 30 days. The respective ranges are 1 to 36,500 days, 1 to 1,000,000 renderings and 1 to 90 days.

The decay preview uses `decay.days` (default 90) unless you supply `--days`. The decay, candidate, imported decision and counter windows accept 1 to 3,650 days, subject to the warning and capture window rules. The counter count accepts 1 to 1,000,000.

## Capture windows

Capture is short-term memory (#1104). Authored rows (Record, Recap, Compact) keep `retention_days` (default 45 days) and tool and other hook events keep `tool_retention_days` (default 14 days, never longer than `retention_days`). `tool_retention_days` lives in the capture config files: a shard's machine-directory `config.json`, then the home default `capture-config.json`. The first file that sets either key decides. Below those files and `amem.config.json` `capture.*`, the machine settings file `settings.json` in the memory home can set `capture.tool_retention_days`, `capture.retention_days` and `capture.cap_mb` (#1129). A settings file always means two windows, and capture ignores it entirely while `amem config show` refuses it. A file with only `retention_days`, as an older release writes it, keeps that one window for every row, and so does a machine configuration that sets `capture.retentionDays`. Without any setting the built-in 14 and 45 days apply. In a two-window configuration (a `tool_retention_days` key or the built-in defaults) amem reads the authored window as at least the candidate age plus shown grace (37 days by default). The file stays unchanged. A single-window file keeps its value. A capacity change refuses to write a two-window file whose `retention_days` is below that floor. A change to the cap alone keeps the stored windows. An older amem reads only `retention_days` and honors it as stored, including a value below 37 set by hand or inherited from the machine `capture.retentionDays`, so on a home shared with an older version keep `retention_days` at least as long as the candidate age plus shown grace. Use `amem capacity apply --tool-retention-days 7 --retention-days 45` to preview separate windows. Without the tool flag, `amem capacity apply` writes the proposed tool window: at most 14 days and never longer than the authored one. The advisor proposes at most 45 authored days, or the floor when that is longer (#1114). The split command computes its own targets and accepts no window flags. It is not an `amem.config.json` key, because older amem rejects unknown `capture` keys and would refuse the whole machine configuration.

After running a confirmed capacity change with 0.64.1, inspect the file that command rewrote:

- `amem capacity apply` rewrites the home `capture-config.json` without `tool_retention_days` or `offload_hold`.
- `amem capacity apply --split` rewrites each affected shard's machine-directory `config.json` without `tool_retention_days`. The shard's `offload_hold` remains in its separate `capture-config.json`.

Restore the intended tool window in the affected files and the home hold if it was dropped. Verify the effective hold with 0.65.0 `amem status` before resuming retention maintenance.

## Record-kind shadow

Record-kind shadowing starts off. To enable it, add this machine-only setting to the configuration inside the memory home.

```json
{
  "decide": {
    "recordKind": "shadow",
    "endpoint": "http://127.0.0.1:8740"
  }
}
```

The endpoint defaults to `http://127.0.0.1:8740`. An explicit endpoint must be an HTTP origin at numeric `127.0.0.1` or `[::1]` with a port. The client connects directly and rejects redirects. Set `recordKind` to `off` to stop sending requests and labels.

When `amem consolidate` queues a new Record candidate, it may call adec 0.2.0's loopback HTTP API. Only screened public text is eligible. The request includes the text, the five choices, the original kind, and the `ko` tag if the text contains Hangul. Anchors, project and host identifiers stay local. Records over 3,000 UTF-8 bytes are skipped. A request has a 250 ms timeout. A run makes at most 8 calls in a 1,500 ms shadow window starting with the first eligible Record. The remaining eligible Records are counted as skipped once either limit is reached. A failure or abstention does not change the candidate, and there are no retries.

`amem status` shows the configured mode and the last run's sent, abstained, failed and skipped counts. In JSON, an absent `recordKindShadow` means the mode is off and no run has been recorded. After a local review decision commits, amem asks adec to label the matching decision with the original Record kind on acceptance or editing, or `rejected` on rejection. A label also has a 250 ms timeout and no retries. A failed label adds a count to the review result.
