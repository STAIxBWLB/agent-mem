import { machineSettings } from "./settings-file.ts";
import { sqliteWaitMs } from "./wait-settings.ts";
import { Database } from "bun:sqlite";
import { closeSync, constants, existsSync, lstatSync, openSync, rmSync, statSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { discoverShards } from "./shard-discovery.ts";
import { resolveAlias } from "./shard.ts";
import { openCuratedForRead, requireShard } from "./curated-read.ts";
import { projectState } from "./lifecycle.ts";
import { hashJSON } from "./generation.ts";
import { readProjectCuratedNotes, type ProjectExportReason } from "./read-curated-entries.ts";
import { realPath } from "./platform.ts";
import { bindHostPolicyFloor } from "./host-policy-floor.ts";
import type { MemoryPolicy } from "./policy.ts";
import { STORED_NOTES, type NoteEntry } from "./store.ts";
import { looksSecret } from "./screen.ts";
import { aliasedKeys } from "./shard.ts";
import { openWorkListStoreIfPresent } from "./work-lists.ts";

/**
 * #15 T5 / D3 and F17: `amem project export <key> --to <file>`. One project's capture rows, curated notes, goals and work lists as a portable JSON bundle,
 * JSONL stream or Markdown document, written once to a new file with mode 0600. It changes no content file of the home: it opens the capture databases read-only and the curated store only to
 * read, and only derived files (the curated `index.db`, `search.db`, SQLite sidecars) may refresh, as they do for any read. A destination inside the home is refused.
 *
 * The bundle leaves the home, so it is screened like sync and promotion are: a secret-looking value is withheld, and so is anything the host policy (when
 * one is passed) declines. `withheld` counts the capture rows, notes and goals left out; a work list the policy declines is left out silently by its own store.
 * A forgotten project cannot be exported (the person's decision stands); an archived one can. A failure removes the partial file it created.
 * ponytail: JSONL capture, goal and work-list rows stream, but curated authored rows are materialized to preserve ids. Add a bounded authored-row iterator before raising shard limits.
 */

export const EXPORT_SCHEMA = "agent-mem.project-export/v1";
/**
 * ponytail: a seam, not a lock. The destination is checked (for the message) and then claimed with O_EXCL (for the guarantee); a test sets `afterCheck` to create
 * the file in the gap between them, which is the only way to show that O_EXCL, not the check, keeps an export from replacing someone else's file.
 */
export const exportHooks: { afterCheck?: (file: string) => void } = {};
export type ProjectExportFormat = "json" | "jsonl" | "markdown";
export interface ExportCounts { capture: number; curated: number; goals: number; workLists: number }
export interface ExportResult { file: string; project: string; format: ProjectExportFormat; counts: ExportCounts; withheld: number;
  /** #582: capture rows leave the home only with `--include-capture`; `counts.capture` is 0 when excluded. */
  capture: "included" | "excluded" }
type ExportSection = keyof ExportCounts;
const PAGE = 500;

interface CaptureRowRaw { id: number; at: string; project: string; agent: string; event: string; tool: string | null; paths: string; status: string | null; excerpt: string }

/** Shared projection for project export and offload. Screen the row before adding any archive metadata. */
export function* captureExportRows(db: Database, after = 0, through?: number) {
  const page = db.query(`SELECT id, at, project, agent, event, tool, paths, status, excerpt FROM rows WHERE id > ?${through === undefined ? "" : " AND id <= ?"} ORDER BY id LIMIT ?`);
  for (;;) {
    const rows = page.all(...(through === undefined ? [after, PAGE] : [after, through, PAGE])) as CaptureRowRaw[];
    for (const r of rows) {
      after = r.id;
      yield { id: r.id, row: { at: r.at, agent: r.agent, event: r.event, tool: r.tool,
        paths: JSON.parse(r.paths) as string[], status: r.status, excerpt: r.excerpt } };
    }
    if (rows.length < PAGE) return;
  }
}

export function projectExportScreen(base: string, host?: MemoryPolicy) {
  const policy = bindHostPolicyFloor(base, host);
  return {
    assertCurrent: policy.assertCurrent,
    allowed: async (value: unknown) => !looksSecret(JSON.stringify(value)) && await policy.screen(value),
  };
}

export const READ_ONLY_PROJECT_EXPORT_SCHEMA = "agent-mem.project-read-only-export/v1";
export const READ_ONLY_PROJECT_EXPORT_MAX_ROWS = 20_000;
const READ_ONLY_PROJECT_EXPORT_MAX_BYTES = 16 * 1024 * 1024, DEFAULT_PROJECT_EXPORT_PAGE = 500;

export interface ReadOnlyProjectExportTrailer {
  schema: typeof READ_ONLY_PROJECT_EXPORT_SCHEMA;
  type: "trailer";
  incomplete: boolean;
  exported: number;
  withheld: number;
  reason?: ProjectExportReason;
  next?: string;
}

interface ReadOnlyProjectPage { after?: string; since?: string; limit?: number }

/** Certify a bounded page before the CLI writes any line. Historical and withheld rows never consume the page payload allowance. */
export async function readOnlyProjectExportLines(home: string, project: string, policy: MemoryPolicy, page: ReadOnlyProjectPage = {}): Promise<string[]> {
  const paged = page.after !== undefined || page.since !== undefined || page.limit !== undefined;
  const limit = page.limit ?? (paged ? DEFAULT_PROJECT_EXPORT_PAGE : READ_ONLY_PROJECT_EXPORT_MAX_ROWS);
  const snapshot = readProjectCuratedNotes(home, project), floor = bindHostPolicyFloor(home, policy);
  const trailer = (exported: number, withheld: number, reason?: ProjectExportReason, next?: string): string => JSON.stringify({
    schema: READ_ONLY_PROJECT_EXPORT_SCHEMA, type: "trailer", incomplete: reason !== undefined, exported, withheld,
    ...(reason ? { reason } : {}), ...(next ? { next } : {}),
  } satisfies ReadOnlyProjectExportTrailer);
  if (snapshot.incomplete) return [trailer(0, 0, snapshot.reason)];
  const rows: string[] = [];
  let bytes = 0, withheld = 0, withheldAtLast = 0, last: string | undefined, next: string | undefined;
  const allowed = async (note: unknown) => !looksSecret(JSON.stringify(note)) && await floor.screen(note);
  const entries = snapshot.exportNotes.entries(page.after ?? "", page.since ?? "")[Symbol.iterator]();
  try {
    for (;;) {
      let candidate: IteratorResult<{ note: NoteEntry; source?: NoteEntry }>;
      try { candidate = entries.next(); } catch { return [trailer(0, 0, "unprovable")]; }
      if (candidate.done) break;
      const { note, source } = candidate.value;
      if (source && !await allowed(source) || !await allowed(note)) { withheld++; continue; }
      const line = JSON.stringify({ ...note, entryId: note.id, contentHash: hashJSON(note), machineId: note.machine });
      const size = Buffer.byteLength(line) + 1;
      if (rows.length >= limit || bytes + size > READ_ONLY_PROJECT_EXPORT_MAX_BYTES) {
        if (!paged || !last) return [trailer(0, 0, "bounds")];
        next = last;
        // Denied rows looked at after this cursor belong to the next page.
        withheld = withheldAtLast;
        break;
      }
      rows.push(line);
      bytes += size;
      last = note.id;
      withheldAtLast = withheld;
    }
  } finally { entries.return?.(); }
  try { snapshot.exportNotes.assertCurrent(); } catch { return [trailer(0, 0, "unprovable")]; }
  floor.assertCurrent();
  rows.push(trailer(rows.length, withheld, undefined, next));
  return rows;
}

/** Preserve the unpaged string contract for in-process callers. */
export async function exportReadOnlyProjectJsonl(home: string, project: string, policy: MemoryPolicy): Promise<string> {
  return (await readOnlyProjectExportLines(home, project, policy)).join("\n") + "\n";
}

function destination(base: string, to: string): string {
  if (typeof to !== "string" || !to.trim()) throw new Error("export needs --to <file>");
  const file = resolve(to), parent = dirname(file), name = basename(file);
  if (!name || file === parent) throw new Error("--to names a file, not a directory root");
  let parentReal: string;
  try { if (!statSync(parent).isDirectory()) throw new Error(); parentReal = realPath(parent); }
  catch { throw new Error("the destination directory does not exist"); }
  let homeReal = base;
  try { homeReal = realPath(base); } catch { /* a home that is not there yet holds nothing to collide with */ }
  if (parentReal === homeReal || parentReal.startsWith(homeReal + sep)) throw new Error("the destination is inside the memory home; choose a folder outside it");
  if (lstatSync(file, { throwIfNoEntry: false })) throw new Error("the destination exists; export never overwrites");
  return join(parentReal, name);
}

function markdownInline(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function markdownRecord(section: ExportSection, value: unknown): string {
  const row = value as Record<string, unknown>;
  const body = section === "capture" ? row.excerpt : section === "curated" ? row.text : undefined;
  const identity = typeof row.id === "string" ? ` ${row.id}` : "";
  const metadata = { ...row };
  if (section === "capture") delete metadata.excerpt;
  if (section === "curated") delete metadata.text;
  const lines = [`### ${section}${identity}`, "", `    ${JSON.stringify(metadata)}`, ""];
  if (typeof body === "string") lines.push(...body.split(/\r\n|\r|\n/).map(line => `    ${line}`), "");
  return `${lines.join("\n")}\n`;
}

function discoverExportShard(base: string, targetKey: string) {
  try { return discoverShards(base, { targetKey }); }
  catch {
    // refusal-by-design: world-action the operator must restore access without exposing private paths.
    throw new Error("Cannot read the capture shard. Restore read permissions on the shard directories and project.json, then retry amem project export.");
  }
}

export async function exportProject(base: string, key: string, opts: { to: string; policy?: MemoryPolicy; format?: ProjectExportFormat; includeCapture?: boolean }): Promise<ExportResult> {
  const includeCapture = opts.includeCapture === true;
  const discovery = includeCapture ? discoverExportShard(base, resolveAlias(base, key.trim())) : undefined;
  if (discovery?.unsafe.length) {
    // refusal-by-design: world-action the selected shard needs a safe directory chain and its own descriptor.
    throw new Error("Unsafe capture shard. Restore regular directories and a matching project.json before retrying amem project export.");
  }
  const project = requireShard(base, key), format = opts.format ?? "json";
  if (!["json", "jsonl", "markdown"].includes(format)) throw new Error("export format must be json, jsonl or markdown");
  if (projectState(base, project) === "forgotten") throw new Error(`project ${project} is forgotten: it cannot be exported`);
  const file = destination(base, opts.to), { allowed, assertCurrent } = projectExportScreen(base, opts.policy);
  const waitMs = sqliteWaitMs(machineSettings(base)); // before the destination exists: an invalid settings file creates nothing
  exportHooks.afterCheck?.(file);
  const counts: ExportCounts = { capture: 0, curated: 0, goals: 0, workLists: 0 };
  let withheld = 0;
  let fd: number;
  try { fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch { throw new Error("the destination exists; export never overwrites"); }
  const out = (text: string) => { writeSync(fd, text); };
  const exportedAt = new Date().toISOString();
  let first = true, section: ExportSection = "capture";
  const begin = (jsonPrefix: string, next: ExportSection, heading: string) => {
    section = next; first = true;
    if (format === "json") out(jsonPrefix);
    else if (format === "markdown") out(`\n## ${heading}\n\n`);
  };
  const emit = (value: unknown) => {
    if (format === "json") out(`${first ? "" : ","}${JSON.stringify(value)}`);
    else if (format === "jsonl") out(`${JSON.stringify({ schema: EXPORT_SCHEMA, project, type: section, value })}\n`);
    else out(markdownRecord(section, value));
    first = false;
  };
  const stores: { close(): void }[] = [];
  try {
    if (format === "jsonl") out(`${JSON.stringify({ schema: EXPORT_SCHEMA, project, exportedAt, type: "header", aliases: aliasedKeys(base, project) })}\n`);
    else if (format === "markdown") out(`# Project export ${markdownInline(JSON.stringify(project))}\n\nExported at ${exportedAt}\n`);
    begin(`{"schema":${JSON.stringify(EXPORT_SCHEMA)},"project":${JSON.stringify(project)},"exportedAt":${JSON.stringify(exportedAt)},"capture":[`, "capture", "Capture");
    // #582: capture is opt-in. Without it no capture database is opened at all; the section stays, empty.
    if (!includeCapture && format === "markdown") out("excluded; add --include-capture to export capture rows\n");
    const shard = discovery?.shards.find(candidate => candidate.key === project);
    for (const dir of shard?.machineDirs ?? []) {
      const dbFile = join(dir, "capture.db");
      if (!existsSync(dbFile)) continue;
      const db = new Database(dbFile, { readonly: true });
      try {
        db.run(`PRAGMA busy_timeout = ${waitMs}`);
        for (const { row } of captureExportRows(db)) {
          if (!await allowed(row)) { withheld++; continue; }
          emit(row); counts.capture++;
        }
      } finally { db.close(); }
    }
    begin(`],"curated":[`, "curated", "Curated notes");
    const store = openCuratedForRead(base, project);
    if (store) stores.push(store);
    // The project's own rows and those of a key aliased to it; another project's shared note is not this project's and stays out of its bundle.
    const keys = new Set([project, ...aliasedKeys(base, project)]);
    const views = (store?.list({ project, limit: Number.MAX_SAFE_INTEGER, includeSuperseded: true }) ?? []).filter(view => keys.has(view.project));
    // Hidden originals participate only in screening, never in the export selection.
    const authored = format === "jsonl" ? store?.[STORED_NOTES](new Set(views.flatMap(view =>
      view.promotedFrom ? [view.id, view.promotedFrom] : [view.id]))) : undefined;
    for (const view of views) {
      const value = authored ? authored.get(view.id) : view;
      if (!value) throw new Error("exported note's authored row is unavailable");
      const original = value.promotedFrom && authored?.get(value.promotedFrom);
      if (original && !await allowed(original) || !await allowed(value)) { withheld++; continue; }
      emit(value); counts.curated++;
    }
    begin(`],"goals":[`, "goals", "Goals");
    for (const goal of store?.goals(project) ?? []) {
      if (!keys.has(goal.project)) continue;
      if (!await allowed(goal)) { withheld++; continue; }
      emit(goal); counts.goals++;
    }
    begin(`],"workLists":[`, "workLists", "Work lists");
    // The bundle holds what the project's own reads show: the canonical work log and that of every key aliased to it (the same reconciliation the CLI, MCP and brief use).
    const workKeys = [project, ...aliasedKeys(base, project)];
    const work = openWorkListStoreIfPresent({ base, project, policy: allowed, aliases: workKeys.slice(1) });
    if (work) {
      stores.push({ close: () => work.close() });
      for (const list of await work.read(undefined, true)) { emit(list); counts.workLists++; }
    }
    assertCurrent();
    if (format === "json") out(`],"counts":${JSON.stringify(counts)},"withheld":${withheld}}\n`);
    else if (format === "jsonl") out(`${JSON.stringify({ schema: EXPORT_SCHEMA, project, type: "counts", counts, withheld })}\n`);
    else out(`\n## Counts\n\n${JSON.stringify({ counts, withheld })}\n`);
  } catch (error) {
    try { closeSync(fd); } catch { /* already closed */ }
    rmSync(file, { force: true });          // the file is ours: O_EXCL created it, so a partial bundle is removed, never left behind
    throw error;
  } finally {
    for (const store of stores) { try { store.close(); } catch { /* best effort */ } }
  }
  closeSync(fd);
  return { file, project, format, counts, withheld, capture: includeCapture ? "included" : "excluded" };
}
