# Purging an entry that leaked a secret or personal data (design)

Design for #175 (part of #178). **Design only: no implementation.** The original options are retained below. [The #189 owner decisions](https://github.com/STAIxBWLB/agent-mem/issues/189) select option a, with split-shard v3 placement in the first implementation.

## Owner decisions

- **Invariant exception.** Approved the exact replacement wording below for retiring verified predecessor segments and deleting predecessor refs through a confirmed purge cut.
- **Operational preconditions.** Accepted: close all readers, including MCP servers, explicitly raise the purge-capable formats floor, and attest every declared install before confirmation.
- **Remote scope.** Local first. Report the old remote as unreached, block publication to it, and document the manual move to a new private remote. Fenced GitHub ref deletion is available for verified original and generation-qualified namespaces.
- **Capture and candidates.** Keep optional preview-and-confirm matcher cleanup in the first implementation. Keep work-list text outside that scope.

## Problem

When the screen misses a secret or personal data (for example, a PII pattern added after the text was stored), amem can hide the entry but cannot remove it. `forget` and generation `prune` (`exact-entry-v1`) mask exact entry IDs in every derived view, but the authored row stays in the append-only log, in raw dumps and, once synced, in the private remote's Git history (`docs/contracts.md` §Generation-only prune, §Per-shard private sync). `AGENTS.md` §Storage invariants says "Never rewrite a log line", so any real removal needs an owner decision.

Terms: *mask* means a reader can no longer see the text through amem; *purge* means the bytes are gone from a given location. Every location below needs a purge, a mask or an explicit "out of reach" statement.

## 1. Inventory: where one entry's text can live

Paths are relative to the memory home `M` (`memoryHome()`: `AMEM_HOME`, else the pointer in `amem.config.json`, else `~/.agenthub/memory`). `K` is a project key hash, `m` a machine id, `G` a generation id.

| # | Location | What holds the text | Authoritative? | Today after `forget`/`prune` |
|---|---|---|---|---|
| 1 | Shared-v1 curated logs `M/log/<m>.jsonl`, `M/local/<m>.jsonl` | the full canonical authored row (append-only segments) | yes | row kept; masked in views |
| 2 | Generation logs `M/generations/G/log/`, `.../local/` (legacy unsplit generation) | same row, possibly bridged from legacy | yes | row kept; masked |
| 3 | Curated shards `M/projects/K/...` (split homes, #15) and their generation segments | same row | yes | row kept; masked |
| 4 | `index.db` / `index-v2.db` (home, generation, shard and `work/` variants) | derived copy of text and FTS | no (derived) | row hidden; text may persist in SQLite free pages and WAL until vacuum |
| 5 | `search-s3.db` / `search-<gen>-s3.db` | derived FTS index | no | same as 4 |
| 6 | `catalog.db`, `reader-admission.db`, `mutation-lock.db` | metadata only (no entry text) | no | n/a |
| 7 | Capture shards `M/projects/K/machine/<m>/capture.db` (+ `-wal`), capture spool `spool-*.jsonl` | screened excerpt of a hook event or import (text near the leak, often the leak itself) | capture tier, machine-local | not masked by `forget`; aged out by retention/cap only |
| 8 | `M/hook-spool/` (and `.capacity/`, `.quarantine/`) | normalized pending hook capture | transient | drained or retired; quarantine keeps a metadata receipt, not text |
| 9 | `candidates.db` (+ `-wal`) | proposed text of candidates, accepted or rejected | sidecar, machine-local | not masked |
| 10 | Work lists `M/projects/K/work/log/`, `work/index.db` | work-list item text | yes (own append log) | not covered by `prune` |
| 11 | `metrics.jsonl`, `setup/` receipts, `hook-project/` cache | counts, paths and config images (no entry text by design) | n/a | n/a |
| 12 | Export files from `amem project export` (json/jsonl/markdown) | full authored rows | person-owned copies, anywhere on disk | out of amem's reach |
| 13 | Generation snapshots and migration sources (`M/generations/G/` for an older G, `migration-sources.json`, the legacy root after migration) | older full copies | historical | kept by design ("deactivation retains both histories") |
| 14 | Local sync working tree and Git object store: `M/.git` (shared-v1 sync), generation repo `refs/heads/amem/gen/G`, `M/shard-sync/objects.git` (per-shard packs, `prune-holds/` receipts) | every published row in packs and commits | transport | objects retained; automatic GC is disabled for the shard cache |
| 15 | The private sync remote and its full history (`main`, `amem/gen/G`, `amem/p/<hash>`, `amem/u`) | every published row | transport | history is append-only and audited; a rewrite is refused ("remote history is not fast-forward" for shard sync, "legacy main history is not fast-forward" for generation sync) |
| 16 | Other machines' homes and clones that already fetched the row | items 1-15 on those machines | per machine | masked only after they sync the prune |
| 17 | Host and OS copies: agent transcripts, terminal scrollback, Time Machine or other backups, editor swap files | arbitrary | outside amem | out of reach |
| 18 | Placement object cache `M/shard-sync-placement/objects.git` (the split placement profile's private Git cache; one per home, not per project) | every published row, as shard packs inside Git objects | no (transport cache) | objects retained: the transport runs Git with `gc.auto=0` and `maintenance.auto=false`, so a masked row's bytes stay in its packs |
| 19 | Prebuilt curated brief `M/projects/K/machine/m/brief-curated.json` (at most 4 note rows, `SECTION_RECORDS`) and the preference sidecar `brief-preferences.json` beside it (at most 5 rows, `PREFERENCE_SLOT`); each file is its own 32 KiB bound | each kept note's whole row plus its displayed title and text | no (derived private cache, rewritten from curated rows) | removed rather than masked: a `forget` or `supersede` op and any curated write run the same invalidation, which deletes both files for the affected project, and migration, placement activation and a public prune activation delete every project's. Age alone deletes nothing: the 24-hour check only stops a reader from *serving* the curated or preference file, it never unlinks it, so the bytes stay until an invalidation or a rebuild replaces the file |
| 20 | Prebuilt capture briefs `M/projects/K/machine/m/brief-capture.json` (compatibility) and `brief-capture-v2.json` (selection 2) | the source capture row plus a displayed excerpt or summary (at most 5 records and 3 session summaries, 32 KiB per file) | no (derived private caches) | A matcher purge that replaces this capture database deletes both files and their publication temps. Neither age, `forget` nor `prune` clears these files. For purges by 0.67.0 or earlier, follow [row 20 cleanup](#row-20-cleanup) below. |

Items 1-3 and 15 are the ones the invariant protects; 4-5, 19 and 20 are fully derived and can be rebuilt; 7-10 have their own lifecycles; 13-14 and 18 are retained copies; 12, 16 and 17 are out of reach.

### Row 20 cleanup

A completed purge by 0.67.0 or earlier can leave a summary in the selection 2 cache or a publication temp. A completed receipt does not run cleanup again. Before starting another session:

1. Close all readers, hooks and other writers sharing this memory home. For each affected capture database, locate its containing directory `M/projects/K/machine/m/` using the project hash and local machine ID. Check that the directory chain below the home has no links.
2. Remove only the private, regular, singly linked cache files owned by you in that directory: `brief-capture.json`, `brief-capture-v2.json`, and either name followed by `.tmp` or `.<pid>.<nonce>.tmp` (a positive decimal PID without leading zeros and exactly 16 lowercase hexadecimal digits). Inspect names individually. Stop on a link, unexpected owner or unsafe permissions. Leave the database, SQLite companions, machine identity, journals and other files alone.
3. Verify these cache names are absent before reopening the home. Normal publication rebuilds them from surviving rows. Repeat for each affected home. Backups and other machines remain separate cleanup work.

If an older purge is **pending**, finish it with the version that started it, before upgrading any declared install. A sealed matcher replacement is bound to its original writers and to a reader floor equal to the running version, so a newer amem refuses it until the final receipt exists. The refusal names insufficient floors or a changed writer set. The cut stays retained. If an install was already upgraded, restore that exact version at the same path. Then run its `amem purge --resume` and follow steps 1-3 before starting another session.

Once the final receipt exists and only cleanup remains, 0.68.0 or later can also finish it. A refusal may list only some of the remaining files. Follow the same precautions, clear **only the files named in that refusal** and run `amem purge --resume` again. Repeat until the purge finishes. If the stage is already gone, the receipt lacks project locations, so the check can also flag rebuildable caches from other projects on this machine.

## 2. Options

### a. Purge through a new generation migration that leaves the target out

A person-approved `amem purge <full-entry-id> [--confirm]` writes a new generation G' by replaying every authored row of the active generation except the purged targets (and rows whose only content is a target, such as its settlement or promotion copy), then activates G' through the existing migration path (`profile.lock`, staged rebuild validation, selector replacement as the last commit point). After verification, the outgoing generation's segments, indexes and Git repo are deleted. A purge record (ID and row hash only, no text) is appended to G' so other machines can apply the same cut.

- No existing log line is rewritten: G' is new append-only data; the old generation is deleted, not edited.
- Deleting the outgoing generation is not enough: the text also sits in amem-owned historical copies (items 13-14), namely the legacy shared-v1 root (`M/log/`, `M/local/`) and its `M/.git` store, earlier inactive generations under `M/generations/`, migration sources, and the shard-sync object cache `M/shard-sync/objects.git` (with its `prune-holds/`). Option a must purge every one of these copies that contains the target (by replaying or deleting it under the same verification, and expiring and repacking the object cache) before its receipt may say local bytes are gone. Which of them a purge may delete, versus only report, is a decision point for the option a issue; until it is decided, the receipt lists each copy it left in place.
- Derived DBs (4, 5) are rebuilt from G' rather than vacuumed, so no free-page residue survives.
- Capture, candidates and work lists (7, 9, 10) need their own targeted deletes keyed by the same text search (they are not part of the generation).
- Remote (15): G' publishes on a new ref; the old ref must be deleted on the remote, and Git history is not rewritten. A remote host that keeps unreachable objects or reflogs may still serve the old blobs until it collects garbage.

Cost: large. It reuses the migration machinery but needs a "replay minus targets" planner, closure rules for dependent rows (supersede chains, promotions, settlements, prunes that target the purged row), a deletion step with crash safety, a cross-machine purge record, and changes to the sync audit so a deleted ref is not reported as `previously synced remote ref disappeared`. Every purge costs a full rebuild, which takes minutes on a large home.

Breaks: the invariant "Preserve segment paths" (old segments disappear), sync's refusal of a vanished ref, `bridgeStatus` and migration receipts that point into the deleted generation, and any reader leased to the old generation (it must be drained first). Generation IDs in exports and vault links become dangling.

### b. Local redaction operation plus a documented manual remote rewrite

A person-only redaction op (`agent-mem.redact/v1`, append-only like prune) names a full entry ID and row hash. Readers mask it like prune. A separate offline compactor rewrites the segment file that contains the row, replacing the row's `text`/`title` with a fixed tombstone while keeping its `id` and hash fields so later rows that reference it still resolve. The remote is cleaned by a documented manual procedure (`git filter-repo` on a fresh clone, force-push, re-clone on every machine).

- Local purge is complete for items 1-5 after the compactor and a rebuild plus `VACUUM`.
- The remote rewrite is the person's job and breaks every other machine's clone until each re-clones.

Cost: medium for code (op, mask, compactor, vacuum), high for the person (manual history rewrite, coordination across machines).

Breaks: "Never rewrite a log line" directly (the compactor edits a line); the content-addressed entry ID no longer matches its text, so the hash-chain and full-prefix checks must learn an exception; sync's append-only and ancestry audits refuse the rewritten remote by design, so the audit needs an explicit, person-confirmed "accept rewritten history" path. This is the option most at odds with the current integrity model.

### c. Documented procedure only, no code

Document what to do today with existing tools:

1. `amem forget <id>` (or a person-authored prune) so no amem reader shows the entry anywhere, including on other machines after sync.
2. Rotate or revoke the secret. This is the only step that makes a leaked credential harmless.
3. For local bytes, the default is to accept that the masked row stays on disk. A rebuild is opt-in: stop every amem and hub process, list every project (`amem projects --all --json`), export each one except forgotten projects, which export refuses, delete (never edit: import checks each row's id against its content) the leaked line and every other row that holds the leak, including promoted copies, from its export, rename the old home aside, import every export into a fresh home, and delete the old home only after every project is restored and the person has accepted what cannot be carried over (lifecycle operations, capture, goals, work lists, forgotten projects, notes outside any project export, candidates, generation history and sync state). In a multi-project home, never delete the old home while it holds anything not restored.
4. For the remote: create a new private remote, re-sync from the cleaned home, and delete the old remote; or run `git filter-repo` and re-clone everywhere.
5. Delete capture shards, `candidates.db` and stale exports for the affected project (all machine-local and rebuildable or disposable).

Cost: small (documentation and maybe a `doctor` hint). Breaks nothing.

Limits: relies on manual steps that are easy to get wrong; a rebuild loses lifecycle operations (`supersede`, `demote`, `settle`, `forget` are not exported, per `docs/contracts.md` §Native-memory candidates and portable projects), capture, goals and work lists (export-only), and notes no project export selects; no machine-checked verification that the text is gone.

### Comparison

| | Local logs (1-3) | Derived (4-5) | Capture/candidates/work (7, 9, 10) | Remote (15) | Other machines (16) | Code cost | Invariant change |
|---|---|---|---|---|---|---|---|
| a | purged (outgoing generation and the historical copies 13-14 that hold it) | rebuilt | needs targeted deletes | new ref; old ref deleted; host GC needed | report pending on sync; apply after local confirmation | large | segment paths and vanished-ref refusal |
| b | redacted in place | rebuilt and vacuumed | needs targeted deletes | manual history rewrite | re-clone | medium | "never rewrite a log line" |
| c | masked only (or manual rebuild) | masked | manual delete | manual new remote | manual | small | none |

## 3. What stays out of reach, and how the person is told

No option can reach: other machines that are offline or never sync again (16), export files the person copied elsewhere (12), OS and host copies such as backups, agent transcripts and terminal scrollback (17), and a remote host's retained unreachable objects, reflogs, forks or caches (15).

How the person is told:

- The purge (or forget) receipt names every location it **did** clean, every location it **could not** reach (by category, without echoing the text), and the counts of capture rows, candidates and work items it found near the target.
- It always prints the one action that actually neutralizes a leaked credential: rotate or revoke it.
- `amem doctor` reports a pending purge record that has not yet been applied on this machine, and other machines' doctors report it when they fetch it.
- No message ever repeats the leaked text; receipts carry entry IDs and row hashes only.

## 4. Recommendation

**Start with c now, then a; do not do b.**

- **c (now):** write the procedure as `docs/purge.md` (or a README section), plus two small mechanical helpers that change no invariant: a `forget` receipt that lists capture rows, candidates and work items matching the target text so the person can delete them, and a `doctor` line explaining that masked rows remain on disk and in sync history. This closes the "no way" gap honestly at almost no risk.
- **a (later, own issue):** a generation-based purge is the only design that removes bytes without editing a committed line, keeps derived equality (rebuild from G') and fits the existing migration, profile-lock and selector machinery. It should be specified with its closure rules and the remote ref deletion before any code.
- **Not b:** in-place redaction breaks the content-addressed, append-only, ancestry-audited model that the sync and prune proofs rely on, and pushes the hardest step (remote rewrite on every machine) onto the person.

### AGENTS.md §Storage invariants wording option a would need

Replace the bullets beginning “Preserve segment” and “Never rewrite” with this exact text:

- Preserve segment, `machine.json` and `sync.lock` paths. Only a person-confirmed purge cut may retire the replaced generation's segments, and only after the successor is active and verified. Preserve the machine identity and sync lock across the cut.
- Never edit, truncate or reorder a committed log line. Express changes as new entries. A person-confirmed purge expresses removal by copying surviving lines byte-for-byte and in order into a replacement generation that omits the verified removal set. The only exception is a surviving native `prune` or `vault_link` witness, re-minted in its original position with only the successor generation and its derived ID changed.

Add this bullet:

- A purge requires person approval, takes full entry IDs, writes only IDs and row hashes for selected rows, rebuilds derived databases from the replacement data, reports each unreached location, and tells the person to rotate or revoke the leaked credential.

### Proposed docs/contracts.md vanished-ref wording

Replace the paragraph beginning “A replacement remote missing a previously synced selected ref” with this exact text:

> A missing previously synced selected ref is refused as `previously synced remote ref disappeared`. Restore the original remote with `amem sync --policy-free --remote <original-private-url>`, or seed the positively private replacement with the selected refs and their complete histories from the original before retrying. Do not delete the local transport cache or substitute empty history.
>
> Only a person-confirmed purge cut may delete predecessor refs, after successor coverage and the predecessor write fence have been verified and only against the recorded predecessor object IDs. Sync recognizes a missing predecessor only when a validated purge announcement binds that exact ref and its previously observed object ID to the verified successor. It reports a pending purge until the person confirms the local cut. An unbound disappearance still gets the original refusal.

## Split-shard v3 purge for #189

This section governs the first implementation. A purge replaces the placement binding for the whole home from generation G, epoch E to generation G', epoch E'. The physical replacement is per curated shard, including the unscoped shard. The home path, machine identity, project routing, and unrelated work and capture stores stay in place. A per-shard epoch switch would leave readers and transport with different views of the same global binding. Legacy homes keep the published manual procedure.

### Preview and replay

- Preview reads the active binding and its validated authored prefixes without staging writes. It seals the exact full target ID and canonical row SHA-256, the source binding and prefix hashes, the affected realms, and the removal closure. Confirmation rechecks the entire sealed preview under fences. A moved prefix, writer inventory or recorded remote binding requires a new preview.
- Find all occurrences of the target across authored segments and published realm snapshots. Remove byte-identical duplicates, verified promotion copies, and operations that depend on a removed target, replacement, settlement or prune witness. Follow those edges to a fixed point. Rebuild prune projections from surviving valid proof rows. If dropping a proof would expose another masked row or change an unrelated lifecycle result, refuse until its existing effect can be preserved. Leave unrelated successors intact when their dependencies remain valid. Refuse ambiguous provenance or a missing required source. Preserve original per-segment order and validate the resulting lifecycle view.
- Before staging, verify each surviving native witness against its exact authored row, realm, placement and surviving dependencies. Compute its successor bytes from the original row and successor generation using the existing ID algorithm. Verify those bytes under the normal successor replay and placement source guards. Recovery installs the sealed bytes. A retained imported public-prune projection still blocks the cut.
- Optionally accept a bounded private matcher file for capture and candidate preview. Keep the matcher out of arguments, output, plans and logs. Bind exact location, ID and row hash for each match. Confirmation rebuilds each selected sidecar into a new file from verified survivors and disposes of its old database and SQLite sidecars under the owning fences. Recheck the match identities before disposal. Changed or unavailable sidecars require another preview. Work-list text stays outside this operation.
- A preview or receipt lists counts and location categories, with full IDs and row hashes for selected rows. Every receipt says to rotate or revoke the leaked credential. Confirmation can be run by an agent on the person's approval under the existing CLI policy boundary.

The preview stage exposes `amem purge <full-id> [--match-file <private-file>]`. It prints a sealed JSON plan and leaves the home unchanged. The matcher file must be an owner-only regular UTF-8 file of 1 to 4096 bytes. Its contents are matched literally, including whitespace. The preview streams capture excerpts, path values, tool names and candidate payload strings from immutable read-only SQLite connections. It checks the file identity and journal state before and after the scan and binds the selected rows by content hash. The scan is limited to four million rows or two minutes. A preview that finds more than 1,000 matches refuses so the person can narrow the matcher. Close readers and writers first if any selected sidecar has an uncheckpointed WAL. Pending or unsupported sources refuse the preview rather than omitting their rows.

### Placement cut and recovery

The admission stage reserves two presence-based barriers in the stable home. `purge-intent.json` blocks reader registration, store admission and mutation, even if the evidence is unreadable or malformed. Doctor reports the barrier and recovery step before opening any store. Its pending-only JSON response carries `purge.status`, `purge.file`, and `purge.next`. `purge-publication-block.json` is installed durably under the home mutation fence before the successor opens and survives removal of the intent. It blocks ordinary publication for this home even if the caller supplies a different remote. The pending intent fences the active home during staging and installation. The private replacement receipt records the verified predecessor file digests and successor artifacts.


1. Preflight requires the purge-capable reader floor already raised through the explicit formats command and every declared installation to attest as a compatible writer. Refuse pending append, checkpoint, retained publication reservation or unknown remote outcome and give its existing recovery command. Verify the complete locally admitted source. Report any remote-only data outside that source as unreached. The ordinary same-epoch writer renewal cannot perform this transition.
2. Acquire the profile and placement mutation/sync fences and require no live reader leases, including per-shard leases. Seal a text-free local intent under the stable home with the source epoch and generation, the successor generation, and a fresh 32-byte nonce encoded as hex. The intent also binds the approved plan and survivor replay manifest by seal. Persist it before staging. Admission for readers as well as writers must check the pending intent and refuse normal access while local artifacts are mixed. Recovery acquires the same fences and validates recorded state on disk.
3. The sealed replacement receipt binds the intent seal, nonce, derived successor epoch hash and staged artifact digests. The successor epoch must differ from the predecessor. Before sealing the receipt, re-derive the epoch from the verified stage and check native file stamps. A changed stage has to be discarded and rebuilt under the fences. After the first install, recovery uses the receipt digests. Stage the survivor segments and fresh curated and search DBs for all shards. Prepare a successor placement journal, projection, writer inventory and fresh writer attestation for the complete declared roots bound to G'/E'. Preserve valid holds on surviving rows and their release constraints. Retire predecessor publisher-boundary files with the old artifacts. The first successor sync establishes a boundary for the verified survivor logs. If a hold's proof cannot be mapped exactly, refuse the cut. A predecessor receipt remains evidence of publication. It cannot authorize a replay or new release in E'. Never copy an unresolved publication reservation into E'.
4. Install staged shard artifacts, then bind the successor selector, profile and activation fence as the verified commit point. The pending gate covers partial installs so readers cannot open a mixed state. Verify all successor markers, replay hashes, derived equality and writer inventory before releasing admission. Keep predecessor files available to recovery until that verification. The first durable install write after the replacement receipt is sealed starts forward-only recovery. If any active epoch binding, writer locator or selector matches its sealed successor digest, resume completes the successor. Before the first install, verified staging may be discarded under the same fences. The selector is installed last. Cleanup is idempotent and rechecks ownership and expected identity before each removal. A phase with ambiguous external results enters explicit recovery.
5. Before opening the successor to local access, durably block ordinary sync from publishing the predecessor or successor to the previous remote. Preserve this refusal across restarts and recovery. Local recovery must be possible without network access. An N-1 test against the published preceding minor must show it refuses the raised floor before opening or writing the replaced home. An interrupted cut must also refuse normal reads and writes in the new release.

### Capture and candidate installation

A matcher plan adds capture and candidate floors to the curated and sync checks. The existing format-floor command records them. Confirmation rechecks each sealed source and selected row hash, and stages new rollback-mode SQLite files from surviving rows. Package-owned schemas admit known tables, indexes and triggers. Capture search indexes are rebuilt from survivors. The replacement receipt binds the rebuilt bytes and the old database and companion identities.

Before writing intent, purge records the hashes of both capture briefs and their publication temps, including at most 64 temps per selected machine directory. If the inventory changes before sealing, run `amem purge --resume` to discard the incomplete stage, then retry the purge. Once sealed, a missing file needs no restoration, including during recovery of an older journal. A changed or newly added file stops the swap or cleanup. Stop writers, remove only the named files using the [row 20 precautions](#row-20-cleanup), then retry `amem purge --resume`. Cleanup verifies each remaining hash before deletion. Older readers reject the extended pending intent. Keep publishers stopped throughout recovery, especially with an unproven Linux handle scan.

The sidecar swap runs after the durable successor epoch and verification of its selector and writer locator, under the existing pending barrier. macOS keeps its bounded same-user `lsof` proof. Linux can use the optional privileged helper or explicitly acknowledge an unproven scan. Other non-Linux platforms retain the refusal. At seal and immediately before every replacement, the selected proof runs again. After a crash, recovery recognizes an installed replacement by its digest, then finishes removing the bound SQLite companions, capture briefs and temps before clearing the barrier. A cut reports other machines, snapshots, backups, unallocated disk blocks, pending spools and unselected copies as unreached.

#### Linux open-handle proof through an optional helper (#748)

Linux matcher cleanup supports a root-owned helper or an explicit unproven acknowledgement. The manual procedure remains available. MacOS continues using its existing `lsof` proof. Other non-Linux platforms continue to refuse matcher cleanup.

The embedded helper is printed by `amem purge --print-handle-helper`, together with the exact sudoers rule. The person reviews and installs the helper at `/usr/local/libexec/amem-purge-handles` and configures sudo outside amem. Amem never runs sudo to install files, write sudoers or change permissions. Before every invocation, amem verifies each path component, root ownership, absence of symlinks, group/world write bits, link count and SHA-256 against the embedded script. It invokes only `/usr/bin/sudo -n /usr/local/libexec/amem-purge-handles <device:inode>...`, with a fixed environment, timeout and output limit. The decimal pair comes from Node's bigint `stat.dev:stat.ino` and matches Linux `stat -L -c %d:%i`.

The helper is a short `#!/bin/sh` script with `set -eu`, fixed `PATH=/usr/bin:/bin`, and absolute coreutils paths. It validates 1 to 64 decimal device/inode arguments, batches `stat -L` across each process's `/proc/<pid>/fd/*` entries, rechecks fd races against a fresh directory snapshot, and never opens targets or prints paths, PIDs or contents. It prints exactly `match`, `no-match` or `incomplete`. Only exit 0, empty stderr and exactly `no-match\n` prove closure. A readable match always refuses. Missing, invalid, changed, denied, timed-out, incomplete or malformed helper results do not prove closure.

Without a usable helper, Linux still scans readable same-user process descriptors. A readable match refuses. The person must pass `--accept-unproven-handles` on every proof run to acknowledge the unreadable-process gap. This flag is not saved as a default and there is no actor or TTY gate. It applies to a matcher preview saved with `--out`, `--confirm` and `--resume`, with proof repeated at seal and immediately before each swap. Each attempt records `handleProof: "helper" | "unproven"` and the unreadable process count in the private plan/stage/final evidence. If any proof is unproven, the final receipt lists open handles in unreadable processes as unreached. The bypass does not override a readable match.

Older readers reject the new Linux proof fields in saved plans and receipts before effects, leaving the pending barrier for recovery. This is fail closed. MacOS and curated-only receipt bytes remain unchanged.

**CI.** Unit fixtures cover helper output parsing, device/inode equality with Node bigint stat, digest and path checks, refusal, acknowledgement on every proof run, and receipt evidence. Ubuntu runs the embedded helper unprivileged on fixtures. Only on Linux when `CI` is set and `/usr/bin/sudo -n true` succeeds, CI installs it under a temporary root-owned path, tests the full helper invocation, then removes it. This leg does not run on developer Macs or dgx02. macOS retains its `lsof` proof test.

### First implementation: local purge and manual remote move

Confirmation performs the local cut without remote writes. The receipt always reports the old remote, its refs and its retained copies as unreached. Ordinary sync must refuse publication to the prior remote for the replaced binding before it starts a push, including after restart. The first implementation does not activate the proposed vanished-ref exception or delete a remote ref. Doctor reports the local cut, any incomplete recovery, and the outstanding remote move.

The manual procedure requires the owner to freeze writes to the old remote, verify the sanitized successor and its realm coverage from authorized sources, and seed a new positively private remote using the successor only. A replacement that omits unrelated published data is incomplete. Rebind each participating home explicitly after preview and confirmation, then retire access to the old remote. Never seed the new remote with predecessor refs or reuse the old transport object cache as its source. Report retained old history and provider copies as unreached, and rotate or revoke the credential.

### Later work: remote realm cut and peer notice

The following protocol describes fenced ref deletion and automatic delivery of pending notices for a later change. Local deletion on another machine will still require its own preview and confirmation.

- Publish verified sanitized snapshots on generation-qualified successor refs. Require exact predecessor OIDs and a complete mapping of admitted realms, including unscoped data and any affected remote-only realm. Preserve unrelated published rows and policy scope. Refuse the remote cut if some writer's history cannot be verified or carried forward under its existing authority. Leave those predecessor refs in place and report the remote as unreached.
- S1 uses an independent, deterministic root commit in a per-predecessor-epoch binding ref. An ordinary push can create an absent slot, but it cannot replace a competing root. Exact read-back also rejects a fast-forward descendant. The ordinary sync publication block stays in place.
- Use a separate bounded purge announcement ref on the existing private remote. Its canonical v1 payload contains only a sorted, duplicate-free list of full entry IDs and corresponding SHA-256 row hashes. Use structural ref and manifest metadata to bind the predecessor/successor epoch and expected realm heads. No payload contains text, a matcher, a digest of a matcher, or local paths. Validate the announcement and successor hashes before discovery can use them.
- Publish successor snapshots first, unreachable by ordinary realm discovery until the durable announcement switches the binding with compare-and-swap. Require write fencing for the predecessor namespace through the switch and after deletion, including stale or newly configured clients, so an older writer cannot recreate a deleted ref. If the private remote cannot enforce that fence, report the remote as unreached and leave its old refs in place. Delete the exact predecessor heads only after verifying the announced binding and successor coverage, using compare-and-swap against each recorded OID. Do not force-update history. An uncertain push is recovered by reading back the exact refs. A changed predecessor stops deletion and requires reconciliation. Hosting-provider garbage collection and retention remain outside the receipt's verified cleanup.
- Keep the existing missing-previous-ref refusal for every unverified disappearance. For a validated pending purge successor, report the pending purge and refuse ordinary sync instead of recreating the old ref or importing the successor automatically. Doctor reports pending local recovery or unapplied peer announcements with IDs or counts and the preview/confirmation step. A peer confirms its own compatible cut against its current rows. Sync alone never deletes local data.

### Later work: GitHub predecessor fencing

A private GitHub repository on Pro, Team or Enterprise Cloud can enforce the fence with two active **branch** rulesets. The original pair covers `refs/heads/amem/u` and `refs/heads/amem/p/**/*`. For a later cut, derive the namespace being retired from the sealed local rebind and its verified remote binding, then provision a separate pair with exact includes `refs/heads/amem-next/<verified-generation>/u` and `refs/heads/amem-next/<verified-generation>/p/**/*`, and empty excludes. The next successor generation and its `refs/heads/amem-purge/<epoch>` binding remain outside the pair. Keep the original pair and every earlier generation pair active so retired refs stay protected from recreation. [GitHub ruleset availability](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets) · [Branch selector syntax](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository)

- The first ruleset restricts creation and updates and has an empty bypass list. Keep it active after deletion so even stale clients with write access cannot recreate retired refs.
- The second restricts deletions. Give an isolated GitHub App with repository Contents write access an always-allow bypass for this ruleset only. Keep its credentials out of ordinary sync. A repository administrator or a custom role with **edit repository rules** provisions the rulesets. Amem never provisions rulesets. The operator token supplies ruleset visibility for REST read-back. The Git credentials have no ruleset administration role. [GitHub ruleset permissions and bypass](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)

Each retired namespace needs one matching pair. Select the pair by exact namespace includes and empty excludes. Refuse duplicate matches, a missing pair, or any other active selector that overlaps the new successor generation or a purge binding ref. Keep all old pairs active. GitHub allows up to 75 repository rulesets, so the number of supported generations is bounded by the remaining repository ruleset slots after unrelated rulesets are counted. If two slots cannot be reserved for the next generation, keep the manual move.

For every pair, the creation/update ruleset has an empty bypass list and the deletion ruleset has exactly one always-bypass Integration matching the configured deletion App. The operator provisions each pair and verifies its effective coverage. Amem never creates or edits rulesets. The disposable private repository gate for the original namespace passed. The later-generation selectors passed [the recorded disposable GitHub proof](https://github.com/STAIxBWLB/agent-mem/issues/753#issuecomment-7427510520).

For a lagging peer, require the announced predecessor tip to remain advertised and verify the retained head as its ancestor through the same immutable placement history audit. For a project outside the verified local inventory, a clean local ref absence and a fully audited, still-advertised predecessor can substitute for its retained head. The announcement still needs at least one other realm anchored by exact or ancestral retained evidence. A disappeared ref still requires an exact retained head. The local rebind file scopes v3 effects to the verified successor namespace and leaves the old publication barrier visible to prior binaries. Originally bound realms retain their pinned ancestry. Later locally admitted realms use their deterministic qualified refs with the ordinary history and policy checks.

Bindings after the first cut identify their parent binding commit and predecessor epoch. A peer verifies that parent link against the exact advertised `amem-purge/<epoch>` ref and its sealed local rebind evidence. To catch up across multiple cuts, verify the parent-linked announcement chain from the peer's active namespace, apply each announced peer cut locally in order, then rebind directly to the latest generation whose successor refs are still advertised. Intermediate successor refs may already have been deleted by a later cut and are not required for chain verification. A chained announcement must be matched to its parent commit and epoch, never treated as an unrelated pending announcement. Sync alone never applies these cuts or removes local rows. A reader that cannot validate the chain keeps its existing missing-ref or unverified-announcement refusal.

For subsequent cuts, deletion accepts only the predecessor namespace derived from the verified local rebind and parent binding. It re-derives the exact binding and OIDs from the local receipt and audited snapshots, records them in a sealed plan, and checks each surviving predecessor against the deterministic successor snapshot before effect. The final fence read-back validates the App actor. One atomic push leases each still-present exact head and sends only deletion refspecs; a read-back settles uncertain results. The isolated App key and token have no role in ordinary Git reads or sync. All rulesets remain active after deletion. If the proof, namespace pair or capacity is unavailable, keep the manual move.

### Cleanup and verification

| Inventory items | Result the receipt can attest |
|---|---|
| 1, 2, 13 | Retained legacy roots, unsplit stores and independently retained migration sources stay unreached unless explicitly included in a later verified cleanup. Retire the replaced v3 generation only after successor verification. |
| 3–5 | Verify survivor bytes, rebuild current derived indexes, and remove verified predecessor segments, SQLite databases and sidecars, including older cache names within the replaced scope. |
| 6, 11 | Keep content-free metadata. Report unexpected or unverifiable copies as unreached. |
| 7–9, 20 | Clean confirmed capture and candidate matches and invalidate affected capture briefs. Unselected rows and pending, quarantined or unverified spools stay unreached. |
| 10, 12, 16, 17 | Report work lists, exports, other machines, transcripts and backups as unreached. Exports and vault links into the retired generation may be stale and require owner review. |
| 14, 18 | Replace the affected placement cache with objects reachable from certified successor heads and dispose of the old cache only after verification. Report separate legacy Git stores, unverified historical packs and retained copies as unreached. |
| 15 | Report the remote and its refs as unreached. Block publication to the old remote and print the manual move procedure. |
| 19 | Invalidate curated and preference briefs for the replaced binding. |

The first implementation adopts the approved Storage invariants wording above. Its isolated fixtures must prove byte-for-byte survivor replay, incremental/rebuild equality, no target bytes in the active scope, and text-free plans and receipts. Exercise live reader and writer blocks, dangling dependencies, drift after preview, recovery across selector installation, and persistent refusal of publication to the old remote. Defer the vanished-ref contract amendment and tests for announcement delivery, peer confirmation and ref deletion to the fenced remote change.
