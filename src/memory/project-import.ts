import { createHash } from "node:crypto";
import { constants, createReadStream, fstatSync, openSync } from "node:fs";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { legacyEntries } from "./bridge.ts";
import { PREFERENCE_MIN_READER } from "./formats.ts";
import { stripPrivateDeep, stripPrivateSpans } from "./private-spans.ts";
import { EXPORT_SCHEMA } from "./project-export.ts";
import { aliasedKeys } from "./shard.ts";
import { IMPORT_PREFERENCE_ERROR, looksSecret, STORED_NOTES, type MemoryStore, type NoteInput } from "./store.ts";

export const PROJECT_IMPORT_MAX_BYTES = 64 * 1024 * 1024;
export const PROJECT_IMPORT_MAX_LINE_BYTES = 64 * 1024;
export const PROJECT_IMPORT_FUTURE_SKEW_MS = 5 * 60 * 1000;
const NOTE_KEYS = new Set(["schema", "id", "at", "machine", "op", "project", "scope", "tier", "kind", "peer", "title", "text", "task", "about", "supersedes", "promotedFrom", "source", "expires", "session"]);
const OPERATIONS_WARNING = "Supersede, demote, settle and forget operations are not exported; re-import restores authored note rows only.";

type ImportedNote = { id: string; at: string; machine: string; note: NoteInput };
type Provenance = { source: Record<string, number>; peer: Record<string, number>; scope: Record<string, number>; machine: Record<string, number> };
export interface ProjectImportResult {
  applied: boolean;
  project: string;
  read: number;
  added: number;
  wouldAdd: number;
  /** Accepted rows with at least one relation missing from both the file and the store. */
  unresolvedTargets: number;
  skipped: { invalid: number; policy: number; other: number };
  provenance: Provenance;
  warnings: string[];
}

function importedNote(value: unknown, projects: readonly string[]): ImportedNote | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).every(key => NOTE_KEYS.has(key))) return undefined;
    const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
    const [row] = legacyEntries([{ source: "legacy-local", path: "log/project-import.jsonl", bytes, offset: bytes.length,
      hash: createHash("sha256").update(bytes).digest("hex"), local: false, tailBytes: 0 }], { strict: true });
    if (row?.op !== "note" || !projects.includes(row.project)) return undefined;
    const { id, at, machine, ...rest } = row;
    const note = Object.fromEntries(Object.entries(rest).filter(([key]) => key !== "schema")) as NoteInput;
    return { id, at, machine, note };
  } catch { return undefined; }
}

function increment(counts: Map<string, number>, value: string | undefined): void {
  const key = value ?? "unspecified";
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function provenance(notes: Iterable<ImportedNote>): Provenance {
  const source = new Map<string, number>(), peer = new Map<string, number>(), scope = new Map<string, number>(), machine = new Map<string, number>();
  for (const { note, machine: origin } of notes) {
    increment(source, note.source);
    increment(peer, note.peer);
    increment(scope, note.scope);
    increment(machine, origin);
  }
  return { source: Object.fromEntries(source), peer: Object.fromEntries(peer), scope: Object.fromEntries(scope), machine: Object.fromEntries(machine) };
}

function relationTargets(imported: ImportedNote): string[] {
  return [imported.note.supersedes, imported.note.promotedFrom].filter((target): target is string => typeof target === "string");
}

function link(children: Map<string, string[]>, parent: string, child: string) {
  const ids = children.get(parent) ?? [];
  ids.push(child);
  children.set(parent, ids);
}

// Promotion preserves all three fields, even across a demotion and a second promotion.
const promotionKey = (at: string, machine: string, text: string) => JSON.stringify([at, machine, text]);

// importNote matches an older import by project, time and text within its owning store.
// Project and shared notes have separate owners only on split storage.
const legacyKey = (store: MemoryStore, note: NoteInput, at: string) =>
  JSON.stringify([store.profile.sharded && note.scope, note.project, at, note.text]);

function checkStoredRelations(store: MemoryStore, accepted: Map<string, ImportedNote>, refused: string[]) {
  const missing = new Set<string>(), copies = new Map<string, string[]>(), candidates = new Set<string>();
  // Keep only tuples from the input file, even if the home holds many older imports.
  const existing = new Set<string>(), unmatched = new Set<string>();
  if (!accepted.size) return { missing, existing, unmatched };
  for (const row of accepted.values()) {
    unmatched.add(legacyKey(store, row.note, row.at));
    for (const target of relationTargets(row)) if (!accepted.has(target)) missing.add(target);
    if (row.note.promotedFrom) {
      link(copies, row.note.promotedFrom, row.id);
      if (!accepted.has(row.note.promotedFrom)) candidates.add(promotionKey(row.at, row.machine, row.note.text));
    }
  }
  const checkPromotions = copies.size > 0;
  const forgotten = new Set<string>(), matches = new Map<string, string>();
  const stored = store[STORED_NOTES](missing, row => {
    if (checkPromotions && row.op === "forget") forgotten.add(row.target);
    if (row.op !== "note") return;
    if (accepted.has(row.id)) existing.add(row.id);
    if (row.source === "claude-mem") unmatched.delete(legacyKey(store, row, row.at));
    if (!checkPromotions) return;
    if (row.promotedFrom) link(copies, row.promotedFrom, row.id);
    if (candidates.size) {
      const key = promotionKey(row.at, row.machine, row.text);
      if (candidates.has(key)) matches.set(row.id, key);
    }
  });
  for (const id of stored.keys()) missing.delete(id);
  const forgottenKeys = new Set<string>();
  for (const [id, key] of matches) if (forgotten.has(id)) forgottenKeys.add(key);

  // Reads hide direct copies. The Set iterator also visits newly added descendants, once per ID.
  const descendants = new Set<string>();
  for (const id of forgotten) for (const child of copies.get(id) ?? []) descendants.add(child);
  for (const id of descendants) for (const child of copies.get(id) ?? []) descendants.add(child);
  for (const { id, at, machine, note } of accepted.values()) {
    const parent = note.promotedFrom;
    if (!parent) continue;
    if (descendants.has(parent) || missing.has(parent) && forgottenKeys.has(promotionKey(at, machine, note.text))) refused.push(id);
  }
  return { missing, existing, unmatched };
}

function unchangedAfterNormalization(note: NoteInput): boolean {
  return stripPrivateSpans(note.text).slice(0, 4000) === note.text
    && (typeof note.title !== "string" || stripPrivateSpans(note.title).slice(0, 200) === note.title);
}

/** Preview by default; confirm applies only after every row, relationship, identity and policy decision has passed without a curated write. */
export async function importProject(store: MemoryStore, opts: {
  from: string;
  project: string;
  confirm?: boolean;
  allowShared?: boolean;
  policy: (note: NoteInput) => boolean | Promise<boolean>;
}): Promise<ProjectImportResult> {
  const fd = openSync(opts.from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const stream = createReadStream(opts.from, { fd, encoding: "utf8" });
  const result: ProjectImportResult = { applied: opts.confirm === true, project: opts.project, read: 0, added: 0, wouldAdd: 0, unresolvedTargets: 0,
    skipped: { invalid: 0, policy: 0, other: 0 }, provenance: { source: {}, peer: {}, scope: {}, machine: {} }, warnings: [OPERATIONS_WARNING] };
  let header = false, bytes = 0, unreadable = false;
  const readRefusals = new Set<string>();
  let aliases: string[] = [];
  const pending = new Map<string, ImportedNote>(), accepted = new Map<string, ImportedNote>();
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > PROJECT_IMPORT_MAX_BYTES) throw new Error("project import needs a regular JSONL file of at most 64 MiB");
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        bytes += Buffer.byteLength(line, "utf8") + 1;
        if (bytes > PROJECT_IMPORT_MAX_BYTES) throw new Error("project import exceeded 64 MiB while reading");
        if (Buffer.byteLength(line, "utf8") > PROJECT_IMPORT_MAX_LINE_BYTES) { unreadable = true; result.skipped.invalid++; continue; }
        if (!line.trim()) continue;
        let row: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
          row = parsed as Record<string, unknown>;
        } catch (error) {
          if (error instanceof SyntaxError) unreadable = true;
          result.skipped.invalid++;
          continue;
        }
        if (row.schema !== EXPORT_SCHEMA || row.project !== opts.project) throw new Error("project import schema or project mismatch");
        if (row.type === "header") {
          if (header) throw new Error("project import has more than one header");
          if (!Array.isArray(row.aliases) || !row.aliases.every(alias => typeof alias === "string")) throw new Error("project import aliases are invalid");
          aliases = [...row.aliases] as string[];
          const available = aliasedKeys(store.profile.home, opts.project);
          if (aliases.some(alias => !available.includes(alias))) throw new Error("project import requires the exported aliases in the target home");
          header = true; continue;
        }
        if (!header) throw new Error("project import needs its header first");
        if (row.type === "counts") continue;
        if (row.type !== "curated") { result.skipped.other++; continue; }
        result.read++;
        const imported = importedNote(row.value, [opts.project, ...aliases]);
        if (!imported || Date.parse(imported.at) > store.readNow() + PROJECT_IMPORT_FUTURE_SKEW_MS
          || imported.note.scope === "shared" && opts.allowShared !== true || !unchangedAfterNormalization(imported.note)) {
          const id = (row.value as { id?: unknown } | null)?.id;
          if (typeof id === "string" && /^[a-f0-9]{32}$/.test(id)) readRefusals.add(id);
          result.skipped.invalid++;
          continue;
        }
        const prior = pending.get(imported.id);
        if (prior) {
          if (!isDeepStrictEqual(prior, imported)) throw new Error("project import has conflicting rows for one entry id");
          continue;
        }
        pending.set(imported.id, imported);
      }
    } finally { lines.close(); }
    if (!header) throw new Error("project import has no header");

    if (unreadable) result.warnings.push("Unreadable or oversized lines may hide a target. Notes with links outside this file and their dependents were skipped.");
    for (const imported of pending.values()) {
      if (relationTargets(imported).some(target => readRefusals.has(target) || unreadable && !pending.has(target))) {
        result.skipped.invalid++;
        continue;
      }
      const screened = stripPrivateDeep(imported.note);
      if (looksSecret(JSON.stringify(screened)) || !await opts.policy(screened)) { result.skipped.policy++; continue; }
      accepted.set(imported.id, imported);
    }
    // A refused target cannot authorize its dependents. Propagate removals before any append,
    // regardless of file order, in linear time even when a long relation chain is refused.
    const dependents = new Map<string, string[]>(), refused: string[] = [];
    const { missing, existing, unmatched } = checkStoredRelations(store, accepted, refused);
    for (const imported of accepted.values()) for (const target of relationTargets(imported)) {
      link(dependents, target, imported.id);
      if (pending.has(target) && !accepted.has(target)) refused.push(imported.id);
    }
    for (let at = 0; at < refused.length; at++) {
      const id = refused[at]!;
      if (!accepted.delete(id)) continue;
      result.skipped.invalid++;
      for (const dependent of dependents.get(id) ?? []) refused.push(dependent);
    }
    for (const row of accepted.values()) if (relationTargets(row).some(target => missing.has(target))) result.unresolvedTargets++;
    result.provenance = provenance(accepted.values());
    // Expiry can evict an ID from the legacy index while its authored line remains.
    const additions: ImportedNote[] = [];
    for (const row of accepted.values()) {
      if (existing.has(row.id)) continue;
      const key = legacyKey(store, row.note, row.at);
      if (!unmatched.has(key)) continue;
      if (row.note.source === "claude-mem") unmatched.delete(key);
      additions.push(row);
    }
    result.wouldAdd = additions.length;
    if (opts.confirm === true) store.assertImportable([...accepted.values()].map(imported => imported.note));
    for (const { note } of additions) {
      const error = store[IMPORT_PREFERENCE_ERROR](note);
      if (!error) continue;
      if (opts.confirm === true) throw error;
      // The write refusal names the home. Keep the preview warning independent of local paths.
      const raise = `amem formats raise curated ${PREFERENCE_MIN_READER}`;
      result.warnings.push(`A new preference needs a curated or home format floor of at least ${PREFERENCE_MIN_READER}. Import with --confirm would stop before writing any notes. Upgrade every host sharing this home, preview ${raise}, then run ${raise} --confirm.`);
      break;
    }
    if (opts.confirm === true) {
      for (const imported of additions) {
        const written = store.importNote(imported.note, imported.at, { machine: imported.machine, expectedId: imported.id });
        if (written.added) result.added++;
      }
      store.refresh();
    }
    return result;
  } finally { stream.destroy(); }
}
