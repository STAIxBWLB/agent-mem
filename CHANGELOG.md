# Changelog

References: `#N` identifies agent-mem issues and PRs; `agent-hub#N` identifies agent-hub issues and PRs; board tasks use `task N` without `#`.

## Unreleased

### Fixed

- An `aliases.jsonl` that is there but cannot be read is refused instead of taken for "no renamed projects". Commands, marked sessions, MCP clients and shard stores name the cause, a curated read reports itself as incomplete, and `amem alias compare` cannot decide about two different keys and shows `joined`, the canonical keys, their aliases and states as `unavailable` (a key that was itself forgotten stays `forgotten`). `amem doctor` still reports, with the cause at each check of the project, and an ingest receipt has the new reason `aliases_unreadable`. Hooks still never fail: the event waits in the spool until the log can be read again. Refs #1314.

## 0.73.1

### Fixed

- After a project key gets an alias, vault links to shared entries saved under the older key count again. `amem vault-candidates` and `amem vault-promote` no longer offer an entry that is already linked, and a promotion made after the alias ends as `done` instead of exit code 1. A link that an earlier version recorded after the alias can still be missing. If the entry is still offered after the upgrade, select it once more to link its existing note. Refs #1307.

- Promoting an entry saved under an aliased older key needs vmem 0.26.7 or later. When an earlier vmem refuses such an entry, `amem vault-promote` now names the release to install. Refs #1307.

## 0.73.0

### Changed

- `amem purge` now allows 20,000 local source rows per user or project realm. The 64 MiB home source limit and 20,000-row published history limit still apply. In three Linux runs per fixture, median peak RSS was 274.8 MiB on the original 20,000-row baseline and 2,308.5 MiB with nearly 64 MiB in one realm (maximum 2,315.3 MiB). Refs #1277.

### Fixed

- When a realm exceeds 20,000 rows, `amem purge` now says whether the user realm or a project exceeded the limit and points to [Size limits and recovery](docs/purge.md#size-limits-and-recovery). Refs #1294.

- `amem project import` now warns in preview when a new preference needs a higher format floor. In that case `--confirm` stops before writing any notes. Preferences already stored do not block the import. Refs #1291.

### Compatibility with N-1 (0.72.0)

- **Runtime and setup.** The npm package still requires Bun 1.5.0 or later. Runtime dependencies are unchanged. Upgrade paired npm and executable installs together.
- **Storage, capture and sync.** Both versions can share a memory home and a placement remote. No index version, table, format floor or wire format changes.
- **Purge.** 0.72.0 still refuses to purge a home with more than 20,000 source rows in total. The existing rule still applies: `amem purge --confirm --plan <file>` needs the curated and sync format floors to equal the running version. A plan saved with `--match-file` needs the same for capture and candidates. A home at floor 0.72.0 must be raised to 0.73.0 before 0.73.0 can confirm a purge, and 0.72.0 then refuses that home. Finish an interrupted purge with the version that started it before upgrading.
- **Settings, MCP, hooks and plugin.** No changes.
- **CLI and JSON.** `amem project import --json` can add a format floor warning to `warnings` in preview. If a new preference needs a higher floor, `--confirm` still exits 1, but 0.73.0 appends no notes while 0.72.0 can store the notes that come before it. Raise the floor and repeat the import. Notes already stored are not added again.
- **Host API.** `HOST_API_VERSION` stays at 1. The root and `./platform` export names are unchanged. The dependency ranges in agent-hub 0.75.0, vault-mem 0.26.4 and agent-review 0.39.0 accept 0.73.0.

## 0.72.0

### Added

- A refused placement writer locator write now carries a fixed `step` name on its error, without a path or the caught error's text. The message and code are unchanged. Refs #1269.

### Changed

- `amem purge remote` now names the 20,000-row published-history limit in preview and confirmation and points to the manual remote move in `docs/purge.md`. The local and published-history limits are unchanged. Part of #1277.

- A local purge now stops before writing its intent when the replacement is certain to exceed a size limit. If the size depends on files or handle proofs produced during staging, the purge can still stop before sealing the replacement. Run `amem purge --resume` to discard that incomplete stage. The home-wide limit remains 20,000 source rows. Part of #1277.

- `amem consolidate` now groups `fail` Records by anchors and recorded symptom, so different failures on one path become separate candidates and a new failure is proposed after an earlier one was decided. A redelivered or copied row is not another attempt, and a row withheld by policy is no longer cited. Other kinds keep their grouping, and stored candidates and formats are unchanged. For every Record kind, an earlier decision now also stops a repeat when more than 500 newer candidates are retained across joined project keys. After a downgrade, an older version can propose a decided `fail` again. Refs #1197, #1273.

### Fixed

- `amem purge remote --rebind --confirm` now checks again under lock for local entries that depend on a removed row. If a writer added one after preview, confirmation reports its full ID and leaves the binding files unchanged. See [rebind recovery](docs/purge.md#confirm-a-peer-cut-and-rebind-to-the-successor). Part of #1277.

- `amem project import` now restores notes whose original or superseded note was left out of a portable JSONL file. It reports unresolved links, rejects dependents of refused rows and checks promotion chains for local forgets. JSONL export withholds a promoted copy if its stored original fails the screen. Refs #1285.

- `amem project import` now counts only new notes in its preview. Hidden originals and expired notes already in the log stay out of the count, and confirmation no longer appends expired notes a second time. Preview and confirmation leave pending promotions for a later command. Refs #1286.

- Same-epoch writer renewal on an active, sealed home can now verify more than 20,000 nonblank source rows in total. The 20,000-row limit applies to each complete realm (the user realm or one project) and the check reads one realm at a time. The whole home must still fit within 64 MiB of source data and 20,000 file entries. Initial activation, admission, publication and purge keep their limits, and storage and wire formats are unchanged. Refs #1276.

- The leak cleanup steps in [local bytes](docs/purge.md#3-local-bytes-if-they-must-go) now say that import restores promoted copies of a deleted note, so each copy that holds the leak must be deleted from the export too. Refs #1285.

### Compatibility with N-1 (0.71.1)

- **Runtime and setup.** The npm package still requires Bun 1.5.0 or later. Runtime dependencies are unchanged. Upgrade paired npm and executable installs together.
- **Storage, capture and sync.** Both versions can share a memory home and a placement remote. No index version, table, format floor or wire format changes. On a shared home, 0.71.1 still refuses a writer renewal above 20,000 source rows in total, and its import can append expired notes again and skips notes whose link targets are absent. It can also propose a decided `fail` again.
- **Purge.** The existing rule still applies: `amem purge --confirm --plan <file>` needs the curated and sync format floors to equal the running version. A plan saved with `--match-file` needs the same for capture and candidates. A home at floor 0.71.1 must be raised to 0.72.0 before 0.72.0 can confirm a purge, and 0.71.1 then refuses that home. Finish an interrupted purge with the version that started it before upgrading.
- **Settings, MCP, hooks and plugin.** No changes.
- **CLI and JSON.** `amem project import --json` adds `unresolvedTargets`, and `wouldAdd` now counts only new notes. An export edited to remove a note no longer drops its dependents on import. Scripts that relied on that must delete those rows from the file.
- **Host API.** `HOST_API_VERSION` stays at 1. The root and `./platform` export names are unchanged. `CandidateStore` gains `visitRetained(project, visit)`, which 0.71.1 does not have, so a host that calls it needs 0.72.0. Refused locator write errors gain `step`. The dependency ranges in agent-hub 0.75.0, vault-mem 0.26.4 and agent-review 0.38.0 accept 0.72.0.

## 0.71.1

### Fixed

- A sealed profile read now retries a concurrent journal append during shard layout checks. The entire read still has three attempts. Refs #1263.

## 0.71.0

### Added

- Library hosts can import `SyncProgress`, `SyncProgressOptions`, `SyncProgressSink` and `SyncProgressSnapshot` from `@staix/agent-mem` to measure placement lock waits during `syncMemory`. Refs #1256.

### Compatibility with N-1 (0.70.0)

- **Runtime and setup.** The npm package still requires Bun 1.5.0 or later. Runtime dependencies are unchanged. Upgrade paired npm and executable installs together.
- **Storage, capture and sync.** Both versions can share a memory home and a placement remote. The only source change is the new root export. No index version, table, format floor, status file or sync behavior changes.
- **Purge.** The existing rule still applies: `amem purge --confirm --plan <file>` needs the curated and sync format floors to equal the running version. A plan saved with `--match-file` needs the same for capture and candidates. A home at floor 0.70.0 must be raised to 0.71.0 before 0.71.0 can confirm a purge, and 0.70.0 then refuses that home.
- **Settings, CLI, JSON, MCP, hooks and plugin.** No changes.
- **Host API.** `HOST_API_VERSION` stays at 1. The root adds `SyncProgress` and its three types and removes nothing. The `./platform` exports are unchanged. Hosts that also accept an older release must check for the root export first. The dependency ranges in agent-hub 0.73.0, vault-mem 0.26.4 and agent-review 0.37.3 accept 0.71.0.

## 0.70.0

### Added

- Hosts can use `checkCaptureSettings(home)` to validate the home `settings.json` without creating files or scanning capture shards. Refs #1249.

### Fixed

- When amem refuses the home `settings.json`, capture continues but automatic eviction by age and size pauses. A shard can exceed its cap until the file is corrected and the store reopens. `amem status` omits capture expiry notices during the pause. Refs #1249.
- Sync-run checkpoints refuse a changed writer pin and report `pins` when a locally admitted install outside the sealed inventory disappears. Busy skips no longer evict the latest writer or size-bound refusal from `amem sync --status` and `amem doctor`. Refs #1217.

### Compatibility with N-1 (0.69.0)

- **Runtime and setup.** The npm package still requires Bun 1.5.0 or later. Runtime dependencies are unchanged. Upgrade paired npm and executable installs together.
- **Storage and capture.** Both versions can share a memory home. No index version, table or format floor changes. In isolated tests the two versions took turns on one home, reading and writing notes, hook captures, Codex ingest cursors, GC and capture compaction. The eviction pause applies only to processes that run 0.70.0. While the home `settings.json` is refused, a 0.69.0 process on the same home ignores that file and still evicts. It applies limits from the shard's `config.json`, the home `capture-config.json` and `amem.config.json` where they are set and built-in limits elsewhere, so upgrade and restart every host that shares the home.
- **Sync.** Both versions published to one placement remote in turn, without duplicate publications. Status files keep their format. A 0.69.0 process can still drop the latest refusal when it prunes status files.
- **Purge.** The existing rule still applies: `amem purge --confirm --plan <file>` needs the curated and sync format floors to equal the running version. A plan saved with `--match-file` needs the same for capture and candidates. A home at floor 0.69.0 must be raised to 0.70.0 before 0.70.0 can confirm a purge, and 0.69.0 then refuses that home. The purge source is unchanged.
- **Settings.** No keys are added or removed.
- **CLI and JSON.** No fields are added. `captureAgeOut` is absent from `amem status --json` while the home `settings.json` is refused. The settings warning in status and the refusal in doctor now also say that automatic eviction is paused.
- **MCP, hooks and plugin.** Existing tool names and hook entry points remain available.
- **Host API.** `HOST_API_VERSION` stays at 1. The root adds `checkCaptureSettings` and removes nothing. The `./platform` exports are unchanged. The dependency ranges in agent-hub 0.73.0, vault-mem 0.26.4 and agent-review 0.37.3 accept 0.70.0, and their imports loaded in isolation. Each uses `@staix/cli-output` 0.1.6.

## 0.69.0

### Added

- Hosts can use `profileRevision` to detect changes to a memory profile. Profile reads and shard opens reuse a verified placement checkpoint while its evidence stays unchanged. Refs #1220.
- `amem ingest codex --json` divides `skipped` into `foreign`, `alreadyStored`, `nonCapturable` and `other` under `skipReasons`. `amem doctor` estimates the unread bytes left in this project's Codex transcripts. Refs #1239.
- `amem sync` progress and status show `lock wait` while a placement sync waits for local memory locks. Library callers can shorten the wait with `placementLockWaitMs`. Refs #1222.

### Changed

- Local memory stays writable while a placement sync fetches from the remote or waits for a push. Capturing the snapshot, planning up to the push and importing the result still take the local locks. Notes saved during a push wait for a later sync. Refs #1229, #1222.
- A placement sync that only meets lock contention retries for up to 3 seconds per publication before it reports `skipped (busy)`. If it cannot confirm a push, it reports `unknown` and the next sync checks the remote before pushing anything again. Refs #1222.
- Codex ingest returns to the current session's transcript sooner. It alternates with older transcripts, and without a session hint it looks for unfinished transcripts of this project first. Refs #1239.

### Fixed

- A placement sync with nothing to import no longer clears the curated startup brief. Refs #1229.
- Expired Records are removed even when the oldest rows of a capture database are waiting to be archived. Refs #1206.
- `amem capture compact` names the project whose `rows_tool_at` index has an unexpected definition. JSON returns `reason: "tool_index_mismatch"` with `project` and `message`. amem does not repair the index. See [Prune and compact local capture](docs/cli.md#prune-and-compact-local-capture) for the manual steps. Refs #1205.
- When `amem purge --resume` finds leftover brief files from an interrupted 0.67.0 purge, each refusal lists at most 64 of them. Remove the listed files and run it again until it finishes. Refs #1211.
- Hook metrics record `drainStopReason: "deadline"` when a hook stops or skips stored captures because its time ran out. The installed hook check uses this to tell captures that are still pending from missing ones. Refs #1146.

### Compatibility with N-1 (0.68.3)

- **Runtime and setup.** The npm package still requires Bun 1.5.0 or later. Runtime dependencies are unchanged. Upgrade paired npm and executable installs together.
- **Storage and capture.** Both versions can share a memory home. No index version, table or format floor changes. In isolated tests the two versions took turns on one home, reading and writing notes, hook captures, Codex ingest cursors, GC and capture compaction. Each could confirm a compaction the other had previewed. While 0.68.3 is running a placement sync, it still holds the local locks during remote work.
- **Sync.** Both versions published to one placement remote in turn, without duplicate publications. Version 0.68.3 reads a progress record that carries `lockWait` and ignores the field.
- **Purge.** The existing rule still applies: `amem purge <id> --confirm` needs format floors at the running version or later. A home at floor 0.68.3 must be raised to 0.69.0 before 0.69.0 can confirm a purge, and 0.68.3 then refuses that home. Version 0.69.0 finished or discarded purges that 0.68.3 left interrupted at 60 successive points.
- **Settings.** No keys are added or removed.
- **CLI and JSON.** New optional fields are `skipReasons` in the Codex ingest receipt, `capture.clis.codex.backlog` in doctor, and `project` and `message` in a compaction refusal. A mismatched tool index now reports `tool_index_mismatch` where 0.68.3 reports `unavailable`.
- **MCP, hooks and plugin.** Existing tool names and hook entry points remain available. Version 0.68.3 reads metric rows that carry `drainStopReason`.
- **Host API.** `HOST_API_VERSION` stays at 1. The root adds `profileRevision` and removes nothing. The `./platform` exports are unchanged. The dependency ranges in agent-hub 0.72.0, vault-mem 0.26.4 and agent-review 0.37.3 accept 0.69.0, and their imports loaded in isolation. Each uses `@staix/cli-output` 0.1.6.

## 0.68.3

### Fixed

- The installed hook check repeats a SessionStart call once when the hook records that too little time was left to cache its project identity. The hook reports this as `projectCacheSkip` in `metrics.jsonl`. A missing cache file without that reason still fails, even when both arms lack it. So does a second skip, or a repeat that changes anything other than the cache file. Refs #1232.

## 0.68.2

### Added

- `amem_search` accepts `exactVersion: true` for a full three-part release such as `0.68.1`. A literal match ranks ahead of version fragments, longer versions and prereleases. The option is off by default and the default ranking is unchanged. Refs #1225.

### Fixed

- A Codex session that just ended now comes first in the ingest pass that its `SessionEnd` hook starts, so its Record can reach the next session's startup brief even when many older transcripts wait. The hook takes the session from the JSON on stdin, and other calls use `CODEX_THREAD_ID`. `amem ingest codex` therefore reads stdin when it is a pipe. Add `</dev/null` when you call it inside a `while read` loop. Refs #1224.
- Codex, Kimi, Pi and Qwen ingest now prepares the startup brief cache itself when a Record or summary changed or the cache is missing. If that fails, the receipt reports `brief_unavailable`, the captured rows stay stored and the next ingest tries again. Refs #1224.
- The startup brief reserves room for the newest whole Record before an older session's recap. Refs #1224.
- Codex and Kimi ingest writes its cursor less often across rows that it does not capture. An interrupted pass can read up to 63 of those rows again. Refs #1224.
- `amem_timeline` keeps the requested `id` in the result when curated notes would otherwise fill the limit. Refs #1225.
- `amem_search` with `since` skips capture rows older than the range when a time-index lookup can bound them. In a synthetic home with 10,500 matches, a 24-hour search read 3 capture pages instead of 43. Its median time fell from 10.35 to 7.20 ms. A search without `since` still reads all retained history and was slower in the same measurement, 719.60 ms against 646.75 ms. Refs #1225.
- Reading a sealed sync profile no longer fails while another process publishes to the same journal or appends to it. Continuous appends still stop the read after three attempts, and a missing, replaced or foreign file still refuses. Refs #1223.

## 0.68.1

### Fixed

- The automatic checkpoint of an opted-in `amem sync` no longer refuses when the running agent-hub release copy or the current agent-suite install is locally admitted but not in the writer inventory. The inventory stays unchanged, and installs without a proof still refuse. Refs #1215.
- `amem doctor` now reports a sync that stopped at a size bound as needing attention until a newer sync succeeds or ends in another failure or a cancellation. JSON adds `sections.cadence.sync.boundRefusal`. Eight later runs skipped as busy can still remove the report early. Refs #1215, #1217.

## 0.68.0

### Fixed

- Matcher purges now remove both capture brief caches and their publication temps when replacing a capture database. For earlier purges, follow [row 20 cleanup](docs/purge-design.md#row-20-cleanup) before starting another session. Refs #1204.
- The installed hook check retries a Gemini BeforeAgent deadline once per runtime. When both JIT reference calls miss their deadline and the compiled host passes its own checks including the path checks against both JIT calls, the check now warns and counts that host as not compared. BeforeAgent still writes no metrics. Refs #1209.
- Capture appends now remove expired tool rows behind retained notes on new or compacted shards. Cap trimming checks for expired tools before removing retained notes. For existing shards, preview `amem capture compact` to add the index. Use the updated purge command on indexed shards. Refs #1117.
- If `amem vault-promote --confirm` or `--result` is refused before it starts, the message no longer suggests starting over when an earlier run may have written notes. It keeps the cause and names `amem vault-promote --result <plan-id>`, or the manual check if `--result` cannot work either. An unreadable saved result is reported as unknown. This removes the known limitation of 0.67.0. Refs #1198.
- Matcher purges now complete when a capture database holds an offload watermark, a count of unarchived rows removed by the size cap, or the claude-mem prune mark. The rebuilt database keeps these values. If capture metadata is not recognized, the refusal now names `amem purge --resume`, which discards the incomplete stage and reopens the home. Refs #1190.
- Capacity changes preserve existing capture settings if the file cannot be read as a JSON object. SessionStart withholds cached capture when a config exceeds 64 KiB. Shard scans skip linked directories and invalid project identities. GC reports unsafe shards and capture exports refuse them. Refs #1121.
- A capture config change can no longer mix age windows within one MCP read, `amem import claude-mem` run, session brief or status count. The cached session brief shows a session's retained Compact once its Recap is past the age window, and a slow config read no longer hides the current recap. The console's cleanup message now starts with the expired rows left and the command to run again. Refs #1121.
- Hook replay now recognizes a committed row after excerpt, path or screening settings change. It keeps the first copy and checks up to 32 rows at the same timestamp. Refs #1162.

### Compatibility with N-1 (0.67.0)

- **Runtime and setup.** The npm package still requires Bun 1.5.0 or later. Runtime dependencies are unchanged. Upgrade paired npm and executable installs together.
- **Storage and capture.** Both versions read each other's curated notes and hook captures. The curated index stays at version 6. New capture shards include the `rows_tool_at` index, and an existing shard gains it through a confirmed `amem capture compact` or when a 0.68.0 matcher purge rebuilds its database. In isolated tests, 0.67.0 hooks, status, doctor, GC and capture compaction worked on an indexed shard. If a 0.67.0 matcher purge selects rows in an indexed shard, the preview works, then `--confirm` refuses with `unsupported database schema` and leaves the rows unchanged. Its advice to open the project once does not help. Run `amem purge --resume` with 0.67.0 to discard the stage, then purge with 0.68.0. A purge that selects no rows in an indexed shard is not affected. Finish an interrupted matcher purge with the version that started it, before upgrading. Version 0.68.0 refuses a sealed 0.67.0 replacement until its final receipt exists. Version 0.67.0 cannot resume a 0.68.0 purge, and its `status` exits 1 until `amem purge --resume` with 0.68.0 finishes the cleanup. The 0.67.0 purge can leave capture brief caches, so follow [row 20 cleanup](docs/purge-design.md#row-20-cleanup).
- **Settings.** No keys are added or removed. SessionStart withholds cached capture when a capture configuration file exceeds 64 KiB.
- **CLI and JSON.** `capture compact --json` adds `buildToolIndex` to each shard. Building the index needs free space of seven times the file size plus a margin. Plain `amem gc` can report `needsToolIndex` for a shard and `remedy` for a skipped unsafe shard, and it exits 1 when it skips one. `amem gc --empty-shards` reports `skipped[].nextStep` instead and still exits 0. Doctor reports an unsafe capture shard as unavailable, and `project export --include-capture` refuses it.
- **MCP, hooks and plugin.** Existing tool names and hook entry points remain available. A Recap in `brief-capture-v2.json` can carry a `fallback` field. Version 0.67.0 ignores it and reads the cache correctly. The console's cleanup message puts remaining work first.
- **Host API.** `HOST_API_VERSION` stays at 1. The root and `./platform` exports are unchanged. The dependency ranges in agent-hub 0.71.0, vault-mem 0.26.4 and agent-review 0.37.1 accept 0.68.0, and their imports loaded in isolation. Each uses `@staix/cli-output` 0.1.6.

## 0.67.0

### Added

- Run `amem vault-promote` to list candidates by short ID, see valid vaults, domains and topic notes, and preview up to 20 notes together. The preview reports conflicts and saves a private plan that expires within an hour. It writes nothing to the vault. This command needs vault-mem 0.26.2 or later. Refs #1165.
- Run `amem vault-promote --confirm <plan-id>` to have vmem write the notes. amem checks each note, link and log event separately. If a run stops after a possible write, check it without writing with `amem vault-promote --result <plan-id>`. Follow each item's next step. When prompted, repeat the same confirmation to finish without duplicate notes. The amem-review skill now covers the workflow. Refs #1165.
- Preview and confirm settings in the console Settings panel. Configure inbox limits and refresh timing, undo and prune confirmation windows, MCP session capacity and skill package limits. Refs #1129.
- Library hosts can use `declaredRowScreen` to check a stable policy revision every 64 rows and reuse unchanged placement sync decisions across restarts. Refs #1167.

### Fixed

- A pending candidate protects each quoted Record from age eviction and GC until acceptance, rejection or expiry, even before first display. GC reports held Records separately from expired rows and counts last-resort removals under the size cap. A partial run keeps known counts and marks incomplete totals. Hooks can defer Record cleanup for ten minutes after a change. Run `amem gc --confirm` to bypass the delay and hook read limits. Refs #1115.
- Unknown settings now produce warnings. amem preserves them on write and uses the known values. Hooks and long-running readers pick up same-size edits to home and repository settings even within one timestamp tick. Refs #1129.
- Capture offload now advances the watermark through the verified range even if a writer appends after publication. The next preview starts with the new rows. Refs #1116.
- When agent-suite manages MCP and skills for OpenCode, Antigravity or Gemini CLI below 0.67.0, the release executable now identifies the unchecked setup receipt and gives the npm command. These hosts have no setup hooks. The executable still refuses `--apply`. Antigravity refresh with `--apply` refreshes the other workspaces and exits 1 if any were unchecked. Refs #1138.
- If the vault changes just before a write, `amem vault-promote` offers the same confirmation again when safe. If confirmation detects an earlier write attempt in the saved result and then encounters a refusal before sending a note, it gives the cause and says this run sent nothing. Agent sessions receive a screened cause. `--result` retains refusal codes for a vault that changed just before the write and asks for a new plan when expiry or a changed vmem version prevents creating a note. Refs #1165.
- A store read or write no longer fails with `person inspection required` when an append lands between stat and open in `SegmentReader.read`. Replaced, truncated or rewritten segments still fail verification. Refs #1172.

### Changed

- `amem vault-candidates` now points to `amem vault-promote`. The CLI reference explains how to choose values and respond to refusals. The listing's JSON is unchanged. Refs #1165.

### Known limitation

- On a retry, an initial plan check or vmem startup failure (missing executable, unsupported version or version check timeout) can still suggest starting over even if an earlier run wrote notes. After correcting the problem, run `amem vault-promote --result <plan-id>` on the original plan before retrying. Refs #1165.

### Compatibility with N-1 (0.66.0)

- **Runtime and setup.** The npm package still requires Bun 1.5.0 or later. Upgrade paired npm and executable installs together.
- **Storage and capture.** Both versions read each other's curated notes and hook captures. The curated index stays at version 6. A 0.66.0 hook can evict a Record held by a pending candidate. The 0.66.0 matcher purge refuses to rebuild a capture database with `record-holds-v1` or `held-trim-loss`. Use 0.67.0 for that purge. Both versions still refuse matcher rebuilds with `offload-through-id` or `claude-mem-pruned-through` (#1190). In isolated tests, 0.66.0 status, doctor, confirmed GC, local Git sync and curated purge left new vault plan and result files unchanged.
- **Settings.** Upgrade every install sharing the home and restart its sessions and MCP servers before adding a new `ui.*`, `skills.*` or `mcp.max_sessions` key. Version 0.66.0 rejects the entire `settings.json` file. In tests, `list`, `search`, `note add`, `brief`, `review list`, `vault-candidates`, `usage`, `capacity`, `doctor`, `gc`, `config show`, `config set` and `sync` (including `--if-due`) exited 1 with an unknown-key error. `projects` and `sync --status` still worked. `status` warned and used built-in values.
- **CLI and JSON.** `vault-promote` adds listing, preview, confirmation and result reports. GC can report `held`, `heldTrimmed`, `heldLoss` and `heldUnknown`. With `heldUnknown`, the reported `held` count is a lower bound and `remainingUnknown` is true. Unknown settings can produce `settingsWarning` in status, doctor, config show and config set previews. Doctor reports `attention`. Config show includes ten additional keys. Config set previews can include `compatibilityWarning`. Suite-managed setup actions can report `suiteManaged.hookless`. Executable `setup agy --refresh --json` reports unchecked workspaces with `change` set to `not-checked` and a reason giving the npm command.
- **MCP, hooks and plugin.** Existing tool names and hook entry points remain available. The 0.66.0 hooks continue with built-in defaults and no error if a new key invalidates the file. In a PostToolUse test, 0.66.0 ignored an existing `capture.max_excerpt` limit of 8 characters. The console adds a Settings panel.
- **Host API.** `HOST_API_VERSION` stays at 1. All previous root and `./platform` exports remain available. The root adds `declaredRowScreen`. The dependency ranges in agent-hub 0.69.0, vault-mem 0.26.3 and agent-review 0.36.0 accept 0.67.0, and their imports loaded in isolation. Each uses `@staix/cli-output` 0.1.6.

## 0.66.0

### Added

- The release executable now provides the full amem CLI in a verified agent-suite installation. It runs MCP and `--version` directly and delegates other commands to the paired npm package. A standalone executable still refuses commands that require npm. Refs #1138.
- Run `amem config show` to see each setting's effective value, source, range and scope. Save machine defaults in `settings.json` and lower supported repository limits in `.amem/settings.json`. Refs #1129.
- Set capture defaults with `capture.cap_mb`, `capture.retention_days` and `capture.tool_retention_days`. Set advance notice of expiring captures with `capture.age_out_notice_days`. Existing capture configuration files take precedence over the window and size defaults. Refs #1129.
- Set the default duration of new goal claims with `goal.lease_ms`. Existing claims keep their expiry. Refs #1129.
- Configure candidate age, grace and due windows, review thresholds, imported decision and counter retention, and the decay preview age. The `dueWithin7Days` JSON field now counts candidates inside the configured warning window. Refs #1129.
- When SessionStart returns no context, the local hook metric now records a content-free reason in `sessionStartOmission`, even when recap display is off. Refs #1146.
- Count a verified running agent-suite executable at its paired package version during `amem formats raise`. Standalone executables still block the raise. Refs #1138.
- Lower the context a hook adds with `hook.context_bytes` and the time it may take with `hook.handler_ms`, capture row limits with `capture.max_excerpt` and `capture.max_paths`, capture time limits with `capture.busy_timeout_ms`, `capture.evict_max_ms` and `capture.spool_drain_ms`, the display read budget with `read.budget_ms`, and lock waits with `sqlite.busy_timeout_ms` and `candidates.busy_timeout_ms`. With an invalid `settings.json`, `amem status`, `amem projects` and `amem sync --status` still work and `amem status` names the problem; commands that open a store refuse, and `amem gc` refuses before it removes anything. `amem search --all-projects` now reports `read_busy` when a capture database stays locked for the whole read budget, instead of leaving out its rows. MCP reads of capture rows wait with `capture.busy_timeout_ms`, not `read.budget_ms`. Restart running MCP servers after changing a lock wait. The console inbox shows only an alert until an invalid file, a symbolic link included, is repaired. Refs #1129.
- Verify the release executable with its paired npm package on macOS arm64 and Linux x64 before attaching either archive. Refs #1138.
- Set external import limits with `import.max_files`, `import.max_depth`, `import.max_file_bytes` and `import.max_candidates_per_run`. Lower transcript ingest limits with `ingest.max_files`, `ingest.max_records` and `ingest.max_depth`, and capture export limits with `capture_export.max_rows` and `capture_export.max_output_bytes`. Refs #1129.
- Set search ranking weights with the `ranking.*` settings, brief sizes with `brief.session_tokens`, `brief.session_pages`, `brief.handoff_bytes`, `brief.work_bytes` and `brief.intent_bytes`, and evidence and recall sizes with `evidence.default_bytes`, `evidence.default_limit`, `recall.default_limit`, `recall.max_limit` and `store.list_limit`. Ranking and sizes at the defaults are unchanged. Refs #1129.
- Configure metrics size, empty-shard cleanup, doctor thresholds and sync scheduling, including the `sync --if-due` deadline. The sync not-due message follows the configured backoff. Sync and doctor refuse invalid settings before acting. The lifecycle log keeps its fixed 8 MiB read limit. Refs #1129.
- Set the capacity advisor's limits with the `capacity.*` settings: disk share, growth window, hook thresholds, authored ceiling (up to 365 days), and the split floor, weights and growth horizon. The MCP tool `amem_capacity` and the console now follow `capacity.disk_share`, as the CLI does. Proposals at the defaults are unchanged. Refs #1129.
- Preview and confirm machine defaults with `amem config set`. CLI flags override saved defaults for one run. Set a separate tool window with `amem capacity apply --tool-retention-days`. Refs #1129.

### Upgrade notes for hosts

These notes add detail to the 0.61.0 and 0.62.0 entries for a host that syncs a placement home and upgrades from a release before 0.61.0. Later releases, including 0.65.0, keep the same behavior. Refs #1147.

- Since 0.61.0, sync carries a declared writer root that is proven removed, so `amem sync` and `syncMemory` succeed after an install is deleted. Earlier releases refused with `declared writer, unavailable`. A changed root and any absence that is not proven, such as a dangling link, still refuse. A host that must stop on a removed install checks its own inventory with `amem migrate --sync-placement --writers`. Refs #864.
- Since 0.61.0, sealed profile checks stay available while a writer renewal in the same epoch is pending. Earlier releases reported the profile unavailable from the renewal intent until the binding was refreshed. A host must not use that outage as its renewal signal. Refs #876.
- Since 0.61.0, a `syncMemory` call on a placement home without a progress callback writes a status record once it starts work, so `amem sync --status --json` can also list succeeded, failed and running host syncs. Earlier releases recorded only busy skips for such calls. A call refused before it starts work, such as one with a pending checkpoint, and a call skipped because the home synced recently write no record. The list holds at most eight operations. Read each outcome from the `syncMemory` result, not from the status list or its length. Refs #868.
- A refused writer attestation makes `amem sync` exit 1. `amem sync --json` prints the result with `ok: false` and exits 0, as it has since 0.34.0, so a script must read `ok`. Refs #551.
- Since 0.62.0, a placement busy skip prints `sync skipped: another sync or memory write holds a lock`. Read `skipped: "busy"` from the JSON result and do not match the text. Refs #911.

### Changed

- Candidate admission now accepts `candidates.retention_count` from 1 to 500. Older writers can discard unseen candidates above 500. Lowering the limit keeps existing unseen candidates available for review. Refs #1129.
- `amem capacity` now defaults to ceilings of 14 days for tool events and 45 for authored rows. The authored ceiling rises to the candidate age plus shown grace if needed. A shorter effective authored ceiling also limits the tool window. Split proposals protect idle shards. Longer current windows are reported, and nothing changes until you confirm. JSON adds `currentToolRetentionDays`, `toolRetentionDays` on the proposal and each split row, and the reason `retention-above-short-term-window`. `projected.days` is now the proposed tool window. Refs #1114.
- `amem capacity apply`, its `--split` form and the console write the cap and both windows together. Without `--tool-retention-days`, the home command writes the proposed tool window instead of keeping the stored one. An authored window below the candidate age plus shown grace is refused, and so is a split preview saved by an older amem. Refs #1114.

### Fixed

- Kimi 1.5 ingest can resume a step split by the record limit and capture its completed Record once. A step that still cannot fit when read from its start is refused so ingestion can advance. Refs #1144.
- A capture excerpt limit below the built-in one, set with `excerptBytes` or `capture.max_excerpt`, no longer keeps the first part of a personal-data match that it cuts through. The text is now screened before and after the cut. Refs #1129.
- `amem spool replay --apply` applies each record under the limits and policy of its own checkout. Two checkouts of one project shared those of the first one replayed. Refs #1129.
- `amem decay --apply` refuses an invalid `settings.json`. Development builds after 0.65.0 treated recorded citations as unknown in that case and could demote or forget cited notes. 0.65.0 is not affected. Refs #1129.
- Each command and console action takes its settings from one read of `settings.json`, so an edit made while it runs cannot change what it deletes or writes. Commands that ignored an invalid file, such as `amem spool replay --apply`, now refuse it before acting, and `amem review decide` before its preview and before it opens the candidate queue. They also refuse an invalid `.amem/settings.json` in a repository whose limits they use; hooks and `amem ingest` still read it as unset. `amem project export` refuses before it creates the destination, and `amem doctor` applies `sqlite.busy_timeout_ms` to its capture section. Refs #1129.
- A refused `settings.json` now tells MCP clients and agent-marked reads which file, key and range to fix, without repeating stored values. `amem_evidence` obeys `recall.max_limit`, a raised `brief.work_bytes` takes effect at the next work write, and one cross-project search uses one settings read. Refs #1129.
- Capture prune keeps queued claude-mem imports from restoring pruned rows and checks for concurrent changes even when no rows matched. Compaction now distinguishes unreadable reader leases from live readers. Refs #1109.
- `amem setup <client>` from the release executable no longer reports hooks as `current` when agent-suite manages the client's MCP entry. It reports that hooks were not checked and prints the npm command to run. `--apply`, including `setup all --apply`, exits non-zero before writing anything. Refs #1138.
- `amem setup --apply` verifies the compiled hook once more, in a new private directory, when the first verification fails only because a hook worker was left unfinished. The setup message says when this happened. A second failure, or any other reason, still refuses: the new build is not activated, and a previous verified one stays in place. Refs #1146.

### Compatibility with N-1 (0.65.0)

- **Runtime and setup.** The npm package still requires Bun 1.5.0 or later. For the full executable CLI, upgrade the executable and npm package together in agent-suite. Standalone hook and skill setup still requires npm.
- **Storage and capture.** In an isolated home written by 0.66.0, the released 0.65.0 CLI read both curated notes. Each version found the other's hook capture. The curated index remains at version 6.
- **Mixed-version homes can lose rows early.** 0.65.0 ignores every key in the memory home's `settings.json` and leaves the file unchanged. Older hooks, MCP servers and other installations can remove captures or candidates earlier than expected. They ignore `capture.retention_days`, `capture.tool_retention_days`, `capture.cap_mb`, `candidates.age_days`, `candidates.shown_grace_days`, `candidates.retention_days` and `candidates.retention_count`. The older decay command also ignores `decay.days`. Upgrade every installation and restart its sessions and MCP servers before raising these limits.
- **Longer capture windows during an upgrade.** If both versions must write to the same home, use 0.66.0 to preview `amem capacity apply --retention-days 90 --tool-retention-days 30`. Check the proposed cap and windows, then repeat with `--confirm`. Both versions honor the resulting `capture-config.json` unless a shard overrides it. This does not extend candidate retention.
- **Retention check.** With 90 and 30 days set only in `settings.json` in an isolated home, 0.65.0 removed a 20-day-old tool row, a 50-day-old Recap and a 50-day-old pending candidate shown on its first day, despite a 60-day candidate age. With the same capture windows in `capture-config.json`, it kept both captures and still removed the candidate.
- **CLI and JSON.** Regenerate split previews before confirming in 0.66.0. Capacity reports include the tool window. Compaction can report a lease inspection failure as `unavailable` with a `cause` instead of `busy`.
- **MCP, hooks and plugin.** Existing tool names and hook entry points remain available. Restart MCP servers to pick up changed lock waits. SessionStart can now report an omission reason in local metrics.
- **Host sync contract.** Compared with 0.65.0, the `syncMemory` signature and result fields are unchanged, and so are the result JSON and exit status of an `amem sync` that runs. The placement sync behavior under "Upgrade notes for hosts" above shipped in 0.61.0 and 0.62.0. A host that upgrades from a release before 0.62.0 follows those notes. Refs #1147.
- **`amem sync` changes since 0.65.0.** `amem sync`, including `--if-due`, refuses an invalid `settings.json` before it syncs; `amem sync --status` does not read the file, and a `syncMemory` call does not refuse because of it. The interval, failure backoff and `--if-due` deadline can be configured, and the defaults are those of 0.65.0. After failures, the text of a `sync --if-due` that is not due now ends with `--force skips the backoff` instead of `the wait doubles up to a day; --force skips it`. Do not match that text. Refs #1129.

## 0.65.0

### Added

- `amem setup hook-runtime --list` previews up to 64 compiled hook cache entries with read-only counts and reasons for incomplete inspection. Refs #1079.

- `amem setup hook-runtime --retire` previews and confirms retirement of one verified stale compiled hook image and its receipt. Active and uncertain entries stay in the private cache. Refs #1079.

- Release assets now offer a standalone `amem` CLI and MCP executable for macOS arm64 and Linux x64. The npm entry continues to handle hook and console setup and commands that require npm writer evidence. Refs #1108.
- Capture is short-term memory: tool events keep 14 days (`tool_retention_days` in `capture-config.json`) and authored rows (Record, Recap, Compact) keep 45 days (`retention_days`, previously 90 for all rows). Append-time eviction uses the authored window; `amem gc --confirm` drains tool rows past the tool window; the filtered recall surfaces (search, MCP reads, the brief and recap) and claude-mem import apply the per-class windows; the raw `CaptureStore.rows()` and `rowsFiltered()` reads keep their raw ID window until gc removes rows. MCP reopens its cached capture store when the capture config changes. A config with only `retention_days` keeps one window for every row, and every config writer, `amem capacity apply` included, keeps `tool_retention_days` exactly as found. `amem gc` reports expired rows left after a bounded run, and a failed count as a failure. `amem status` shows authored rows due to age out within 7 days. In a two-window configuration the authored window is never read below 37 days; older amem honors `retention_days` as stored. The shorter defaults ship in this release alongside `amem capture offload` (#1105). Refs #1104.
- Preview and prune local capture by class, including claude-mem imports, covered PreToolUse and exact duplicates. Pruned imports cannot be restored by restarting the import cursor. A separate previewed compact command reclaims space with SQLite VACUUM when the shard is idle and disk space permits. Refs #1097.
- Preview and confirm incremental, screened capture offload to a local research archive. An optional hold protects pending rows from age eviction, and status reports rows lost to the size cap. The 14-day and 45-day capture defaults require this command in the same or an earlier release. Refs #1105.

- Host API v1 exposes split-store settlement outcomes and paged inspection of unresolved attempts for host reconciliation. Existing `settle` callers retain the same return and error behavior. Refs #1106.

### Fixed

- One write-side sweep for `machine.json` or shard `project.json` temp files reads up to 1024 names and counts only exact temp names of the record toward its 64-candidate bound. A temp file listed after the 1024th name remains outside the scan. Refs #1090.
- Apply npm setup first for hooks and skills, then apply setup with the release executable to register its MCP launcher. PR and release checks now include the compiled path inventory and AOT CLI validation. Refs #1113.

- `amem usage` and `amem projects` no longer stop at a local shard outside the activated sync placement inventory. The affected entry keeps its capture and disk facts and reports unavailable curated counts with a bounded reason (`placement-local-key` or `placement-curated-unadmitted`). The `usage` curated total becomes `null` and `incompleteCurated` names the affected keys. Selector damage, unverified shards and every other refusal still fail the command, and nothing is admitted or written. Refs #1098.

### Compatibility with N-1 (0.64.1)

- **Runtime.** Bun 1.5.0 remains the npm minimum. macOS arm64 and Linux x64 also have standalone CLI and MCP assets.
- **Storage and index.** The curated index stays at version 6. New capture configurations apply two retention windows. Older writers honor the authored window through `retention_days`, and a legacy configuration containing only that key still uses one window. In 0.64.1, `amem capacity apply` drops `tool_retention_days` and `offload_hold` from the home `capture-config.json`. The `amem capacity apply --split` form drops `tool_retention_days` from each affected shard's machine-directory `config.json` and leaves the shard hold in its separate `capture-config.json`. During eviction, 0.64.1 ignores the hold and honors `retention_days` below 37 as stored. After either command, [inspect the affected files and recheck the settings](docs/configuration.md#capture-windows).
- **CLI and JSON.** Capture maintenance and hook-runtime inspection and retirement add commands. Usage can report unavailable curated totals, and status and gc report age-out information.
- **MCP.** Existing tools use the same transport. Capture recall applies the configured retention windows.
- **Hooks and Claude plugin.** Existing hook entry points and source fallback remain available. Use npm setup for hooks and skills before registering the optional standalone MCP executable.
- **Host API.** Version 1 and existing root and `./platform` exports remain available. Hosts can feature-detect the new settlement outcome methods.

## 0.64.1

`v0.64.0` was tagged but never published because the release gate had a flaky SessionStart warm-up check. This release includes its changes.

### Added

- Hook setup on macOS arm64 and Linux x64 builds and verifies a local executable shared by the hook and its worker. Plugin users can run `amem setup hook-runtime --apply` from the plugin installation. Existing hook commands keep working from source when the build is missing or stale. Setup JSON adds `hookRuntimeStatus` alongside the message so automation can detect an unavailable build even when host setup succeeds. Refs #1076, Refs #1068.

### Fixed

- In its private qualification fixture, setup drains a queued first capture once before deciding whether to activate the compiled hook. Activation requires the expected rows exactly once and an empty spool. A failed qualification identifies the process, metric, spool or row check. Refs #1076.
- A writer that stops between writing its private temp file and unlinking it no longer leaves `<file>.<pid>.<hex8>.tmp` beside `machine.json` or a shard's `project.json`. Opening a work list for writing, which no hook path reaches, retires only exact temp names of those files whose process is gone, or that are older than 24 hours. It keeps the canonical file, a live writer's temp file and every other name, and reads at most 64 directory entries per sweep. Refs #1085.
- The release check still runs and logs seeded warm-ups (-3 through -1) to fill caches and compares every measured seeded call. If a JIT host reference reports a work deadline, the check reruns that reference once and compares the rerun strictly. Refs #1093.

### Performance

- The release owner accepted two macOS arm64 limitations of the compiled hook. One of six preparation calls, the first PreToolUse with a cold project cache, queued its event for later replay. With a warm project cache, UserPromptSubmit reduced median time by 24.28%, short of the 25% target (80.44 ms to 60.91 ms). All 90 timed compiled calls completed on each platform. The release owner chose to warn on missed p50 and p95 targets, calls over 300 ms, and captures verified after replay. An unconfirmed bounded reap warns only after the check proves worker exit by PID and process identity and confirms the capture was saved exactly once with no pending records. Under the release owner's Q2 ruling, either runtime may leave the PID-tagged `project.json` or `machine.json` temporary file beside its valid canonical file after verified replay. Surviving workers, unverified identity, failed kills and capture errors still block PR, main and release checks. Refs #1076.
- The first hook capture in a new project shard now creates the capture database schema in one transaction, reducing the time spent on setup before the first event can be saved. Refs #1076.

## 0.64.0

### Added

- Hook setup on macOS arm64 and Linux x64 builds and verifies a local executable shared by the hook and its worker. Plugin users can run `amem setup hook-runtime --apply` from the plugin installation. Existing hook commands keep working from source when the build is missing or stale. Setup JSON adds `hookRuntimeStatus` alongside the message so automation can detect an unavailable build even when host setup succeeds. Refs #1076, Refs #1068.

### Fixed

- In its private qualification fixture, setup drains a queued first capture once before deciding whether to activate the compiled hook. Activation requires the expected rows exactly once and an empty spool. A failed qualification identifies the process, metric, spool or row check. Refs #1076.

### Performance

- The release owner accepted two macOS arm64 limitations of the compiled hook. One of six preparation calls, the first PreToolUse with a cold project cache, queued its event for later replay. With a warm project cache, UserPromptSubmit reduced median time by 24.28%, short of the 25% target (80.44 ms to 60.91 ms). All 90 timed compiled calls completed on each platform. The release owner chose to warn on missed p50 and p95 targets, calls over 300 ms, and captures verified after replay. An unconfirmed bounded reap warns only after the check proves worker exit by PID and process identity and confirms the capture was saved exactly once with no pending records. Under the release owner's Q2 ruling, either runtime may leave the PID-tagged `project.json` or `machine.json` temporary file beside its valid canonical file after verified replay. Surviving workers, unverified identity, failed kills and capture errors still block PR, main and release checks. Refs #1076.
- The first hook capture in a new project shard now creates the capture database schema in one transaction, reducing the time spent on setup before the first event can be saved. Refs #1076.

### Compatibility with N-1 (0.63.0)

- **Runtime.** Bun 1.5.0 remains the minimum. macOS arm64 and Linux x64 can build the local optional hook executable. Other platforms continue using Bun source hooks.
- **Storage.** Both versions can share a memory home. Capture rows, spool formats, sync locks and format floors are unchanged. New capture databases initialize the same schema in one transaction.
- **Index.** The derived index stays at version 6. Upgrading requires no rebuild or migration.
- **CLI and JSON.** `amem setup hook-runtime` adds an explicit target for the compiled runtime. Setup JSON can include `hookRuntime` and `hookRuntimeStatus` when hook runtime preparation applies. Other existing command and response shapes are unchanged.
- **MCP.** The existing tools, input schemas and transport are unchanged.
- **Hooks.** Existing hook commands, events, input, output and capture deadlines stay compatible. Setup can activate a local executable containing both the hook and worker, with source fallback. The hook metrics add compiled runtime and timing fields.
- **Claude plugin.** Hook registration and MCP startup commands are unchanged. Plugin users can activate the same locally built runtime.
- **Host API.** Version 1 retains the root and `./platform` exports used by vault-mem, agent-review and agent-hub. Runtime dependencies are unchanged.

## 0.63.0

### Changed

- Upgrade Bun to 1.5.0 or later before installing this release. The new minimum applies to the CLI, `amem mcp`, the Claude plugin and Suite installs. Refs #1065.

### Fixed

- When a directory changes project keys, `amem status` and `amem doctor` show the previous key's curated note count only if they can verify it in a shared-v1 home within 32 MiB of logs. The check leaves the index and its sidecars untouched. The SessionStart notice skips the count to stay within its deadline and still shows both keys and both commands. Refs #1039.
- `amem status`, `amem doctor` and `amem alias compare` omit the count while an expired note for that key awaits cleanup in the shared index. They also discard a count if the logs, index or active profile change during the read, or if a journal appears. A migration can no longer substitute another store's count. Refs #1048.
- For generation and split homes, `amem alias compare` withholds a stale count if a legacy writer appends after migration, the sealed inputs or bridge snapshot change during the read, or the index has yet to apply a published prune. Refs #1058.
- `amem alias compare` reports `bounded` when the initial scan finds more than 4,096 entries across `log` and `local`, even if the index is missing, has a journal or has pending WAL frames. The same ceiling applies to sealed legacy inputs after the index opens. The command skips futile retries and rebuilds for that key and still offers advice for a separate failure on the other key. Refs #1057, Refs #1063.
- If a writer adds the 4,097th entry between scans, `amem alias compare` reports `unavailable` and offers the usual retry advice. Refs #1067.
- `amem doctor` checks committed WAL frames without creating or resizing SQLite sidecars beside the shared index. If the index changes or cannot be read safely, only the index check reports `unavailable`. Other checks continue without the old one-second wait. Refs #1041.
- In agent-marked sessions, `amem doctor` screens the report data and the complete text or JSON output, including pending purge and remote move details. A secret, personal data or a denied path withholds the whole report with `policy_withheld`. A malformed policy configuration gives `read_failed`. Unmarked sessions keep the existing report. Refs #1048.
- A clean doctor report can render past 16 KiB in an agent-marked session. The policy checks the entire rendering up to 256 KiB. A larger rendering or report data over a size limit gives `report_too_large` and asks the person to run `amem doctor`. The policy checks each size limit before screening that representation's content. An active privacy flag takes precedence and gives `policy_withheld`. Refs #1051, Refs #1052.
- When there is no project key transition, `amem project keep-separate` now gives agent-marked sessions the same message, usage line and exit code 2 as unmarked sessions. Refs #1048.

### Performance

- A curated count now loads at most 4,097 legacy checkpoints in one query. It reuses those rows to verify the index and detect the 4,096-entry ceiling. Refs #1069.

### Compatibility with N-1 (0.62.8)

- **Runtime.** The minimum Bun version rises from 1.4.2 to 1.5.0. The launcher rejects all 1.4.x versions and 1.5.0 prereleases.
- **Storage.** Both versions can share a memory home. Log records, sync locks, configuration and format floors are unchanged.
- **Index.** The derived index stays at version 6. Upgrading requires no rebuild or migration.
- **CLI and JSON.** Commands and options are unchanged. Handle the new `bounded` value in `old.curated` and `new.curated` from `amem alias compare --json`. The byte limit still gives `limited`. A transition's `previousCuratedNotes` can be `null` in more cases. Scripts in agent-marked sessions should handle doctor refusals and exit code 2 for `keep-separate` without a transition.
- **MCP.** All 12 tools keep their names and input schemas. The transport remains `@staix/mcp-stdio` 1.2.1.
- **Hooks.** Event names, input and output formats and capture records are unchanged. The SessionStart project change notice omits the old key's count.
- **Claude plugin.** Hook registration and MCP startup commands are unchanged. The plugin uses the new Bun minimum.
- **Host API.** Version 1 retains the root and `./platform` exports used by vault-mem, agent-review and agent-hub. The runtime dependencies and their versions are unchanged.

## 0.62.8

### Added

- `amem status` shows whether Claude session recaps are enabled and whether the project's capture cache is present, partial, missing, invalid or unbound. The JSON fields are `sessionRecap.enabled` and `sessionRecap.captureBriefCache`. Refs #1016, #1023.
- SessionStart metrics report the number of recap bullets shown (`recapShown`). When the count is zero, `recapSkip` gives one reason without recording text, paths or session IDs. Refs #1016, #1023.

### Fixed

- SessionStart builds the optional Claude recap only after the model context passes its final policy check. If time runs out while preparing the display, the model still receives the same context it would get with `showSessionRecap` off. Refs #1005.
- SessionStart now tracks the reserved summary by position when trimming the brief to its byte limit. If three sessions produce summaries A, B, A and only two fit, the brief and the Claude recap display keep A and B. Refs #1011.
- Replaying a Recap, Compact, Title or Record across changes to the working directory, scope or root now stores one capture row. Replaying an unacknowledged claim or rereading a replaced transcript reuses a matching pre-upgrade row, even when a busy database queues the replay for an upgraded drainer. A pre-upgrade summary can still appear twice if its old spool line drains after the new append, a later scan changes directory, scope or root after an old receipt matched, or a v0.62.7 or older drainer processes the retry. Retries already queued with only the new receipt also lack the old key. Tool-event receipts and existing duplicates are unchanged. Refs #1014, #1027.
- Ordinary hook writes and hook-spool replay can restore missing SessionStart capture caches after an interrupted refresh or eviction of a Record, Recap or Compact. Refs #1013.
- A SessionStart whose deadline expires after the metadata reads still reports its `spool_full` drop in the `runHook` receipt and the hook metric (`captureDrops`). Refs #1017.
- `amem status` and `amem status --json` count committed candidates in the SQLite write-ahead log without creating, deleting, truncating, resizing or replacing `candidates.db-wal` or `candidates.db-shm`. The read uses no temporary copies. If the same process already has the shared-memory file mapped for writing, SQLite can update read marks within it. When the read cannot establish a reliable count, status reports pending candidates as unavailable and the SessionStart brief omits the line. Refs #1026.
- In agent-marked sessions, `amem status` screens the entire text or JSON report against `denyPaths` and `piiPatterns` before printing it. A match or a string over the 16 KiB policy limit withholds the entire report with `policy_withheld`. Unmarked output is unchanged. Refs #1022.

### Changed

- SessionStart and the recap cache check in `amem status` now use the same project lookup. Refs #1023.
- The Claude Code setup guide and hook contract explain why `showSessionRecap` typically shows one Korean summary within the shared 1,200-byte model context. Refs #1015.

## 0.62.7

### Added

- Claude Code can show recent session summaries at startup and after compaction. Set `"showSessionRecap": true` in the memory home's `amem.config.json` to opt in. The hook stays silent by default and adds no second copy to model context. Older amem versions reject the key even when it is false, so upgrade every installation that uses the same memory home before opting in, and remove the key before downgrading. Refs #1001.

## 0.62.6

### Changed

- `docs/contracts.md`, `docs/cli.md` and `docs/setup.md` now match the code for Kimi discovery and admission. An index-window, agent-entry or walk limit records `source_bound` before any file is read, so a later file error still counts in `errors` while its reason and version go unreported, and rotation advice is omitted when an earlier discovery limit, such as the index window, already applies. Admission bounds name `rows` (20,000) and `bytes` (64 MiB) beside `source-files` and `metadata-bytes`. Automatic capture needs the host to deliver its session-end event. The Qwen `unsupported_version` example is 0.28.0. Refs #987.
- The README states that `amem mcp` and the Claude plugin need Bun 1.4.4 or newer, the minimum of the pinned `@staix/mcp-stdio`. A CLI test now pins the exact `sourceBlocker.bound` fields for row and byte read budgets. Refs #989.

### Fixed

- Claude SessionStart can find a recap behind eight newer transcripts with no eligible summary. It checks up to eight more short tails within the existing deadline. Cold sibling lookups in remote projects can also skip an unnecessary Git command. Refs #995.
- `amem ingest kimi` stops suggesting a retry when it has read all input without a saved position and only record errors remain. Rotation guidance now also covers an incomplete last line. Refs #994.
- `amem ingest kimi` now reports `unreachable: true` and `remaining: false` when it cannot resume an unfinished transcript because no position was saved. This covers transcripts from other projects and those whose project is unknown. Refs #985.
- If another project takes the last directory slot after preview, `--from-remote --apply` now reports the limit before staging or installing the log. `--abandon --confirm` still succeeds. Refs #988.

## 0.62.5

### Fixed

- With or without `--from-remote`, `--admit` now uses the same `sourceBlocker` shape in `--dry-run --json` and `--apply --json` for all local source limits, including row and byte read budgets. The recovery step appears only in `sourceBlocker.nextStep`. Refs #896.
- When Kimi reaches the file limit without a saved position, `amem ingest kimi` explains how to start a session in a new project and keeps the recovery step for any earlier file error. Refs #926.
- `amem ingest kimi` distinguishes pending work from sessions outside discovery limits. It checks the current project's indexed sessions first and bounds agent enumeration across sessions. For stale Kimi capture, `amem doctor` explains how to check the receipt's `unreachable` and `remaining` flags. The index window still covers the newest 4,096 rows within 16 MiB. Refs #926.
- `amem ingest kimi` discovers valid sessions through Kimi's native session index and prioritizes the current project, so a large unrelated session tree no longer hides its transcripts behind the recursive 4,096-entry discovery limit. Indexed paths stay confined to the canonical sessions root, and recursive discovery remains the fallback when no valid index exists. Refs #948.
- Remote `--from-remote` admission and marked `migrate --sync-placement --apply` now preserve fixed source-bound and writer-renewal causes, observed values, limits and recovery steps. Metadata and modified or non-fixed errors remain masked for marked sessions. Refs #896.

## 0.62.4

### Fixed

- With the [optional local APFS helper](docs/contracts.md#optional-local-apfs-proof-for-large-sources-921), read-only curated ID lookups and `show --read-only` can verify unchanged indexed logs beyond 32 MiB after a writable open. Other filesystems keep the bounded full hash check. Refs #921.

## 0.62.3

### Fixed

- When a live realm admission, checkpoint or writer renewal blocks a read, the error names the operation and asks the caller to retry. Hosts can catch the new `ProfileLockError` export. Refs #890.
- If the lock owner is unknown, the error points to `amem status` to check shard migration state. If the owner is gone, the error gives recovery steps. When an interrupted writer renewal leaves only a lock and no checkpoint is pending, recovery can keep MCP readers open. Refs #890.
- OpenCode and Antigravity ingest now read committed WAL updates in memory, and `amem doctor` flags WALs that cannot be replayed. Antigravity checks recent conversations first, keeps titles and URIs out of new cursor stamps and reports skills found in fallback directories. Refs #647, Refs #822.
- Antigravity ingest can reach older conversations after a full page yields no capture. Gemini and Antigravity recheck the capture store before skipping unchanged transcripts. OpenCode and Antigravity flag a WAL that changes during a snapshot. Skills status omits the Gemini repair command for a relative `GEMINI_CLI_HOME`. Refs #965.
- `amem skills status` now offers the Gemini repair command for a stale suite link in `~/.gemini/skills` when `GEMINI_CLI_HOME` is empty, just as when it is unset. Refs #965.
- `amem setup` no longer asks for writer inventory renewal when placement sync already accepts an agent-suite install through its local receipt. For an install root that sync refuses, setup keeps the warning and renewal commands. Human output now names the same cause as `--json`. Refs #927.
- `amem alias compare` reports a forgotten key as `forgotten` even when an index is stale. The `archived` effect says when `amem sync` stops publishing an admitted realm that ends up archived. A curated index whose logs exceed the 256 MiB freshness limit shows `limited` with its own reason and no futile rebuild advice. Refs #889.
- SessionStart can show a shorter, screened prefix of the newest Recap or fallback Compact when the full excerpt would exceed the brief budget. It keeps Records whole and marks shortened or omitted summaries as partial. Refs #932.
- Long Claude sessions can save the latest Recap and Compact while the transcript cursor catches up. After compaction, SessionStart checks the current transcript first and labels any fallback from another session. `amem doctor` reports recent unread bytes and estimated lag. Records still wait for the forward scan. Refs #931.
- SessionStart keeps verified sibling recaps when another worktree's project lookup times out. Worker hooks can replace old entries in a full project cache, starting with missing directories. `amem doctor` reports cache usage and missing directories. Refs #930.
- On a shared home, `amem sync` reports a local failure if `sync.lock` is a symlink (including a dangling link) or another non-regular file. It leaves the entry and target untouched. Human output exits 1 and `--json` returns `ok: false` with exit 0. A regular lock still gives a busy skip for a live owner and is reclaimed when the owner is gone. Refs #915.
- `amem sync --status` keeps a long placement sync visible when it finishes after several busy skips. Running operations come first, then results by last observation, with outcomes ahead of skips on a tie. Eight newer rows still displace an older result. Interrupted runs show when the owner was last seen alive. Human and JSON output agree, and `amem doctor` can still report a recent writer refusal after busy skips. Refs #916.
- On a home with an admitted realm, existing project bindings keep their sealed-profile checks during a same-epoch writer renewal, using only committed writer anchors. Refs #874, Refs #876.
- On a home with realm extensions, every strict inventory read during a verified pending writer renewal now reports `[cause: writer_renewal_pending]` and says to wait or run `amem migrate --sync-placement --resume`. A damaged intent, a torn commit tail and unpublished intent staging keep the generic invalid-realm error. A sealed-profile check makes up to three attempts in total, retrying only when its evidence changes. Refs #874.
- CLI and MCP display reads now share one 500 ms lock budget per project across opening, preparation and later refreshes. Readers retry selector pairs that changed during publication. MCP reports `read_busy` for a verified live placement advance, and `review walk` warns when a locked action may have saved part of a change. Refs #904.
- CLI and MCP reads now report `read_busy` for SQLite table locks, including extended lock codes. A file or project name such as `SQLITE_BUSY.json` no longer turns an unrelated failure into a retry prompt. Refs #903.

## 0.62.2

### Fixed

- Read-only ID lookup now verifies up to 32 MiB per source. `amem show --json --read-only` gives each project, alias and user profile a separate allowance. Both readers still verify the entire indexed prefix. At 80% of the limit, `amem doctor` reports `attention` for `curatedLookup` and the overall report. A separate warning identifies estimates above the limit, where lookups may be incomplete. Refs #921.
- Closing an idle memory store no longer interrupts another session's read with `read_busy` when the store made no writes and the write-ahead log is within its size limit. A concurrent write can still interrupt the read. Refs #933, Refs #938.

### Performance

- Broad `amem_search` queries now page through matching capture IDs and group writes to the temporary search index. Every candidate still passes through policy screening, with the same results and ranking. On a synthetic Linux workload with 248,000 matches, median search time fell by about 31% in both shared and stdio sessions. Refs #924, Refs #929.
- Opening a memory home with a frozen placement journal now uses less memory to verify its checkpoint. The verifier hashes the projection incrementally. On a synthetic Linux workload with 14,280 frozen records, the median peak fell from 223 to 185 MiB. Catching up a large unindexed log can still exceed 200 MiB. Refs #922, Refs #934.

## 0.62.1

### Performance

- One `amem_search` call now reuses the lifecycle state of curated notes across its result pages instead of reading every row again for each page. It is computed again when a store changes or a note reaches its expiry during the search, so results, ranking and policy screening are unchanged. On a synthetic home on Linux, the median process peak of a first curated search fell from 201 to 150 MiB, the highest from 270 to 153 MiB, and the median call time from 2.19 to 0.64 s. Refs #870.
- Opening a placement home now checks the journal's writer records without keeping whole journal records in memory. On a synthetic home on Linux, the median peak fell by 28 MiB with the journal frozen in a checkpoint and by 37 MiB with the same records live. The first open can still pass 200 MiB with a frozen journal, and so can a one-time index catch-up of about 20 MB; `docs/bench/search-r3-870.md` lists the remaining cases. Refs #870.

## 0.62.0

### Fixed

- A legacy `amem sync` pass (shared, generation or shard home) that meets a lock held by another live process now returns the busy skip (`ok: true`, `pushed: false`, `entries: 0`, `skipped: "busy"`) instead of a failure, and the CLI prints `sync skipped: another sync or memory write holds a lock` and exits 0 (the placement skip now uses the same wording). A lock whose record cannot be read, has no signature or whose owner cannot be verified, and a `mutation-lock.db` error other than contention, stay failures with their own text naming `sync.lock` or `mutation-lock.db`; the schedule treats them as local, so they do not back it off. A busy pass makes no transport attempt and leaves `sync-state.json` unchanged. A host that reads only `ok` sees a success with zero counts and must check `skipped`. Refs #911.

### Compatibility with N-1 (0.61.0)

- **Storage and formats.** No index version change, no format floor and no change to rows, lock records or lock order. 0.61.0 and 0.62.0 can share a memory home, and their syncs still exclude each other.
- **Configuration.** No `amem.config.json` change and no new hook. On a placement home, run `amem migrate --sync-placement --writers` after installing, as after any upgrade; it prints the renewal commands when the new install must be declared before the next sync.
- **Host API.** The host API version stays 1 and no root or `./platform` export is added or removed. `syncMemory` on a legacy home now returns `ok: true` with `skipped: "busy"` for a held lock where 0.61.0 returned `ok: false`; a host that shows sync results must check `skipped` before it reports a success.
- **MCP.** The same 12 tools with unchanged inputs; the `@staix/mcp-stdio` pin stays at 1.2.1.
- **CLI.** No command or option changes. `amem sync` on a legacy home exits 0 when another process holds a lock, where 0.61.0 exited with an error, so a script that retries on a non-zero exit must read `skipped` from `amem sync --json`. The wording of the placement skip changes.

## 0.61.0

### Added

- `amem alias compare <old-key> <new-key> [--json]` compares two project keys read-only after a repository and its directory were renamed together: aliases, lifecycle, placement membership, curated and capture counts, the conflicts that prevent a join and the next step. It writes nothing and never joins keys by inference. Refs #871.

### Fixed

- `amem sync --if-due` on a placement home now resumes from the first unfinished publication pair of the previous scheduled run instead of starting over, so repeated scheduled runs reach every pair. If a pair does not fit in a run at all, the next run skips past it rather than stopping there every time. Plain `amem sync` keeps its order and clears the resume point when it finishes. A partial run is still not a success: `lastOkAt`, the backoff and the 30 s deadline are unchanged. Refs #878.
- On a capture-only project outside the activated inventory, marked `amem search` returns capture hits with the placement diagnosis and next step. Marked `amem list --json` now returns `{ entries, curatedUnavailable }` where it previously failed with `read_failed`. Refs #867.
- Marked reads such as `amem graph --as-of` now show the placement diagnosis and next step when the curated shard is outside the activated inventory. Refs #880.
- Search, brief and overlap reads of a sharded home no longer wait up to 3 s for a placement or shard sync that holds the user overlay; an unrelated project is served at once. Opening a store for such a read waits at most about 500 ms on each held lock; consecutive waits (the open and its preparation, several stores in one preparation) add up, and #904 tracks one deadline for the whole read, and a lock is reported with the retryable `read_busy` message and no partial result, on MCP tools and on marked and person CLI reads alike. MCP tools, CLI `search`, `list`, `show` and `graph` (marked or person), `review list --json` overlaps and briefs also refuse at once with `read_busy` while an import is in progress or their inputs changed. `amem search --all-projects` and `amem vault-candidates --all-projects|--project` wait at most about 500 ms on each held lock of each project, with consecutive waits adding up and refuse as a whole with `read_busy` when any project is busy, so no project silently drops out; their capture rows keep the old wait. The preview of a confirm command such as `review decide` without `--confirm` now reports a lock as `read_busy` too. A held `candidates.db`, reader admission fence or work-list lock no longer delays an MCP read or session start, or CLI `search`, `list`, `show`, `graph`, `goal list`, `goal show`, `vault-candidates` or `brief --for`, for more than about 500 ms per held lock. `review list` now passes one deadline to its `candidates.db` and overlap opens, but the `candidates.db` open and its two read preparations (the legacy or unsharded store fence and the index refreshes) can pass it, and `review show` keeps the 3 s `candidates.db` wait (#904). An MCP session no longer refuses when a public-prune advance lands while it binds or checks; on a placement (v3) home an advance between `shards.json` and `profile.json`, or a live public-prune intent, can still give the generic refusal, and so can a `profile.json` replaced during the writer wait on a v2 home (#904); and a CLI command that is not a read and meets a lock, for a person or a marked session, now says it did not finish, that part may have been saved and to check the current state before repeating it (`review walk` still prints the raw lock text per item, #904). `--history` and `--as-of` keep their 3 s wait. Refs #893. An MCP write tool that meets a locked store now says the call did not finish and to check the current state before repeating it. `amem brief --for` keeps its fail-open result: it answers with an unknown brief, and publishes the curated brief cache only when no lock is held. An open MCP session follows a public-prune advance instead of refusing until reconnect. Library hosts can recognise the refusal as `RecallBusyError` or by `cause === "read_busy"`. The import fence holds only once every process that imports on the home has this version. Refs #887. Syncs take a new `import-fence.db` lock in their transport folder while they import. Refs #866.
- Placement source capture now enumerates up to 2,048 project entries while retaining the 256 total-realm limit and the existing source hash for unchanged homes. Selected capture enforces the same realm bound. Renewal previews distinguish source bounds, prune-plan and selector-history capacity, unreadable journals, unreadable sources and pending intents; doctor warns before either inventory limit and counts the user realm. Local and remote `--admit` previews explain that new store opens are refused during admission and a running hub may need a restart afterwards. Refs #863.
- Realm admission checks prospective project-entry and total-realm capacity before writing metadata, and distinguishes pending profile-lock or public-prune source operations from unreadable metadata. Retained admissions over a cap name empty-shard collection before resume or abandon. Expired shard tombstones with live cursor leases are restored. Refs #863.
- `amem gc --empty-shards --confirm` no longer reports an idle shard as busy when the work lock is an empty file. A held lock or an existing rollback journal still keeps the shard. Refs #905.
- `amem gc --empty-shards --confirm` can retire empty, idle local work-list shards as well as capture-only shards, while skipping databases held by a running session. Refs #863.
- Active placement sync can locally admit a verified versioned agent-hub release copy without changing the sealed writer inventory, and can carry a strictly proven removed root without spending a revision. Local purge still checks every declared writer before writing its intent. Refs #864.
- MCP and SessionStart reads no longer create absent project shards. Work-list reads also retain access to existing aliased logs and detect a shard created by a later writer. Claude-mem imports page past skipped rows without creating a shard or cursor for an all-skipped source. Decay and vault-candidate reads retain shared notes from the user shard when the project shard is absent; confirmed decay applies there. Refs #863.
- After repeated sync failures, `amem doctor` now recommends `amem sync` to retry immediately. The previous command used `--force` without the required `--if-due`. Refs #882.

### Compatibility with N-1 (0.60.0)

- **Storage and formats.** No index version change and no format floor. Curated rows, capture rows and the hook spool keep their formats, so 0.60.0 and 0.61.0 can share a memory home. Three differences matter while both run. 0.60.0 does not take the new `import-fence.db` lock when it imports, so a read is protected from a half-applied import only once every process that imports on the home has 0.61.0. 0.60.0 ignores the optional `nextPair` resume point in `sync-state.json` and drops it when it records a sync, so the next scheduled run starts from the first pair. On a placement home with more than 256 entries under `projects/`, 0.60.0 still refuses to sync.
- **Configuration.** No `amem.config.json` change and no new hook. On a placement home, run `amem migrate --sync-placement --writers` after installing, as after any upgrade; it prints the renewal commands when the new install must be declared before the next sync.
- **Host API.** The host API version stays 1 and no root or `./platform` export is removed. `RecallBusyError`, `RECALL_BUSY_MESSAGE` and `McpCallBusyError` are new root exports, and some store methods accept new optional parameters. A host that reads through the library can now receive `RecallBusyError` where 0.60.0 waited up to 3 s or failed with a plain or raw lock error.
- **MCP.** The same 12 tools with unchanged inputs; the `@staix/mcp-stdio` pin stays at 1.2.1. Read tools can answer with the retryable `read_busy` message.
- **CLI.** `amem alias compare` is new; 0.60.0 refuses it as an unknown command and changes nothing. Marked `amem list --json` on a capture-only project outside the activated inventory returns an object instead of failing. No command or option is removed.

## 0.60.0

### Added

- Gemini CLI 0.67.0 or later setup now registers a BeforeAgent brief hook beside SessionEnd ingest. It emits the brief once for a fresh transcript and stays silent after resume; SessionStart is omitted because Gemini drops prompts stored with its additionalContext on resume. Ingest removes the trailing hook-context part and Gemini Record instructions stay omitted. Refs #839.

### Fixed

- The SessionStart brief keeps the newest session recap when the final header reasons push it over the byte limit. Trimming now removes repository lines first, then the other lines, and the newest recap last. Refs #846.

### Compatibility with N-1 (0.59.0)

- **Storage and formats.** No index version change and no format floor. Curated rows, capture rows, the hook spool and the brief caches keep their formats, so 0.59.0 and 0.60.0 can share a memory home.
- **Configuration.** No `amem.config.json` change. On Gemini CLI 0.67.0 or later, `amem setup gemini` now manages a `BeforeAgent` hook beside `SessionEnd`. An existing install keeps its `SessionEnd` ingest, and setup drift names the missing `BeforeAgent` hook until setup is rerun with `--apply`.
- **Host API.** The host API version stays 1 and the root and `./platform` exports are unchanged. `sessionStartBrief()` keeps its signature; a brief that fits its limit is unchanged.
- **MCP.** The same 12 tools with unchanged inputs; the `@staix/mcp-stdio` pin stays at 1.2.1.
- **CLI.** `amem hook` accepts `BeforeAgent --host gemini`. 0.59.0 prints nothing for that form, so a Gemini CLI whose hook still has it after a downgrade continues without a brief. No command or option is removed.

## 0.59.0

### Added

- Codex setup now registers a `SessionStart` context hook alongside SessionEnd ingest. It reuses the existing screened brief, stays below Codex's default hook-context spill limit, and skips hub-run peers that already receive the agent-hub preface. Refs #839.
- Qwen 0.27.1 and Kimi Code 2.9.0 setup now register SessionStart context hooks that reuse the screened brief, skip hub-run peers, and keep Qwen Record intake unsupported. Refs #839.

### Fixed

- Claude startup can show the newest eligible sibling recap before its current transcript file exists, including recaps recorded in removed worktrees under the repository's `.worktrees` directory. It scans up to 16 MiB back per sibling with bounded line and time limits. Refs #846.

### Compatibility with N-1 (0.58.1)

- **Storage and formats.** No index version change and no format floor. Curated rows, capture rows, the hook spool and the brief caches keep their formats, so 0.58.1 and 0.59.0 can share a memory home.
- **Configuration.** No `amem.config.json` change. `amem setup codex`, `amem setup qwen` and `amem setup kimi` now manage a `SessionStart` hook beside `SessionEnd`. An existing install keeps its `SessionEnd` ingest, and setup drift names the missing `SessionStart` hook until setup is rerun with `--apply`. In Codex, review the new `session_start` entry in `/hooks`.
- **Host API.** The host API version stays 1 and the root and `./platform` exports are unchanged. `sessionStartBrief()` keeps its signature; with a `transcript` source it scans further back in sibling transcripts and accepts a current transcript file that does not exist yet.
- **MCP.** The same 12 tools with unchanged inputs; the `@staix/mcp-stdio` pin stays at 1.2.1.
- **CLI.** `amem hook SessionStart` accepts `--host codex|qwen|kimi`. 0.58.1 prints nothing for that form, so a host whose hook still has it after a downgrade continues without a brief. No command or option is removed.

## 0.58.1

### Added

- `amem ingest pi` and `amem ingest opencode` capture the session titles and compaction summaries those hosts already store as `Title` and `Compact` rows, with the session key the SessionStart brief uses (#839, task 600). No new row kind, storage format or spool change.
- `amem ingest kimi`, `gemini`, `agy` and `qwen` capture native summaries: Kimi compaction summaries and generated or custom titles, Gemini session summaries as `Recap`, Antigravity conversation titles, and Qwen compaction snapshots. `amem ingest qwen` now accepts the fixture-verified 0.27.0 and 0.27.1 writers; files read under the old cursor contract are reread once without duplicate rows (#839, task 602).

### Fixed

- SessionStart recap display and Stop/SessionEnd sibling recovery pick the newest sibling transcripts from the whole transcript directory, not the first 32 entries in directory order (#846, task 605).

## 0.58.0

### Added

- Native Claude SessionStart (`startup` and `compact`) shows recaps from up to three recent sessions in the same project, including a recap written after that session's last Stop. It reads bounded tails of sibling transcripts for display only; `resume` stays header-only. The next Stop or SessionEnd worker stores those late recaps through each sibling's own cursor. Refs #838.
- `docs/session-summary-host-support.md` records which non-Claude hosts can receive context at session start and which write a readable title or summary. Refs #839.

### Changed

- The brief picks one Recap for each of the latest three sessions that have a summary, and uses a session's Compact only when it has no Recap. It previously showed the two newest Recap or Compact rows. A Recap excerpt can use up to 480 bytes; the total brief budget is unchanged. Refs #838.
- Stop and SessionEnd transcript metrics record wall and CPU time for each phase after the bounded worker wait. Refs #367.

### Compatibility with N-1 (0.57.0)

- **Storage and formats.** No index version change and no format floor. Curated and capture rows keep their formats. The private capture brief cache adds `brief-capture-v2.json` beside `brief-capture.json`; both are derived and rebuilt by later Record, Recap or Compact writes. 0.57.0 reads and writes only `brief-capture.json`. After a 0.57.0 write, 0.58.0 reports capture coverage as `partial` until a 0.58.0 writer refreshes both files.
- **Configuration.** Unchanged.
- **Host API.** The host API version stays 1. `sessionStartBrief()` accepts an optional `transcript` source; existing calls need no change and use the new summary selection.
- **MCP.** The same 12 tools with unchanged inputs; the `@staix/mcp-stdio` pin stays at 1.2.1.
- **CLI.** No command or option is added or removed. Installed Claude hooks need no new setup.
- **Sync and doctor.** Sync is unchanged; the capture brief cache is never synced. Hook metrics gain optional transcript timing fields and keep reading older receipts.

## 0.57.0

### Added

- `amem mcp --listen` serves multiple isolated MCP sessions over a Unix socket. The manifest advertises shared transport and the session environment allowlist. Refs #716.

### Changed

- Path screening denies the default agent-suite secrets store at `.agenthub/suite/secrets`. The screening fixtures cover the store and its `secrets-old` sibling. Refs #831.

- Purge preserves verified native prune and vault-link witnesses by re-minting them under the successor generation. Refs #686.

### Compatibility with N-1 (0.56.0)

- **Placement policy.** Settled homes use the new deny rules on the next sync. Finish in-flight placement work before upgrading or downgrading. Pending activation, admission and adoption require the policy they froze, and a pending publication cannot push under a stale policy proof. Refs #831.

- **Purge witnesses.** Successor rows use the existing schemas and ID algorithms. The existing cut-version reader floors still control admission. Refs #686.

- **MCP.** Plain `amem mcp` keeps serving stdio, and the manifest gains `mcp.shared` and `mcp.env`; a host that ignores them keeps its per-session child. Helper processes run by MCP tools, over stdio as well as the socket, now use the fixed PATH `/usr/bin:/bin` and the session's HOME instead of the inherited environment, so `git` must exist at `/usr/bin/git` (on macOS, the Command Line Tools). Refs #716.

## 0.56.0

### Added

- `amem doctor` reports 30-day note session attribution by source. `amem status` points to the breakdown. Refs #782.

### Fixed

- The `amem-status` skill again refuses to run or name `amem skills remove` for a row whose skill root or one of its ancestors is a symlink; the rule was dropped in #820. Refs #822.

### Changed

- Direct Claude MCP setup records the native session at stdio launch when Claude supplies it. Legacy direct receipts show one setup drift. `amem setup claude --apply` updates the registration and keeps the capture hooks. Refs #782.
- Placement sync preflight hashes each captured row object once while it merges local source rows (`PlacementTransport.preflight`); shipped in 0.45.0 and unlisted there. The cache holds only the object captured in that loop and is never kept across an await. Conflict refusals are unchanged. Refs #462 (task 510).

### Compatibility with N-1 (0.55.0)

- **Storage and formats.** No index version change and no format floor. Curated, capture, candidate and placement data keep their formats; notes written with a native Claude session carry it in the existing `session` field.
- **Configuration.** Unchanged.
- **Host API.** The host API version stays 1; no export is added or removed.
- **MCP.** The same 12 tools with unchanged inputs and result shapes; the `@staix/mcp-stdio` pin stays at 1.2.1. A direct Claude registration adds the static `AMEM_ORIGIN_HOST=claude` env marker; 0.55.0 ignores it.
- **CLI.** `amem doctor --json` adds the `sessionCoverage` section (additive, schema `amem.doctor/v1` unchanged); `amem status` adds one pointer line. A direct Claude setup receipt applied by 0.56.0 carries a new intent, so 0.55.0 setup reports it as a runtime change and its `--apply` re-registers without the marker; run setup with 0.56.0.
- **Sync and doctor.** Sync is unchanged; asrv push still skips sessionless notes. Doctor setup drift adds one row for a direct Claude registration without the marker.

## 0.55.0

### Added

- `amem skills status [--workspace <dir>] [--json]` reports per host and skill directory the owner (suite link, setup copy, export copy, modified, foreign, absent), version and its source, a symlinked skill root and the one repair that fits; read-only. Suite links are inferred from the link target. Refs #822.

### Fixed

- The `amem-status` skill reads the skill version from the linked package when agent-suite owns the install, instead of reporting a missing marker as unavailable, and names the owner's repair command. Refs #819.
- On a sync-placement home, `amem doctor` reports the index check as not applicable, because opening the placement index rebuilds it, instead of naming an `amem rebuild` that left the result unchanged. Refs #815.
- `amem doctor` checks stale path references only for the bound project and its aliases, avoiding false reports for shared notes from other projects. Refs #814.
- Setup preserves agent-suite MCP shims and skills, uses the stable `current` entry for hooks, and can update pre-suite receipts. Setup preview JSON reports `actions[].suiteManaged.hooksCurrent`. Refs #818.

### Compatibility with N-1 (0.54.0)

- **Storage and formats.** No index version change and no format floor. Curated, capture, candidate and placement data keep their formats. A suite-aware setup receipt keeps the 0.54.0 receipt schema; 0.54.0 decodes it and resolves its writer root through the agent-suite shim as before.
- **Configuration.** Unchanged.
- **Host API.** The host API version stays 1; no export is added or removed.
- **MCP.** The same 12 tools with unchanged inputs and result shapes; the `@staix/mcp-stdio` pin stays at 1.2.1.
- **CLI.** New is the read-only `amem skills status [--workspace <dir>] [--json]` (schema `amem.skills-status/v1`). Setup preview JSON adds the optional `actions[].suiteManaged` (`hooksCurrent`, optional `receiptUpdate`). 0.54.0 setup does not recognize agent-suite wiring, so its `--apply` on a suite-managed host still replaces the shim (#818); run setup there with 0.55.0.
- **Sync and doctor.** Sync is unchanged. `amem doctor` counts stale path references only for the bound project, reports the placement index check as not applicable, and may add `suiteApplyTargets` to the setup drift section. Suite-managed drift rows now name `amem setup <target> --apply`.
- **Agent-hub.** The `@staix/cli-output` pin stays at 0.1.6, matching agent-hub.

## 0.54.0

### Added

- Admit verified agent-suite writer installs at or above the applicable format floors without a placement writer revision per upgrade. Migration dry-run prints the exact apply command for a complete renewal candidate. Refs #804.
- Preview and confirm retirement of a native setup receipt after its old install is removed and agent-suite wiring is verified. Doctor prints the target-specific commands for placement homes. Refs #807.
- Library sync can opt into a home-wide recent-success skip. Placement acquisition contention records `skipped (busy)`, and failed operations carry a category. Refs #806.

### Fixed

- Sync placement checkpoint, realm admission, writer renewal and the sync-run checkpoint wait up to 120 seconds for busy placement locks, retrying the whole lock set every 1 to 3 seconds and holding nothing between attempts, instead of refusing on the first miss. The busy refusal text is unchanged; a placement sync pass itself still does not wait. Refs #805.

### Compatibility with N-1 (0.53.0)

- **Storage and formats.** No index version change and no format floor. Curated, capture, candidate, setup receipt and placement data keep their formats; 0.53.0 reads them, including after a receipt is retired. Suite admission is local proof only: no suite proof enters the placement locator, revisions or journal.
- **Configuration.** Unchanged.
- **Host API.** The host API version stays 1, no export is removed and existing calls work unchanged. `withProfileLock` gains an optional third argument `{ deadline?, signal? }` (#805). Added optional members: `SyncOptions.ifRecentOkWithinMs`, `SyncResult.skipped` (`"recent-success" | "busy"`, with `ok: true`) and `SyncProgressSnapshot.skipped` (`"busy"`). The `failure.cause` set is unchanged, so a 0.53.0 host checking only `ok` sees a successful zero-work result.
- **MCP.** The same 12 tools with unchanged inputs and result shapes; the `@staix/mcp-stdio` pin stays at 1.2.1.
- **CLI.** New are `amem setup <native target> --retire-receipt [--confirm] [--json]` and an optional `applyCommand` in the `amem migrate --sync-placement --dry-run --json` receipt. `amem sync` keeps its schedule and options, but a placement pass that meets another pass's lock during acquisition now reports `sync skipped: another placement pass holds a lock` and succeeds instead of failing with category `lock`; a lock error later in the pass still fails.
- **Sync and doctor.** A busy status row uses the existing `cancelled` state with an optional `skipped` marker; the 0.53.0 status reader lists it as cancelled without counting it as malformed. Every failed row now names a category. CLI and library syncs stamp the same `sync-state.json` for real transport attempts; a typed CLI placement writer-verification refusal still stamps the failure backoff, as in 0.53.0. Recent-success skips, busy skips and local refusals leave the stamp alone. The 0.53.0 CLI and hosts keep exact-root writer eligibility and do not admit an unlisted suite install. `amem doctor --json` may add `retireReceipts` to the writer section. The bounded fence wait adds no lock file path, `sync.lock` content, `mutation-lock.db` change or marker file, so 0.53.0 writers interleave with a waiting command as before; a 0.53.0 command still refuses on its first miss.
- **Agent-hub.** The `@staix/cli-output` pin stays at 0.1.6, matching agent-hub 0.54.0. agent-hub passes the new sync option in its own follow-up (agent-hub#1979).

## 0.53.0

### Added

- Preview and reclaim derived indexes whose readers are excluded by the recorded format floor and N-1 window. Usage and doctor report eligible bytes. Refs #781.
- Build a bounded, screened handoff brief from a caller checkpoint and captured session decisions and tool paths for session rotation. Refs #796.
- Page read-only project JSONL exports by entry ID, with an inclusive authored-time filter and live-only payload bounds. Refs #779.
- Read current note views and exact review-import revisions with `amem show --json --read-only`. Refs #791.

### Fixed

- Setup derives the Gemini capture label from the hooks it plans, names the manual ingest command for older Gemini versions, OpenCode and Antigravity, and the README quick start lists the Gemini SessionEnd hook. Refs #783.

### Compatibility with N-1 (0.52.0)

- **Storage and formats.** No index version change and no format floor. Curated, capture, candidate and sync data keep their formats. Of the index files, `amem gc --confirm` removes only those no release since 0.42.0 opens, and only when a recorded home or curated format floor already excludes their readers; the files 0.52.0 and this release open stay in place. With no recorded floor no index file is removed and the report names the `amem formats raise` command to preview; a recorded floor below a file's retirement release keeps that file without a notice. The same command still applies capture expiry and cap eviction to active and archived shards, as in 0.52.0, so read the whole `amem gc` preview before confirming.
- **Configuration.** Unchanged.
- **Host API.** The host API version stays 1 and existing exports and signatures are unchanged. The package root adds `buildHandoffBrief` with its `HandoffBriefOptions` and `HandoffCheckpoint` types; it returns the existing `BriefResult`.
- **MCP.** The same 12 tools with unchanged inputs and result shapes; the `@staix/mcp-stdio` pin stays at 1.2.1.
- **CLI.** New are `amem show <full-id>... --json --read-only` and the opt-in paging flags `--limit`, `--after` and `--since` on `amem project export <key> --format jsonl --read-only`; a paged trailer adds an optional `next` cursor only while more live, policy-admitted notes remain, and the final page omits it. Without paging flags the read-only export keeps its output, and its `bounds` remedy now names the paged form. Plain `amem gc` adds a retired-index preview, and `amem gc --confirm` also reclaims the eligible files. Setup labels for Gemini, OpenCode and Antigravity changed wording only.
- **Sync and doctor.** Sync is unchanged. `amem doctor --json` and `amem usage --json` add a `retiredIndexes` section with eligible file counts, bytes and notices. Upgrading changes the attested package bytes and version, so an active placement home renews its writer inventory as described in [Upgrade and renew on an active home](docs/sync.md#upgrade-and-renew-on-an-active-home).
- **Agent-hub.** The `@staix/cli-output` pin stays at 0.1.6. agent-hub 0.53.0 still pins 0.1.5 and refuses this agent-mem until an agent-hub release includes agent-hub#1949.

## 0.52.0

### Added

- Export screened, finished-session capture as read-only JSONL for projects enabled in local configuration. Refs #772.

### Fixed

- Apply the configured memory-home privacy policy before host callbacks for vault candidates, curated lookups and project exports. Refs #780.
- List live durable vault candidates in large shards and report unreadable projects while returning candidates from the rest. Refs #777.
- Give each curated lookup source its own freshness budget so earlier shards cannot exhaust the proof for later ones. Doctor reports the largest source estimate. Refs #776.
- Ingest no longer creates a capture shard for a working directory it admits nothing from; `amem gc --empty-shards` previews and, with `--confirm`, retires empty, idle, capture-only local-key shards, and `amem doctor` counts them. Refs #778, task 564.

### Compatibility with N-1 (0.51.0)

- **Storage and formats.** No index version change and no format floor. Curated, capture, candidate and sync data keep their formats. Ingest may keep cursors for a project that has no capture shard yet under `<home>/ingest-pending/`, and `amem gc --empty-shards --confirm` moves retired shards to `<home>/retired-shards/`. Both sit outside `projects/`, and 0.51.0 ignores them. A 0.51.0 ingest does not read pending cursors, so it may reread a source; row receipts deduplicate the rows. A shard that 0.51.0 recreates during the grace period stays in place: the sweep deletes an empty, proven tombstone without touching it, and reports `conflict` only when a tombstone that gained data or lost its proof cannot be restored because the path exists again.
- **Configuration.** The machine `amem.config.json` accepts a new `captureExportProjects` list. 0.51.0 and older refuse a configuration file that contains it (`unknown key`), so leave it unset while an older amem shares the machine. Vault candidates, curated lookups and project exports now apply the memory-home policy before the host callback, and they refuse with a message naming `amem doctor` when that configuration is unreadable or changes during the read.
- **Host API.** The host API version, runtime exports and function signatures are unchanged. The exported `VaultCandidatesAll` type adds an optional `skipped` member (project, cause, remedy), set when a project's curated data is unavailable.
- **MCP.** The same 12 tools are available and the `@staix/mcp-stdio` pin stays at 1.2.1. Tool inputs and result shapes are unchanged; `amem_vault_candidates` now pages its scan, so a large shard lists its live durable candidates instead of exceeding the scan budget.
- **CLI.** New are `amem capture export <project> --session <hash> --format jsonl --read-only` and `amem gc --empty-shards [--confirm]`. `amem vault-candidates --all-projects --json` (and `--project <key> --json`) adds the same optional `skipped` list and is otherwise unchanged. Plain `amem gc` is unchanged.
- **Sync and doctor.** Sync is unchanged. `amem doctor --json` adds `capture.emptyShards` and a `curatedLookup` section with the largest source's freshness estimate. Upgrading changes the attested package bytes and version, so an active placement home renews its writer inventory as described in [Upgrade and renew on an active home](docs/sync.md#upgrade-and-renew-on-an-active-home).
- **Agent-hub.** The `@staix/cli-output` pin stays at 0.1.6. agent-hub 0.53.0 still pins 0.1.5 and refuses this agent-mem until an agent-hub release includes agent-hub#1949.

## 0.51.0

### Added

- Queue bounded host model proposals through `amem review import`, with exact target checks, counted privacy refusals and local-only private acceptance. Refs #773.

### Changed

- `amem manifest --json` now lists `skills` as package-relative `skills/<name>` path strings, the shape agent-suite and vault-mem use. The `{name, path}` objects that 0.49.0 and 0.50.0 printed made `asuite install amem` fail with `invalid type: map, expected a string`. A consumer of the object form reads each entry as the path string instead. Refs #751.

### Compatibility with N-1 (0.50.0)

- **Storage and formats.** No index version change. Curated, capture and sync data keep their formats, and an accepted host proposal is an ordinary v1 note: a public one is long-term, a private one is short-term and machine-local. `amem review import` refuses until `formats.json` records a `candidates` floor of at least 0.51.0 (`amem formats raise candidates 0.51.0 --confirm`). Only then does it add the `model_review_candidates` and `model_review_seen` tables to `candidates.db`. 0.50.0 ignores those tables, but its purge preview scans only the legacy candidate table, so once the floor is recorded 0.50.0 and older refuse the candidates surface. Without the floor, `candidates.db` is unchanged.
- **Configuration.** Unchanged from 0.50.0.
- **Host API.** The host API version, runtime exports and types are unchanged.
- **MCP.** The same 12 tools are available and the `@staix/mcp-stdio` pin stays at 1.2.1. No MCP tool reads or lists host proposals.
- **CLI.** New commands are `amem review import <file|->` and `amem review show <full-candidate-id>`. `amem review list`, `walk`, `decide`, `accept` and `reject` also cover host proposals, and `review list --json` mixes legacy candidate objects with host proposal objects (`input.privacyTier`, `input.producer`). With no host proposals queued, the output is the same as 0.50.0. `amem manifest --json` prints `skills` as `skills/<name>` strings instead of the `{name, path}` objects of 0.49.0 and 0.50.0. Other manifest fields keep their shape, and `commands` adds no top-level command.
- **Sync and doctor.** Behavior is unchanged from 0.50.0. Host proposals are never synced. Upgrading changes the attested package bytes and version, so an active placement home renews its writer inventory as described in [Upgrade and renew on an active home](docs/sync.md#upgrade-and-renew-on-an-active-home).
- **Agent-hub.** The `@staix/cli-output` pin stays at 0.1.6. agent-hub 0.53.0 still pins 0.1.5 and refuses this agent-mem until an agent-hub release pins 0.1.6 (agent-hub#1949).

## 0.50.0

### Added

- Let consolidation optionally ask an adec shadow question about a Record's existing kind, and label the answer after review. The shadow starts off and never selects the recorded kind. Refs #760.

### Changed

- Pin the shared CLI output package `@staix/cli-output` to 0.1.6. The TypeScript output behavior is unchanged.

### Compatibility with N-1 (0.49.0)

- **Storage and formats.** No index version change and no format floor is raised. Curated, capture, candidate and sync data are unchanged, and with `decide.recordKind` off (the default) consolidation writes the same bytes as 0.49.0. With the shadow on, amem keeps a private `.record-kind-shadow/` directory in the memory home holding candidate-to-decision ids and the last run's counts; 0.49.0 ignores it.
- **Configuration.** `amem.config.json` accepts a new machine-only `decide` key. 0.49.0 refuses a configuration file with keys it does not know, so a home whose config sets `decide` is refused by 0.49.0 and older installs (and by hosts that bundle them) until they are upgraded. Leave `decide` unset while any such install shares the home.
- **Host API.** The host API version and runtime exports are unchanged. `ConsolidationOptions` gains an optional `recordKindShadow` observer and the package root adds the `RecordKindShadowObserver` type.
- **MCP.** The same 12 tools are available and the `@staix/mcp-stdio` pin stays at 1.2.1. No MCP path calls adec.
- **CLI.** `amem consolidate` and the review commands behave as in 0.49.0 unless `decide.recordKind` is `shadow`. Then consolidation sends permitted Record text to the configured loopback adec, and review accept, reject, decide and walk add a counted note (`shadowLabelFailed` in JSON) when a label fails. `amem status` text adds a `record kind shadow` line (`off` by default). `amem status --json` adds a `recordKindShadow` object only when `decide.recordKind` is set or a shadow run was recorded; otherwise the JSON shape is unchanged.
- **Sync and doctor.** Behavior is unchanged from 0.49.0. Upgrading changes the attested package bytes and version, so an active placement home renews its writer inventory as described in [Upgrade and renew on an active home](docs/sync.md#upgrade-and-renew-on-an-active-home).
- **Agent-hub.** The `@staix/cli-output` pin moves from 0.1.5 to 0.1.6, so agent-hub 0.52.0, which pins 0.1.5, refuses this agent-mem. Use an agent-hub release that pins cli-output 0.1.6.

## 0.49.0

### Added

- `amem skills remove <host>` removes only amem's verified skill directories (preview by default, `--apply` to remove) and never touches host configuration, hooks, MCP entries or setup receipts; `amem manifest --json` lists the packaged skills under `skills`; `setup --undo` help names it for the skills-only hand-over to agent-suite. Refs #751, task 556.
- Add stdout-only read-only JSONL export of live curated project notes with session metadata for non-JavaScript hosts. Incomplete index snapshots produce a trailer without note rows. Refs #761 (task 554).
- On Linux, confirmed purge plans with `--match-file` now rebuild and replace capture and candidate databases. They use the optional root-owned sudo helper or a per-run `--accept-unproven-handles` acknowledgement. Refs #748.
- Linux matcher proof adds optional handle evidence to saved plans and purge receipts. Older strict readers reject the new fields before any purge effect and leave pending recovery state intact. macOS and curated-only receipt bytes stay unchanged. Refs #748.

### Changed

- Development and release tooling uses `@staix/repo-tools` 0.1.0 (exact dev pin): `bun run check:docs` replaces `scripts/check-docs.ts`, and a closing-reference check pinned by full commit SHA runs on pull requests. The release verifies the tag in a read-only job after both OS gates. The OIDC publish job runs no repository script and publishes with `--ignore-scripts`. Refs #764 (task 558).

### Compatibility with N-1 (0.48.0)

- **Storage and formats.** No index version change and no format floor is raised. Curated, capture, candidate and sync data are unchanged. Linux `--match-file` purge plans and receipts may carry the new optional handle evidence; 0.48.0's strict readers refuse such a plan or receipt before any purge effect and leave pending recovery state intact. macOS and curated-only plans and receipts keep their 0.48.0 bytes.
- **Host API.** The library exports (runtime and types) and the host API version are unchanged.
- **MCP.** The same 12 tools are available and the `@staix/mcp-stdio` pin stays at 1.2.1.
- **CLI.** New: `amem skills remove <host>` (preview by default, `--apply`), `amem project export <key> --format jsonl --read-only` (stdout only, with a completeness trailer), and `--print-handle-helper` and `--accept-unproven-handles` on `amem purge`. On Linux, `--match-file` purges that 0.48.0 refused are now confirmed with the root-owned helper or a per-run `--accept-unproven-handles`. `amem manifest --json` adds a `skills` list of `{name, path}` entries; the existing fields keep their shape, `version` reads 0.49.0, and `commands` lists the same top-level commands. Existing commands keep their 0.48.0 behavior.
- **Sync and doctor.** Sync and doctor behavior is unchanged from 0.48.0. Upgrading changes the attested package bytes and version, so an active placement home renews its writer inventory as described in [Upgrade and renew on an active home](docs/sync.md#upgrade-and-renew-on-an-active-home).
- **Agent-hub.** The `@staix/cli-output` pin stays at 0.1.5 and no runtime dependency changed, so agent-hub pin compatibility is the same as for 0.48.0. `@staix/repo-tools` is a development dependency only and is not in the package.

## 0.48.0

### Added

- Confirm and resume a local curated purge on a placement home. The cut stages byte-preserving survivors and fresh indexes, retains compatible holds, and blocks ordinary publication pending a manual move. Refs #189.
- On macOS, confirmed purge plans with `--match-file` rebuild affected capture and candidate databases from survivors, then replace the verified SQLite files under the purge barrier. Refs #189.
- Preview and confirm fenced remote purge publication on GitHub. Stage verified survivor snapshots on successor refs and publish a create-once binding with a text-free announcement. Ordinary sync stays blocked pending a separate rebind. Refs #747.
- Purge receipt compatibility: newer readers accept older local receipts. An older strict receipt reader refuses the added predecessor fields before performing recovery or modifying data. No format floor is raised. Refs #747.
- Report verified pending remote purges in sync and doctor, with explicit peer cut and successor rebind commands. Ordinary sync uses successor refs only after a reviewed rebind. Refs #747.
- Rebind compatibility: older binaries ignore the new rebind record and continue to refuse ordinary publication on the retained block, with no data effects. No format floor is raised. Refs #747.
- Preview and confirm exact fenced GitHub predecessor ref deletion with an isolated App. Peers can verify a pending purge after predecessor refs disappear. Refs #747.
- Enable generation-qualified remote purges for rebound homes. Sync discovers original, successor and purge announcement refs and checks for pending peer cuts. Chained rebinds use epoch-specific files. Older binaries retain the original publication barrier. Refs #747 and #753.

### Docs

- `docs/contracts.md` states the decided placement-sync event-loop bound (about 1.1 to 1.3 s on the 4,000-row fixture) and the atomic units that set it. Refs #462.

### Fixed

- Placement writer listing, renewal and checkpoints use the active agent-suite install for a setup target once its MCP shim and all amem hooks can be verified at that root. Mixed or unresolved wiring keeps the recorded root required. Refs #743.

### Compatibility with N-1 (0.47.0)

- **Storage and formats.** No index version change, and no command raises a format floor implicitly. A home that never runs a purge is unchanged. Confirming a local purge requires the person to raise the curated and sync reader floors with `amem formats raise` first (plus capture and candidates for a `--match-file` cut), after which 0.47.0 is refused by those floors. Purge receipts, rebind records and peer purge status are new files that 0.47.0 does not read.
- **Host API.** The library exports and host API version are unchanged.
- **MCP.** The same 12 tools are available and the `@staix/mcp-stdio` pin stays at 1.2.1.
- **CLI.** `amem purge <id>` and its `--match-file` preview keep their 0.47.0 output, but now refuse when a surviving generation-bound prune or `vault_link` row lies outside the removal set, where 0.47.0 returned the preview. New: `--out`, `--plan`, `--confirm` and `--resume` on `amem purge`, and the `amem purge remote` command with `--peer`, `--rebind` and `--delete`. Matcher cleanup is confirmed only on macOS; other platforms refuse the matcher plan before any write and point to the manual cleanup.
- **Sync and doctor.** Placement sync now also lists `amem-purge/*` and `amem-next/*` refs and refuses with a pending peer purge when a validated announcement is advertised. 0.47.0 does not read announcements: until the fenced predecessor refs are deleted it keeps fetching and importing them, including the purged rows, and only refuses with its ordinary missing-ref refusal after a cached predecessor ref disappears. Upgrade every peer to 0.48.0 before relying on an announcement as a cutoff, or treat 0.47.0 peers as unreached. `amem doctor --json` adds an optional `peerPurge` object. Upgrading changes the attested package bytes and version, so an active placement home renews its writer inventory as described in [Upgrade and renew on an active home](docs/sync.md#upgrade-and-renew-on-an-active-home).
- **Agent-hub.** The `@staix/cli-output` pin stays at 0.1.5, unchanged from 0.47.0, so agent-hub pin compatibility is the same as for 0.47.0.

## 0.47.0

### Fixed

- `amem mcp` starts and serves capture when the bound project's realm is outside the active placement inventory. Search and timeline return screened capture and repository hits with a `curatedUnavailable` message that names the refusal class and remedy; tools that need curated memory, including `amem_remember`, return the placement refusal as a tool error. Refs #734.

- `amem doctor` flags a writer root that a running library host (agent-hub, vault-mem) loads but the active placement inventory leaves out, a `migrate --sync-placement` renewal warns when `--writer-root` omits such a live root, and `--writers` prints the renewal commands only when the inventory differs from the suggested roots (#732).

- Doctor recognizes agent-suite MCP shims and `current`-linked hooks that resolve to the receipted install. Drift after a suite upgrade directs the operator to agent-suite. Refs #731.

- A final Stop or SessionEnd hook whose 60 ms scan window expires now keeps staging the summary lines of its bounded tail until the unchanged hard deadline, instead of leaving them for a later hook (#215). The continuation still stops at the hard deadline, a full spool or a genuine Record line, and its final replay stays bounded; anything left over is picked up by the next scan as before (task 526).

### Changed

- Hook processes load less code. `src/memory/shard.ts` and `src/memory/sync-placement-guard.ts` now load the sync-placement active-binding and realm-inventory modules and the search index module only when a call needs them, so a capture hook no longer parses them. This cuts the eager import closure of `src/hooks.ts` from 67 modules (736 KB) to 41 (405 KB). On a placement-v3 home a Stop hook also skips them, and the realm chain loads only when a command runs the curated preflight. `bun scripts/check-boundary.ts` now refuses growth of that closure past `scripts/hook-closure.allow.json` and names each new static module and its importer. Refs #729 (task 531).

- Capacity proposals separate disk and performance reasons and identify cuts driven solely by performance. The retention adjustment uses the accepted 320 MB live MCP search process peak threshold. Refs #733. Refs #565.

### Compatibility with N-1 (0.46.0)

- **Storage and formats.** No on-disk format, index version or format-floor change.
- **Host API.** The host API version is unchanged. `McpOptions` gains an optional `failureText` callback that turns a handler error into the tool error text; hosts that omit it keep the 0.46.0 behavior.
- **MCP.** The same 12 tools are available and the `@staix/mcp-stdio` pin stays at 1.2.1. Startup, search and timeline differ only in a project outside the placement inventory: 0.46.0 exits at startup there, while 0.47.0 serves capture, adds `curatedUnavailable` to search, and returns timeline as an object with `entries` and `curatedUnavailable` instead of an array. `amem_capacity` returns the new capacity report in every project (see Capacity).
- **Capacity.** `amem capacity --json` and the `amem_capacity` MCP tool add `proposal.reasons` with disk, performance and performance-only-cut lists. The R3 search-memory term now halves retention only above 320 MB instead of 200 MB, so a home measured between those values gets no retention cut from it that 0.46.0 would have proposed.
- **Doctor and sync placement.** Doctor no longer suggests standalone `amem setup` for targets that agent-suite wires and directs suite-upgrade drift to agent-suite. On a placement-activated home the `writers` section can report `attention` with `liveOutside` after a verified inventory. A renewal whose `--writer-root` list omits a live library-host root adds a warning line and a JSON `warnings` entry (`live-writer-root-omitted`). `--writers` prints no renewal when the inventory already matches, and its `--json` adds `inventoryMatches`. Upgrading changes the attested package bytes and version, so an active placement home renews its writer inventory as described in [Upgrade and renew on an active home](docs/sync.md#upgrade-and-renew-on-an-active-home).
- **Agent-hub.** The `@staix/cli-output` pin stays at 0.1.5, so agent-hub 0.51.0 still refuses this agent-mem. Use an agent-hub release that pins cli-output 0.1.5.

## 0.46.0

### Added

- Curated notes can carry a pseudonymous writer-session key through sync and portable JSONL. Existing notes stay unchanged. Agent-mem 0.45.0 reads these notes in storage but its project importer skips rows with the new key. Refs #722.

### Changed

- Writer measurement bounds files, bytes and namespace entries per root instead of across the whole inventory, so many ordinary installs fit; pins and writer IDs are unchanged. A writer bound refusal names its kind, observed count, limit and the root's position (never a path) with a next step, in human and `--json` output, and the renewal dry-run returns that cause instead of an empty, all-unverified preview. `amem migrate --sync-placement --writers` classifies roots as required, live, unproven or present-only, leaves superseded unused roots out, prints per-root totals and the plain renewal commands before the checkpoint command. Refs #702.

- Pin `@staix/mcp-stdio` to 1.2.1. It adds a Unix-socket transport and per-session handler context that `amem mcp` does not use, and fixes a case-insensitive socket alias; the stdio transport and its recorded transcripts are unchanged.

### Compatibility with N-1 (0.45.0)

- **Storage and formats.** Notes can carry the optional `session` key. It is part of the authored entry ID, and existing rows are never rewritten. There is no on-disk format, index version or format-floor change. 0.45.0 reads and indexes rows that carry `session` and ignores the key. Its `amem project import` skips JSONL notes that carry the key, so import those exports with 0.46.0. Promoting a session-bearing short note with 0.45.0 drops `session` from the long-term copy, which can then get a different authored ID; promote those notes with 0.46.0.
- **Host API.** The changes are additive and the host API version is unchanged. `MemoryStore.note` keeps the boolean second argument and also accepts `{ ownClock, session }`. `NoteInput` gains an optional `session`. `PlacementWriterContextError` and `SyncPlacementWriterError` gain an optional `bound`.
- **Sync placement writers.** Bounds are now per root. The pin and writer-ID algorithm and the attestation format are unchanged, but upgrading changes the hashed package and plugin bytes and the attested version, so an active home must follow [Upgrade and renew on an active home](docs/sync.md#upgrade-and-renew-on-an-active-home) to renew its writer inventory. An inventory that 0.45.0 accepts is still accepted. An inventory that 0.45.0 refused only because of the summed total can now pass, but a 0.45.0 CLI that measures the same home still applies the aggregate bound. `--writers --json` keeps `amem.placement-writers/v1` and adds `roots`, `limits` and `renewal`. A bound refusal adds `kind`, `limit`, `observed` and, for a per-root bound, `rootIndex`.
- **MCP.** The same 12 tools are available. The exact `@staix/mcp-stdio` pin moves from 1.1.0 to 1.2.1. The stdio transport and its recorded transcripts are unchanged.
- **Agent-hub.** The `@staix/cli-output` pin stays at 0.1.5, so the 0.45.0 restriction still applies: agent-hub 0.51.0 refuses this agent-mem. Use an agent-hub release that pins cli-output 0.1.5. Agent-hub recovery accepts any exact mcp-stdio pin.
- **CLI output.** Defaults are unchanged. `amem migrate --sync-placement --writers` adds class, evidence and per-root size to each root row, and prints the renewal commands before the checkpoint command.

## 0.45.0

### Added

- `amem manifest --json` names `instructionBlock`, the package-relative path of the agents instruction block (`instructions/amem-agents.md`) that installers such as `asuite blocks` read. The text is the memory block `dot` wrote before, without markers; the package now owns its wording. Refs #719.

- Opt in to serving the five bundled skills and their supporting files with `amem mcp --skills`. Setup continues to register the server without the flag. Refs #700.

### Changed

- Each packaged skill (`skills/amem-*/`) now ships `references/amem-adapter.md`, a byte copy of `skills/_shared/amem-adapter.md`, so a skill directory linked straight from the installed package reaches the adapter without a `..` path. The installer accepts only a copy equal to `_shared`, and its installed files and marker are unchanged. `amem mcp --skills` serves the same bytes without its `extra` adapter entry. The boundary check and a test fail on drift. Refs #709.

- Placement sync reuses the current inventory scan for synchronous journal reservation checks and calculates reserved names from a read-only frontier. Write-boundary token checks remain in place. Refs #462 (task 510).

- Placement sync reuses a validated live-window publication read (v2 roots included, without archived decision references) for one exact journal inventory token instead of decoding the plan again on every check, and a batch append reads its publication once for the whole batch. Every read still takes the inventory, and a changed stamp, a refusal or the end of the sync drops the memo. No file format, record or refusal change. Refs #462 (task 504).

### Fixed

- Pin `@staix/cli-output` to 0.1.5 so terminal output removes a stray ESC and the complete following character, including characters outside the Basic Multilingual Plane. Refs STAIxBWLB/cli-output#44.

### Compatibility with N-1 (0.44.1)

- **Agent-hub.** Agent-hub 0.51.0 refuses this agent-mem because its recovery check requires matching cli-output pins, as it did when agent-mem 0.42.0 raised that pin. Use an agent-hub release that pins cli-output 0.1.5.
- **MCP.** The same 12 tools are available. Serving bundled skills requires `amem mcp --skills`. The exact `@staix/mcp-stdio` pin is 1.1.0.
- **CLI output.** The stray ESC fix preserves well-formed Unicode. Output defaults stay the same.
- **Skills and setup.** Each packaged skill carries `references/amem-adapter.md`, a byte copy of the shared adapter in `_shared` (#709), so a skill directory linked from the package is self-contained. `amem setup` installs the same files and `.amem-skill.json` marker as 0.44.1.
- **Manifest.** The manifest adds `instructionBlock`. The 0.44.1 manifest has no such field, so `asuite blocks` returns no amem block for that release.
- **Storage and formats.** No on-disk format, index version or format-floor change.

## 0.44.1

### Added

- The `v0.44.1` source tag includes language-neutral secret, deny-path and configured PII screening examples under `test/fixtures/screening-v1/`, with a SHA-256 manifest for consumer conformance checks. Refs #705.

### Changed

- Reopening a generation index skips the foreign replay rebuild when the active view has no realm for the shard and its foreign tables are empty. The on-disk format is unchanged. Refs #462.

## 0.44.0

### Changed

- Every amem SQLite writer (curated index, search FTS, capture, candidates, work lists) now sets `journal_size_limit` to 4 MiB on open. A full index rebuild, a search resync and `close()` run a best-effort, non-blocking `wal_checkpoint(TRUNCATE)` that skips when a reader holds the WAL. Capture hooks only set the limit and never checkpoint. No file format or `INDEX_VERSION` change. Refs #687.
- `readCuratedEntries` now reads an index with pending WAL frames through a bounded private copy (main file plus `-wal`, at most 128 MiB per index and 256 MiB per call) in a fresh 0700 temporary directory outside the memory home, instead of answering `incomplete`. The sources must be private single-link regular files, a source stamp is checked before and after the copy and after the read, and the copy is removed on every path. The memory home stays byte- and mtime-identical. Refs #684.

### Fixed

- `readCuratedEntries` charges its backward newline scan to the same 16 MiB per-call freshness budget as prefix hashing, so a segment with a very long unterminated tail answers `incomplete: true` after reading at most that budget instead of scanning the whole file. No result-shape, write or rebuild change. Refs #692.

### Compatibility with N-1 (0.43.0)

- **Read-only host API.** `readCuratedEntries` keeps the same signature and result shape. Pending WAL frames are readable through the bounded private copy when it can be verified. A lookup that exceeds the freshness budget reports `incomplete: true` without refreshing the index.
- **SQLite storage.** WAL limits and best-effort checkpoints use the existing database format and index version. Both releases can read the same databases.

## 0.43.0

### Added

- `amem ingest opencode`, `amem ingest gemini` and `amem ingest agy` capture OpenCode, Gemini CLI and Antigravity sessions. A session counts for a project only when it is bound to exactly that one project directory; others are skipped and counted as `unattributed`. Only messages final at read time are taken (Gemini after replaying rewinds and patches, finished OpenCode messages after 30 s quiet, Antigravity DONE steps), keyed by session and message id. SQLite stores are read from an in-memory copy, never in place, and an OpenCode store with pending WAL frames is reported by `amem doctor`. `amem setup gemini` adds a SessionEnd hook (`timeout: 3000`) from Gemini CLI 0.67.0. Gemini Records are refused as finality-unavailable. Refs #647.
- `readCuratedEntries(base, ids, { policy, includeArchived?, maxRows? })` looks up curated entries by id for read-only hosts (vault-mem `evidence --cross-store`). It writes nothing to the home: each index is opened `immutable=1`, with no mkdir, chmod, schema write, lease or index refresh. An absent, stale or WAL-pending index makes the answer `incomplete: true` instead of being rebuilt. Returned views match `MemoryStore.get`, and a policy-declined id is absent like a missing one. The export is additive on host API v1. Refs #680.
- `amem purge <id>` previews a sealed local removal plan for split placement homes, with optional private-file matching in capture and candidates. Refs #189.
- `CaptureStore.rowsFiltered` lets read-only hosts apply exact event, tool and time filters inside the existing capture window, before reading the matching row bodies. Existing `rows()`, capture storage and indexes stay unchanged. Refs #676.

### Changed

- The `@staix/mcp-stdio` runtime dependency is pinned at exactly 0.5.0 (was 0.4.0). MCP refusals for an unknown argument now list the accepted field names or say no arguments are accepted. Hosts that pin mcp-stdio exactly should raise to 0.5.0 with the release that ships this. Task 493.
- Added local purge admission and publication barriers for a future confirmed cut. Doctor reports a pending purge without opening the store. Refs #189.

### Tests

- Make work-list ordering and MCP peak attribution fixtures deterministic. Refs #675.

### Compatibility with N-1 (0.42.0)

- **Doctor JSON.** The normal report adds capture rows for OpenCode, Gemini CLI and Antigravity. With a pending purge marker, the CLI emits a status-only report with a `purge` object. Consumers can check for that object before reading the normal report sections.
- **Ingest and setup.** The three new ingest kinds append existing capture rows readable by 0.42.0. The Gemini SessionEnd hook requires Gemini CLI 0.67.0 or later and a current amem install.
- **Local purge barriers.** `purge-intent.json` blocks reader and writer admission, and `purge-publication-block.json` blocks ordinary publication after the intent clears. Version 0.42.0 does not understand these files. This release includes the barriers only. A future confirmed cut requires an explicitly raised formats floor and a complete attested writer inventory.
- **Host API.** `CaptureStore.rowsFiltered` is additive. Existing capture schemas, indexes and `rows()` behavior are unchanged. Hosts supporting 0.42.0 can check for the method and use their existing bounded read path when it is absent.
- **Read-only host API.** `readCuratedEntries` is additive. Hosts can check for the export before calling it. It opens nothing writable. A shard whose index has pending WAL frames reports `incomplete: true` (follow-up #684).
- **Purge preview.** `amem purge <id>` is a new read-only command. Version 0.42.0 does not have it. Preview makes no storage changes.
- **MCP refusal text.** Unknown-argument refusals append the accepted fields, or say that no arguments are accepted. Only the refusal text changes.
- **Agent-hub.** Runtime pins are `@staix/cli-output` 0.1.4 and `@staix/mcp-stdio` 0.5.0 (raised from 0.4.0). Agent-hub 0.49.0 refuses this agent-mem because its recovery check requires matching cli-output pins. Use an agent-hub release that includes agent-hub#1772.

## 0.42.0

### Added

- Curated FTS finds unspaced Korean compounds, and candidate overlap hints keep two-syllable Hangul terms after particle and stopword filtering. A separate search cache lets older versions keep their own index. Refs #583.
- `amem_remember` takes an optional `topic` (`[a-z0-9][a-z0-9/-]{0,63}`). When exactly one live note of the project carries that topic, the candidate becomes a correction of it, bound to its current revision like `amem_correct`, and `amem review` shows the old and new text; with two to eight matches, the candidate lists all of them and accepting supersedes none. More than eight matches refuses without queuing a candidate. The topic is stored as an `about` node `topic:<key>`, so older readers keep these notes and no format floor is needed. Search, show and `list --json` print it. A person still accepts every candidate. Refs #580.
- `amem setup agy --refresh [--apply]` previews, then refreshes, every receipted Antigravity workspace in one run; a deleted repository is reported with its restore-then-undo step and one workspace's refusal never stops the others. `amem doctor` reports an existing acon console plugin manifest that names a missing module, a changed hash or an older amem install and names `amem setup console --apply`; `amem setup all` refreshes such a manifest when it already exists and never creates one. Refs #659.
- `amem migrate --sync-placement --checkpoint` takes `--out <file>` (a new 0600 file, never an existing path or a link) and `--discovered-writers` (the roots `--writers` suggests). `--confirm --plan <file>` without `--writer-root` reads the roots from the sealed plan and measures each one again. `--writers` lists library hosts from live processes and from `ahub`/`vmem` on `PATH` under the additive `runningHosts` field and suggests those with a readable version. Refs #660.

### Changed

- Pin `@staix/cli-output` to 0.1.4 for compatibility with the coordinated agent-hub recovery update (agent-hub#1768). Default CLI output stays the same.
- Local and remote realm admission and same-epoch placement writer renewal now run with existing amem reader sessions open. Initial placement activation still requires readers to close. Same-epoch renewal keeps the current checkpoint window. Use `--admit .` to select the current Git project. Refs #658.
- MCP stdio uses the first-party `@staix/mcp-stdio` package. Invalid arguments name the field (for example, `query: expected string`) and malformed UTF-8 receives `-32700 Invalid UTF-8 input`. Initialize now prefers `2025-11-25` for unsupported versions, and the server also supports stateless `2026-07-28` discovery and per-request metadata. Both newer revisions return schema failures as tool errors, while earlier revisions retain JSON-RPC `-32602`. The core validates advertised schemas at startup and rejects NUL in argument property names. Tool handlers, #646 limits, and the confirmed-write observation retain their behavior. Refs #587.

### Performance

- Placement sync reuses validated shard metadata and reduces repeated source-fence and remote-verification work during a run. Publication still rechecks the bound inputs. Refs #655, #663.

### Fixed

- Codex can list amem tools when its MCP request includes progress metadata. The exact `@staix/mcp-stdio` pin is now 0.4.0, which also lets a client retry initialization after a rejected stateless probe. Agent-hub 0.49.0 includes recovery support for the declared MCP dependency (agent-hub#1737). The cli-output pin still requires host lockstep, below.
- A preference write that needs a format floor now points to `amem formats raise` for preview and confirmation. CI checks named refusal commands and flags and prevents the unnamed-refusal baseline from growing. Refs #584.
- `amem formats raise` lists a setup or placement inventory root removed from disk, with no live process running from it, as `absent` instead of refusing it at an unknown version; a present root with a missing or corrupt `package.json` still refuses. When `amem setup <target> --apply` repairs a receipt whose install was removed, its placement warning says to renew the writer inventory after setup. Refs #660.
- Placement admission lock refusals point to the admission dry-run and `amem sync --status`. Live-reader fence text changes from "is readers" to "blocked by live readers". Mixed-case GitHub keys and filesystem paths passed to `--admit` now refuse before creating a realm. Refs #658.
- `amem sync --if-due` and other stopped placement syncs report a stop before any publication attempt as `Placement sync stopped before publication (phase ...)`, with failure cause `stopped` and no refusal, instead of `category other`. The stopped batch's realms read `not-run` instead of `failed`, and earlier batches keep their receipts and no-op entries. A deadline-stopped `--if-due` run names `amem sync` as the way to finish without the deadline, and it starts a 15-minute backoff or preserves any existing longer backoff. A stop after the attempt was prepared still reports `unknown`. Refs #657.
- The MCP schemas for `amem_brief`, `amem_work_state_write` and `amem_remember` lower their argument limits to fit the stdio frame. Requests accepted under the old limits can now be refused by schema validation. Oversized `amem_search` results return whole ranked hits with a truncation flag and a narrowing hint. Refs #646.

### Compatibility with N-1 (0.41.0)

- **Host recovery and installation.** The exact runtime dependencies are `@staix/cli-output@0.1.4` and `@staix/mcp-stdio@0.4.0`. Agent-hub 0.49.0 still pins cli-output 0.1.3 and its recovery check refuses this agent-mem. Use 0.42.0 inside agent-hub only after a host release includes agent-hub#1768 and pins cli-output 0.1.4. Ordinary agent-mem CLI output retains its existing defaults.
- **MCP.** The twelve tool names stay available. `amem_remember` adds an optional `topic` argument. The new schema limits can refuse requests that 0.41.0 accepted, and large search results return whole hits with truncation metadata. Initialize-era tool listings accept progress metadata. Stateless clients can use the 2026-07-28 protocol, and rejected stateless probes leave initialize available.
- **Authored data and search.** Topic-bearing notes use existing `about` nodes. 0.41.0 can read and replay them. Search uses a separate derived file for the Hangul shadow column, so 0.41.0 keeps its own search cache. Entry IDs, hash rules, curated index version and recorded floors stay unchanged.
- **Placement and checkpoint.** The placement wire format, journals and immutable activation records stay unchanged. Active homes can admit a realm or renew writers with existing reader sessions open. Initial activation still fences readers. Upgrading changes the measured writer pins. Run `amem migrate --sync-placement --writers`, then preview and apply the complete revised inventory. If the live window needs compaction, save and confirm a checkpoint. 0.41.0 lacks the new writer discovery and plan-output flags. The CLI now distinguishes a pre-publication stop from a retained attempt.
- **Setup and diagnostics.** The existing per-workspace Antigravity receipts and console manifest layout remain readable. The new aggregate refresh commands are available in 0.42.0. Doctor can report a stale console manifest, and the writers listing adds discovered hosts. Existing setup and memory schemas stay unchanged.

## 0.41.0

### Added

- `amem migrate --sync-placement --writers [--json]` lists the placement writer inventory (each root present or missing, with its version), the running install, the setup receipts' launcher roots, and the present roots to declare with the exact saving-preview command for a checkpoint renewal. It is read-only and searches no other paths. The doctor writer finding and the checkpoint `candidate` refusal name it first. Refs #639.

### Fixed

- A placement checkpoint renewal no longer refuses as `writer-below-floor` when an install in the current inventory was already removed from disk and the new plan leaves it out. A removed install that is still passed as `--writer-root` now refuses in both the preview and the confirm with a cause naming that root. Floors, `formats.json` and storage formats are unchanged. Refs #634.
- Placement checkpoint previews report writer verification failures with the same category and repair guidance as sync, including when a setup receipt points to a missing install. The guidance is available in text and JSON for both person and agent sessions. Refs #635.
- Placement checkpoint previews check declared and retained writer versions against the recorded floors before sealing a plan. Preview and confirm both show the same writer-version refusal and return exit 1 with its cause under `--json`. The preview still reports when the 0.30.0 home floor needs to be raised. Refs #642.
- A reader registration clears leases of processes that are provably gone in its own scope (`readers` or `shard-readers`), so doctor's `readers` attention state clears without a migration. The test is one pid syscall (ESRCH): a pid that still exists, an unreadable or unverifiable file, a link, and a reused pid's lease are left alone, and migration admission keeps its pid-plus-signature test. At most 256 lease names are scanned per registration. The lease format, its file name, migration and the checkpoint fence are unchanged. #632.
- When an Antigravity setup receipt points to a missing install, sync and doctor direct you to `amem setup agy --list`. The listing shows each receipt workspace and the apply and undo commands to run from it. Refs #636.

### Compatibility with N-1 (0.40.0)

- Writer renewal (#634, #642): the checkpoint confirm skips an inventoried install that is gone from disk and left out of the new plan, and the preview now runs the same writer-version floor check as the confirm. A deleted `--writer-root` refuses with a new internal cause, `writer-missing`, in both steps. A plan that 0.40.0's preview accepted but its confirm refused can now be renewed. Formats, floors and the journal are unchanged.
- Checkpoint refusals (#635, #642): with `--json`, a writer-context refusal and `writer-below-floor` return `{ ok: false, refusal, message }` on stdout with exit 1 instead of an error on stderr. Human text keeps the fixed messages. A script that parsed only stderr for these refusals must read stdout.
- New read-only commands (#636, #639): `amem setup agy --list [--json]` and `amem migrate --sync-placement --writers [--json]` (schema `amem.placement-writers/v1`). They write nothing, and 0.40.0 has neither.
- Messages (#635, #636, #639): the agy setup-receipt remedy names `amem setup agy --list`, the checkpoint `candidate` refusal and doctor's `writers` finding name `--writers` first. Categories, cause classes, status fields and default doctor JSON are unchanged.
- Reader leases (#632): a new registration removes leases whose pid no longer exists in its own scope. The lease format and file names are unchanged; 0.40.0 readers keep registering and renewing their own leases as before.
- Authoritative data and tooling: storage formats, entry ids and hashing, existing schema identifiers, sync transport and placement records, writer-pin rules, MCP tool names, the library API and format floors remain unchanged. Writer fingerprints still reflect the measured install, so writer renewal applies when upgrading; run `amem migrate --sync-placement --writers` and the checkpoint it prints, with sessions open. The exact `@staix/cli-output` pin stays at 0.1.3.

## 0.40.0

### Added

- When a working directory resolves to a different project key than before (for example after a remote is added), the session brief, `amem status` and `amem doctor` name both keys, the old key's curated note count and the complete `amem alias add` command. `amem project keep-separate` previews and, with `--confirm`, ends the notice without joining. The SessionStart hook records the key per directory in a new local `roots.jsonl` that holds only a hash of the real path and is never synced or exported. #581.

### Changed

- `amem project export` leaves capture rows out by default. A default bundle holds curated notes, goals and work lists and opens no capture database. `--include-capture` restores the previous bundle, screened as before. The receipt and `--json` report each count, the withheld count and `capture: included|excluded`. Leaving capture out is not redaction. #582.

### Fixed

- A placement sync reads the remote's placement refs once per run instead of once per target, and does not fetch a ref whose advertised tip it already holds. A warm no-op sync over many realms makes one `ls-remote` and no fetches. Moved remote heads are still fetched and audited, and receipts and formats are unchanged. #626.
- After an upgrade, the placement writer-proof refusal and the doctor `writers` finding name the checkpoint renewal first: save the preview as JSON (`(umask 077; set -C; amem migrate --sync-placement --checkpoint --writer-root ... --json > checkpoint-plan.json)`), then `--checkpoint --confirm --plan checkpoint-plan.json`, which runs while sessions stay open. The dry-run/apply renewal is named only as the fallback and requires every amem session to be closed. A renewal `--apply` refused for live readers, and `amem setup`'s out-of-inventory warning, name the same checkpoint steps. Categories, cause classes and status fields are unchanged. #624.
- The checkpoint preview's next step and the marked usage hint for a placement checkpoint name the saving form rather than a `<saved preview JSON>` placeholder: save the plan with `(umask 077; set -C; amem migrate --sync-placement --checkpoint --writer-root ... --json > checkpoint-plan.json)`, then `--confirm --plan checkpoint-plan.json` with the same writer roots. The human preview prints that next step as printed. The preview JSON's sealed plan and confirm's validation are unchanged. #627.

### Compatibility with N-1 (0.39.0)

- Project key transition (#581): `roots.jsonl` in the memory home is new, machine-local and holds only hashes of real paths. It is never synced or exported, and 0.39.0 ignores it. `amem project keep-separate --confirm` appends one `keep` line to it and writes nothing else. Status JSON can add an optional `projectTransition` object, doctor JSON an optional `transition` section, and the SessionStart brief one notice line. Existing fields keep their meanings.
- Project export (#582): `amem project export` and the library `exportProject` leave capture rows out unless `--include-capture` or `includeCapture: true` is passed. A caller that relied on capture rows being in the default bundle must now pass that option. The receipt and `--json` add `capture: included|excluded`. The bundle with capture included has the same format as 0.39.0's. `HOST_API_VERSION` stays at 1.
- Placement sync (#626): a run reads the remote's placement refs once and does not fetch a ref whose advertised tip it already holds. Storage, journal, ref, receipt and remote formats are unchanged, so 0.39.0 and 0.40.0 can share a home and a remote.
- Messages (#624, #627): the writer-proof refusal, the renewal readers refusal, the doctor `writers` finding, `amem setup`'s out-of-inventory warning and the checkpoint preview's next step change only their text. Categories, cause classes, status fields and exit codes are unchanged.
- Authoritative data and tooling: storage formats, entry ids and hashing, existing schema identifiers, sync transport and placement records, writer-pin rules, MCP tool names and format floors remain unchanged. Writer fingerprints still reflect the measured install, so normal writer verification and renewal apply when upgrading; the checkpoint renewal runs with sessions open. The exact `@staix/cli-output` pin stays at 0.1.3.

## 0.39.0

### Added

- Hosts can page task keys awaiting settlement with `MemoryStore.unsettledTaskKeys(project, { after, limit })` (Refs #610). Host API v1 callers can feature-detect the method. Each populated profile rebuilds a separate v6 derived index on first open and uses additional disk while the v5 index used by 0.38.0 remains alongside it. Both versions share the existing logs and storage formats.

### Fixed

- Sync status and doctor cadence retain the fixed cause and root category for writer-proof refusals, so writer renewal can be distinguished from generic failures. Refs #613.
- Placement sync reports the measured bound and checkpoint recovery steps in marked terminal sessions, including cadence sync. Refs #617.
- Native SessionStart retains near-limit curated briefs. Shared writes can rebuild up to two additional projects after invalidation, and `amem brief` can rebuild a work cache from existing logs. Publication failures record fixed reason codes. Refs #614.
- Invalid arguments to `amem formats raise` and other commands with argument-only usage checks now show usage and exit 2 in agent-marked sessions. Refs #596.

### Changed

- A placement sync with nothing to publish skips policy evaluation for each publication whose captured, journal and freshly read remote inputs match its last `not-needed` run, and reports the same receipt and counts. The derived cache `sync-noop-cache/` in the memory home is safe to delete and is never read for publication. Writer and remote verification still run for every publication. Refs #612.

- Runtime dependencies stay off the write path: the human renderers that use `@staix/cli-output` moved into presentation modules (`doctorText`, `migrationText`, `shardMigrationText`, `pruneText`, `capacityText`, `capacityApplyText`, `capacitySplitText`, `gcText` keep their package exports and bytes), and `bun scripts/check-boundary.ts` now fails when any write-path module (one that imports a write-capable built-in such as `node:fs`, `bun:sqlite` or `node:crypto`, or screens policy) imports a runtime dependency, directly or through other modules. Writer pins keep covering only amem's own files. Refs #592.

### Compatibility with N-1 (0.38.0)

- Derived curated index (#610): 0.39.0 builds a separate v6 index from existing rows on first open of each populated profile. The rebuild takes time and adds disk usage. 0.38.0 keeps using its v5 index alongside v6 when both releases share a home.
- Host API (#610): `MemoryStore.unsettledTaskKeys` is additive. Hosts can feature-detect it before calling it. `HOST_API_VERSION` stays at 1.
- Sync status (#613): a failed v1 sidecar can include optional `writerRefusal`, which 0.38.0 ignores. The existing cause and category retain their meanings and allowed values.
- No-op placement cache (#612): `sync-noop-cache/` is derived, machine-local and safe to delete. 0.38.0 ignores it. Writer and remote verification still run for each publication.
- SessionStart brief caches (#614): existing curated, preference and work cache schemas and bounds remain compatible. Curated preparation accounts for the full envelope, shared writes can recover up to two additional projects and `amem brief` can prepare work snapshots from existing logs.
- Metrics (#614): 0.38.0 readers ignore the new `brief-publication` kind, whose samples carry fixed section and failure-reason codes.
- CLI output (#613, #617): human sync failures include measured bounds and checkpoint steps, and sync status and doctor cadence identify writer refusals. Existing JSON fields and sync exit codes are retained. Sync status and doctor cadence can add optional `writerRefusal` under their respective operation and cadence sync records. Malformed command arguments now return usage and exit 2 in affected agent-marked sessions (#596).
- Authoritative data and tooling: storage formats, entry ids and hashing, existing schema identifiers, sync transport and placement records, writer-pin rules, writer-pin input scope, MCP tool names and format floors remain unchanged. Writer fingerprints still reflect the measured install, so normal writer verification and renewal rules apply when upgrading. The exact `@staix/cli-output` pin stays at 0.1.3.

## 0.38.0

### Changed

- Human output of `amem migrate` (generation and `--shards`), `amem prune`, `amem decay`, `amem spool replay`, `amem sync` (success and `--status`), `amem projects`, `amem usage`, `amem repo status` and `amem vault-candidates` follows the #590 layout: one header with the state, sections, aligned rows and tables, `⚠` findings and complete `→` commands. `--json` output, the preview, `--confirm` and `--apply` steps, exit codes and refusal texts are unchanged, and the exported host renderers (`migrationText`, `shardMigrationText`, `pruneText`, `usageText`, `vaultCandidatesText`, `vaultCandidatesAllText`, `renderSyncStatus`) and the host `sync` line keep their bytes. In an agent-marked session both the previous text and the new report are screened; a denial of either refuses with the existing fixed text (`policy_withheld` for reads, the withheld-receipt line for applied changes) and shows neither. Refs #590.
- Human list, search, show, receipt, ingest, capacity, gc and evaluation output follows the CLI layout grammar, with bounded tables, relative times and copyable next steps. `--json`, host output and policy boundaries are unchanged. Refs #590.
- Help follows the #590 layout. `amem help` groups the commands under Read, Write, Review, Maintenance and Setup with one summary each, never truncated. A command page has `▸ Usage`, `▸ Description`, `▸ Flags (N)`, `▸ Commands`, `▸ Examples` and `▸ Details`; global flags are listed once. Every summary is one imperative phrase of at most 60 characters with no design reference, and a lint test holds summaries, widths and examples to that. `amem help <unknown>` now exits 2, and every usage error prints one `Usage:` line and `Run 'amem help <command>' for details.` A bare `amem project`, `skills`, `formats`, `note` or `import` is a usage error instead of a misleading one. Refs #590.
- Parser change: a command no longer accepts its parent group's flags (#590 H5). Newly refused, all previously ignored: `--set` and `--k` on `amem eval audit`, `amem eval audit sample` and `amem eval audit score`; `--json` on `amem repo attributes`, `amem goal new`, `amem goal link`, `amem goal state`, `amem goal take` and `amem review walk`. `amem import codex` and `amem import claude-auto` keep declaring `--db`, `--limit`, `--restart` and `--capture-days`, so their existing refusal text is unchanged. Each is refused as an unknown option with exit code 2. Command and flag names, `--json` output, the other exit codes, refusal texts and the manifest are unchanged.
- Human output of `amem status` and `amem doctor` follows the layout grammar of #590. Each report has one header line with its state and one context line. Findings are `⚠` rows, each followed by `→` rows that hold one complete command, with no Markdown backticks; doctor's placement-writer paragraph becomes one finding with one row per command. Rows use worded labels instead of raw keys or JSON, relative times and binary size units, and state words that match the summary line (`warning`, `unknown`, `ok`, `skipped`). Wrapped text continues under its value. The `Next actions` lines and the per-run `Full report` line are gone. The dead reader lease line appears only with the new `--verbose` flag. `--json` output, exit codes and the agent-marked screening and refusal texts are unchanged. Scripts should use `--json`.
- Human `amem setup` output groups changes by target, summarizes skills and warnings, and ends with a summary. `--verbose` includes static notes. JSON and exit codes are unchanged. Refs #590.

### Compatibility with N-1 (0.37.0)

- Human output: every human report, receipt, table and help page changes layout (#590; PRs #598, #600, #601, #602, #603; tasks 425-429). A script that parses human output breaks; use `--json`, whose fields are unchanged.
- Exit codes and parsing: `amem help <unknown>` and a bare `amem project`, `skills`, `formats`, `note` or `import` now exit 2, and the parent-group flags listed above are refused as unknown options with exit 2. A script that passed one of those ignored flags must drop it. `amem status`, `amem doctor` and `amem setup` gain `--verbose`. Every other exit code is unchanged.
- Unchanged: storage formats, curated and capture logs, entry ids and hashing, the index version, schema strings, sync transport and placement records and writer pins, configuration keys, MCP tool names, arguments and results, agent-marked refusal texts, library exports and the bytes of the exported host renderers, and `HOST_API_VERSION` 1. The `@staix/cli-output` pin stays at 0.1.3. No floor is raised, and 0.37.0 and 0.38.0 share a home without restriction.

## 0.37.0

### Changed

- Human CLI output uses the shared output standard package `@staix/cli-output`, exact-pinned at 0.1.3, for color resolution, markers, painted spans and error lines. It is amem's first and only runtime dependency; the boundary check rejects any other runtime, optional or peer dependency. Color precedence, locale selection, marker cells, the colored two-cell TTY error marker, usage text, report layout, `--json` output and exit codes are unchanged. Painted text and ordinary error messages now remove terminal escape sequences and C0/C1 control characters, with complete and incomplete CSI sequences removed as a unit; a bare CR becomes LF and CRLF still becomes one LF; an empty colored span no longer emits an SGR pair. The report layout grammar for every human report is #590. Refs #576 (PRs #591, #593, #594; tasks 421, 422, 424).

### Compatibility with N-1 (0.36.0)

- Installation: an install, including a host's exact-pinned copy, now resolves `@staix/cli-output` 0.1.3 next to amem; an offline mirror needs both packages. The dependency has no dependencies of its own and declares Bun 1.4.2 or later, so the Bun floor stays 1.4.2.
- Writer pins: sync placement writer measurements cover amem's own runtime files and do not attest the dependency's bytes; whether they should is #592.
- Human output: a script that parses human output sees the sanitizing differences above. Scripts should use `--json`, which is unchanged.
- Unchanged: storage formats, curated and capture logs, entry ids and hashing, the index version, schema strings, sync transport and placement records, configuration keys, library exports and `HOST_API_VERSION` 1. No floor is raised, and 0.36.0 and 0.37.0 share a home without restriction.

## 0.36.0

### Added

- Opt-in sync-run placement checkpoint. With `syncPlacement.checkpointOnBound: true` in the machine `amem.config.json`, the CLI `amem sync`, including `--if-due`, runs one checkpoint when a publication refuses the `journal-objects` bound, then retries that batch once. The checkpoint runs only after the failed batch has released its locks, and only with writer pins identical to the active inventory. Changed pins, failed attestation, the epoch's last two checkpoints, a fence or any checkpoint refusal return `failure.cause: checkpoint-refused`, and nothing is written. `SyncResult.checkpoint` carries `{window, objectsBefore, objectsAfter}` (counts only), and the CLI prints one line. Hooks, `amem mcp` and capture never run it. `amem migrate --sync-placement --checkpoint-on-bound on|off` previews the change, and `--confirm` writes it atomically with mode 0600, keeping the other keys. Off by default. Refs #578 (PR #586, task 420).
- Decision chunk reuse (v2 publication plans). Decisions are partitioned by key-hash prefix, and a leaf splits only above 64 KiB. An unchanged leaf references the verified physical chunk of the latest completed, committed v2 publication for the same realm set, including owners archived by a checkpoint. References are flattened to the physical owner and re-verified before and after the chunk writes; an ambiguous latest owner falls back to inline leaves. This is opt-in through an explicitly raised `home` floor of 0.36.0 (`amem formats raise home 0.36.0`, preview then `--confirm`). Without that floor the writer keeps v1 plans, and if a v2 bootstrap would not fit, the writer attempts the v1 plan. Refs #577 (PR #585, task 417).

### Changed

- Checkpoint confirm, resume and abandon take a placement-exclusive fence (`withPlacementCheckpointFences`: the profile lock, home, realm and transport mutation locks and the generation sync lock) instead of requiring zero live reader leases. Open agent sessions and `amem mcp` servers no longer block a checkpoint. A running placement sync, admission or renewal still does, and that refusal names its own wait-and-rerun step. A reader that starts mid-checkpoint is refused by the profile lock. Activation, renewal and admission keep their fences unchanged. Refs #578 (PR #579, task 419).

### Fixed

- Agent-marked sessions print the fixed placement fence refusal (`PlacementInventoryFenceError`) instead of the masked line. Refs #578 (PR #579).

### Compatibility with N-1 (0.35.0)

- `amem.config.json`: `syncPlacement` is a new machine-file key, and a repository `.amem/config` cannot set it. 0.35.0 refuses a config file that carries it as an unknown key, so opt in only after every amem install that reads the home, including a host's pinned copy, runs 0.36.0 or later. Without the key, 0.35.0 and 0.36.0 read the same file.
- Sync results: `checkpoint-refused` is a new value in the closed `failure.cause` set, and `SyncResult.checkpoint` and `SyncOptions.placementCheckpoint` are optional additions. A 0.35.0-era host that switches on `failure.cause` should treat an unknown cause as a refusal with no automatic next step. The library host API (`HOST_API_VERSION` 1) is unchanged.
- Checkpoint fence: a 0.35.0 checkpoint still refuses while any reader lease is live. A 0.35.0 reader is fenced by the same profile lock during a 0.36.0 checkpoint. Neither version creates a window during sync unless the home opted in and the sync runs 0.36.0.
- Publication plans: a home without a raised floor keeps v1 plans, which 0.35.0 reads unchanged. After `amem formats raise home 0.36.0`, 0.35.0 refuses the home before access. Raise the floor only after every writer is upgraded. Existing journal records, the 256-object window and its record limits are unchanged.
- Unchanged: curated and capture logs, entry ids and hashing, the index version, schema strings other than the new v2 publication plan, transport rows and checkpoint archive layout. No floor is raised by this release.

## 0.35.0

### Added

- Packaged amem skills: five agent memory skills (diagnose/status, recall, remember, review, ops) plus a shared adapter ship in the package under `skills/`. They use the existing policy and preview/confirm flows. Refs #560 (PR #562).
- A staged skill installer and exporter. Installs carry an ownership marker (`.amem-skill.json`) and a content digest, are bounded, swap through a stage with rollback, and recover a verified interrupted swap on the next apply. Foreign or modified skills are preserved. Refs #560 (PR #561).
- `amem setup claude|codex|kimi|qwen` previews and installs bundled skills alongside MCP and hooks, and `--undo` removes unmodified amem-owned skills. `amem skills export <dir> [--json]` exports them for other hosts. A skill refusal is reported separately and does not block MCP or hook setup. #560 (PR #563).
- A skills root or export destination that is a symlink to a directory is followed. The link is preserved and both link and target are reported. Dangling, non-directory and memory-home or package-source targets are refused, and skill writes stop if a link is retargeted after the preview. #564 (PR #568).
- MCP phase memory peaks: `amem mcp` records content-free `mcp-phase` samples for rising process high-water marks, and `amem capacity` shows the phase where the peak was observed (`metrics.mcpPhasePeak` in `--json`). No new gate is added; the live peak above 200 MiB stays unattributed. PR #570.

### Changed

- `metrics.jsonl` trims at 128 KiB instead of 64 KiB, with per-kind byte quotas: 200 `hook` rows in 74 KiB, 200 `search` rows in 30 KiB, 32 `mcp-phase` rows in 6 KiB and 1 KiB for other kinds. A phase flood cannot evict hook or search rows. `readCaptureDrops` reads the newest 200 hook rows in a 128 KiB tail. PR #570.
- `amem migrate --sync-placement --dry-run --json`: `writers.refusalCategory` appears only when `missingCategories` is non-empty, and a new informational `changedCategory` names the category of a changed root. PR #569.
- Placement migration help and placement recovery diagnostics are actor-neutral and name `amem formats raise` for home-floor changes. Commands, flags, causes and confirmation requirements are unchanged. Refs #431 (PR #566, PR #572).

### Fixed

- The placement checkpoint preview inspects the retained window's published history within the existing 80 MiB/20000-object graph bound instead of the 8 MiB publish-side source screen, which refused large homes as `blob`. A history-bound refusal reports `shard history bound` with the bound kind, limit and observed count; `--json` returns `{ok:false, refusal:{category, cause, kind, limit, observed}, nextStep}` with exit 1. The publish-side screen and per-pack bounds are unchanged. #567 (PR #569, task 406).
- An unsafe entry in a packaged or owned skill tree is named by its relative path and the byte or file-count limit it exceeds. Ownership classification, marker and digest are unchanged. Refs #560 (PR #571).

### Diagnostics

- Each `hook-timeout-branch/v1` test line records spawn attempts and failures, per-owner spawn, kill, exit and reap times relative to the hook start, the deadline remaining at each spawn and fixture entry marker times. It carries no pids or paths. Test-side only. Refs #362 (PR #573, task 412).

### Compatibility with N-1 (0.34.0)

- Skills: new surface. 0.34.0 has no skills install, export, marker or digest. The `.amem-skill.json` marker `{tool, version, sha256}` and its framed SHA-256 digest are an on-disk contract from this release (docs/setup.md §Bundled skills). A 0.34.0 setup run neither installs nor removes skills and leaves 0.35.0-owned skill directories untouched.
- `amem migrate --sync-placement --dry-run --json`: a 0.34.0-era consumer that reads `writers.refusalCategory` finds it absent when no category is missing. Before, it named the changed root's category even then. Treat absence as no missing category; read `changedCategory` for the changed root. `missingCategories` and `differences` are unchanged.
- Checkpoint preview: a refusal that 0.34.0 raised as an uncaught `ShardHistoryError` (`blob`) now returns the `--json` shape `{ok:false, refusal:{category:"shard history", cause, kind, limit, observed}, nextStep}` with exit 1. Human output names the cause; `bound` is a new cause, and `history` a new checkpoint cause class.
- metrics.jsonl: 0.34.0 readers ignore the new `mcp-phase` kind. A 0.34.0 writer still trims at 64 KiB and keeps 200 rows of each kind (including `mcp-phase`) until upgraded. A 0.34.0 `readCaptureDrops` reads only its 64 KiB tail, so it may count fewer hook rows from a file a 0.35.0 writer has grown to 128 KiB.
- Refusal and diagnostic wording (#566, #572): text only. Causes, categories, commands, flags and confirmation flows are unchanged.
- Unchanged: curated and capture logs, entry ids and hashing, the index version, the schema strings, the sealed placement plan format, transport rows and `formats.json` floors. No floor is raised. The library host API (`HOST_API_VERSION` 1) is unchanged.

## 0.34.0

### Fixed

- Hooks no longer capture amem's own read tool calls (`amem_search`, `amem_show`, `amem_timeline`, `amem_brief` and the other read-only MCP tools, under the `mcp__amem__` and Claude plugin `mcp__plugin_agent-mem_agent-mem__` names, and Jcode's generic `mcp` call to server `amem`), so a search no longer returns its own query as a capture hit and timeline is not flooded by recall calls. Write tools, other servers' tools and every other tool are captured as before. Rows captured before this release stay until capture retention ages them out. Refs #540.

- A brief ranks rows by the number of requested paths or symbols each matches, capped at three, so fails that only co-reference a shared path no longer outrank a decision matching more of the work. Fails lead among equal match counts and direct rows precede one-hop neighbours. The row-local score never aggregates withheld rows; a withheld row can still consume one of the 96 screens and leave a later row unscreened. The byte, 5000-row scan, 64-item, screen and preference limits remain unchanged. Refs #542.

- A placement writer-context refusal reaches the person instead of one masked line: `amem sync` prints its fixed category, cause class and remedy (and `--json` returns it as a failed result instead of the generic refusal), `amem doctor` adds a `writers` section to a placement home, and `amem setup` warns when the root it would register is outside the active writer inventory while still writing nothing and refusing nothing on that warning. An inventory or history that cannot be read far enough to name a category is reported as unverified, never as a root the inventory does not hold. The documented order for moving an install root is in `docs/cli.md`. Refs #551.

- Recap and other SessionStart briefs avoid repeatedly deriving an unchanged home binding for every screened value. They compare bounded input hashes and fall back to the full binding check when inputs cannot be safely described. The live Recap target remains to be re-measured after release. Refs #359 (PR #557).

- Placement source capture counts metadata objects per home, user or project scope instead of applying one 256-object ceiling across the home. Homes past that former limit can sync while each scope and the retained directory, byte and whole-home bounds still fail closed. Refs #550 (PR #552).

### Changed

- `amem_timeline` keeps curated notes in the window ahead of capture and summarizes a session's consecutive tool calls as one `capture-run` entry (agent, session, span, counts, top tools; no excerpt), so tool calls no longer crowd out decisions and conversation. Collapsing never reads more rows, so a timeline can return fewer than `limit` entries. `expand: true` returns the previous raw output. The agent-marked CLI `list` gets the new default; the console Timeline panel requests `expand: true` and keeps its raw rows. Refs #544.
- Stale recall hints identify whether a path is missing in this checkout or all present paths have newer mtimes; either can result from branch or checkout activity rather than invalid memory. Existing consumers retain the boolean and may ignore the new reason; current CLI JSON parity remains unchanged. Refs #541.

### Diagnostics

- Transcript budget receipts include correlated worker kill, bounded-reap and metric-sample intervals. The remaining sample-to-parent-return value is an upper bound, not an exact exit or metric-write duration. Refs #367 (PR #553).
- Jcode journal budget-attempt receipts include nested scan, publication, worker spawn and cursor-close timing, plus existing progress fields. Cursor close can include a WAL checkpoint; it is not a separate checkpoint measurement. Refs #348 (PR #556).

### Compatibility with N-1 (0.33.0)

- Library: existing root and platform host API exports remain compatible. Hook metrics may carry optional `transcriptTiming` or `jcodeJournalTiming` fields; older metric readers can ignore them. No host pin is raised automatically.
- CLI and MCP: `amem_timeline` and agent-marked `amem list` reserve curated entries and may return a `capture-run` summary; MCP callers can request `expand: true` for the earlier raw ordering and shapes. Curated recall may add `staleReason`. A placement writer refusal under `amem sync --json` now returns an `ok: false` result with exit 0 instead of an early exception; human runs retain exit 1. Refs #544, #541, #551.
- Console: Timeline requests expanded raw entries. Doctor adds an optional placement `writers` section, and setup previews and apply receipts may add a writer-inventory warning. Refs #544, #551.
- Storage and sync: curated entry IDs, append-only logs, index version, transport rows and format floors are unchanged. Placement source capture now has per-scope and whole-home metadata bounds; no `formats.json` floor is raised. Refs #550.
- Hooks and setup: own amem read-only tool calls no longer produce capture rows; previously captured rows remain subject to retention. Existing setup receipts retain their restore behavior. Refs #540.

## 0.33.0

### Added

- Library hosts can negotiate the versioned host API via `HOST_API_VERSION` and `HOST_API_MIN` from the package root or platform entry point. Hosts built against the previous release retain their existing exact pins and do not gain a load-time check until updated. Format floors and placement writer attestation are unchanged. Refs #538.

### Compatibility with N-1 (0.32.1)

- Library: additive only. `HOST_API_VERSION` and `HOST_API_MIN` (both `1`) are new exports from the package root and `@staix/agent-mem/platform`; no existing export, signature or result shape changes. A host on 0.32.1 keeps its exact pin and behaves as before; a host may switch to a bounded range only after it checks the host API at load (`docs/contracts.md` §Versioned host library API). Refs #538.
- CLI, MCP and console: unchanged.
- Storage and sync: curated logs, entry ids, capture schema, index version, transport row bytes, remote refs and format floors are unchanged; no `formats.json` floor is raised, and placement writer attestation still requires a measured installed instance.
- Hooks and setup: unchanged.

## 0.32.1

### Fixed

- Uncached Recap no longer builds an unused search index in its private curated scratch copy. Live warm Recap timing remains to be measured. Refs #359.
- Recap no longer retries a scratch copy just because the observation-only hook metrics or record-variant journals changed, and those journals no longer invalidate reusable console panels by themselves. Curated, work, policy, placement and capture database/WAL changes remain witnessed. Live warm Recap timing remains to be measured. Refs #359.
- A reader's path `lstat` of the public prune intent or `profile.lock` that lands on an inode a cooperating writer has just unlinked reports a zero link count rather than `ENOENT`; the reader's wait loop, its before-stat of each file it opens and its final unresolved-intent check now read that count as the same normal disappearance instead of refusing the store open, and the bounded wait still stops at its original deadline. A second link outside the owned create-once phase, a foreign owner, a foreign mode and a symlink still refuse, and a zero-link `profile.json` still ends as unavailable. Refs #302.

## 0.32.0

### Changed

- `amem ingest` now prints human text on a pipe unless `--json` is passed, and single-document `--json` output uses 2-space indentation while retaining its existing schemas. Human output uses the shared CLI output roles, status markers, ASCII fallback and color precedence. Compared with 0.31.0, scripts consuming piped ingest receipts must pass `--json`; parser usage errors now exit 2 instead of 1. Refs #398.

### Fixed

- A console project outside the activated placement inventory is marked with the class its own evidence proves (`local-key`, `capture-only`, `no-memory`, `curated-unadmitted` or `unverified`) beside its name in the project picker, and its Timeline and Work answer with that class and that class's next step instead of one generic admission hint: capture-only memory stays readable without admission, a local-key project needs the admission and then a per-invocation `amem sync --remote <url>` or `amem project archive`, an empty scaffold and a restored unadmitted realm each get their own sentence, and an unsafe or unprovable one asks the person to inspect the home. The class never comes from the key form alone; the capture store and the curated markers are proved by `lstat` on an owned file without opening the realm, a machine entry that is a link or otherwise unsafe and an inventory too large to scan completely answer `unverified` instead of `no-memory`, an unavailable inventory proof is retried and never cached, and the text carries no path or project name. Refs #525.
- Report a setup receipt whose recorded amem install root no longer exists instead of collapsing it into an anonymous `unavailable` refusal: placement sync still refuses before any effect for every realm, and now names the setup target and `amem setup <target> --apply` (refresh the receipt) or `amem setup <target> --undo` (remove it), while `amem doctor` reports the same receipt with its target and phase in the `setup` section, including another workspace's `agy` receipt, which placement sync reads for every workspace. An agent-marked session receives that target and remedy as fixed cause text, or in the failed sync receipt, instead of the generic masked refusal, and no path, version or command text is printed. Refs #520.
- The console project picker no longer opens every project shard on each panel snapshot. It lists the same projects from the shard descriptors, lifecycle, aliases and candidates, and every panel reuses it until the memory home changes (the `snapshotRevision` witness). On a home with 81 shards this is projected to remove a near-constant ~2 s (3.8 s cold) per snapshot, from the task 350 attribution of that floor to the full catalog scan; the after side was measured only on synthetic fixtures (an 80-shard picker build fell from about 600 ms to 2-3 ms), and a later read-only run timed the new key list at 2.5 ms against 3.5 s for the full scan on the same home; `amem projects` and `amem usage` keep the full per-shard statistics. Refs #359.
- Verify the placement guard once per work-list read instead of once per work row: `amem_work_state_read` now enters the same per-call context as the other MCP reads, so a read of 2000 rows runs two full guards rather than 2002, and the per-row guard keeps its closed and no-longer-permitted refusal. Its rows and reduced views are screened by that call's own policy snapshot, so a policy tightened after the server started still hides a row it now declines, a policy that changes during the call refuses the call, and no policy is built per row. The console Work snapshot takes the same route. Refs #359.

### Compatibility with N-1 (0.31.0)

- CLI: piped `amem ingest` now prints human text unless `--json` is passed; every capture hook `amem setup` writes for Codex, Kimi and Qwen already passes `--json`, and the Pi extension ignores stdout, so only a hand-written or pre-#145 hook without `--json` must add it or rerun setup. Usage errors exit 2 instead of 1. `--json` output is 2-space indented on every command with unchanged schemas, and `amem list`, `show` and `graph` still match the ahub parity fixture byte for byte. Human `status` and `doctor` text is reordered and wrapped; scripts should read `--json`. Refs #398.
- MCP: tool names, arguments and result shapes are unchanged. `amem_work_state_read` now screens rows with the call's policy snapshot, so a policy tightened after the server started now hides rows a 0.31.0 server still returned until restart; a policy change during that call refuses it. Refs #359.
- Console: the picker payload adds an optional `gaps` map beside the unchanged `projects` list, and Timeline and Work refusals for a project outside the activated inventory now state its class (`local-key`, `capture-only`, `no-memory`, `curated-unadmitted` or `unverified`) and that class's next step instead of one generic admission hint. `PlacementRealmRefusal` keeps its scope, key hash and origin, and gains an optional class. Refs #525.
- Storage and sync: curated logs, entry ids, capture schema, index version, transport row bytes, remote refs and the format floor are unchanged; no `formats.json` floor is raised. Placement sync still refuses before any effect when a setup receipt's recorded install root is gone; the refusal now names the setup target and `amem setup <target> --apply` or `--undo`, with the same error categories, sync result shape and failure causes. Refs #520.
- Hooks and setup: receipts keep versions 1 and 2, and a 0.31.0 receipt still restores. Doctor's `setup` section entries may carry a new optional `phase` field, and another workspace's `agy` receipt is now reported there. Refs #520.
- Library: additive only. `catalogKeys`, `placementRealmView`, `placementRealmGap`, `PlacementRealmGap` and `PlacementRealmView` are new exports; `SetupWriterRootsError` gains an optional `target` and `PlacementRealmRefusal` an optional class argument, both with unchanged categories. Refs #359, #525, #520.

## 0.31.0

### Added

- `amem eval audit sample --project P --n N --seed S` draws a seeded sample of the project's curated notes, stratified by kind and age, with the status of each `path:` anchor (`present`, `changed since note time`, `missing`, `unavailable`, or `none` for a note without one), into a private `0600` sheet under `eval/` in the memory home. `amem eval audit score <sheet>` turns the filled labels (`correct`, `stale`, `wrong`, `unverifiable`) into content-free counts. No model or network call. Refs #326 (PR #500).
- `amem review targets` lists notes to recheck first: stale ones, frequently rendered notes without a recent review, and old decisions and contracts. `amem decay --propose` queues unused-injection demotion candidates for explicit review and does not demote by itself. Machine `amem.config.json` accepts `review.recheck_days` (default 30), `review.unused_rendered` (20) and `review.unused_days` (30, at most 90). Refs #324 (PR #507).
- A trusted host can pass a child's `processSignature` as `readerLeaseSignature` to `MemoryStore` or `openShardStore`, so a sandboxed process that cannot run `ps` still holds a reader lease. Refs #494 (PR #495).

### Changed

- Answer a placement inventory that refuses the retained journal as the sync's own failure result instead of throwing it: an unknown epoch member in the activated epoch directory, or any other retained-journal refusal while resolving the retained plan, now returns `ok: false`, `pushed: false`, `failure.cause: unavailable` and `placementRealms: []` with the journal's fixed refusal text in `error`, before any publication, effect or cache, where 0.29.0 and 0.30.0 threw `SyncPlacementJournalError` code `corrupt` past the result shape a host branches on. A `checkpoint-pending` refusal keeps that cause. Refs #492.
- Compatibility with N-1 (0.30.0), sync result and failure causes: `SYNC_FAILURE_CAUSES` is unchanged, so a host built for 0.30.0 has a next step for every cause it can still receive; journal records, publication plans, remote refs and the format floor are unchanged, and a 0.30.0 reader of the same home still refuses an unknown epoch member before any effect.
- `amem doctor` judges each CLI's capture across this machine, not only the current project: the capture section adds `machineCapture`, `machineLastCaptureAt` and `machineRows` (counts and times only, this machine's capture directories only, `unknown` when another shard or the machine identity cannot be read). Attention follows the machine-wide state, and a CLI fresh elsewhere but absent here reads `not used in this project`. Refs #510 (PR #513).
- Agent-marked CLI reads that fail now report a fixed, data-free class: an explicit policy denial, an ordinary failure, or an ambiguous MCP refusal. A missing and a withheld `show` result stay indistinguishable. Doctor tells the person to inspect stale examples with `amem show` from their own shell. Refs #511 (PR #519).
- The README is now an overview with install, quick start, a command table and links. Command details, procedures and contracts moved unchanged to `docs/` (`setup.md`, `cli.md`, `sync.md`, `recall.md`, `development.md`). Refs #514 (PR #515).
- A push to main skips the full CI suite when the merged PR head has the identical tree and a complete green check; the release gate refuses such a reused main run and names `gh workflow run check.yml --ref main`. Refs #503 (PR #506).

### Fixed

- Reuse the console Recap snapshot only while its copied inputs remain unchanged, and retry a concurrent source change with a bounded, actionable refusal if writes do not settle. Refs #496 (PR #499).
- `amem setup codex|qwen|kimi|pi` recognizes any SessionEnd (Pi: `session_shutdown`) capture hook of the amem form, whatever its install root. The preview lists each entry it removes, apply leaves exactly one per target and keeps other hooks in order, undo restores the bytes, and a customized Pi extension is refused, never replaced. Doctor's setup section reports a capture hook whose launch path no longer exists by target, file and event. Refs #512 (PR #517).
- Native transcript intake accepts a symlinked sessions root when it resolves inside the real HOME, is owned by the current user and is not group or world writable; doctor names an unsafe root by CLI and kind without its path. Refs #509 (PR #518).
- Placement inventory sync holds a local-key project without an explicit remote opt-in with a named project and the opt-in or archive remedy, and continues the other publications instead of failing the whole run with a remote error. Refs #508 (PR #516).
- `amem status` reads an activated placement-v3 home through its validated binding instead of refusing it as an invalid shard migration journal; an incomplete v3 home is still refused. Refs #511 (PR #519).

### Compatibility with N-1 (0.30.0)

- Storage and sync: curated logs, entry ids, capture schema, index version, transport row bytes, remote refs and the format floor are unchanged; no `formats.json` floor is raised.
- Doctor JSON (`amem.doctor/v1`): the capture section only adds `machineCapture`, `machineLastCaptureAt`, `machineRows` and `note`; existing fields keep their meaning. A 0.30.0 reader of the same home is unaffected. Refs #510.
- Agent-marked CLI reads: a failed read now throws one of three fixed, data-free classes instead of the earlier uniform message, so a script that matched the old text sees new text. An agent-marked plain `show` of a missing or policy-hidden id still succeeds and prints `null` (text and `--json`). With `--history` or a valid `--as-of` it now fails with the uniform `Memory operation unavailable or refused` refusal and a nonzero exit; missing and hidden ids give identical results in every form. In 0.30.0 a missing id under `--history` or `--as-of` was already refused with the same uniform message, while a policy-hidden historical entry could return an empty screened state instead, which told it apart from a missing id. Person (unmarked) reads keep their messages and exits. Refs #511.
- Placement sync: a local-key realm without opt-in now gets the new realm outcome `held` (added to `PlacementRealmOutcome` and `SYNC_REALM_OUTCOMES`) with a remedy warning, and the run continues, where 0.30.0 stopped with a remote error. A host that switches exhaustively on realm outcomes must handle `held`. `SYNC_FAILURE_CAUSES` is unchanged. Refs #508.
- Setup: a 0.30.0 receipt still restores. A 0.31.0 apply that retires an earlier-install capture hook writes a v2 receipt, which 0.30.0 already reads. Refs #512.
- Review configuration: 0.30.0 rejects the new `review` key in `amem.config.json` as unknown, so upgrade every host sharing the home before setting it. Refs #324.
- Reader leases: `readerLeaseSignature` is optional; without it the default identity path is unchanged. Refs #494.

## 0.30.0

### Added

- Checkpoint placement history into a new window with a person-reviewed combined writer renewal, preserving the frozen history and its publication evidence. Preview reports headroom; interrupted checkpoints resume their frozen bytes or can be abandoned before the first commit byte. Refs #288.
- Compatibility with N-1 (0.29.0), checkpoint CLI and private placement state: raising the home floor to 0.30.0 makes the older reader refuse before store or sync effects. The floor is the guard: an old v1 reader that ignores it still sees a complete frozen window 0 and could operate on stale history. Non-checkpointed homes retain their existing behavior. Refs #288.
- Compatibility with N-1 (0.29.0), shared data and host API: curated logs, capture schema, index version, transport row bytes and host attestation API are unchanged. Refs #288.
- Record one content-free telemetry sample per completed `amem mcp` read-tool call: the tool name, that call's wall time, the process peak on the `scripts/budget-rss.ts` basis and whether the call raised that peak, so `amem capacity` reports live `searchP95Ms` and `searchRssMB` readings for `amem_search`. The rolling `metrics.jsonl` window keeps the newest 200 hook and 200 search samples, so one kind never evicts the other, and a sample never holds query text, arguments, result content, an id or a path. Refs #485.
- List remote-only placement project refs by key hash, and explicitly stage a remote realm through `migrate --sync-placement --admit <project> --from-remote`. A verified prune-safe subset is installed before the existing admission; the next normal sync brings omitted pruned history and witnesses. Refs #461.
- Compatibility with N-1 (0.29.0), remote listing CLI: the older CLI refuses the new options before effects; existing sync behavior is unchanged. Refs #461.
- Compatibility with N-1 (0.29.0), remote admission: private staging and its companion are ignored by 0.29.0, while the same existing extension and sync formats remain in use. If an older command admits the realm first, the newer recovery discards only its private staging and directs the person to sync. Refs #461.
- Compatibility with N-1 (0.29.0), remote wire and reader floor: refs, descriptors, row packs and prune witnesses are unchanged; no format floor is raised. Refs #461.
- Compatibility with N-1 (0.29.0), future epoch members: 0.29.0 refuses an unknown member by throwing from `syncMemory` before any effect. Refs #288.

### Fixed

- Restore project catalog and console Recap on activated placement homes by recognizing v3 selectors and binding private Recap snapshots to the verified placement. Refs #480.

## 0.29.0

### Added

- Admit a curated project realm that appeared after activation into the same epoch with a person command: `amem migrate --sync-placement --admit <project> --dry-run` reports the one extension record it would append and writes nothing, `--apply` retains a frozen intent, completes the realm's empty curated metadata with `generation.json` last, appends the record and cleans the intent, `--resume` completes or only cleans up an interrupted attempt, and `--abandon --confirm` removes just the retained intent with the incomplete bytes it authorized. Activation's own metadata is never rewritten, an appended record carries the same proofs activation recorded, and a realm already in force is never appended twice. A stop between creating the extension log and its first append is recovered by `--resume`, `--abandon --confirm` or the next admission of an existing realm instead of refusing permanently, a confirmed abandon removes that still-empty log before it clears the intent, a restored scaffold whose fixed paths are not real directories and private files refuses before any metadata write instead of writing through a symlink, and journal effect validation reads the effective inventory, so a person hold placed before an admission still releases after it. Refs #448.
- Measure a 5,154-row first placement sync with the explicitly enabled v2 batch path in advisory Ubuntu and macOS CI jobs. Refs #420.
- Prepare the session-start work section off the hook: a work write publishes a derived, machine-local `brief-work.json` bound to the work log's segment frontier and the home policy revision, and the native brief reads that file only instead of replaying the project's work log inside its 10 ms work slice. A stale, foreign or unreadable snapshot shows the work section `unavailable` with `use amem_work_state_read`, never older rows, and every kept view is screened again at read under the current repository and host policy. An ordinary write folds its own row into the published views; only a first or foreign frontier replays the log. Refs #455.

### Changed

- Under an active sync placement, one `amem sync` now covers every realm in the activated inventory regardless of the working directory, as sequential publications of at most two realms (user realm first, then project realms by key hash). Atomicity and crash recovery stay per publication: a failed publication stops the run, the output and `amem sync --status` name each realm's outcome by `user` or key hash, and a rerun resumes the retained publication first. The 0.28.2 skip notice for an unlisted cwd no longer applies to placement sync. Refs #450.
- Compatibility with N-1 (0.28.2), sync wire and remote refs: unchanged; each publication writes the same refs, descriptors and packs as before.
- Compatibility with N-1 (0.28.2), placement journal and publication plans: unchanged formats; every retained plan still has at most two targets, so a 0.28.2 reader resumes or inspects it. No floor is raised.
- Compatibility with N-1 (0.28.2), sync status sidecar: snapshots may carry an additive `inventory` object; 0.28.2 `sync --status` ignores it (tested against the verbatim 0.28.2 reader).
- Compatibility with N-1 (0.28.2), realm admission: the same-epoch `placement-realm-extensions.jsonl` chain is ignored by 0.28.2, which keeps refusing admitted realms. Refs #448.
- Compatibility with N-1 (0.28.2), work brief snapshots: the derived v1 snapshot files are ignored by 0.28.2; work logs and their format floor are unchanged. Refs #455, #463.
- Compatibility with N-1 (0.28.2), placement sync scheduling and failure causes: journal records, publication formats and remote refs are unchanged; `failure.cause` is an additive library result field. Refs #462.

### Fixed

- A one-line append on a v2/v3 shard no longer re-derives prune targets or replays the foreign proof unless a prune, a prune-named row or a proof-named row arrived; the proof files are still checked on every append. Refs #466.
- Isolate the persisted foreign-prune stamp from older index writers by using index version 5. Each profile rebuilds its derived index once on first open. Refs #466.
- Compatibility with N-1 (0.28.2), derived index: 0.29.0 builds a separate index file (version 5) on first open; 0.28.2 keeps and uses its own version-4 file; neither reads the other's foreignStamp. Refs #466.
- Serve native work briefs from revision-bound snapshots for static repository and host policy options, and retry oversized snapshots after a possible shrink or a bounded number of writes. Host callbacks continue to use the deadline-bound live read. Refs #463.
- Split placement source collection, policy evaluation, journal appends and selected history work across event-loop turns, and expose a closed `failure.cause` for failed placement syncs without changing the existing error text or stored formats. A 583 MB synthetic fixture still observed a 2.58 s maximum gap; the remaining event-loop bound stays open in #462. Refs #462.
- On an activated sync placement, let doctor check duplicates, stale references and brief coverage after validating the real home. The index check is skipped with an amem rebuild instruction because opening a placement index rebuilds it. Refs #453.
- Keep other projects' prebuilt curated session briefs when one project's curated notes change. A project-scope, non-preference change now invalidates only that project's `brief-curated.json` and `brief-preferences.json`. A shared (user realm) or preference change still invalidates every project. Before this, most session starts reported `curated: curated cache missing`. Work-section coverage at session start remains open in #455. Refs #424.
- Stop a curated write or settlement on a generation home from publishing a curated brief once per append and reopening a second store for the same shard. A single project's brief is now published from the handle that made the change, and `settle()` runs one publication with `promoting` set across the opened shard, its user overlay and its alias shards. A v2 shard stores the foreign input set stamp in `generation_state`, so a reopen checks segments incrementally instead of replaying every derived table; an unchanged frontier re-reads and verifies the committed foreign proof but rewrites its tables only when that stamp moved, always in an immediate transaction, so a damaged proof is still refused. A read that cannot take the index write another connection holds keeps the rows it already indexed and retries on the next read instead of reporting `database is locked`. A publication never rewrites a brief from an index its own handle could not update, so a forgotten note is not republished from a stale snapshot. Refs #466.

## 0.28.2

### Fixed

- Under an active sync placement, `amem sync` from a directory whose project is outside the activated inventory no longer fails: it skips that project, syncs the user realm and says so. A realm refused as outside the inventory now names its scope, key hash and origin (cwd binding or remote). Refs #449.

## 0.28.1

### Fixed

- Keep an activated sync placement bound after a reboot renumbers the memory home's volume device (`st.dev`), as macOS can. A retained epoch `homeHash` that reproduces from the current path, inode and uid with a device number differing only in its low 16 bits still binds; capture, activation and writer-history checks use the same rule. Retained metadata is not rewritten and new epochs hash as before; a replaced, copied or moved home is still refused. Refs #444.

## 0.28.0

### Added

- Record a candidate's origin (capture session key, proposing peer, time, optional turn id) as ids beside the candidate, show it in `review list`, `review decide`, `review walk` and the console Review panel, carry every supplied field into the accepted note as `session:`/`peer:`/`origin-at:`/`turn:` edges, report a re-check of an expired origin session as `origin expired` in `review decide`, and print a capture row's session and time with `amem show capture:<id>` (#323).

- Compatibility with N-1 (0.27.1), candidate storage: `candidates.db` gains one nullable `origin` column, added in place; candidate ids, payloads and the candidate hash are unchanged. A 0.27.1 reader ignores the column, and rows it writes have no origin, which 0.28.0 reads as unknown. Accepted notes keep the existing `NoteEntry` shape; origin is up to four extra `about` nodes.

- Batch each placement publication step under a bounded durable append intent, preserving the original record lines and exact-prefix crash recovery. Without an explicitly raised floor, sync keeps the v1 append path. On one synthetic first-sync workload with four measured writer roots and 300-byte row bodies, 1,000 rows (595,414 source bytes) took 140,317 ms before and 16,870 ms after; 5,154 rows (3,068,724 source bytes) took 2,110,800 ms before and 294,149 ms after. The batch run used an isolated package identifying as 0.28.0 and an explicitly raised fixture floor. Refs #420.
- Compatibility with N-1 (0.27.1), sync and placement wire: remote rows, objects and existing journal record lines stay unchanged. The v2 private append intent is used only after the `sync` or `home` format floor is explicitly raised to 0.28.0; 0.27.1 then refuses sync before effects. With no raised floor, the v1 path remains usable. No floor is raised implicitly.

## 0.27.1

### Added

- Let agent-marked sessions use the existing screened amem operations with their preview and confirmation steps, including history reads and sync-placement migration. Add `amem review decide` for non-interactive candidate review and `amem formats raise` for an explicit, inventory-checked format-floor change. Refs #431, #432.
- Refuse malformed `AGENTHUB_PEER_ID` values containing only whitespace, control characters, or more than 120 characters before running non-capture CLI commands; the error names the failed rule and how to fix or unset the marker. Refs #436.
- Export `withCliAttribution`, `cliAttribution`, `noteDisplayActor` and `CliAttribution` from the package root for hosts that run supported CLI operations on an agent's behalf. The scope attributes only its documented call sites and does not authenticate or bypass policy. Refs #436.

## 0.27.0

- Fold current curated search hits from the same task into the best-ranked result, with a folded count; `--ungrouped`, MCP `ungrouped` and `groupTasks: false` expose individual hits. SessionStart curated notes use the same task grouping; the advisory stale hint now marks missing paths or notes whose every checkable path changed. Refs #423, #427.
- Name pre-publication placement sync refusals with a fixed category, phase and next step; `placementPublication.refusal` and the status sidecar carry bounded, allowlisted diagnostics without source content. Refs #426, #428.
- Explain the person-owned curated floor gate and distinguish deadline, SQLite lock and other work read failures in SessionStart, with recovery tools and fixed-label metrics. AC2, providing curated and work sections within the existing budget on a typical home, stays open pending labelled telemetry. Refs #424, #425.

- Compatibility with N-1 (0.26.3), curated storage, indexes and brief sidecars: authoritative rows, hashes, kinds, scopes, operations, paths, index version and sidecar formats are unchanged. Grouping does not rewrite rows or indexes. Older search keeps its original selection; an older native reader may see a grouped curated sidecar written by the newer version. No format floor is raised or written.
- Compatibility with N-1 (0.26.3), capture and spool: capture rows, spool formats and receipt identities are unchanged. SessionStart output selection and budget allocation can differ; existing rows and caches remain readable.
- Compatibility with N-1 (0.26.3), metrics: the optional body-free `brief` field is additive. The older metrics reader accepts samples with the extra field but does not interpret section or reason labels; rolling retention remains unchanged.
- Compatibility with N-1 (0.26.3), sync and placement wire: rows, wire, journal and receipt formats are unchanged. `placementPublication.refusal` is result-only. The status sidecar's optional allowlisted `category` is ignored by the 0.26.3 reader, which retains the existing status and cause without displaying the category.
- Compatibility with N-1 (0.26.3), public APIs and root exports: `taskGroupKey` and `groupByTask` are additive root exports; `SearchHit.folded` and `SearchFilter.groupTasks` are additive fields. Existing APIs remain, while default curated search now groups task hits; callers requiring all hits can use `groupTasks: false`. Older versions do not supply the new exports or fields.
- Compatibility with N-1 (0.26.3), console API 1: panel IDs, actions, snapshots and confirmation semantics are unchanged. The console consumes the updated brief, whose content and coverage may differ.

## 0.26.3

### Fixed

- Reuse a complete placement writer/source proof for at most 1 s between effect boundaries instead of re-measuring every writer install before and after each row. Every fence check still verifies mutation ownership, the active epoch, writer revisions, cache identity and selectors, and each effect boundary (end of row evaluation, plan, journal batches, artifact, publication, import) takes a fresh complete proof, so host-callback or concurrent-writer changes refuse before any plan or publication. Complete-proof counts no longer grow with row count; a synthetic 100-row first sync with 4 writer roots took 6123 attestations (234 s) before; a 1000-row first sync now takes 231. Recovery and exact-ref semantics are unchanged. Refs #417.
- Report placement sync progress: `amem sync --progress auto|human|json|off` writes phase, row/record/object counters, outcome counts and separate last-work/last-alive times to stderr (human lines on a terminal by default), with stdout and `--json` unchanged. `amem sync --status [--json]` reads private per-operation sidecars under `sync-status/` without opening memory or taking locks, and reports a dead running owner as interrupted. No percentage or ETA is shown. Refs #418.
- Align first placement sync with the 64 MiB/20000-row activation envelope: materialization, publication-plan source prefixes and the dependency compiler no longer stop at 8 MiB, so a selected project plus user overlay of about 12 MB/5,154 rows publishes. Sizes are admitted before the first policy evaluation, journal record/object capacity is checked before the first durable plan byte, and these refusals return `placementPublication.bound` (phase, kind, limit, observed) instead of the generic unavailable checklist, leaving sources, epoch, journal and remote unchanged. Refs #419.
- Stop re-decoding the whole placement journal on every append: snapshots reuse the decoded prefix chunks and publication reads reuse the validated plan bundle while their file stamps are unchanged, so a first sync's journal work grows linearly with rows instead of quadratically. On the synthetic bench (`scripts/bench-placement-sync.ts`, no writer roots) a 1000-row first sync takes 136 s, where the old code had not finished 5000 rows after 4 h 41 min; the reported 1131-entry sync took 2 h 31 min. About 85 ms per journal record remains, all in the per-write fence checks. Remote Git objects take one process each instead of three, and audited commits are not re-read. No file, record, ref or recovery format changes. Refs #420.

### Added

- `privateRemotes` in the home's `amem.config.json`: up to 16 exact URLs of a self-hosted Git server that the person states are private, so `amem sync` works without GitHub. It is a statement, not a check; GitHub URLs are still asked of GitHub, and a GitHub URL or a URL with a password in the list is a config error. Refs #420.

## 0.26.2

### Fixed

- Raise initial sync-placement source capture from 8 MiB to 64 MiB of aggregate source bytes (20000 rows and the metadata ceilings unchanged), so a valid v2 shard home such as 23 MB/10,248 rows across 22 realms can complete `amem migrate --sync-placement --dry-run` and `--apply`. No row is omitted; capture still refuses above the ceiling. A capture refusal now names the bound kind, limit and observed value and states that no journal, marker or source changed, instead of suggesting an unavailable epoch transition; its error code stays `bound`. Bounded streaming activation for larger homes stays open in #414.

## 0.26.1

### Fixed

- Withhold `ahub answer` command-line `--instructed` and `--other` values before tool-input clipping and capture publication in native hooks and existing transcript tool imports, including quoted values, leading environment assignments and shell lists. Ambiguous answer tails are withheld; unrelated command shaping is unchanged. Refs #399.

- Resolve `..` after symlinks physically in `realPath`, including roots containing a literal backslash, while continuing to refuse missing paths and dangling symlinks. Paths without parent segments retain the native fast path and existing backslash fallback. Regression coverage includes absolute and relative link targets and input spellings. Refs #403, #406.

## 0.26.0

- Select the hosted macOS `transcript-hooks` wall p95 limit by CPU hardware class: Apple M1 uses 181 ms (the maximum group p95 over every retained hosted M1 measure job since 6f9ade6, 172.20 ms, plus 5%), while unknown CPUs, Apple M2 Pro and every other runner keep 150 ms. Group receipts name the CPU model, class, limit source and applied limit. The 300 ms handler maximum, RSS gates, retry and advisory policy are unchanged. Retire after ten consecutive hosted M1 main runs below 150 ms following a product fix, or a later person ruling. Refs #367, #390.

- Drain a session's captures from non-git directories into its later repository hook under the current scope and policy checks. Retire remaining unattributed summaries under the existing age/capacity rules with the counted `nonproject_unattributed` reason, and keep non-project pressure separate from a Git cwd's summary admission. Existing spool bounds and capture identities remain unchanged. Refs #385, #386.
- Return the existing transport-specific no-remote error before outbound policy screening when a shared-v1, generation or sharded home has no configured remote. Explicit/configured remotes retain the screen before transport effects, admission stays synchronous up to the mutation lock, and placement dispatch is unchanged. Refs #387, #388.
- Declare the console Recap snapshot's `maxAgeMs: 15000`, matching its poll interval, so the shell can reuse it across one poll while the existing revision cursor remains the freshness path. Inbox, Capacity and Timeline keep their prior declarations and behavior. Refs #359, #389.
- Keep Record receipt accounting across turns within one ingest invocation: a re-staged row that drains later and is already in capture moves from `staged` to `duplicatesSkipped`. Capture rows, identities and dedupe are unchanged. Refs #369, #392.
- Stream read-only outbound policy inspection over generation/sharded source history instead of refusing solely at 8 MiB. Match sync's 20000 canonical outbound rows per target, including independent project/user overlays, and retain separate row, identity and metadata memory guards. Source I/O is proportional to retained history rather than capped at the former total byte budget. Incomplete bounded results add optional `bound` details (`kind`, `limit`, `observed`, `nextStep`) without partial IDs, source text, paths or policy literals; prefix/full-source byte proofs and callback rechecks remain mandatory. Actual sync refresh/recovery and shared-v1 input limits are unchanged. Refs #384, #394.
- Classify positive late-guard timeout evidence, preserve handler-wall telemetry in timeout stall receipts, and report bounded owned-descendant diagnostics. The strict cleanup controls, native hook deadlines, capture retention and RSS/R1 gates remain unchanged. Refs #362, #391.

- Compatibility with N-1 (0.25.0), curated storage, indexes and brief sidecars: authored schemas, full-prefix hashes, kinds/scopes/ops, machine/segment/lock paths, index tables and sidecar formats are unchanged. `INDEX_VERSION` stays 4 with the same per-version names. No format or reader floor is raised or written by this release.
- Compatibility with N-1 (0.25.0), capture and spool: capture tables, Record grammar, spool envelopes/prefixes and receipt identities remain readable by both releases. The older drainer retains its prior per-cwd routing and retirement behavior; the new same-session attribution improvement requires the new drainer.
- Compatibility with N-1 (0.25.0), metrics: existing metric fields remain readable. The older `readCaptureDrops` allowlist omits the new `nonproject_unattributed` category, so its drop summary does not include that category; this is reduced telemetry visibility, not lost capture data.
- Compatibility with N-1 (0.25.0), candidates and work lists: candidate payloads/IDs, Record-source bindings, acceptance/provenance and work-list log/index formats are unchanged. Existing pending and reviewed items need no migration.
- Compatibility with N-1 (0.25.0), sync and placement wire: generation, sharded and placement transport/wire/journal formats are unchanged, so existing rows and publication evidence remain usable. The older release may still report policy declines before detecting an unconfigured remote; the newer diagnostic priority requires the new library.
- Compatibility with N-1 (0.25.0), public APIs and root exports: existing runtime export names and inspection `complete`/`reason` discriminants are retained. The optional inspection `bound` receipt is additive; callers must check `complete` and tolerate absent bound details. The older inspector keeps its former input limits. `IngestReceipt.records` retains its shape, with corrected staged/duplicate counts in this release.
- Compatibility with N-1 (0.25.0), console API 1: panel IDs, actions, snapshots and confirmation semantics are unchanged. The older plugin lacks the optional Recap reuse hint; the new plugin keeps API 1 and its existing revision-cursor contract. Refresh the installed module's setup/hash as for other console plugin upgrades.

## 0.25.0

- Add the person-owned `preference` note kind (`amem note add --kind preference`, `amem_remember` with `kind: "preference"`): a standing instruction that is long-term, project or `shared` scope, superseded and forgotten like any note, and never inferred or merged by `amem consolidate`. Briefs show it by its own slot instead of path- or intent-ranked rows: `amem_brief` reserves at most half its budget for up to five current preferences (this project's plus every `shared` one, newest first) and emits whole lines of at most 240 bytes, dropping one that does not fit and reporting `truncated` rather than clipping a rule in half; the SessionStart hook carries the same slot from its own prebuilt sidecar `brief-preferences.json`, written beside `brief-curated.json` under the same profile binding, 24-hour freshness and 32 KiB cap, at most 480 bytes, before the curated rows. A preference never takes a curated row, so one is never shown twice. Refs #370.
- Compatibility with N-1 (0.24.0), measured: a `preference` row is not additive for an older reader. The published 0.24.0 reading a home whose own segment holds one lists 0 rows and returns `syncMemory` `{ ok: false, pushed: false, entries: 0 }` with "this machine's long-term segment is not readable as complete valid rows, so it was not screened; inspect the local input and reopen the store before retrying". So the write fails closed: `note add`, `importNote` and accepting a preference candidate are refused until the memory home records `{"surface":"curated","minReader":"0.25.0","since":"<date>"}` in `formats.json`, and at that floor 0.24.0 refuses the home at store open with `code: "format_floor"` instead of breaking its sync, as measured on the same home. Reads, briefs and `amem_remember` queueing need no floor; a queued candidate cannot be accepted until the floor is raised, and the refusal leaves it `pending`. `amem` never writes `formats.json`.
- Compatibility with N-1 (0.24.0), indexes and brief cache: `INDEX_VERSION` 4 names its own curated index file (`index-v4.db`, and `index-v2-i4.db` for the v2 public-prune view), so each release keeps its own warm index on one home and neither drops the other's; an older index skips preference rows, so sharing one file would be wrong. The cost is one refresh for a reader whose own file this release no longer advances: 0.24.0 rebuilds from the log and answers, and a reader that predates the vault generation meets the same refusal it already had for an op it does not know. The preference sidecar uses a new file name and metadata key, so 0.24.0 neither parses nor invalidates it, and the curated section it does read now excludes preference rows. Existing rows, hashes, schemas and paths are unchanged.

- Extract canonical capture-only Records from positively completed main-session Codex, Pi and Kimi messages through the existing staging, receipt and replay path. Respect `records: false`, existing forward cursors, privacy, anchor and brief caps; add numeric JSON counts. Qwen and Jcode stage no Records without a native finality witness and report `finality-unavailable`; their ordinary capture remains unchanged. Refs #369.
- Compatibility with N-1 (0.24.0), capture spool: non-Claude Records use the additive format-4 `hook-v4-` prefix, which 0.24.0 leaves pending while draining unchanged format-2/3 rows. The new reader drains all three formats with the same receipts and dedupe. Existing Claude publication bytes, curated schemas and floors are unchanged.
- Select the hosted macOS StopBurst RSS regression baseline by CPU hardware class: keep 93.58 MB for M1 and unknown CPUs, and use the qualified M2 Pro cohort median of 103.19 MB. Retain the strict +10% gate and 150 MB ceiling; receipts name the class and applied baseline. Other groups and runners are unchanged. Refs #365.
- Propose curated candidates from capture `Record` rows in `amem consolidate`: the newest 32 main-session Records of the project, grouped by kind and anchor set (by kind and text when the Record carries `-` anchors), one candidate citing up to 8 rows, with decision/contract/finding keeping their own note kind, `fix` becoming a `finding` titled `fix:` and `fail` filling symptom and retry-when from the two recorded groups. Additive only: the candidate input gains optional `about` (the anchors as `path:` and `symbol:` edges) and optional `record` (group key, anchors, and each cited row's session hash, time and line hash), the report gains a `records` block (`found`, `queued`, `grouped`, `alreadyQueued`, `alreadyReviewed`, `excluded`, `refused`, `truncated`), and acceptance point-reads the cited turns, so a candidate that outlives the 32-row window still proves its rows instead of reading them as pruned. `canonical()` drops undefined, so every existing candidate id, payload and hash is unchanged, and no index version, capture format or format floor moves; a host that passes no `records` callback consolidates exactly as before. Refs #368.
- Compatibility with N-1 (0.24.0), candidates: the candidate store schema and every existing candidate id are unchanged. By code reading, 0.24.0 has no cited-row check and builds an accepted note's edges from its target alone, so accept Record-derived candidates with 0.25.0, which proves the cited rows and keeps the Record's `path:` and `symbol:` edges.
- Compatibility with N-1 (0.24.0), root exports: the root now re-exports `src/memory/record-candidates.ts` (Record proposal constants, types and helpers); this is additive and existing export names remain. Hosts must pin 0.25.0 before calling them.

## 0.24.0

- On hosted Linux, report transcript summaries not durable within 64 follow-ups as advisory only for StopBurst runs with explicit spool-full stops, an incomplete cursor prefix, all scanned summaries retained, valid telemetry and zero R1 survivors. All other Linux gates and macOS behavior stay unchanged; warning receipts retain the evidence, and the group reports its incomplete-run count. Retire this ceiling after a product fix yields 10 consecutive strict-green hosted Ubuntu runs, or a later person ruling. Refs #357.
- Correct timeout probe coverage: require a blocking-command cleanup control for each native sample and distinguish positively evidenced pre-admission and pre-command timeouts under the unchanged real deadline. Keep fail-open, exactly-once durable intake, valid telemetry and zero-survivor checks strict, with per-invocation branch diagnostics and no new advisory. Refs #362.
- Give only the two expected-success cadence calls in the person-activation e2e a 60-second test-context deadline, with 90-second child envelopes and a 240-second test envelope. This exceeds twice the measured 28.6-second hosted macOS full sync; production keeps its 30-second default and unchanged stop, retained-attempt and fail-closed semantics. Refs #345.
- Temporarily report hook wall-p95, wall-max and timing-only SessionStart omitted-work misses as #348 advisories on exact hosted GitHub Linux/macOS markers. RSS, telemetry, R1 and correctness remain strict; local and remote runs stay strict. Retire only after #348 is resolved and the person approves. Refs #348, #302.
- Key reader lease lifetimes by the physical memory home, so parent-symlink and macOS path spellings share one reference count and closing one handle cannot drop another reader's lease. Admission, ownership, migration/prune blocking, lease filenames and schema remain unchanged. Refs #353.
- At SessionEnd, stage the bounded transcript tail before ordinary publication replay, so a slow replay does not prevent a following Recap/Compact from reaching the durable spool. A later hook from another session in the same cwd can drain it without duplicate tail captures. Stop/StopBurst, backpressure and final replay, native budgets, data formats and R2 limits/baselines are unchanged; unscanned tails remain subject to the documented ceiling. Refs #344, #327.
- Prepare curated brief snapshots after note/operation writes, imports and sync, reusing the private #337 transport. Migration and profile publication invalidate only, preserving legacy SQLite sidecars and live reader leases; a later ordinary off-hook trigger prepares the cache. Quiet projects require an unmarked person `amem brief` or the explicit off-hook write export `prepareCuratedBriefCache(base, project)`; without one and without curated writes, native curated stays unavailable. MCP, agent-marked CLI reads and library `sessionStartBrief()` never build the cache. The person must raise the home or curated floor to 0.24.0 to enable the native curated section. Native readers require that explicit floor, re-screen source and display before work, and emit whole curated lines after work in the unchanged pool. Binding, expiry and 24-hour freshness checks fail closed with `curated cache missing` or `curated cache stale`; hooks never refresh. Existing logs, hashes, indexes, instruction placement, header reservations and R2 limits stay unchanged. Refs #322.
- Add read-only `CaptureStore.countOutsideRecent({ event, since })` for hosts that mine one event, such as `Record`, from a bounded brief (#331, consumer STAIxBWLB/vault-mem#163). It counts main-session `Record` rows below the retained recent window's oldest row within the host's `since` bound, returns `{ rows, capped, available }` with the count capped at the store's own `maxReadRows`, and is answered only by a bounded seek on the existing `rows_brief_records_v1` index: a full table scan, an unbounded index walk, a plan that is not that bounded seek, an event without a derived index or a store without that index report `available: false` with nothing counted and no throw. It reads no excerpt, path or id and returns none. Existing reads, the recent window, the derived index set and capture storage formats are unchanged; the API and its `CaptureOutsideCount` type are additive root exports through the existing capture re-export, so hosts must pin a supporting release before calling it.

- Keep incomplete Record transcript scans out of exact experiment turn-share observations and retain their numeric coverage flag. Capacity maintenance trims the 4 MiB variant journal to 3 MiB so subsequent hooks append without repeated rewrites. Refs #325.
- Native and library briefs preload and screen capture before work, reserving only the newest permitted main-session Recap/Compact line; work consumes the remaining pool, then up to five whole canonical Records are allocated at the existing capture position, followed by the reserved summary and a second summary if bytes remain. A non-fitting whole line is skipped and marks capture partial. Record and summary commits refresh the private per-project cache, which excludes raw tool captures and reports `capture cache missing` without rebuilding when unavailable. Native Records now appear under the real 140 ms handler deadline. The library uses the same newest-summary reservation. Total context caps, `HANDLER_MS` and R2 baselines are unchanged. Refs #337, #201, #322.

- Add an opt-in purpose-framed Record instruction B with basis and uncertainty hints, plus person-written `record-instruction.json` selection (`a`, `b`, `alternate`) for the #313 live week (#325). A remains the default; both reserve the existing 332 bytes, with 332/331 actual emitted bytes including the separator. Alternate uses the persisted session hash parity without changing its encoding, and either home/repository `records: false` still disables emission and extraction. The canonical Record grammar and the instruction's position before untrusted data are unchanged. Add body-free per-variant hook metrics and a read-only report with explicit session, Stop-turn, Record and brief-byte denominators. Retain numeric Record observations separately in `record-variants.jsonl` for eight days with a 4 MiB cap and explicit cap-trim coverage, leaving the general metrics file unchanged. AC3 strict no-loss failed on S/M (rank-only; one M top-10 recall loss); shipped opt-in by owner decision 2026-11-10; default A.

- Cache console Recap, Review and Work snapshots by authoritative source and privacy revisions, returning only `changed: false` and a numeric cursor for matching polls. Coalesce identical reads, invalidate on actions and external writes, honor note expiry. Capacity and Timeline remain uncached because resource/time readings and referenced-file stale probes have no complete cheap revision. Skip only already-correct database chmods and identical consolidation-receipt updates, preserving 0600 hardening and every real update so reads do not manufacture revisions. Project-scoped candidate day boundaries expire cached Recap text even when another project masks the home-wide summary. Unavailable revision probes and input changes during a read disable reuse without hiding fresh data; an overlapping action triggers one post-action read. Warm the initial Review selection at provider open; no persistent cache, watcher or runtime dependency is added. Refs #359.

- **Compatibility with N-1 (0.23.1), configuration:** The config schema is unchanged and `records` remains boolean-only. Older readers ignore the separate person-written selection file; existing 0.23.x readers continue A. Missing/invalid selection falls back to A with a numeric invalid-file flag; core never writes it.

- **Compatibility with N-1 (0.23.1), curated storage and cache:** authoritative rows, hashes, paths and derived index versions are unchanged; older readers ignore the prebuilt file. The root export is additive and explicitly writes a derived cache. Native curated admission stays deferred until the person raises the applicable 0.24.0 floor, which intentionally excludes older writers and readers for that surface.


- **Compatibility with N-1 (0.23.1), capture and derived indexes:** row encodings, capture paths and derived index names are unchanged. `CaptureStore.countOutsideRecent({ event, since })` and the root-exported `CaptureOutsideCount` type are additive (#331). The read-only bounded count reuses `rows_brief_records_v1` and reports `available: false` when the event/index/plan cannot answer safely; it reads no content or ids. Existing recent reads and writable stores retain their behavior. Hosts must pin a release containing the API before calling it; no format-floor change is needed for this count.

- **Compatibility with N-1 (0.23.1), hooks and private sidecars:** transcript cursors, capture replay/dedupe formats and the general metrics file remain compatible. SessionEnd staging changes replay order without rewriting captured data. The new `record-variants.jsonl` numeric journal is separate and older releases ignore it; the Record grammar, session hash encoding and instruction position are unchanged.

- **Compatibility with N-1 (0.23.1), sync and reader leases:** shared-v1, generation and shard sync formats, activation/renewal journals, writer attestation and reader-lease filenames are unchanged. Physical-home lease accounting is in-process only. No code raises a format floor; native curated-cache admission still requires the person's explicit 0.24.0 home/curated floor after all participating writers are upgraded.

- **Compatibility with N-1 (0.23.1), root exports:** `prepareCuratedBriefCache`, the Record instruction selection constants/helpers, `captureSessionKey` and `readRecordInstruction` are additive. Existing export names remain. `CaptureStore` and its additive outside-window count type remain available through the existing root capture re-export; older host pins do not acquire the new method.

- **Compatibility with N-1 (0.23.1), console and setup:** console api 1, manifest shape and setup receipt formats are unchanged. Cached snapshots use the contract's existing cursor/`changed: false` response. The plugin module changed, so regenerate the console registration with `amem setup console --apply` after upgrading; after moving install roots, rerun setup against the new pinned root. Package and Claude plugin version metadata advance together.

## 0.23.1

- Export `recordsEnabled(base, cwd?)` for hosts to check the effective home/repository Record policy before instruction emission or capture (#332, consumer agent-hub#1320). SessionStart and Stop transcript capture share the accessor; absent values stay enabled, either false disables Records, and malformed configuration still throws. Existing exports and storage formats are unchanged.

## 0.23.0

- Add `createPlacementAttestation(home)` for installed host library writers (#317, #319), sharing the CLI's fresh floor, effective-inventory, receipt and pin checks. The lazy callback derives its executing package root without an override and leaves legacy sync, person-only activation and placement state unchanged; safe typed refusals include the person-run remedy.
- Keep well-formed public `doi:` and `arxiv:` identifier nodes when promoting a note to repo scope; host-local nodes such as `run:` and malformed identifiers are dropped and listed as before. Hashed entries and both log schemas are unchanged. `docs/contracts.md` names the reserved node prefixes and the host rule (#185, #315).
- Add native Claude assistant `Record` extraction and a bounded, package-owned SessionStart instruction (#313, #314). Export `parseRecordLines` and `RECORD_INSTRUCTION`; home/repository `records: false` disables instruction emission and new extraction, with false winning. Records reuse the existing transcript summary staging/dedupe/replay path and native row timestamps, remain capture-only, screen source-row privacy metadata, refuse partial Record normalization at replay, and retain the accepted crash-before-cursor duplicate window. Replay opportunities follow whole-row staging to avoid deadline starvation. Instruction cost is 332 emitted bytes including its separator and approximately 83 tokens, within the unchanged context budget. No capture-row schema or Record-to-candidate conversion is added; existing R2/R3 limits are unchanged. AC6 remains a person-run live check.
- Prioritize up to five screened, project-bound main-session Records ahead of summaries and raw captures in the same brief budget (#313, #321). A separate derived partial index follows the existing 128-row hook-build ceiling and off-hook large-store preparation. Record search weighting is 1.5 versus 1.25 for conversational events; existing slot allocation and session grouping stay unchanged. All-project CLI search preserves the complete canonical line and anchors.
- Capture jcode session titles and compaction summaries on `turn_end` (#216, #320). `amem hook jcode` reads a bounded window of the session journal's `meta` forward from a per-session cursor (at most 256 KiB and a cooperative 40 ms parsing/publication budget, fail open, rows whose metadata resolves to this physical cwd or has no working directory) and stages one `Title` row per title change and one `Compact` row per compaction as jcode rows in spool format 3. They carry the same conversational weight and brief preference as Claude's, with no new weight or index. Symlinked and hardlinked journals, deny paths and secrets are refused, an oversized line is skipped and counted, and a replaced journal resumes without repeats. The first Title from a large existing journal waits until the bounded scan reaches its end. The journal-enabled hook workload has its own measured RSS baseline; existing limits are unchanged.
- CI eviction-after-shrink measurements use 20 samples, retain the same limits, re-measure a hosted wall miss once and report eviction phase timing (#302, #318). Release workflows reuse successful identical-tree checks with both OS gates while retaining the version, ancestry, CHANGELOG, manifest, typecheck, boundary and pack gates; manual release dispatch remains proof-only (#302, #307).

- **Compatibility with N-1 (0.22.1), curated storage:** log schemas, entry hashes, index filename and `INDEX_VERSION` are unchanged. Public DOI/arxiv repo identifiers are retained without rewriting past entries; host-local nodes remain filtered.
- **Compatibility with N-1 (0.22.1), capture and derived indexes:** existing row encodings and table schema are unchanged. `rows_brief_records_v1` is an additive derived capture index, separate from the released summary index; ordinary SQLite writers maintain it. Older readers keep their previous Record ranking and display behavior.
- **Compatibility with N-1 (0.22.1), hook-spool and configuration:** 0.22.1 drains silently discard Record format-3 entries without counted loss, and its config parser refuses the `records` key, including false. Upgrade every amem sharing the home before relying on Records or setting that key. A person can append the existing `home` floor at 0.23.0 to exclude old participants; code never writes `formats.json`. Existing native event encodings are unchanged. Jcode Title/Compact use existing format 3; N-1 either drains each once or leaves it pending for the current reader.
- **Compatibility with N-1 (0.22.1), private sync placement:** activation, initial locator, writer revision and journal formats, sticky holds and historical receipts are unchanged. Shared-v1 and generation/v1/v2 sync retain their behavior. The additive host callback supplies fresh expected-inventory proof; activation/renewal and root declaration remain person-only, and upgrading an inventoried install still requires explicit same-epoch renewal.
- **Compatibility with N-1 (0.22.1), private transcript cursors and metrics:** the jcode session cursor has its own filename under `hook-transcripts/`, ignored by the old transcript scanner. Record adds refusal categories and emitted-instruction metrics; older readers do not gain their reporting. No captured or curated history is rewritten.
- **Compatibility with N-1 (0.22.1), root exports:** `parseRecordLines`, `RECORD_INSTRUCTION`, `createPlacementAttestation`, `PlacementWriterContextError` and their public types are additive. Existing runtime export names remain; hosts must pin a supporting release before importing the new API.
- **Compatibility with N-1 (0.22.1), console/setup:** console provider api 1 code and setup receipt formats are unchanged; package and Claude plugin version metadata advance together. Existing console registration remains valid at the same install root; after moving roots, rerun `amem setup console --apply`.

## 0.22.1

- Name the interrupted person-migration family when a retained stale profile lock blocks a read, with its exact person-run resume or supported abandon command (#290). Keep lock admission, waits, ownership proof and reclaim behavior unchanged.
- Handle optional `Bun.TOML.stringify` results explicitly: retain the validated inline fallback and refuse unsupported appended tables before returning configuration. Add a strict host source-typecheck regression pinned to Bun types 1.4.2, including the published 0.22.0 failure control (#297). Defined serialization results are unchanged.

## 0.22.0

- Add person-only, home-wide `amem migrate --sync-placement --dry-run|--apply|--resume|--abandon` (#281). A person declares every local amem install that writes the home with repeatable `--writer-root`; the running CLI and every applied setup-receipt root are mandatory, and each install is measured afresh (package version and runtime-file pin) at every authority and sync boundary. Activation is crash-safe, forward-only, and leaves an immutable root locator so plain and cadence `amem sync` need no extra flags. An interrupted activation can be abandoned only while both markers still hold their original v2 bytes. Agent-marked sessions are refused before any home access. Activation never runs a migration, changes policy or writes `formats.json`.
- Add same-epoch writer renewal through the same command on an already-active home (#282). After an amem upgrade or a host pin change, a person reviews the inventory diff and applies a new bounded revision; old holds, journal records, publication receipts, the initial locator and the active fence stay unchanged, and no new epoch is started. Renewal requires 0.22.0-or-later installs and a person-authored `home` floor at 0.22.0. It refuses while an append, publication, reservation or source-recovery intent is outstanding, and names the restore, sync and renew order. Interrupted renewals resume or, before the first commit-log byte, can be abandoned. The chain is capped at 64 revisions inside the epoch's 256-object budget; dry-run reports the remaining headroom, and checkpointing is tracked in #288.
- CI runs `bun test` in two time-balanced shards per OS and moves the measurement and compatibility steps into their own job; the `check (ubuntu-latest)` and `check (macos-latest)` names remain the required gates and fail when any shard or measurement job fails (#283). The release workflow publishes only after every shard and the pre-publish gate pass. The recorded macOS acceptance run had a 13m25s critical path, versus the previous 31-37 minute jobs.
- **Compatibility with N-1 (0.21.0):** curated, capture, hook-spool, candidates, work-list and setup receipt formats are unchanged, and no code raises a format floor. Indexes: `INDEX_VERSION` and the index file name are unchanged. Sync: shared-v1, generation and v1/v2 shard sync are unchanged, and inactive homes behave as before. Placement activation and renewal are opt-in person commands. On an activated home, the person should append the `home` floor at 0.22.0 at activation and must do so before the first renewal: with it, 0.21.0 refuses read, write and sync with `Upgrade amem to 0.22.0 or later.` before any effect. Without that floor, 0.21.0 can still read an activated but unrenewed v3 home. Its CLI supplies no writer attestation, so CLI v3 sync refuses. If renewal history is present, its closed journal reader also refuses that history and placement publication before effects. Tests cover both cases against the published 0.21.0. Activation adds the pending `sync-placement-activation.json` intent and immutable `sync-placement-writer-roots.json` locator at home level. Renewal adds `writer-revision-NNNNN.json` and `writer-revisions.jsonl` inside the existing epoch, plus the pending home-level `sync-placement-writer-renewal.json` intent and its owned `.pending-<hash>` companion. Root exports are additive only (313 to 320 runtime exports against 0.21.0, none removed). The console plugin module is unchanged, so an existing `amem setup console` registration stays valid at the same install root; after moving roots, rerun `amem setup console --apply` to update its pinned module path.

## 0.21.0

- Verify #261 placement stages together through fake-home/local-Git publication, inspection, second-machine import and later forget/prune, with N-1 refusal and legacy interoperability coverage. Clarify source-local dispositions and conservative offline inspection. Real-home activation, the marker writer and release remain separate.
- Add bounded IDs-only `inspectSyncPlacement` for activated v3 homes (#261 stage 4): source placement, unchanged outbound decisions, separate intrinsic-local metadata, safe categories and event/receipt/history-verified exposure. Reuse the publication planner and journal projection; the complete-set fingerprint covers both lists and incomplete inputs have none. Inspection performs no mutation, recovery or network operation. Activation and release remain separate.
- Use unique owned private hook-spool temporaries so a killed write cannot block the next deterministic publication. Bound stale private cleanup to four entries per maintenance call after one hour, outside SessionStart; published names, bytes and formats stay unchanged. Refs #226.
- Add #261 stage 3 placement-filtered shard publication: sealed bounded plans, operation-aware dependency holds, exact multi-ref publication, truthful exposure recovery and monotone v3 prune-view maintenance. Keep original payloads and all limits, and preserve v1/v2 behavior. Real-home activation and release remain separate.
- Bound console inbox snapshots to 50 compact items with a `more` count, reuse one background computation across concurrent requests, and invalidate cached data on source or policy changes (#268). Keep expensive catalog/capacity work off the request loop; validate against console 0.1.3.
- Add the private bounded placement/publication journal and journal-only rebuild for #261 stage 2, with fresh source proofs and explicit policy-screened person release. Transport and activation remain disabled. Preserve legacy profile diagnostics on ordinary store opens.
- Document the accepted transcript-summary timing ceiling under contention/slow runners: capture can be deferred without losing its transcript source; limits, R1, fail-closed RSS, durability and the hosted-macOS advisory are unchanged (#226).
- Add stage 1 closed placement-aware v3 format/activation-plan validation (#261): exact commitments, monotone upgrade checks, person/writer-attestation ports and fail-closed runtime guards. Validation is data-only (`activated: false`); no transport, journal effects or real-home activation are enabled.
- Screen contentful `settle.target` and `goal_link.by` task keys in outbound sync and inspection for every profile (#263). Preserve validated ID/enum/UTC metadata exclusions and unknown content fields. Restore specific byte/row-bound, changed-input and unavailable-input sync refusal causes.
- Add bounded, read-only outbound policy inspection at the package root (#260): full declined IDs, safe categories/counts and a complete-set fingerprint for shared-v1, generation and opened shard/user-overlay targets. Share canonical screening with sync and expose its content projection for host write-time checks. Incomplete inputs never produce a complete empty set. No storage format, publication or per-row placement change.
- Complete the acon plugin's published api 1 integration (#158): pin the development contract and conformance suite to `@staix/agent-console` 0.1.0, use the host button kit, and show stored target-note quotes with explicit candidate-provenance limitations. Existing review, screened search/timeline/work reads, goals, capacity, inbox and manifest setup remain in process with zero runtime dependencies.
- Refuse an unavailable explicitly selected Memory project instead of returning another project's data. Verify manifest hash refusal and refresh against the published console loader.
- **CI resolves N-1 by minor line** (#249). Compatibility checks select the latest published plain patch from the preceding minor of the same major, with the preceding major as the fallback at minor 0. Patch releases now test the same previous minor as their minor release, instead of the current or preceding patch.
- **Compatibility with N-1 (0.20.3):** curated, capture, hook-spool, candidates, work-list and setup receipt v1/v2 formats are unchanged, and no code raises a format floor. Hook-spool temporaries now carry a unique suffix inside the private `.writing` directory, which 0.20.3 already skips; published records keep their names and bytes. Sync: shared-v1, generation and v1/v2 shard sync are unchanged. Tests cover 0.20.3 reading, appending and syncing to local Git on v1/v2 shard homes migrated by this release, and this release reading the result. The v3 placement publication profile is opt-in and cannot be activated with this release: the library ships placement preparation and activation-plan validation only, with no CLI command, and no activation writer ships. 0.20.3 refuses an activated v3 home before any read, write or sync effect. Before activating placement, the person raises the `home` format floor to 0.21.0 so 0.20.3 reports `Upgrade amem to 0.21.0 or later.`; without that floor 0.20.3 still refuses, with `no active curated shard migration`. Indexes: `INDEX_VERSION` and the index file name are unchanged. Root exports are additive only (263 to 313 runtime exports against 0.20.3, none removed). The private placement journal is new, applies only to v3 homes, and ordinary use in this release never creates it. Both versions use console api 1 and the same plugin manifest format; the console development dependency is not a runtime dependency. The console plugin module changed (#255, #268), so acon refuses the old registration as stale until you run `amem setup console --apply` again after upgrading.

## 0.20.3

- **Setup retires the pre-#145 capture command on a root change** (#246, Refs #241). Replacing the install root also removes the prior root's `ingest codex|kimi|qwen` command written without `--json`, beside the current form, so an upgraded Qwen, Codex or Kimi no longer keeps a second SessionEnd ingest.
- **A stale setup receipt refuses by name and is adopted explicitly** (#246, Refs #241). A receipt is stale when it cannot restore, no spelling of its runtime's entry remains in its files (raw text or any decoded JSON/TOML string) and the live MCP entry launches another install root: the wiring was moved outside setup. Apply then refuses with cause `setup_receipt_stale` and writes nothing. `amem setup <target> --apply --adopt-current` keeps the receipt as `<target>.json.stale-<UTC time>` in the setup directory and applies through the receipt-less path, so `--undo` restores the adopted wiring. A receipt that still has any trace of its runtime stays authoritative. This replaces the manual receipt rename used on 2026-11-03.
- **Compatibility with N-1 (0.20.2), #246:** receipt format v1/v2 and undo semantics are unchanged, so 0.20.2 reads every receipt this release writes; it ignores `*.json.stale-*` files and has no `--adopt-current`. No memory format or floor changes.

## 0.20.2

- **Orca Claude setup writes the MCP entry to the personal `~/.claude.json`** (#243, Refs #242). Orca syncs the personal file over each profile's `mcpServers`, so an entry written only to the profile copy reverted to the old install root. Setup now redirects the MCP file alongside the existing personal hooks redirect; preview and doctor use the same paths and the profile copies stay untouched. Receipts from the earlier mixed layout migrate through the existing ownership checks and keep byte-exact personal undo; an edited historical managed MCP entry is refused. Outside Orca, a receipt written from an Orca profile refuses apply with cause `setup_receipt_orca_profile` and the next step to rerun from that profile. A fixture covers the live 2026-11-03 layout (#244).
- **Compatibility with N-1 (0.20.1), #243:** the receipt format is unchanged. A 0.20.2 Claude receipt written in Orca records `~/.claude.json`, which 0.20.1 refuses with `setup receipt target mismatch` before writing; run undo with the release that wrote it. No memory format or floor changes.

## 0.20.1

- **Setup replaces hooks when its install root changes** (#237). Claude, Codex, Kimi, Qwen, Pi and Jcode retire exact prior MCP-bound commands instead of appending a second root, including adopted and receipt-less wiring. Undo restores original commands and their order while preserving unrelated later settings. Customized controls on adopted prior hooks refuse rather than being discarded. Marked setup apply failures report a data-free cause and next step; unmarked native errors remain unchanged.
- **Compatibility with N-1 (0.20.0), #237:** root/runtime replacements that remove an adopted original hook write setup receipt v2; this release and doctor read v1 and v2. 0.20.0 refuses apply/undo of a v2 receipt before publishing configuration; run undo with the release that wrote it. First registrations and added-only receipt-owned root replacements retain v1. No memory format or floor changes.

## 0.20.0

- **Final transcript hooks interleave scan and replay** (task 110, Refs #226). The single worker replays after durable summary publication, on actual spool backpressure, and once before exit, reusing one CaptureStore and one shared 32-file / 256 KiB replay allowance. The fixed 16-record order switch and 60/45 ms split are removed; the live hard deadline, 256 KiB transcript read, cursor commit allowance and bounded parent reap remain. Ordinary PostToolUse boot timing is unchanged, and its worker no longer imports the unused transcript module. Worker-path fixtures isolate a blocking append without importing the unrelated cold store implementation; explicit host-relative bounds, unconditional entry, zero survivors and retained records remain checked; the hosted budget harness provides native 140/300 ms proof.
- **A reader no longer refuses at the moment a public prune finishes** (#225). When the cooperating writer unlinked its intent and lock between a reader's open and fstat, the reader saw a link count of 0 and refused with `public prune view unavailable`, although its wait bound had time left. That disappearance is now treated like an absent file: the bytes read through the old descriptor are discarded and the path is resolved again within the same deadline. Any other link count, a foreign mode or a symlink still refuses, and the 3 s wait bound is unchanged.
- **Hosted R2 RSS gate uses p95 over a fixed count** (#228, owner decision 2026-11-02). The actual-hook budget scripts gate RSS on the nearest-rank p95 of each group's fixed samples (transcript groups: each logical run's peak, 40 per group) instead of the single maximum. The limit stays 100 MB everywhere except one named exception: hosted GitHub Linux transcript StopBurst gates at p95 < 110 MB until the unexplained shift of about 7 MB from 9986fe6 is understood. Every sample is still logged, unknown telemetry fails closed, nothing is retried, and each run logs a runner fingerprint. Measurement scripts only; no product code changes.
- **R2 baseline reset** (#228, owner decision 2026-11-02). The hook budgets now gate on a 150 MB ceiling for every invocation, a regression of more than 10% over a committed per-runner, per-group p95 baseline (`docs/bench/r2-baseline.json`, seeded from retained main and dgx02 runs), and a 300 ms per-invocation maximum on the handler's own metric wall (the outer CLI wall is reported only) that a group retry cannot clear. The hosted-linux StopBurst 110 MB override is removed. The transcript harness reports the 300 ms maximum until the #226 scan redesign.
- **Transcript hooks always account for their stop** (#221). A Claude Stop or SessionEnd hook with a transcript that runs out of time before or around its worker now records `transcriptStopReason: "deadline"`, but only when the remaining time measured at that exit is below the worker's start threshold; a hook that staging declines (policy, format floor, invalid input) still records no reason. A transcript scan that throws records the new reason `unavailable`, which no budget clause accepts as progress. Production deadlines and limits are unchanged.
- **Transcript stall check is advisory on hosted macOS only** (#226, owner decision 2026-11-02). In `measure-transcript-budget.ts` the "stalled after three reason-only invocations" clause logs the full sample and a warning instead of failing, only with `CI=true`, `GITHUB_ACTIONS=true` and `RUNNER_OS=macOS`. Every other progress, no-loss, RSS and wall clause, and this clause on dgx02, local runs and hosted ubuntu, stay hard failures. The #226 redesign (below) did not clear it on the 3-vCPU hosted macOS runner, so it stays until the early-receipt follow-up after 0.20.0.
- **Transcript hooks cannot be held past their deadline** (#226, task 107). A Claude Stop or SessionEnd hook now starts its one capture worker at hook start, so the transcript scan runs while native metadata resolves, and the worker drains once the native receipt arrives. At the deadline the hook kills the worker and waits at most 10 ms for it, so a worker stuck finishing a disk write can no longer hold the hook past its 140 ms handler (hosted ubuntu had reached 330 ms). A kill skips that call's drain; the staged summaries stay durable and pending for the next hook, and the metric records `drainSkipped` (not a capture drop) and `abandonedChildren`. When 16 or more of a folder's records are already pending, the worker saves them before it scans, so a slow machine cannot fill the spool and stall capture; the metric records when the save started (`drainStartMs`) and how many records it saved (`drained`). The transcript budget enforces the 300 ms handler maximum, and its stall check stays advisory on hosted macOS only (above) and strict everywhere else. R1 allows a killed worker at most 2 s to leave the kernel after the hook exits. A budget stall over 300 ms, or without a known handler wall, can no longer be cleared by the slow-runner retry.
- Hook-spool pressure protection (#217, PR1): directory identity uses inode and birth time across reboots; per-cwd 64/8 active/reserve shares, one-hour retirement of positively missing cwds, and doctor fill/classification reporting make orphaned backlogs bounded and visible. Accepted summaries survive same-cwd pressure; new summaries backpressure without advancing the transcript cursor. Native retirement uses `scope_capacity`; proven foreign all-summary retirement uses `summary_capacity`, each counted before removal. SessionStart leaves maintenance cursors untouched when its reserve is not pressured.
- **Off-hook spool replay** (#217 PR2). `amem spool replay --json [--source <dir>]` previews, read-only and without record bodies, which orphaned or parked hook records can be replayed and why the rest cannot; `amem spool replay --apply --plan <file>` applies that saved preview. Each record's project comes from its own cwd, policy applies per record, a record whose identity this boot cannot prove (for example one written before a reboot) is listed as a cwd -> project mapping that `--confirm-unverifiable` replays only after the person checks it, unknown schemas stay pending, the saved plan resumes its own claims after a crash or a run that stopped partway (records it already finished are reported `absent`), a record is removed only after its capture is durable, and running out of open files fails the preview loudly instead of returning a short one.
- **Compatibility with N-1 (0.19.0):** hook spool: upgrade every amem that shares the memory home (#217). 0.19.0 cannot drain the new reboot-stable-scope records and can retire them after seven days; they need a current reader. The current reader accepts legacy scopes from the current boot, but pre-upgrade records bound to a previous boot's device stay pending until `amem spool replay` (#217 PR2) or the TTL. A replay claim uses the existing `.draining-` suffix form, which 0.19.0 already treats as a claimed record. No format floor is raised automatically. Metrics: hook rows may carry `transcriptStopReason: "unavailable"` (#221) and the optional `abandonedChildren`, `drainSkipped`, `drainStartMs` and `drained` fields (#226); 0.19.0's `readMetrics` keeps any well-formed hook row and no 0.19.0 code path acts on these fields. Hook worker: an internal helper launched only by this release's hooks; it now reads newline-delimited options (#226), with publication-driven scan/replay scheduling and internal IPC only (task 110), no hook-record format change and no format-floor change. Shards, candidates, indexes, the transcript cursor database and sync: unchanged. Readers: the public-prune refusal fix (#225) is reader-side only. The budget scripts and their baselines (#228, #226) are measurement and documentation only.
- **Known limit:** 4-CPU slices of a loaded host can stall capture; this predates 0.20.0, Refs #226.

## 0.19.0

- Hook budget profiles state `images: bun+supervisor; descendants: not measured` for each sample and spell the conservative source tag `vmpeak-bound`, retaining its wire code and numeric counters. The literal post-merge-main ten-suite receipt includes ordinary, jcode and transcript workloads; descendant usage remains a separate characterization, with no threshold, timeout, retry or dependency change (#198).

- Hook resource samples name their RSS sources. Zero Linux `VmHWM` readings use a labeled per-image `VmPeak` upper bound; missing telemetry remains unknown and fails the R2 measurement. Terminal native receipts and worker progress preserve evidence through timeout. Raw wait4 peaks remain diagnostic on Linux, with the existing owned-image metric scope, 150 ms / 100 MB limits and retry policy unchanged (#198).

- **Versions coexist on one machine** (#199, change 6 and AC4-AC5). `amem manifest --json` prints `{ name, version, mcp: { server, tools }, commands }`; a tool is a plain name, or `{ name, readOnly: true }` for the nine read-only MCP tools, so an installer can grant a new read-only tool without a new release of its own (dotfiles#320). `amem setup <target> --root <abs path>` registers the hooks and MCP server (and, for `console`, the acon plugin) of that install root, resolved to its real path, such as `<install>/releases/<version>/`; the root must hold `package.json` named `@staix/agent-mem` and `bin/amem.js`, and without `--root` nothing changes. `amem mcp` loads every module its handlers can load lazily at start, so a release replaced under a running server never mixes two versions in one process. The derived curated index is named per `INDEX_VERSION` (`indexFileName`): version 3 keeps `index.db` and `index-v2.db`, and a later version builds its own file instead of dropping another version's. A person can append `{ surface, minReader, since }` records to `formats.json` in the memory home; a release below a floor refuses that surface (`curated`, `capture`, `hook-spool`, `candidates`, `work-lists`, `sync`, or `home` for all) with `code: "format_floor"` before it writes anything, and hooks below it capture nothing without denying. amem never writes the file.
- **Compatibility with N-1 (0.18.0):** hook spool: Claude records unchanged (format 2, as 0.18.0 writes and drains); a format-3 record (#203, below) under `hook-v3-` matches neither of 0.18.0's name patterns, so 0.18.0's drain and maintenance leave a pending jcode record alone (it still counts toward 0.18.0's 256-file / 2 MiB cap) and this version drains it later; shards, unchanged; candidates, unchanged; indexes, unchanged names and `INDEX_VERSION` 3, so 0.18.0 and this version share one warm index (`test/index-per-version.test.ts`); sync, unchanged. 0.18.0 does not read `formats.json`, so a floor binds only this version and later ones, and its `amem setup` has no `--root` (a root registered here stays until changed).
- **jcode capture through lifecycle hooks** (#203). `amem hook jcode` maps jcode v0.99.1's `post_tool` observer to a tool row and `turn_end` to an assistant row (`LAST_ASSISTANT_TEXT`), with agent `jcode`, each scoped by its own `JCODE_HOOK_CWD` through the Claude hook spool, screen and #13 R2 budgets. Events with no or invalid cwd, a cwd outside a Git repository, or oversized fields are skipped and exit 0 quietly. `amem setup jcode` now also edits `JCODE_HOME/config.toml` `[hooks]`, owning only its command element and keeping an existing user command through jcode's array form; undo restores the file byte for byte when untouched. An existing MCP-only jcode receipt upgrades on the next `--apply`. Saved sessions and journals are still not ingested, and user prompts, titles and compaction summaries are not captured.
- **Hook-spool format 3** (#203, under the #199 staged-upgrade contract). A record that 0.18.0 cannot decode, today a jcode-agent row, is format 3 (`schema: "agent-mem.hook-capture"`, `format: 3`) under `hook-v3-<cwd>-<scope>-<nonce>.json`. Claude native records stay format 2 under `hook-v2-`, byte for byte. This version drains both; format and agent must agree (format 2 only `claude`, format 3 for a non-Claude agent or Claude Title/Recap/Compact summaries). Development: `@staix/agent-mem-v018` pins the published 0.18.0 for the compatibility test (`test/hook-spool-v3.test.ts`).

- Claude Stop/SessionEnd hooks incrementally capture screened Title, Recap and Compact transcript summaries within a 256 KiB read limit. Native metadata children are owned and reaped by the metric-writing CLI; scanning and SQLite replay remain inside its killable worker. Native-failure cleanup retains valid pending capture and retires malformed publications. Summary spool records use format 3 names that older readers ignore. Search ranks summaries as conversation; the session brief prefers at most two newest main-session recaps/compactions within its existing caps (#201).

- Setup recognizes Orca-managed Claude/Codex homes and writes the durable personal source, preserving profile Claude MCP and byte-exact undo. Doctor reports applied-registration/path drift and missing Codex hook trust records without configuration contents; setup never grants hook trust (#202).

## 0.18.0

- Claude tool capture prepends a deterministic, screened tool-input line (512 UTF-8 bytes, within the total excerpt cap). Selected-project capture recall refills the existing capture slots with a fixed conversational-event weight and one best row per session, preserving the curated cohort; timeline/show retain every row. Capture schema and existing rows are unchanged (#196).
- **Console Recap panel** (#194). On demand, shows the selected project's current SessionStart context with screened coverage, partial status, conservative token bound and generation time. It is a fresh machine-policy read from private scratch, not a stored copy of a previous session's injected brief; no repository section is available in the console and no hook output or capture data is added.
- **Hook-spool records survive older versions on one home** (#199, P0 of the staged-upgrade contract). Staged hook records are format 2 (`schema: "agent-mem.hook-capture"`, `format: 2`) under `hook-v2-<cwd>-<scope>-<nonce>.json`, a name 0.14.0-0.17.0 do not match, so their drain and maintenance leave them alone instead of deleting them; this version still drains v1 records. A record with a valid envelope and an unknown or newer schema stays pending until the seven-day TTL and then retires with the counted reason `unknown_schema_expired`; a corrupt record is retired at once as before. `CandidateStore` skips a stored row of an unknown kind and counts it in `skippedUnknownKinds` instead of throwing. Development: `@staix/agent-mem-v017` pins the published 0.17.0 for the compatibility test (`test/hook-spool-compat.test.ts`).
- **Compatibility with N-1 (0.17.0):** hook spool, 0.17.0 ignores format-2 files (it still counts them toward its 256-file / 2 MiB cap) and this version drains 0.17.0's v1 records; shards, unchanged; candidates, unchanged storage and no new kind written, so 0.17.0 reads every row this version writes; indexes, unchanged; sync, unchanged.

## 0.17.0

- **Console plugin for acon** (#158). `@staix/agent-mem/ui-plugin` is an agent-console api 1 plugin: a Memory area with Review, Search, Timeline, Work lists, Goals and Capacity panels, inbox items for pending candidates and a capture capacity proposal, and palette search. Reads use the screened MCP read handlers in process (console search equals `amem_search` for the same query); the review queue and goals pass the configured policy and hide what fails it. Accept, edit-then-accept and reject run the CLI's review operations as the person, with a 10-second undo (forget the accepted note, reopen a rejected candidate). `gc`, `capacity_apply`, `project_forget`, `decay_apply` and `prune` answer `needsConfirm` and write only on a matching confirmed fingerprint. New `amem setup console [--apply|--undo]` writes or removes `$AGENTHUB_HOME/console/plugins/amem.json` (module path and sha256, directory 0700, file 0600); `setup all` does not include it.
- Library: `CandidateStore.reopen(id, { project, actor, restore? })` returns a rejected candidate to pending (a consolidation's lasting review identity is withdrawn with it); `restore` writes back a rejected candidate that retention already deleted, with its original time. `CandidateStore.projects()` lists projects with pending candidates. `planGc()` adds `trimRows` per shard, the unexpired rows that must go to fit the cap. No storage format, MCP tool or hook changes.
- Development: `@staix/agent-console` is a dev dependency pinned to a GitHub commit, for the contract types and the conformance suite; `src/` still imports no package.


## 0.16.0

- **Session and subagent attribution in capture** (#173, PR #181). Hook capture stores a 16-hex hash of Claude Code's `session_id` (never the raw id or transcript path) and `subagent: true` when the payload carries `agent_id`. The SessionStart brief and `sessionStartBrief()` skip subagent rows; search, timeline and show keep them. The capture shard gains two nullable columns on writable open; FTS bodies, curated schemas, hashes and sync are unchanged.
- **Compatibility (#173):** every amem hook binary that writes into one memory home (agent-hub pins included) must run 0.16.0 or later; upgrade them together. A 0.15.0 hook that drains a hook-spool record staged by 0.16.0 deletes it without reading or counting it, so a mixed or downgraded setup loses those pending captures. The 0.15.0 reader still opens and appends to an upgraded capture shard. Details in `docs/contracts.md`.
- SessionStart on `resume` emits only the untrusted-data header line, plus the capture-drop notice when there is one, and no brief body; the earlier brief is already in the restored transcript. `startup`, `clear`, `compact` and a missing or unknown `source` keep the full brief. `amem brief`, `sessionStartBrief()` and MCP are unchanged (#172, PR #179).
- **Overlap hints for pending candidates** (#174, PR #180). `amem review list --json` adds `overlaps` (up to three current same-project notes with id, title and score), `amem review walk` prints one line per overlap, and the `amem_remember` receipt adds an `overlaps` array of note ids. Hints use consolidation's word-overlap measure, are computed on demand, are screened by current policy and never merge, reject or block a candidate.
- **`amem setup opencode` and `amem setup gemini`** (#176; PRs #183, #184). They register the amem MCP server in OpenCode's global `opencode.json` (`mcp.amem`, verified with OpenCode 1.18.35) and in Gemini CLI's user `settings.json` through the native `gemini mcp add --scope user` (verified with Gemini CLI 0.61.0), with the existing preview/apply/undo receipts. `setup all` includes both. MCP only, no hook or ingest: neither client's transcripts carry message origin (`docs/opencode.md`, `docs/gemini-cli.md`). Antigravity's `~/.gemini/config/mcp_config.json` is never touched.
- `amem import codex` also reads the Codex memories v2 layout (`$CODEX_HOME/memories_v2/`, the default for fresh Codex 0.165.0 profiles) under the same bounds, symlink refusal and screening; v2 titles carry a `memories_v2/` prefix and v1 titles are unchanged. When neither location exists the receipt names both (#177, PR #182).
- **Purge procedure for a leaked secret or personal data** (#175, #188; PRs #187, #190). `docs/purge.md` is the person's procedure (rotate, forget and sync, an optional lossy home rebuild that exports every project first, machine-local tiers, the sync remote); `docs/purge-design.md` records the design. The `amem forget` receipt lists same-project capture rows, candidates and work items that contain or overlap the forgotten text, by id and count only. `amem doctor` adds an informational `masked` row (additive `sections.masked` in `amem.doctor/v1`, never raises attention) when forget or prune operations exist.
- **Changed output:** `amem forget --json` printed the single receipt line; it now prints a JSON object `{ forgot, local, nearby }`. Library hosts that do not pass `forgetNearby` keep the single line.
- CI only: the check job timeout is 30 minutes for slow macOS runners (PR #186).


## 0.15.0

- **Per-command help** (#165, PR #167). `amem <command> --help` prints that command's usage, description, options with their descriptions and subcommands (`amem review --help` shows `review` and its subcommands, not the default subcommand). `amem --help` and `amem help` output is unchanged; an unknown command with `--help` still prints the full list.
- **Specific usage errors in agent-marked sessions** (#166, PR #169). A refusal decided from the parsed command alone now names the problem instead of the uniform line: the parser's message (`unknown command serch`, `unknown option --bogus`), a command that is not an agent read (with the agent read list), or the options an agent read accepts. These are decided before any store or file is opened and show no memory data. Failures after the store opens, administrative handler failures and receipt withholding keep the uniform message; exit codes are unchanged.
- Inherited object names such as `toString`, `constructor` or `__proto__` given as a command now report `unknown command <name>` instead of failing with an internal TypeError (#168, PR #170).
- Tests only: capture fixtures stay valid past the 90-day retention window, with a guard run under a clock advanced 180 days (PR #164).


## 0.14.0

- **Opt-in v2 public prune view** (#15; PRs #155, #156, #157, #159). New `amem migrate --public-prune-view [--dry-run|--apply|--resume] [--json]` enables, for an active curated split, a forward-only v2 reader floor with a separate `index-v2.db` that keeps every native/local mask; deactivation is refused. Once activated, explicit `amem sync` publishes `shard-sync/v2` manifests and applies eligible complete same-realm public prunes from independently initialized generations, keeping each original prune ID, generation and attribution and leaving native logs and seals unchanged. The first v2 sync primes a private publisher boundary; only own prune rows appended after it receive `post-seal` lineage. `SyncResult.pruneApplication` reports transport, proof, projection, native application and held counts separately. Without activation, homes, wire formats and shared-v1/PruneRow hashes are unchanged, and no package export or runtime dependency is added.
- **Compatibility:** 0.13.0 and earlier readers refuse an activated v2 home and the v2 transport tip, with no fallback. Upgrade every amem that shares the memory home (agent-hub pins included) to 0.14.0 before activating. Historical multi-realm translations and older unsupported lineage stay "held, not applied", so #15 AC4 stays open.
- Public prune follow-ups (PR #160): v2 input persistence reclaims crash-left private staging temps under the writer fence before capacity accounting; sync checks all lineage candidates in one log scan; unknown witness lineage is bounded (shape, cycles, encoded bytes) before cloning. Schemas, hashes, eligibility and resource ceilings are unchanged.
- Documentation: the generation-neutral public prune witness contract (`docs/generation-neutral-prune-witness.md`, `docs/contracts.md`) (PR #154).
- Tests only: candidate fixtures follow the run clock and split-confirm fixtures pin free disk, so CI no longer fails from 2026-10-31 or on small runner disks (PRs #162, #163).


## 0.13.0

- Add the public `configuredPolicy(base, cwd?, options?)` library export so hosts apply amem home/repository deny paths and PII patterns together with their host policy; other configuration helpers remain internal (#151).
- **Behaviour change (#143):** ordinary CLI commands run in agent-marked and non-TTY sessions with scoped actor/peer attribution, configured privacy screening and explicit confirmation flags. Marked reads reuse MCP responses or fail closed; `review walk` stays interactive. Bare `migrate` (including `--shards`) now previews; `--apply` writes. Note fields, source values, bodies and hashes are unchanged; display actor is derived from peer. For agent CLI workflows, every amem sharing a memory home must run 0.13.0 or later. Published 0.11/0.12 reader fixtures still open the existing wire formats; prune and repo rows retain legacy `actor: person` because those readers reject agent values.
- Setup plans show advisory client version output beside the recorded verified version, warn when they differ, and mark unavailable or unverified version evidence explicitly. Version checks do not gate setup operations (#135).
- **Changed default:** ingest, migrate, prune, capacity apply (including split) and vault-candidates now use readable labelled output and next actions; ingest stays JSON when stdout is not a terminal, because native hooks read it, and new Codex/Kimi/Qwen SessionEnd registrations explicitly request `--json`; `--json` retains the previous bytes without ANSI. Existing gates, exit codes and confirmation flow are unchanged (#134).
- **Doctor covers Qwen, the Codex `/hooks` review and capture drops** (#132). Additive `amem.doctor/v1` fields: `sections.capture.clis.qwen`, `sections.cadence.ingest.qwen` (and qwen in `manual`), and a new `sections.drops` section `{ status, window, total, counts }` with capture drops by reason from the bounded metrics tail (counts only, `attention` when any; `malformedLines` when torn lines were skipped; `unavailable` when an existing file cannot be read or its tail has no decodable record). A registered Codex hook with capture `never` now names Codex's `/hooks` trust review as the next action.
- Readable `amem import claude-mem` receipts label notes, work-list and capture counts, use every pagination flag for one complete/run-again verdict, and explain capture-window restart requirements; JSON and policy gates are unchanged (#133).
- **Ingest names an unsupported native writer version** (#136). An additive receipt reason `unsupported_version` with `version` (a dotted version token of at most 32 characters, taken only from a policy-permitted record, never transcript text) replaces `schema_or_time` for a Qwen `version` other than 0.26.1 and a Kimi `protocol_version` outside 1.0-1.5. Malformed records still report `schema_or_time`; cursors and replay are unchanged.
- `scripts/ac4-recheck.ts` reads a home split into shards through its project shard, adds `--mcp` to measure `amem mcp` `amem_search` on the copy with the same per-query output, and refuses the live home (#137). Development script only; the package contents are unchanged.
- Documentation and tests only, no code change: the supported library host path for vault links, with every sharing host pinned to 0.4.0 or later (#130, PR #150); native failure-context support per CLI (#139, PR #148); a byte-identical source assertion in the claude-mem notes import test (#138, PR #146).


## 0.12.0

- **Readable `doctor`, `status` and `setup` output** (#125). On a terminal these now lead with an overall state, then one labelled row per check (`OK`, `ATTENTION`, `SKIPPED`, `UNAVAILABLE`), then concrete next actions. Color is added only on an interactive stdout and never with `NO_COLOR` or `TERM=dumb`; labels carry the meaning without it. `amem setup` shows the plan once before its confirmation (targets, effective files, receipts, MCP and hook changes, skipped clients, warnings). **Changed default:** `amem status` and `amem setup` no longer print JSON by default; pass the new `--json` (status already accepted it, setup gains it) for the unchanged objects. `amem doctor --json` is unchanged. Exit codes, person/agent refusal, confirmation and privacy screening are unchanged. Follow-up: pending old-layout rows point to `amem migrate --shards --resume`, and undo of a target without a receipt says there is nothing to restore (task 48).
- Codex setup accepts native omission of an unrelated stdio server's empty `args = []` and merges only the validated amem entry into the original TOML, preserving that array and other settings. Undo retains later settings when removing a setup-created dotted entry. Other server/settings changes still refuse before publication, with client-labelled, value-free errors (#123).
- Qwen setup now passes the executable before the argument separator (`qwen mcp add ... amem <bun> -- --smol <amem.js> mcp`), the layout Qwen 0.26.1 requires; the old layout was refused with "Not enough non-option arguments". Claude, Codex and Pi layouts are unchanged, and a failed native registration names the client without echoing native output (#124, #126).
- Documentation only, no code change: the VibeMemBench fixed-hit compact probe adapter (#119), the pilot and probe 1 results (#122; the current injected form does not beat memory-off, and compact rendering did not meet its next-step rule at n = 19), and P5 client-registration ownership with pre-dot Kiro and Copilot backups in `docs/p5-cutover.md` (#121).

## 0.11.0

- **Explain ranked search** (#106, #111). `amem search <words> --explain`, MCP `amem_search({ query, explain: true })` and `MemoryStore.search(query, { explain: true })` report, per hit, the source, raw BM25 rank, tier and recency factors, final score and match mode. Default output and ranking are unchanged. One scoring recipe in `src/memory/search-score.ts` drives both the library and the screened SQL path.
- **Dated eval sets** (#107, #108). An `amem.eval/v1` entry accepts an optional ISO `at`, and a self-contained set an optional `now`. `amem eval` seeds dated entries at their dates and searches one day after the latest one unless `now` is given. Undated sets keep their previous positional days.
- Import and consolidation boundaries (#40, #112):
  - Claude Code auto-memory import (`amem import claude-auto`) matches Claude Code's project directory encoding for spaces, punctuation, Unicode and long paths (200-character prefix plus hash suffix), so those projects are no longer missed.
  - Import screens relation targets against the accepted rows, and checks every target shard owner before the first append.
  - Consolidation review decisions survive payload pruning through a small machine-local receipt. At 10,000 decisions per project, new proposals are refused with `ConsolidationReviewLimit` instead of evicting a decision.
  - `withGitTimeout` keeps independent deadlines for concurrent and nested operations.
  - **Compatibility:** every amem that shares a memory home's candidate sidecar must run 0.11.0 or later to keep review receipts. A decision already pruned by an older version cannot be reconstructed.
- Measurement only, no ranking change: LongMemEval through MCP and library (#101), recency attribution (#102, #103), the F14v2 adoption rule and report comparison (#107, #110), and the pre-registered recency tie-breaker (#105, #113) and stopword (#104, #114) candidates, both rejected. Evidence is in `docs/bench/longmemeval.md`; these scripts are not in the package.

## 0.10.0

- **Behavior change: `amem search` now ranks** (agent-mem#82 G1c, #91). Current-project curated search uses the ranked `store.search` (FTS5/BM25 with tier and recency weights), the same ranking MCP `amem_search` and `amem eval` use. A multi-word query can match notes that contain only some of its words. `--filter` keeps the previous every-word substring filter, newest first. `--history`, `--as-of` and an empty query keep the filter path. `--all-projects` is unchanged and cannot be combined with `--filter`. The command stays person-only, and the refusal happens before the store opens.
- MCP `amem_search` keeps the best-ranked screened matches at real volume (agent-mem#82 G1e, #85). Every matching row is screened by the complete-row policy, then ranked in a query-local SQLite TEMP index before `limit` is taken. Previously only a first page of matches was ranked, so a better match further back could be missed. Expired rows are excluded before the limit. On a real-volume private copy (84,765 capture rows), MCP recall@10 on the 25 frozen AC4 queries rose from 0.72 to 0.84, which meets the #13 AC4 margin (`docs/p5-recall-recheck.md`, #83).
- Faster standalone screening without weaker verdicts (agent-mem#82 G1f, #90):
  - exact fast paths skip the PII patterns when a text has no `@`;
  - the unquoted secret rescan runs only when quote removal changes the text;
  - a necessary-literal probe runs before the deny-path check, over the folded and NFC forms.
  Verdicts are unchanged, as a frozen parity fixture and Unicode cases show.
- Lower MCP memory at real capture volume (agent-mem#86, #99). macOS SQLite's default temp `cache_spill` floor (20,000 pages, about 80 MiB) let dirty pages of the query-local index accumulate past its 2 MiB `cache_size`. The index now spills at its cache target (`PRAGMA temp.cache_spill = 1`). On the real-volume private copy, `amem mcp --smol` peaked at 168.9 MB instead of 271.3 MB, under the R3 200 MB budget, with identical results on all 25 queries. `scripts/measure-mcp-budget.ts` gains an 85K-row `mcp-volume` group, calibrated from aggregate statistics only, that fails at 200 MB.
- Qwen Code (agent-mem#82 G3, #93):
  - `amem setup qwen` registers the MCP server at user scope and adds a bounded SessionEnd ingest hook in `QWEN_HOME/settings.json`. Qwen's own hook controls (`enabled`, `disabled`, notifications) stay user-owned.
  - `amem ingest qwen` reads Qwen Code 0.26.1 native transcripts with a stable cursor and the same screening as the other readers, with no network or native-client call. `QWEN_RUNTIME_DIR` follows a custom `advanced.runtimeOutputDir`. See `docs/qwen-code.md`.
- Jcode, MCP only (agent-mem#82 G3, #94, #98):
  - `amem setup jcode` registers `servers.amem` with `shared: false` in Jcode v0.99.1's global `JCODE_HOME/mcp.json`. It reads the legacy `mcpServers` alias and never writes both spellings. A strict lexical JSON codec leaves unrelated bytes untouched, and undo is conflict-aware.
  - No ingest or hook is installed: saved messages lack a per-message project origin.
  - Supported launch: `JCODE_DISABLE_CLAUDE_MCP=1`, no same-name project override, and a fixed-workspace session.
  - An explicitly set `JCODE_HOME` must be absolute, and this check applies only when jcode is among the targets. See `docs/jcode.md`.
- Antigravity, per repository, MCP only (agent-mem#82 G3, #95, #98):
  - `amem setup agy`, run inside a git repository, writes only `<repo>/.agents/mcp_config.json` (`mcpServers.amem` with an absolute `cwd`), with one private receipt per repository.
  - It never writes the global config, because a global entry would bind every workspace to one project. `setup all` excludes agy.
  - Strict JSON fails closed on JSONC. A git-tracked config is refused, including case aliases, and the preview warns when the file is not ignored.
  - Undo removes `.agents/` only if setup created it and it is still empty. Receipts from older releases restore their configuration without removing a directory.
  - No ingest or hook. See `docs/antigravity.md`.
- Hook capture drains after contention on slow Git (agent-mem#92, #97). The capture worker now overlaps its cold origin and metadata reads (the resolver's existing prefetch, as SessionStart already did). Serial reads could use up the hook deadline before any drain, leaving captured rows pending; nothing was lost. A deterministic regression covers it, and the budget script prints a failure-only drain inventory. Deadlines and budgets are unchanged. Ceiling: native reads slower than the deadline still defer, durably (`docs/92-hook-drain-triage.md`).

## 0.9.1

- Cross-generation prune transport no longer blocks sync (agent-mem#68, #79): split-home sync now transports a verified foreign-generation prune unchanged and keeps it as a private, create-once hold receipt instead of refusing the whole sync, so one shared-row prune from another generation no longer stops every project. Each prune is proved against its own origin generation with the realm's complete public witnesses; invalid or incomplete proof still refuses before publication. A held prune is not applied: its targets can stay visible on the receiving machine, and every successful sync, including a no-op, warns "held, not applied" with up to 10 target entry ids and the remedy (bring the machine to the origin generation, or prune the entry there as the person). Holds never feed the native reducer, index, migration or a generation switch. Full cross-generation application remains a separate ceiling (docs/contracts.md, "Per-shard private sync").
- Recent claude-mem context into capture (agent-mem#13 design G, #76): `amem import claude-mem --capture-days N` also imports the last N days of claude-mem observations and session summaries into the machine-local capture tier, only for claude-mem keys mapped by person-reviewed D2 aliases. Each row is private-span stripped and screened in full by the configured policy and the secret screen before a bounded excerpt is stored; the capture cap and retention apply, the claude-mem database stays byte-unchanged and Chroma vectors are never read. Per-table cursors with stable source receipts make reruns idempotent; widening N later reaches older rows only with `--restart`. Capture rows stay recall context, never curated notes, evidence or synced data. The flag is rejected on other import sources. A fresh capture store now backfills full-text search from `rows.excerpt` directly.
- Faster MCP policy screening (agent-mem#48, #67): deny-name patterns are compiled once and the standalone policy reuses its pure text verdicts per policy instance (at most 512 strings / 64 KiB, cleared when the exported default deny lists change). Screening still runs on complete rows before selection, fails closed and asks a host policy on every call. The MCP budget session on hosted Ubuntu dropped from two 30 s timeouts to 11.5 s.
- Budget scripts tell a slow runner from a regression (agent-mem#71, #74): each budget script records a runner probe (CPU, process spawn, and the median of three durable SQLite writes) before and after its workloads; a wall-time miss on a runner the probe shows slower than twice its hosted baseline re-runs the complete fresh suite once under the same budgets, while a miss on a normal-speed runner, any RSS miss and any correctness failure fail at once. The MCP session keeps its single watchdog-stall retry and now runs with `--smol`, as the shipped binary does. Budgets are unchanged. Measurement-only; nothing ships in the package.
- Installed-package coverage (agent-mem#40 AC1, #13 AC1, #69, #75): the clean-HOME tarball smoke now confirms `amem setup all --apply` through a real terminal prompt, launches and initializes the registered `amem mcp` for Claude Code, Codex, Kimi and Pi, and runs `amem ingest codex|kimi|pi` with a network tripwire and cursor replay. The Codex import test asserts the sources stay byte-unchanged, and every CI budget step now runs after an earlier failure (#70).
- Person-run cutover runbook (agent-mem#13 P5/P6, #73, #77): `docs/p5-cutover.md` lists the claude-mem to amem cutover (including `--capture-days`), its backups and rollback, and the P6 live-week readings. 0.9.0 was not published; this is the first release after 0.8.0.

## 0.8.0

- Native-memory import and portable projects (agent-mem#40 F17, AC9, #58): `amem import claude-auto` and `amem import codex` read Claude Code auto memory and Codex memories into `memory` candidates for person review only (never curated notes), screened by the configured policy and the secret screen, at most 100 per run, idempotent on repeat, with sources never changed and `CLAUDE.md`, `AGENTS.md`, `*.local.md` and `rules/` excluded. `amem project export` gains `--format jsonl|markdown` (default `json` unchanged); `jsonl` keeps authored rows and aliases, `markdown` is read-only. The person-only `amem project import <key> --from <file.jsonl> [--confirm] [--allow-shared]` previews by default and re-imports curated notes with their original entry ids after validating every row first; capture rows, goals and work lists stay export-only. See `docs/contracts.md`.
- Korean recall set and pinned baseline (agent-mem#62, task 472): `amem eval --set ko` scores a second built-in synthetic set (`src/memory/eval-set-ko.json`, 37 invented entries and 38 questions covering particle variants, spaced and unspaced compounds, mixed Korean-English terms, Latin abbreviations and short/long tier). Questions take an optional `tag` label that scoring ignores. Baseline on the current engine: recall@1/5/10 0.8684/0.9474/0.9474, MRR 0.8934, pinned in `test/eval.test.ts` and recorded in `docs/contracts.md`. Measurement only: no ranking or tokenizer change.
- Consolidation follow-ups (task 439): an accepted consolidation note is never a source of the next run (no recurring-fix or chain summaries of summaries; an accepted recurring-fix summary no longer pairs with its own sources), the report counts only newly queued or still-pending candidates and says how many were already reviewed, `amem consolidate --project` refuses a project other than the current one (its repository policy cannot be resolved from here), and acceptance reads one placement proof per locked section instead of four.
- Sync and doctor signal polish (task 437): after an abort, a transport child of git that ignores SIGTERM is SIGKILLed with its process group before the group is forgotten; `sync --if-due` ended by a person's signal exits like that signal (130, 143, 129, 131) instead of 1, as `amem doctor` does; `amem doctor` gives each git lookup a 5 second limit, so a signal sent to doctor alone is handled after at most one call (a failed lookup reads as unknown, as before).
- On-demand deterministic consolidation proposals and a bounded `amem_evidence` MCP bundle (agent-mem#40 F18/F19). Consolidation writes machine-local candidates, with person-only exact-revision acceptance; curated v1 ops, hashes and paths are unchanged. Candidate readers must understand the new consolidation payload before sharing a home that uses it; older candidate readers refuse the unknown kind. Evidence contains live project-curated citations only, makes no model call, and records only confirmed rendered output.

## 0.7.0

- `amem setup <claude|codex|kimi|pi|all>` (agent-mem#40 F2, F3, AC2, tasks 417, 432): a dry run by default, and a person-only `--apply`/`--undo` that registers the MCP server, hooks and a SessionEnd ingest through each client's own registration where it exists, idempotent, with semantic undo that keeps the client's own later edits and never touches AGENTS.md, CLAUDE.md or rule files. The registered runtime is the PATH-resolved `bun` (not a version-pinned Cellar path), and a temporary package entry is refused. The Claude Code plugin manifest gains the inline MCP server and a marketplace entry, so `claude plugin install` works without `--plugin-dir`. Advisory plugin-registry checks never block preview, apply or undo.
- Quick start and an installed-package CI test (agent-mem#40 F5, AC1, task 420): the README opens with install, `amem setup`, the review loop and the ingest cadence. CI packs the tarball, installs it offline into a clean HOME on macOS and Linux, and runs the installed `amem setup all` dry run (the whole HOME is snapshotted and must not change), MCP initialize and tools/list, one search and one hook with a durable capture record. No output may name ahub.
- CI timing (agent-mem#48, task 434): the brief deadline test runs on an injected clock, and the hooks and MCP budget scripts retry one isolated stalled sample under unchanged limits, fail on a repeated stall, and count stalled attempts per group. RSS, protocol and correctness failures never retry.
- Recall validity and intent briefs (agent-mem#40 F10-F12): current public reads omit superseded/expired notes; person history/as-of reads retained state under current forget/prune masks. Added advisory path staleness, shared fail-first byte-capped brief/plan-guard exports and `amem brief`/`amem_brief`. Machine-local nullable usage observations record rendered output only after successful emission; delivery/citation remain explicit host callbacks. Historical promotion timing is reported unknown only for emitted promoted rows, never fabricated. All exported historical APIs require explicit person authority; default graph is live-only. Recall uses one guarded policy/source snapshot, with a reproducible latency probe in scripts/measure-recall-latency.ts. Hub adoption is tracked separately as agent-hub backlog card 436.

- Agent candidate tools and person-reviewed lifecycle (agent-mem#40 F8/F9): explicit and structured fail proposals, revision-bound `amem_correct`, goal-linked promotion candidates accepted with the existing canonical promotion primitive, and `amem decay` preview/confirmed demote or explicit forget. Current-profile review supports shared-v1, generation and split homes; agent authority and shared-v1 schema/hash remain unchanged. MCP correction targets only its bound project and rejects an oversized complete accepted body at proposal. Decay receipts show exact expiry and partial failures report completed/uncertain/remaining ids in human or JSON output. Decay forget refuses unreviewed legacy-copy expansion before any batch change; ordinary person forget is unchanged. Compatibility for the next version: amem 0.6.0 and older candidate listings throw invalid candidate kind after a promotion row is offered; upgrade all readers/writers of that machine-local candidates.db before using this feature.

- Doctor and sync follow-ups (agent-mem#40 F15, F16, task 435, from the task 424 review): an interrupted `amem doctor` (Ctrl-C, SIGTERM, SIGHUP, SIGQUIT) removes its temporary copy of the notes and ends with that signal, and the next doctor removes copies left by a run that was killed outright (a directory is removed only if it is named as doctor names them, is a plain directory this user owns, and its owner pid is gone; an older unnamed one only after a day). A person's own stop of `amem sync --if-due` (the same four signals) is no longer counted as a failure and does not start the 15 minute backoff; only the deadline running out, or a real transport failure, does.
- **For a caller of `syncMemory` that passes `signal`** (agent-hub's daemon does, `src/hub/daemon.ts` `syncStop`): since task 424 git runs in its own process group whenever a stop signal is passed, so the terminal's signals no longer reach it. The caller must turn its own termination into that signal, and a process that exits any other way now signals every live git group first (an `exit` handler in `src/memory/sync.ts`, installed when the first such git starts). agent-hub's daemon already aborts `syncStop` on SIGINT and SIGTERM through `daemon.stop()`; SIGHUP and SIGQUIT are not handled there, so a daemon ended by one of them relies on the exit handler. The agent-hub change that bumps this pin should check that. SIGKILL of the caller cannot be handled by anyone.

- `amem doctor [--json]` and the sync cadence (agent-mem#40 F15, F16, AC8, task 424): one read-only report of duplicates and stale notes, pending candidates, capture freshness and hook registration per CLI, the brief's token cost, index equals rebuild, reader leases, the policy in effect and the ingest and sync cadence, with a stable `amem.doctor/v1` JSON shape pinned by a snapshot. `amem sync --if-due [--force]` syncs only when an hourly schedule and a failure backoff (15 minutes doubling to a day) allow it, only with a configured remote, bounded at 30 seconds, and every sync stamps `sync-state.json` (times and a count, never an error text). amem registers no sync hook and no resident process (owner decision O3). Doctor writes nothing into the home: every check runs on a scratch copy of the logs (the live index is only snapshotted read-only), and `sessionStartBrief` gains `measureOnly` for it. `sync --if-due` also stops git's transport children, stamps only real transport failures (also under `--json`) and ignores a future stamp. See `docs/contracts.md`.

- Lexical recall gate (agent-mem#40 F14, AC7, task 423): the F14 candidates (query expansion from `about`-node words, 1-hop graph neighbours by append and by score blend, an `about`-node boost, pseudo-relevance feedback) were each scored with `amem eval` on the built-in set and on a new held-out set (`test/fixtures/eval-heldout.json`, written before any candidate ran). None raised MRR or hit@1 on both, so none is adopted and `store.search` is unchanged. Added the gate (`scripts/f14-gate.ts`, the pure `adopts()` rule, `test/f14-gate.test.ts` pinning the record) so a future candidate is judged the same way, and an optional `rank` on `evalSeeded` to score one. Recorded in `docs/contracts.md`.

- Recall evaluation (agent-mem#40 F13, AC7, task 421): `amem eval [--set <file>] [--k 1,5,10] [--json]` replays a question set against the ranked `store.search` (what MCP and hub recall use, not the `amem search` substring filter) and reports recall@k, hit@k and MRR, with an `answerable` split, scored over the entries the store holds, that separates ranking from coverage. No model judge, no network, no embedding. The built-in synthetic fixture (`src/memory/eval-set.json`, 26 invented entries, long and short tier a day apart, and 32 questions) runs in a throwaway store and never touches the memory home; its scores (MRR 0.9063, hit@10 0.9375, recall@1 0.8281) are pinned in `test/eval.test.ts`, so a lexical change (F14) has to move them on purpose.
- Person note authoring and pending-review visibility (agent-mem#40 F6, F7, AC4, task 418; round 1: concurrent opens and puts are safe, the cap ranks decided rows before shown ones, `review walk` prints before it asks and `review list` no longer marks anything shown, a queue-full refusal is a named error): `amem note add` writes a curated note as the person, with the structured `fail` fields (`--approach`, `--symptom`, `--cause`, `--evidence`, `--retry-when`, all required) and the configured policy screen. The SessionStart brief gains one numbers-only, read-only line, "N candidates pending, oldest expires in D days", inside its byte budget; `amem status` gains `candidates` and a 7-day expiry warning; `amem review walk` goes through the pending candidates (accept, edit, reject, skip, quit). No candidate expires unshown: `candidates.db` gains a nullable `shown_at` column (in place, never synced), an unshown pending candidate is kept past its 30 days and a shown one for 7 more, the 500-per-project cap evicts shown and decided rows first and refuses a new candidate rather than dropping an unseen one. This changes the old retention behavior, so `test/candidates.test.ts` is amended to match.

- Standalone policy configuration and a hub-neutral surface (agent-mem#40 F1, F4, task 416): `amem.config.json` in the memory home holds deny paths, PII patterns, the brief byte budget, the capture excerpt and path caps and the capture size and retention; an optional repository `.amem/config` may only narrow. The configured policy now screens capture (hooks, ingest, every `CaptureStore` writer), the MCP server, the SessionStart brief, `review accept`, `promote`, `import`, repo promotion and `amem sync`, which refuses a sync that would publish a declined long-term note, naming ids and never text; a stricter host policy through the library still wins. `<private>...</private>` spans (tag variants included) are dropped at every write boundary: capture, MCP candidates and work lists, notes, goals, promotion and import. A repository `.amem/config` now reaches `CaptureStore` and hook staging, and a library caller can only tighten the configured capture caps. `amem sync` screens the rows it would actually publish, every row kind that carries text (goal titles and milestones too), including legacy rows of a migrated shard home, and under the repository-narrowed policy. `--policy-free` is still accepted and ignored. `--help` and `--version` work in an agent shell and every other command keeps the refusal; refusals, help and usage name amem (`amem mcp` for agents, `amem review` for the person) and never a host, with `names` for a host that exposes the commands under its own name. `AMEM_HOME` or a pointer config file can move the home, and `amem status` prints it and the config in effect.

- Per-shard private sync (#15 T3): exact opened-project and user refs, complete original payloads and lazy fetch without machine data or unopened projects. Synced placement permits verified legacy log originals; transport does not grant prune proof. Keep remote privacy checks and same-generation prune witnesses; refuse foreign-generation tombstones before publication/import.

- Repo scope (#15 T4, task 121): `.amem/log.jsonl` in the repository under its own `amem.repo/v1` schema, entered only by the person's `amem promote <id> --to repo` (full screen including the repository's own `local.deny`, the exact line previewed, per-entry confirmation unless every remote is positively private), recalled by `list`, `search`, `show`, the MCP and the brief for the bound repository only; `amem repo status|attributes`. amem never commits or pushes.
- Security: `amem sync` recognised a GitHub repository by a loose pattern in 0.6.0, so a lookalike host (`github.com.evil.example`, or a URL with the name in its path) could be asked about as if it were github.com, and a configured `GH_HOST` could send the visibility question to another server. The host must now be exactly `github.com` (https, ssh as `git`, or scp form, no port), `gh` runs with `GH_HOST=github.com` and the enterprise token variables removed, and a repository's remotes are read as their effective URLs (`insteadOf`, `pushInsteadOf`). Anything else is `unknown`, which asks for confirmation, so a repository that sync treated as private through a lookalike now needs the confirmation (task 121).
- Repo scope reads (task 121): the newest 1 MiB of `.amem/log.jsonl` (an over-cap file keeps its newest lines), no control characters, a future `at` shown as now, the repository's `local.deny` and `pii.paths` matched with agent-hub's glob semantics (parity fixture generated from the hub), the session brief reads the newest few rows within the hook's own deadline after an `lstat` probe, and `readRepoScope` takes `{limit, remainingMs, reserveMs}`. The SessionStart hook finds the repository root by `lstat` and spawns no git for the repo section.
- Catalog management commands (#15 T5, task 122): `amem projects`, `amem usage`, `amem gc`, `amem project export|archive|unarchive|forget <key>`, `amem search --all-projects` and `amem vault-candidates --all-projects|--project <key>`, with the shard lifecycle as append-only ops in `lifecycle.jsonl` (latest wins, `forgotten` terminal) that an archived or forgotten project's writable capture store, SessionStart brief and MCP server honor. `gc` applies each shard's own retention and cap through the capture store's bounded `evict()` and never opens a curated store or work list. `export` writes a screened bundle to a new file and never overwrites. The R7 advisor also proposes a per-shard split of the global budget (`capacity`, and `capacity apply --split` with a preview bound to the shards), with cold shards shrinking first. `catalog.db` gains `state` and `disk_bytes` and is rebuilt from older schemas. The lifecycle is alias-aware everywhere, `openShardStore` is gated on it, staged hook captures of an archived or forgotten project are retired with a counted reason, and the split keeps every shard's use when it fits, floors retention at idle time plus a month, and writes only the previewed values on `--confirm`. The CLI's own project-local recall is gated on the lifecycle too, `export` includes work lists kept under an aliased key, and a budget with fewer whole MB than shards gets no split (`splitRefused`) instead of an over-budget one.

## 0.6.0

- Open work lists without a write lock, close the read snapshot when a commit fails, and document the replay-key ceiling (#35).
- The R7 capacity advisor may propose growth (#13, owner decision 2026-10-17): the proposed cap is the disk-share bound and the retention is the share over the daily growth up to a 365-day ceiling, above the current values when there is room. R2 hook cost still halves the cap, R3 search memory still halves the retention, and the reason names every binding constraint. The advisor never writes: `amem capacity apply` is person-only with a preview first. The proposal for an untouched home changes from 512 MB and 90 days to the disk-share bound and 365 days.
- Add fail-open, context-only Claude Code plugin hooks, a bounded project SessionStart brief, and incremental Codex/Kimi/Pi transcript ingestion with durable cursors and capture receipts. Keep capture deterministic and offline, with no resident worker (#13 P3). Native SessionStart computes known work in one Bun process, labels deferred sources, and reaps bounded native metadata groups even after caller death; standalone brief sources remain unchanged.

## 0.5.0

- Replace the shared capture spool (`spool.jsonl` / `spool.jsonl.draining`) with immutable per-writer segments published by rename and claimed and acknowledged under unique names, so concurrent hook writers and drainers can no longer lose or delete each other's rows; a short leftover byte allowance defers a row to the next drain instead of discarding it. Legacy fixed-name spools are still imported; old-version writers must be quiesced before an upgrade (#13 P3 blocker, agent-hub task 238).

- Keep work-list reads usable beyond 5,000 operations with indexed streaming replay and stable read snapshots across asynchronous policy checks. Preserve latest fields, null clearing, replay order and rebuild parity without rewriting logs; measure real MCP R3 with 10,001 work operations (#13, agent-hub task 210).

- Reconcile a reviewed alias with curated rows (#27): the CLI and MCP project filter covers the canonical key and every key aliased to it (notes, goals, candidates, vault candidates, work lists, in shared-v1 and curated shards), and shows those rows under the canonical key. Add `amem alias remove <from-key>`, an append-only `unalias` op in `aliases.jsonl` (older readers ignore it), and list removals in `amem alias list`. The library `MemoryStore` keeps exact-key reads unless a host passes `reconcile`; prune plans keep the exact key.

- Defer capture MCP FTS creation/backfill to queried reads so an upgrade cannot scan a large shard on a hook. Contended reads use a policy-screened, call-pinned substring fallback and retry indexing later; triggers cover pre- and post-initialization appends (#13, agent-hub task 327).

- Keep MCP search, timeline and point reads usable beyond 5,000 rows: page exact-project query candidates in SQL/FTS, screen before the public window, preserve full capture path/event matching, and stream cold curated FTS rebuilds. Measure real stdio R3 on 5,001 curated plus 5,001 capture rows (#13, agent-hub task 209).

## 0.4.0

- Add the capture tier, born sharded: one capture store per project key at `projects/<key-hash>/machine/<machine-id>/`, deterministic rows only (no network or model call), deny-screened paths, a bounded secret-screened excerpt, a spool on lock contention, and R6 cap and retention bounds resolved per shard. A pre-T1 machine-wide capture store drains into its shards on open (#13 P1, #15 T1).
- Add FTS5 search over the curated tier and the current project's capture shard (`store.search`), ranked by BM25 with tier and recency weights, prefix terms with a Korean-particle alternative, the project filter inside the query, and a substring fallback. The curated FTS copy is its own derived `search.db` (#13 P1).
- Project identity (#15 D2): a no-remote repository's key hashes its main working root, so the root, its subdirectories and worktrees share one key (except a separate-git-dir worktree, below) and root-written keys keep their pre-#15 value. Add person-only `amem alias add` and `amem alias list` (append-only, never chained): an alias maps a project to its canonical key for capture, work lists and the CLI and MCP project binding, while curated rows written under the old key are not remapped: the CLI and MCP no longer show that key's project-scoped notes, goals and candidates (the library still reads them by the raw key, and shared rows stay visible). An alias can be retargeted but not removed. Add a derived `catalog.db` (#15 T1, #13 P2).
- Add the R7 capacity advisor (`capacityReport`, `amem capacity`: shrink-only proposals behind a saved preview and `--confirm`; explicit values are the person's call) and the R1-R3 budget script, run in CI on macOS and Linux (#13 P1).
- Packaging: `bin` reads `bin/amem.js` so npm no longer rewrites it on publish, and CI fails on any `npm pkg fix` diff.
- Shard migration apply and resume hold each destination shard's writer lock from a last tail check through the copy, so a shard writer that crashes after preflight can no longer leave the split `captured` and unreadable; a busy writer refuses with the journal unchanged. A torn tail refusal names the file and the person-run recovery (docs/curated-shard-migration.md, "Recovering a torn shard tail") (#15 T2 follow-up).
- Search no longer recalls a capture row past its shard's retention window before a later append evicts it: the retention cutoff and `since` run inside the capture query. Curated search reads FTS candidates in fixed-size pages until it has `limit` visible hits or the index is exhausted, so superseded, forgotten or pre-`since` rows can no longer hide a visible match and memory stays one page. `SearchFilter.captureRetentionDays` carries a host's capture `retentionDays` override into search. Capture stores each row's time as canonical UTC ISO text and refuses an `at` that does not parse. README records the separate-git-dir worktree key limit (#13 P1 follow-ups).
- Keep CLI candidate/vault project aliases consistent with MCP, bound work-list materialization before parsing, and verify held reader leases without repeated process scans (#13 P2).

- Add session-scoped nine-tool MCP, composed standalone privacy policy, candidate-only remember, project work lists and reviewed-alias work-state import (#13 P2).
- Add read-only vault candidates and exact-entry generation-local vault links without changing shared-v1 operations; measure real MCP R3 budgets on both CI platforms (#13 P2).

- Add person-run curated project/user shard migration with a read-only bridge, selected-generation prune preservation, independent reader admission and shared pruning; requires shard-aware host integration before live use (#15).

## 0.3.1

- Add opt-in legacy settlement queries for host approval reconciliation after generation migration, preserving own-note expiry and promotion semantics (agent-hub#432).

## 0.3.0

- Generation profile (agent-hub#412 P9, #9): opt-in, person-run migration to `M/generations/G` with its own logs, index, locks and Git ref `amem/gen/G`; machine-local selector changed by compare-and-swap; `amem migrate --dry-run | --resume | --deactivate`. Shared v1 stays the default and its behavior, sync included, is unchanged.
- Read-only legacy bridge over raw v1 JSONL: ids preserved, malformed lines skipped and counted as in shared v1, no Git on ordinary reads.
- Durable exact-entry prune in a generation (`amem prune`): explicit target id and row hash, expiry proven only by an explicit `expires`/`by`; private targets stay in local rows. Closes C05 for pruned entries; the shared-v1 C05 ceiling stays.
- Contract gates extended: real 0.1.1 and 0.2.0 readers, sync isolation, replay, privacy and migration crash points.
- Do not migrate a home agent-hub uses until agent-hub binds the profile (#9 rollout).

## 0.2.0

- Reads select note rows in SQL before building views (agent-hub#412 P6): at 200,000 notes read p95 -45 %, search -39 %, write -31 % (docs/bench/p6-results.md). Metadata, operations and rows come from one read snapshot.
- The command header's long/short totals count only rows the host's readable policy allows.
- Candidate boundary (agent-hub#412 P7a): `CandidateStore`, a machine-local `candidates.db` for correction, fail and decay candidates and rendered/delivered/cited counters; never synced, imported or read by list/search/graph. Person-only `amem review` with accept/reject; accepting writes ordinary v1 entries (a correction as a note plus `supersede`, a fail as a long-term note) after the host's promotion screen.
- A machine-local `mutation-lock.db` serializes this version's writers (append, import, sync, acceptance); older or external writers are not serialized (README).

## 0.1.1

- First release through the tag workflow with npm trusted publishing (OIDC) and provenance; pins npm 11.20.0 in the release job.
- New subpath export `@staix/agent-mem/platform` (deny list, hardened git, realPath, process identity): it imports only `node:` built-ins, so Node hosts can load it; the root entry loads `bun:sqlite` and needs Bun.

## 0.1.0

- Initial standalone `@staix/agent-mem` library and person-only `amem` CLI.
- Compatible append-only memory storage, derived SQLite index, tiers, graph, goals and private git sync.
- Static zsh, bash and fish completion from shared CLI definitions.
- Agent-session refusal, terminal-only mutations and explicit `--policy-free` boundary acknowledgement.
- Synthetic agent-hub 0.12.29 output parity fixtures and portable core regressions.
