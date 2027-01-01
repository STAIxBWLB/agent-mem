# Purging an entry that leaked a secret or personal data

Use this when a note, capture row or candidate holds a secret or personal data that the privacy screen missed. It is the person's procedure built from existing commands (#188, option c of [the purge design](purge-design.md)). Nothing here runs automatically, and several steps cannot fully remove bytes; each says so.

Never paste the leaked value into a command line, an issue, a commit or a chat while doing this: use entry ids.

## 1. Rotate or revoke the secret first

Rotating or revoking the credential (or telling the affected person) is the only step that makes the leak harmless. Everything below only reduces where the text sits; none of it can recall a copy that already left the machine.

## 2. Hide it from every amem reader

```sh
amem forget <full-entry-id>
amem sync
```

`amem forget` masks the entry in every list, search, show, brief and MCP read on this machine. For a synced note the forget operation is synced too, so other machines hide it after their next `amem sync`. Its receipt lists the machine-local capture rows, candidates and work items in the same project that contain or overlap the forgotten text, by id and count only (never their text); you need them in step 4. `amem forget --json` gives the same list as `nearby`.

What this does **not** do: the authored row stays in the local log and the sync remote's Git history. Its text can remain in derived indexes even after rebuilding or vacuuming. `amem doctor` shows a `masked` row with the forget and prune counts as a reminder.

## Confirm a local placement purge

On an active placement home, preview an exact curated purge with `amem purge <full-entry-id> --out purge-plan.json`. Review the sealed removal closure and the unreached locations. Run `amem migrate --sync-placement --writers` and verify every declared root. A release copy admitted locally for sync cannot substitute for a missing pinned writer during purge. If a declared install was removed, restore it or review and complete writer renewal first. After renewal, generate a fresh purge plan because the writer revision changed. Before confirming, upgrade the writers and raise the curated and sync reader floors using `amem formats raise`. Close cooperating readers and writers, then run `amem purge --confirm --plan purge-plan.json`.

The cut replays surviving rows in order into a new local generation and rebuilds its indexes. Verified native prune and vault-link witnesses receive successor-generation IDs. Their targets and proofs stay intact. Other surviving rows keep their original bytes. Ordinary sync stays blocked until the [remote move and rebind](#5-the-sync-remote) are complete. To include capture and candidate matches, save the preview with `amem purge <full-entry-id> --match-file <private-file> --out purge-plan.json`. Inspect the sealed IDs and hashes before confirming. The confirmation uses the saved plan after the matcher file is removed. Raise the capture and candidates reader floors through `amem formats raise` as well. It rebuilds the selected databases from survivors and swaps them only after verifying the curated successor. When a capture database is replaced, the purge also deletes that project's capture brief caches and their publication temps. A purge by 0.67.0 or earlier can leave them, so follow [row 20 cleanup](purge-design.md#row-20-cleanup) for each one. Those versions also refuse to rebuild a capture database that has the `rows_tool_at` index. Use 0.68.0 or later. Close processes holding the old database files. If handle verification refuses during recovery, close the processes and run `amem purge --resume`. The receipt lists unmatched sidecars, spools, other machines, backups, OS snapshots and free blocks as unreached.

On Linux, each matcher proof runs either through the installed helper or with the explicit `--accept-unproven-handles` acknowledgement. The helper provides the full proof. Without it, the acknowledgement permits a scan of readable same-user descriptors, while any readable match still refuses. Repeat the flag on every proof run: preview saved with `--out`, `--confirm`, and `--resume`. It is not saved as an approval. A receipt records the proof mode and unreadable process count. Any unproven run reports open handles in unreadable processes as unreached. Without the helper or acknowledgement, the refusal gives both remedies. Install the helper using `amem purge --print-handle-helper`, or stop amem and hub processes and rerun with `--accept-unproven-handles`.

Other non-Linux platforms keep the manual matcher cleanup below. Curated-only purge remains available everywhere.

### Size limits and recovery

A purge can span more than 20,000 local rows. The user realm has its own 20,000-row limit, as does each project. Count physical nonblank lines in the current generation and both legacy folders together, including duplicate rows in `log` and `local`. The preview checks every realm and follows dependencies across them. Never split a realm or remove log lines to make a plan fit.

Each pass over the home allows 64 MiB of source data, 128 MiB of reads and 20,000 file entries. The local plan must fit in 256 KiB. The stage can contain at most 4,096 entries, including its root and directories. Metadata, receipt and journal limits also apply. A large realm can require much more memory than its source files. In [isolated Linux measurements](https://github.com/STAIxBWLB/agent-mem/issues/1277#result-2027-01-01), a local cut with nearly 64 MiB in one realm peaked at 2,315.3 MiB.

On an unchanged home the size guarantee ends at the **finished local cut**.

- If the replacement is certain to exceed a limit, confirmation stops before writing the purge intent. Keep the home intact.
- Some sizes depend on the files and handle proofs produced during staging. If a size check fails after the intent and before the replacement receipt is sealed, keep the home closed and run `amem purge --resume` with the same version. It discards the incomplete stage and leaves the original data unchanged. Review a fresh plan before another attempt.
- After the receipt is sealed, an uninterrupted installation fits. Repeated interruptions of a Linux sidecar swap between recording a handle proof and renaming the file can fill the proof record. Keep the recovery files intact if resume refuses.

### Install the optional Linux handle helper

The helper checks descriptor device and inode identities. It never opens target files or reports paths, PIDs or contents. Amem validates that `/usr/local/libexec/amem-purge-handles` is a root-owned executable with no symlinks, writable path components or extra hard links, and checks its digest against the script embedded in the running amem version before invoking it.

Run `amem purge --print-handle-helper` to print the script and its exact sudoers rule. Review the output, install the script bytes up to the labeled sudoers section at the fixed path, then validate the separate sudoers entry with `visudo`. Use your own sudo for both steps. The NOPASSWD rule lets that user check whether any process on the host, including another user's process, holds a supplied device and inode pair. Amem never invokes sudo to install files, write sudoers or change permissions. The proof invocation is `/usr/bin/sudo -n /usr/local/libexec/amem-purge-handles <device:inode>...`. It cannot prompt. Only exit status 0, empty stderr and exactly `no-match\n` count as proof. `match` refuses as an open predecessor handle. Missing, changed, denied, timed-out or malformed helper results are incomplete.

The helper is optional. Without a usable helper, Linux scans the same-user process descriptors it can read. A readable match refuses even when `--accept-unproven-handles` is present. Otherwise, the flag acknowledges that unreadable processes could still hold the files. The receipt records only the unreadable process count and proof mode. Remove the helper and its sudoers rule yourself when no longer needed. macOS keeps its existing `lsof` proof. The other non-Linux platforms retain their refusal and manual procedure.

If interrupted, keep the home closed and run `amem purge --resume` with the version that started the purge. Upgrade amem only after it finishes. See [row 20 cleanup](purge-design.md#row-20-cleanup) if an install was already upgraded. An incomplete stage with no install is discarded and requires a fresh preview. Once the successor epoch is installed, recovery finishes the exact recorded replacement. If recovery names a changed or newly added brief cache file, follow the [row 20 precautions](purge-design.md#row-20-cleanup) and resume again. The receipt directs you to rotate or revoke the credential.

## 3. Local bytes, if they must go

**Default: accept that the masked row stays on disk.** Steps 1 and 2 revoke or rotate the credential and mask the curated entry. Reported machine-local capture, candidate and work copies remain until handled in step 4. Rebuilding the home is lossy, and in a home that holds more than one project it puts every other project at risk. Do the rebuild below only if the bytes must leave this machine, and only after you have accepted the losses it lists.

A rebuild cannot carry over:

- lifecycle operations: supersede, demote, settle and forget are not exported, so the new home has the authored notes without them;
- capture rows, goals and work lists: `jsonl` export writes goals and work lists, and capture rows only with `--include-capture`, but `amem project import` does not read any of them back;
- notes that no project export selects, such as user-scope and shared-scope notes outside a project, and notes of a project you did not export;
- candidates, generation history, migration sources and sync state.

If you cannot accept a loss on that list, stop here and keep the masked row.

1. Stop every amem and hub process (hooks, `amem mcp`, agent-hub) so nothing writes to the home.
2. List **every** project in the home, archived and forgotten ones included:

   ```sh
   amem projects --all --json
   ```

3. Export each listed project, not only the affected one, to a directory outside the home:

   ```sh
   amem project export <project-key> --to /path/outside/home/<project-key>.jsonl --format jsonl
   ```

   Check each export's withheld counts: a row the privacy screen withholds is not in the file and will not be restored. A forgotten project cannot be exported. If you need its notes, keep the old home.
4. In the export that holds the leak, **delete** the leaked note's line. Do not edit it: `amem project import` recomputes each row's id from its content and skips an edited row. Import **restores** rows that point at the deleted one (a `supersedes` or `promotedFrom` relation) and counts them under `unresolvedTargets`, without ids. A promoted copy repeats the original's text, so leaving it in puts the leak into the new home. Search every export for the deleted id and for the leaked text, and delete each promoted copy and any other row that holds the leak. A row that only links to the deleted one can stay. Versions before 0.72.0 skipped those rows, so do not rely on import to drop them.
5. **Rename** the old home aside (do not delete it), start from a fresh empty home, and for each exported project recreate its aliases there (`amem alias add <from-key> <to-key>` for each alias in the export header; import refuses without them), then preview and import it:

   ```sh
   amem project import <project-key> --from /path/outside/home/<project-key>.jsonl
   amem project import <project-key> --from /path/outside/home/<project-key>.jsonl --confirm
   ```

   Import refuses shared-scope rows unless you pass `--allow-shared`, so for an export that holds shared rows you mean to restore, add it to **both** commands:

   ```sh
   amem project import <project-key> --from /path/outside/home/<project-key>.jsonl --allow-shared
   amem project import <project-key> --from /path/outside/home/<project-key>.jsonl --allow-shared --confirm
   ```

   Check each preview's counts and warnings before `--confirm`:

   - A warning about unreadable or oversized lines means that rows pointing outside the file were skipped, including rows that step 4 says are restored. Import reads lines of up to 64 KiB. Work lists and goals are not imported, so delete an oversized work list or goal line from the export and preview again. If the line is a note or cannot be read, keep the old home.
   - Only `preference` notes the import would append require a `curated` or `home` format floor of at least 0.25.0. Already stored preferences do not block the import. If the preview warns about the floor, `--confirm` will stop before writing any notes. Upgrade every host sharing the new home, preview `amem formats raise curated 0.25.0`, then run `amem formats raise curated 0.25.0 --confirm`. Preview the import again before confirming.

6. Compare `amem projects --all` and each project's note count in the new home with the old one. Keep the old home, untouched, until every project you need is restored and you have copied out anything on the loss list that you still need. Only then delete the old home and every export and backup (each holds the leak). A deleted file can still sit in filesystem snapshots or backups (section 6).

## 4. Machine-local tiers

These are outside the curated log and never synced. Use the ids from the forget receipt in step 2.

- **Capture** (`<home>/projects/<key-hash>/machine/<machine-id>/capture.db` and its `-wal`): recall context only. Deleting the named per-machine capture directory with amem stopped removes its database and capture-spool files, but not accepted pending publications in `<home>/hook-spool/` (including its reserve). Those can replay into a new capture database after restart. Directory deletion alone therefore does not establish completed byte removal from pending capture. The confirmed sidecar cut above reports pending spool copies as unreached. `amem gc --confirm` only evicts by age and cap, not by content. A Record quoted by a pending candidate is also held from age eviction until that candidate is settled or expires.
- **Retired shard tombstones** (`<home>/retired-shards/`): `amem gc --empty-shards --confirm` renames an empty idle shard here (#778). A tombstone that gains capture rows or spool content after the rename is restored to its path. When that path was recreated, the tombstone stays here with its data and the sweep reports it as `conflict`. The purge matcher and the sidecar cut do not reach this directory. With amem stopped, delete a `conflict` tombstone that holds the leak.
- **Candidates** (`<home>/candidates.db`): review proposals. Reject listed pending candidates with `amem review reject <full-candidate-id>`; a rejected or accepted candidate's row stays in `candidates.db` until its retention removes it. Deleting `candidates.db` (with amem stopped) removes every candidate for every project; it is disposable. `amem consolidate` proposes candidates from the newest 32 capture `Record` rows (#368) and skips a group only while a candidate for it stays in `candidates.db`, so remove a leaked capture Record (capture, above) before deleting `candidates.db` or rerunning it. Host proposals queued by `amem review import` live in the same file; `amem review list` shows them, `amem review reject <full-candidate-id>` settles them, and the purge matcher scans and rebuilds their table with the legacy one. Deleting `candidates.db` also clears their import ledger, so the same proposal IDs can be imported again.
- **Work lists** (`<home>/projects/<key-hash>/work/`): the forget receipt lists matching items as `work:<list-hash>#<task-hash>`, each the first 12 hex characters of the SHA-256 of the list name and the task name (either can hold the leak, so neither is printed). To find an item, compare `printf %s '<name>' | shasum -a 256` against the hashes; a list whose name holds the text lists every item in it. Work lists are append-only; closing an item hides it but keeps its line. Removing the bytes means removing the project's `work/` directory, which drops all of its work lists. With amem stopped, also remove that project's `brief-work.json` and `brief-work-<policy-revision>.json` snapshots under each `machine/<machine-id>/` directory: they are derived but can retain work text independently of `work/`.
- **Pending remote admission** (`.placement-remote-adoption-*.stage` under the home): private staging can contain copied remote rows even before admission. Preview `amem migrate --sync-placement --admit <project> --abandon`, then use `--abandon --confirm` for attributable unpublished staging. Cleanup refuses if its cached proof or bytes cannot be verified; an already admitted log is retained and handled as curated data above.
- **Vault notes and plans**: a note written with `amem vault-promote` is a separate copy in your vault. Remove it there, together with its copies in the vault's history and backups. The plan and result files in `<home>/vault-plans/` hold no note text, but can hold the purged entry's ID, hashes and a link path you chose. `amem purge` does not visit them. Delete them with amem stopped.
- **Exports**: delete every `amem project export` file that holds the row, including the one from step 3.
- **Derived indexes** (`index-v*.db`, `index-v2*.db`, `index.db` and `search*.db`): `amem rebuild` regenerates the current ones from the logs, including masked authored text. Rebuilding or vacuuming does not guarantee removal while the authoritative row remains, and SQLite can retain text in free pages and the WAL. An index file of an older release is not rebuilt by this version and keeps its text until deleted by hand (with amem stopped; it is derived) or by `amem gc --confirm` when that file is eligible: its name is in the fixed retired-index list, it sits in a checked location (home root, user or descriptor-bound project shard, verified generation directory), a recorded home or curated format floor excludes its readers, and no unfamiliar sidecar holds its family ([retired derived indexes](contracts.md#reclaiming-retired-derived-indexes-781)). Any other older index stays on disk. The confirmed report lists each removed file by path relative to the memory home (`retiredIndexes.paths` with `--json`); check that the specific file is listed and gone before relying on it. That command also applies capture expiry and cap eviction to every active and archived shard, even when no index file qualifies, so read the whole `amem gc` preview before confirming. A fresh home built from cleaned exports (step 3) is the reliable way to drop it from the active home.

### Unattributable remote admission staging

If the normal abandon preview cannot attribute a stage, stop every amem process and every host using the home. Make a private backup of the complete home before examining its top-level `.placement-remote-adoption-*.stage` and `placement-remote-adoption-*` entries. They may contain remote row text; do not publish their contents. Check the matching realm's admission status and its retained intent, companion and curated log. Do not move an entry that belongs to an active or recoverable admission, and do not remove or rewrite curated logs, placement records or intents.

Once a person has established that a top-level staging entry is orphaned and not needed by an admission, move that exact entry intact to a private quarantine directory outside the memory home on the same filesystem. Keep the backup and quarantined bytes; do not merge, overwrite or delete them. Restart amem and repeat the remote listing or admission dry-run. If ownership, an accompanying intent or an installed curated log is uncertain, retain the original entries and obtain a review before moving anything. Quarantine is a person-directed recovery, not an automatic purge or proof that row bytes were erased.

## 5. The sync remote

Remote publication, peer cuts, predecessor deletion and rebind each require separate confirmation and have their own limits. The local receipt remains valid if a later step refuses. Keep the old remote frozen and the receipt intact. Ordinary sync stays blocked on the purged home until the successor is published and that home confirms its rebind. Rebinding does not raise ordinary sync limits.

The remote step reads at most **20,000 published history rows across all realms**, even if every local realm fits. A refusal naming this limit leaves the refs unchanged. Use the [manual remote move](#after-a-local-purge-with-a-publication-block). An isolated test verified the refusal and the finished local receipt. The manual move remains an operator procedure, untested in that scenario.

Remote and peer plans must fit in 256 KiB. An announcement can list up to 1,000 removals. Verification covers at most 256 realms and 16 linked notices. Successor files may total up to 80 MiB. A rebind can cover at most 1,000 distinct removals including earlier cuts, and its record must fit in 128 KiB. A long list of realm heads can exhaust those bytes first. If a later step refuses, resolve the reported cause and review a fresh preview of that step. If the history or proof cannot fit, use the manual move.

### Publish a reviewed remote successor on GitHub

After a local purge with a receipt that identifies its predecessor, run `amem purge remote --out remote-purge.json`. Review the verified private repository and the saved plan, then run `amem purge remote --confirm --plan remote-purge.json`. The plan contains only structural evidence and the selected IDs and hashes. An older local receipt without predecessor evidence requires the manual move below.

Only these remote purge invocations use `GH_TOKEN`, falling back to `GITHUB_TOKEN`, to read the repository identity, visibility, active rulesets and bypass lists from GitHub. An absent or insufficient token refuses with setup guidance. Successor publication uses the ordinary sync credential. Fenced predecessor deletion uses the isolated App below. Amem never creates rulesets or stores the REST token. Non-GitHub remotes stay unreached.

S1 writes generation-qualified successor refs and a create-once binding. Ordinary sync on this machine remains blocked after confirmation. S2, the peer notice and explicit successor rebind stage, is where ordinary sync can resume against successor refs after a reviewed local rebind. The manual move below remains available. S1 leaves predecessor refs in place. Realms with prune rows, manifests or non-v3 history require the manual remote move.

### Confirm a peer cut and rebind to the successor

Ordinary sync uses its existing Git advertisement. When sync already needs a fetch, it can collect advertised proof objects in that fetch without adopting refs or importing successor rows. If several competing announcements or namespaces are advertised, ordinary sync does not guess which successor to fetch. If a retained predecessor vanishes and the usual advertisement offers bounded proof, sync can fetch only those objects once to distinguish a pending purge from an unverified disappearance. If it has no verified announcement objects, doctor reports an advertised but unverified announcement or an unknown result. Doctor reads the last observation without contacting the remote.

Run `amem purge remote --peer --out peer-purge.json` to verify an advertised announcement and preview the exact local matches. Then run `amem purge remote --peer --confirm --plan peer-purge.json` to cut this home. If a local dependent is outside the announcement, the refusal gives its full entry ID so you can review a separate purge. A proved absence adds no rows to the removal set. After a verified local cut, the publishing home and peers use `amem purge remote --rebind --out rebind.json` and `amem purge remote --rebind --confirm --plan rebind.json` to enable ordinary sync against the verified successor refs.

Rebind checks for unannounced dependents again under the activation locks. If a writer added one after preview, confirmation reports its full ID and leaves the binding files unchanged. Ordinary sync stays blocked until rebind succeeds. On the publishing home or a peer, use fresh plan files and review each plan before confirming it.

1. Preview the reported dependent with `amem purge <full-entry-id> --out local.json`. Review every removal, then run `amem purge --confirm --plan local.json`. A rebind preview at this point can still refuse because the latest local cut names the dependent outside the announcement.
2. Run `amem purge remote --peer --out absent.json` to verify the announcement again. Check every step if there are several notices. If all announced rows are already gone, expect no removals. Run `amem purge remote --peer --confirm --plan absent.json` to record a fresh local cut and refresh any chain receipt.
3. Run `amem purge remote --rebind --out fresh.json`. Review the successor and the new local receipt, then run `amem purge remote --rebind --confirm --plan fresh.json`.

If the announcement includes a project this home never admitted, verification requires Git support for `git show-ref --exists`, another realm with a verified retained head, and that project's advertised predecessor tip. If the local Git cannot prove ref absence, upgrade Git and preview again. The explicit peer and rebind commands can fetch proof objects with the ordinary Git credential. They use the REST token only to check GitHub repository identity. The old publication block remains on disk for older binaries. Later-generation automated cuts are available after [the recorded disposable GitHub proof](https://github.com/STAIxBWLB/agent-mem/issues/753#issuecomment-7427510520). Use the manual move when a required fence or binding cannot be verified. New project realms use the same successor namespace and undergo the ordinary history and policy checks. Placement checkpointing remains unavailable in the rebound namespace.

### Delete the fenced predecessor refs on GitHub

Complete the local cut and publish the remote successor first. Confirm deletion while the binding ref and every announced successor head still match. If any successor head has advanced, use the manual move. The predecessor refs stay fenced, so peers can confirm local cuts and rebind after deletion.

1. Create a private GitHub App dedicated to deletion, disable webhooks and choose repository Contents write with the implicit Metadata read permission. Subscribe to no events. Install it on the single private data repository and generate a PEM.
2. Keep the PEM and a JSON descriptor in an owner-only directory outside the memory home and all Git repositories. Use canonical absolute paths without symbolic links, directory mode `0700` and file mode `0600`. The descriptor has exactly `appId` and `installationId` as positive integers, and `pem` as the absolute key path. Keep this material out of sync configuration.
3. On a plan that supports private-repository rulesets, create two active branch rulesets with includes `refs/heads/amem/u` and `refs/heads/amem/p/**/*`, and no exclusions. The first restricts creation and updates and has an empty bypass list. The second restricts deletion and has only the App as an always-bypass Integration. Retain the creation/update fence after deletion. The disposable proof in #747 used synthetic branches for the unscoped, direct project and nested project shapes.
4. Set `GH_TOKEN` (or `GITHUB_TOKEN`) to an administrator token for the REST read-back, such as one obtained with `gh auth token`. Run `amem purge remote --delete --app-descriptor <absolute-file> --out remote-delete.json` and review the saved binding and predecessor OIDs. Confirm with `amem purge remote --delete --app-descriptor <absolute-file> --confirm --plan remote-delete.json`.
5. For an uncertain result, rerun the same confirmation and let it read back the exact refs. A conflict requires remote reconciliation before creating another preview. After verification, uninstall the App, remove the local descriptor and PEM, and delete the dedicated App if it is no longer needed. If revocation cannot be confirmed, uninstall the App before further read-back or teardown.

A receipt verifies ref absence. Provider retention, backups, other machines and independently retained copies stay unreached. Rotate or revoke the leaked credential.

### Subsequent cuts from a rebound generation

Later cuts need a ruleset pair for the active predecessor generation before any successor or binding is published. Read the active generation from the verified local rebind and remote binding. On GitHub, create one active creation/update ruleset and one active deletion ruleset with exact includes `refs/heads/amem-next/<verified-generation>/u` and `refs/heads/amem-next/<verified-generation>/p/**/*`, and no excludes. The creation/update ruleset has no bypass actors. The deletion ruleset has only the configured App as an always-bypass Integration. Do not edit or remove the original `amem/u` and `amem/p/**/*` pair or pairs for earlier generations. They keep blocking recreation of retired refs. The new successor generation and its `amem-purge/<epoch>` binding remain outside every retired-generation pair.

Verify the two new rulesets and effective rules for the user ref, direct and nested project refs, planned successor refs and the binding ref. Amem selects the retirement pair by exact includes for the generation in the verified rebind, with empty excludes. If a duplicate pair exists, another active selector overlaps the new successor or binding refs, either exact selector is missing, or effective coverage differs, the cut stays unavailable. The person provisions the pair. Amem never creates or edits rulesets.

Keep every generation's pair active. GitHub allows at most 75 repository rulesets. Count unrelated repository rulesets before provisioning. Two ruleset slots are needed per retired generation, including the original pair. If two slots are unavailable for the next pair, continue with the manual move described below.

Each later binding points to its parent binding commit and predecessor epoch. A peer two cuts behind verifies the linked announcement chain from its active generation, previews and confirms each local peer cut in order, then rebinds directly to the latest generation whose successor refs remain advertised. The intermediate successor refs may have been deleted, so they are not needed to verify the chain. If a local cut is interrupted, complete its usual purge recovery before generating a fresh chain preview. The fresh preview verifies any already-absent rows again. Discovery is bounded to 16 advertised announcements and 512 live realm tips. An invalid, incomplete, or larger chain keeps the manual move path.

### After a local purge with a publication block

When `amem doctor` reports `remote-move-required`, keep the old remote frozen. Verify that the sanitized successor covers every published realm, including unscoped and remote-only data, and seed a new private remote from the verified successor alone. Keep predecessor refs and old transport objects out of the seed. Rebind each participating home explicitly after preview and confirmation, then retire access to the old remote.

The publication block is home-wide and persists across restarts. The regular `amem sync --remote` option cannot perform this move. The old remote, its refs and provider-retained copies remain unreached. Rotate or revoke the credential.

### After masking or a manual home rebuild

The remote keeps every published row in its history, and amem refuses a rewritten history by design: shard sync reports "remote history is not fast-forward" and generation sync reports "legacy main history is not fast-forward". Two ways out:

- **New remote (recommended):** create a new private repository, point a cleaned home at it with `amem sync --remote <new-private-url>`, then delete the old repository at the host. Every other machine must also move to the new remote.
- **Rewrite in place:** run `git filter-repo` on a fresh clone of the remote to drop the row, force-push, then re-clone the sync state on every machine. amem will refuse the rewritten history on any machine that still holds the old one.

Hosts can keep unreachable objects, reflogs, forks, pull-request refs and caches after either path; ask the host to purge them if it offers that.

## 6. What stays out of reach

No command reaches: machines that are offline or never sync again; export files copied elsewhere; filesystem snapshots, Time Machine and other backups; agent transcripts, chat logs and terminal scrollback that showed the text; and copies the Git host retains. Treat the secret as exposed (step 1) regardless.

See [the purge design](purge-design.md) for the full inventory and why amem does not rewrite log lines.
