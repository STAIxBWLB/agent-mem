import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { canonicalJSON, hashJSON, readProfileJSON, writeProfileJSON, type BoundProfile } from "./generation.ts";
import { INDEX_VERSION } from "./index-file.ts";
import { realPath } from "./platform.ts";
import { curatedRevisionHelper, MAX_REVISION_FILES, withContentRevisions, type ContentRevision } from "./curated-revision.ts";

// ponytail: one 64 KiB receipt and two fd batches per large profile. If a profile outgrows
// the descriptor batch, retain full proof until a separately bounded paged provider exists.
const RECEIPT_BYTES = 65536;
const PROOF_THRESHOLD = 28 * 1024 * 1024;
const SCHEMA = "agent-mem.curated-proof/v1";
const hex = /^[0-9a-f]{64}$/;
type Checkpoint = { source: string; path: string; offset: number; hash: string; commit_id: string | null };
type Segment = { file: string; offset: number; hash: string; key: string };
type Entries = Record<string, string>;

function segments(profile: BoundProfile, db: Database, includeLegacy: boolean): Segment[] | undefined {
  const rows = (profile.kind === "generation"
    ? db.query("SELECT source,path,offset,hash,commit_id FROM generation_segments WHERE offset>0 AND (? OR source='generation') LIMIT ?")
      .all(Number(includeLegacy), MAX_REVISION_FILES + 1)
    : db.query("SELECT 'shared' AS source,s.file AS path,s.offset,h.hash,NULL AS commit_id FROM segments s JOIN heads h ON s.file=h.file WHERE s.offset>0 LIMIT ?")
      .all(MAX_REVISION_FILES + 1)) as Checkpoint[];
  if (rows.length > MAX_REVISION_FILES || !rows.length) return;
  const files: Segment[] = [];
  for (const { source, path, offset, hash, commit_id } of rows) {
    if (typeof path !== "string" || typeof hash !== "string" || !/^(log|local)\/[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/.test(path)
      || !Number.isSafeInteger(offset) || offset < 1 || !hex.test(hash)) return;
    let root = profile.dir;
    if (source === "legacy-local") root = profile.legacyHome ?? profile.home;
    else if (source === "legacy-main") {
      if (profile.sharded && profile.legacyMainHome) root = profile.legacyMainHome;
      else if (!profile.sharded && commit_id && /^[a-f0-9]{40}$/.test(commit_id)) root = join(profile.dir, "bridge-snapshots", commit_id);
      else return;
    } else if (source !== (profile.kind === "generation" ? "generation" : "shared")) return;
    // Mirror the bridge inspector's canonical roots. No path comes from a receipt.
    const file = join(source.startsWith("legacy-") ? realPath(root) : root, path);
    files.push({ file, offset, hash, key: hashJSON([source, path, commit_id, offset, hash]) });
  }
  if (files.reduce((n, row) => n + row.offset, 0) >= PROOF_THRESHOLD) return files;
}

function binding(profile: BoundProfile): string | undefined {
  const machine = readProfileJSON(join(profile.dir, "machine.json"), 4096) as { id?: string } | undefined;
  if (typeof machine?.id !== "string" || !/^[a-f0-9]{16}$/.test(machine.id)) return;
  return hashJSON([realPath(profile.home), realPath(profile.dir), machine.id, profile.kind, profile.generation ?? "",
    profile.shardKey ?? "", !!profile.shardUser, INDEX_VERSION, profile.foreignPruneFormat ?? ""]);
}

function privateDir(dir: string): boolean {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  return !!stat?.isDirectory() && stat.uid === process.getuid!() && (stat.mode & 0o7777) === 0o700;
}

function receipt(dir: string, id: string): Entries | undefined {
  if (!privateDir(dir)) return;
  const file = join(dir, id + ".json"), named = lstatSync(file, { throwIfNoEntry: false });
  if (!named?.isFile()) return;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== named.dev || st.ino !== named.ino || st.nlink !== 1 || st.uid !== process.getuid!()
      || (st.mode & 0o7777) !== 0o600 || st.size > RECEIPT_BYTES) return;
    const bytes = Buffer.alloc(st.size);
    if (readSync(fd, bytes, 0, st.size, 0) !== st.size) return;
    const { schema, binding, entries, checksum } = JSON.parse(bytes.toString("utf8"));
    if (schema !== SCHEMA || binding !== id || !entries || typeof entries !== "object" || Array.isArray(entries)
      || Object.keys(entries).length > MAX_REVISION_FILES
      || !Object.entries(entries).every(([key, token]) => hex.test(key) && typeof token === "string" && hex.test(token))
      || checksum !== hashJSON([SCHEMA, id, entries])
      || !bytes.equals(Buffer.from(canonicalJSON({ schema, binding, entries, checksum }) + "\n"))) return;
    return entries;
  } catch { return; }
  finally { closeSync(fd); }
}

/** Only a writer pays for a new attestation. Never derive one from a metadata-only refresh. */
function verifiedPrefix(segment: Segment, revision: ContentRevision): boolean {
  if (revision.size < segment.offset) return false;
  const sha = createHash("sha256"), bytes = Buffer.alloc(65536);
  let last = -1;
  for (let at = 0; at < segment.offset;) {
    const n = Math.min(bytes.length, segment.offset - at);
    if (readSync(revision.fd, bytes, 0, n, at) !== n) return false;
    sha.update(bytes.subarray(0, n));
    last = bytes[n - 1]!;
    at += n;
  }
  if (last !== 10 || sha.digest("hex") !== segment.hash) return false;
  // A torn final line is allowed, but never attest a checkpoint behind another complete row.
  for (let at = segment.offset; at < revision.size;) {
    const n = Math.min(bytes.length, revision.size - at);
    if (readSync(revision.fd, bytes, 0, n, at) !== n || bytes.subarray(0, n).includes(10)) return false;
    at += n;
  }
  return true;
}

function stillCurrent(home: string, files: string[], tokens: string[], deadline: number): boolean {
  return withContentRevisions(home, files, deadline, now => now.every((row, i) => row.token === tokens[i])) === true;
}

/** Disposable local state outside the row-derived index. Only a committed, writable refresh calls this. */
export function publishCuratedProof(profile: BoundProfile, db: Database): void {
  try {
    if (!curatedRevisionHelper(profile.home) || db.inTransaction) return;
    const input = segments(profile, db, true);
    if (!input) return;
    const id = binding(profile), dir = join(profile.home, "curated-proof-v1");
    if (!id) return;
    const previous = receipt(dir, id);
    const files = input.map(row => row.file), entries: Entries = {};
    const tokens = withContentRevisions(profile.home, files, performance.now() + 1000, revisions => {
      for (const [i, row] of input.entries()) {
        const revision = revisions[i]!;
        if (previous?.[row.key] !== revision.token && !verifiedPrefix(row, revision)) return;
        entries[row.key] = revision.token;
      }
      return revisions.map(r => r.token);
    });
    if (!tokens || (previous && hashJSON(previous) === hashJSON(entries))) return;
    const current = segments(profile, db, true);
    if (!current || hashJSON(current) !== hashJSON(input) || binding(profile) !== id
      || !stillCurrent(profile.home, files, tokens, performance.now() + 1000)) return;
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
    if (!privateDir(dir)) return;
    writeProfileJSON(join(dir, id + ".json"), { schema: SCHEMA, binding: id, entries, checksum: hashJSON([SCHEMA, id, entries]) });
  } catch { /* A failed publication leaves the bounded full verification path. */ }
}

export interface CuratedProof {
  covers(file: string, offset: number, hash: string): boolean;
  current(): boolean;
}

/** Freshness always checks the complete length. This proof can replace only the prefix hash. */
export function openCuratedProof(profile: BoundProfile | undefined, db: Database, deadline: number, includeLegacy: boolean): CuratedProof | undefined {
  if (!profile || !curatedRevisionHelper(profile.home)) return;
  try {
    const id = binding(profile);
    if (!id) return;
    const prior = receipt(join(profile.home, "curated-proof-v1"), id);
    if (!prior) return;
    const input = segments(profile, db, includeLegacy);
    if (!input || input.some(row => !prior[row.key])) return;
    const files = input.map(row => row.file), tokens = input.map(row => prior[row.key]!);
    if (!stillCurrent(profile.home, files, tokens, deadline)) return;
    return {
      covers: (file, offset, hash) => input.some(row => row.file === file && row.offset === offset && row.hash === hash),
      current() {
        try { return binding(profile) === id && stillCurrent(profile.home, files, tokens, deadline); }
        catch { return false; }
      },
    };
  } catch { return; }
}
