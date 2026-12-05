import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isRecordKindLoopback, type RecordKindShadowSettings } from "./config.ts";
import { canonicalJSON, fsyncDirectory } from "./generation.ts";

export type RecordKind = "decision" | "fix" | "fail" | "contract" | "finding";
export interface RecordKindShadowCounts { sent: number; abstained: number; failed: number; skipped: number }
export interface RecordKindShadowRun { observe(candidateId: string, record: { kind: string; text: string }): Promise<void>; finish(): void }
export type RecordKindShadowFetcher = (input: string | URL | Request, init?: RequestInit & { proxy?: false }) => Promise<Response>;

const QUESTION_ID = "amem.kind.v1";
const OPTIONS: readonly RecordKind[] = ["decision", "fix", "fail", "contract", "finding"];
const DIRECTORY = ".record-kind-shadow", STATUS_FILE = "status.json", SCHEMA = "agent-mem.record-kind-shadow-status/v1";
const MAX_SIDECAR_BYTES = 1024, MAX_STATUS_BYTES = 4096, MAX_CANDIDATES = 500, MAX_ASSOCIATION_SCAN = 1000;
const MAX_REQUEST_BYTES = 8192, MAX_RESPONSE_BYTES = 16 * 1024, MAX_CALLS = 8, CALL_TIMEOUT_MS = 250, RUN_WALL_MS = 1500;
const CANDIDATE_ID = /^[a-f0-9]{64}$/, DECISION_ID = /^[a-f0-9]{32}$/;
const shadowFailure = Symbol("record-kind shadow I/O failure");
const emptyCounts = (): RecordKindShadowCounts => ({ sent: 0, abstained: 0, failed: 0, skipped: 0 });

function safeDirectory(home: string, create = false): string {
  const root = lstatSync(home);
  if (!root.isDirectory() || root.isSymbolicLink() || root.uid !== process.getuid?.() || (root.mode & 0o022) !== 0) throw shadowFailure;
  const directory = join(home, DIRECTORY), existing = lstatSync(directory, { throwIfNoEntry: false });
  if (!existing && create) mkdirSync(directory, { mode: 0o700 });
  const current = lstatSync(directory, { throwIfNoEntry: false });
  if (!current) throw shadowFailure;
  if (!current.isDirectory() || current.isSymbolicLink() || current.uid !== process.getuid?.()
    || (current.mode & 0o077) !== 0) throw shadowFailure;
  return directory;
}

function readPrivate(file: string, maximum: number): { bytes: Buffer; mtimeMs: number } | undefined {
  const before = lstatSync(file, { throwIfNoEntry: false });
  if (!before) return;
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid?.() || before.nlink !== 1
    || (before.mode & 0o077) !== 0 || before.size < 1 || before.size > maximum) throw shadowFailure;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd), stamp = (stat: NonNullable<ReturnType<typeof lstatSync>>) => [stat.dev, stat.ino, stat.uid, stat.nlink,
      stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
    if (stamp(opened) !== stamp(before)) throw shadowFailure;
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) { const count = readSync(fd, bytes, offset, bytes.length - offset, offset); if (!count) throw shadowFailure; offset += count; }
    const after = fstatSync(fd), named = lstatSync(file);
    if (stamp(after) !== stamp(before) || stamp(named) !== stamp(before)) throw shadowFailure;
    return { bytes, mtimeMs: before.mtimeMs };
  } finally { closeSync(fd); }
}

function atomicWrite(directory: string, file: string, bytes: Buffer): void {
  if (bytes.length > MAX_STATUS_BYTES) throw shadowFailure;
  const path = join(directory, file), current = lstatSync(path, { throwIfNoEntry: false });
  if (current && (!current.isFile() || current.isSymbolicLink() || current.uid !== process.getuid?.() || current.nlink !== 1 || (current.mode & 0o077) !== 0)) throw shadowFailure;
  const temporary = join(directory, ".shadow-" + process.pid + "-" + createHash("sha256").update(String(Date.now())).digest("hex").slice(0, 12) + ".tmp");
  let fd: number | undefined;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    for (let offset = 0; offset < bytes.length;) {
      const count = writeSync(fd, bytes, offset, bytes.length - offset);
      if (!count) throw shadowFailure;
      offset += count;
    }
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    if (current) {
      const latest = lstatSync(path);
      if ([latest.dev, latest.ino, latest.uid, latest.nlink, latest.mode, latest.size, latest.mtimeMs, latest.ctimeMs].join(":")
        !== [current.dev, current.ino, current.uid, current.nlink, current.mode, current.size, current.mtimeMs, current.ctimeMs].join(":")) throw shadowFailure;
    } else if (lstatSync(path, { throwIfNoEntry: false })) throw shadowFailure;
    renameSync(temporary, path); fsyncDirectory(directory);
  } catch (error) {
    if (fd !== undefined) try { closeSync(fd); } catch { /* continue cleanup */ }
    try { unlinkSync(temporary); } catch { /* preserve the write failure */ }
    throw error;
  }
}

type Association = { decisionId: string; kind: RecordKind };
const isRecordKind = (value: unknown): value is RecordKind => OPTIONS.some(kind => kind === value);

const associationExists = Symbol("association already exists");
function writeAssociation(directory: string, candidateId: string, association: Association): void {
  const path = join(directory, candidateId + ".json"), bytes = Buffer.from(JSON.stringify(association) + "\n");
  let fd: number;
  try { fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw associationExists; throw shadowFailure; }
  try {
    for (let offset = 0; offset < bytes.length;) { const count = writeSync(fd, bytes, offset, bytes.length - offset); if (!count) throw shadowFailure; offset += count; }
    fsyncSync(fd);
  } catch (error) {
    try { unlinkSync(path); } catch { /* preserve write failure */ }
    throw error;
  } finally { closeSync(fd); }
  fsyncDirectory(directory);
}

function endpoint(settings: RecordKindShadowSettings): string | undefined {
  const value = settings.endpoint ?? "http://127.0.0.1:8740";
  return isRecordKindLoopback(value) ? value : undefined;
}

function association(home: string, candidateId: string): Association | undefined {
  if (!CANDIDATE_ID.test(candidateId)) return;
  const directoryPath = join(home, DIRECTORY);
  if (!lstatSync(directoryPath, { throwIfNoEntry: false })) return;
  const directory = safeDirectory(home), file = readPrivate(join(directory, candidateId + ".json"), MAX_SIDECAR_BYTES);
  if (!file) return;
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw shadowFailure;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).sort().join(",") !== "decisionId,kind" || typeof row.decisionId !== "string"
    || !DECISION_ID.test(row.decisionId) || !isRecordKind(row.kind)) throw shadowFailure;
  return { decisionId: row.decisionId, kind: row.kind };
}

function pruneAssociations(directory: string): void {
  const names: string[] = [], iterator = opendirSync(directory);
  let scanned = 0;
  try {
    for (;;) {
      const entry = iterator.readSync();
      if (!entry) break;
      if (++scanned > MAX_ASSOCIATION_SCAN) throw shadowFailure;
      if (CANDIDATE_ID.test(entry.name.slice(0, -5)) && entry.name.endsWith(".json")) names.push(entry.name);
    }
  } finally { iterator.closeSync(); }
  const rows = names.map(name => ({ name, mtime: lstatSync(join(directory, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
  for (const row of rows.slice(MAX_CANDIDATES)) unlinkSync(join(directory, row.name));
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw shadowFailure;
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw shadowFailure;
      chunks.push(part.value);
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

function decisionRequest(record: { kind: string; text: string }): Record<string, unknown> {
  const criteria = Object.fromEntries(OPTIONS.map(kind => [kind, null]));
  const tags = /\p{Script=Hangul}/u.test(record.text) ? ["ko"] : undefined;
  return { questions: { decision: { type: "choice", instructions: "Choose the best record kind for this text.", criteria } }, state: record.text,
    adec: { questionId: QUESTION_ID, current: record.kind, ...(tags ? { tags } : {}) } };
}

async function postJson(fetcher: RecordKindShadowFetcher, url: string, body: unknown, timeoutMs: number): Promise<unknown> {
  const payload = JSON.stringify(body);
  if (Buffer.byteLength(payload) > MAX_REQUEST_BYTES) throw shadowFailure;
  const response = await fetcher(url, { method: "POST", redirect: "error", proxy: false, signal: AbortSignal.timeout(timeoutMs),
    headers: { "content-type": "application/json", accept: "application/json" }, body: payload });
  if (!response.ok) { await response.body?.cancel(); throw shadowFailure; }
  return boundedJson(response);
}

function decisionResult(value: unknown): { id: string; abstain: boolean } | null | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const response = value as Record<string, unknown>, adec = response.adec;
  if (!adec || typeof adec !== "object" || Array.isArray(adec)) return;
  const result = adec as Record<string, unknown>;
  if (response.error !== undefined || result.error !== undefined) return null;
  if (result.questionId !== QUESTION_ID || typeof result.id !== "string" || !DECISION_ID.test(result.id)
    || typeof result.abstain !== "boolean" || result.abstain !== (result.choice === null)
    || (!result.abstain && !OPTIONS.includes(result.choice as RecordKind))) return;
  return { id: result.id, abstain: result.abstain };
}

function readStatus(home: string): SidecarStatus | undefined {
  let directory: string;
  try { directory = safeDirectory(home); } catch { return; }
  try {
    const file = readPrivate(join(directory, STATUS_FILE), MAX_STATUS_BYTES);
    if (!file) return;
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const row = value as Record<string, unknown>, counts = row.counts as Record<string, unknown>;
    if (Object.keys(row).sort().join(",") !== "at,counts,schema" || row.schema !== SCHEMA || typeof row.at !== "number"
      || !Number.isSafeInteger(row.at) || !counts || typeof counts !== "object" || Array.isArray(counts)
      || Object.keys(counts).sort().join(",") !== "abstained,failed,sent,skipped"
      || Object.values(counts).some(count => typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)) return;
    return { at: row.at, counts: counts as unknown as RecordKindShadowCounts };
  } catch { return; }
}

interface SidecarStatus { at: number; counts: RecordKindShadowCounts }
function writeStatus(home: string, status: SidecarStatus): void {
  const directory = safeDirectory(home, true), content = { schema: SCHEMA, ...status };
  atomicWrite(directory, STATUS_FILE, Buffer.from(canonicalJSON(content) + "\n"));
}

export function recordKindShadow(home: string, settings: RecordKindShadowSettings, fetcher: RecordKindShadowFetcher = fetch as RecordKindShadowFetcher,
  now: () => number = () => performance.now()): RecordKindShadowRun | undefined {
  if (settings.recordKind !== "shadow" || !endpoint(settings)) return;
  let storageAvailable = true;
  try {
    const directory = join(home, DIRECTORY), existing = lstatSync(directory, { throwIfNoEntry: false });
    if (existing) { safeDirectory(home); pruneAssociations(directory); }
  } catch { storageAvailable = false; }
  const counts = emptyCounts(), base = endpoint(settings)!;
  let started: number | undefined, calls = 0, finished = false;
  return {
    async observe(candidateId, record) {
      if (finished) return;
      if (!storageAvailable) { counts.failed++; return; }
      const kind = record.kind;
      if (!CANDIDATE_ID.test(candidateId) || !isRecordKind(kind) || !record.text
        || Buffer.byteLength(record.text) > 3000) { counts.skipped++; return; }
      let known: Association | undefined;
      try { known = association(home, candidateId); } catch { /* no mapping means no shadow label */ }
      if (known) { counts.skipped++; return; }
      const at = now(); started ??= at;
      const remaining = RUN_WALL_MS - (at - started);
      if (calls >= MAX_CALLS || remaining <= 0) { counts.skipped++; return; }
      calls++;
      try {
        const result = await postJson(fetcher, base + "/v1/systemone", decisionRequest(record), Math.min(CALL_TIMEOUT_MS, remaining));
        const decision = decisionResult(result);
        if (decision === undefined || decision === null) {
          if (decision === null) counts.failed++;
          else counts.failed++;
          return;
        }
        const directory = safeDirectory(home, true);
        try {
          writeAssociation(directory, candidateId, { decisionId: decision.id, kind });
          pruneAssociations(directory);
        } catch (error) {
          if (error === associationExists) counts.skipped++;
          else counts.failed++;
          return;
        }
        if (decision.abstain) counts.abstained++; else counts.sent++;
      } catch { counts.failed++; }
    },
    finish() {
      if (finished) return;
      finished = true;
      try { writeStatus(home, { at: Date.now(), counts: { ...counts } }); } catch { /* auxiliary telemetry never fails consolidation */ }
    },
  };
}

/** Post an outcome only after the caller has committed the corresponding local decision. Consume the id first to prevent retries. */
export async function postRecordKindLabel(home: string, settings: RecordKindShadowSettings, candidateId: string, outcome: "accepted" | "rejected",
  fetcher: RecordKindShadowFetcher = fetch as RecordKindShadowFetcher): Promise<boolean | undefined> {
  const base = endpoint(settings);
  if (settings.recordKind !== "shadow" || !base) return;
  if (!CANDIDATE_ID.test(candidateId) || (outcome !== "accepted" && outcome !== "rejected")) return false;
  let decision: Association | undefined;
  try { decision = association(home, candidateId); } catch { return false; }
  if (!decision) return;
  try { unlinkSync(join(safeDirectory(home), candidateId + ".json")); } catch { return false; }
  try { await postJson(fetcher, base + "/v1/shadow/label", { id: decision.decisionId, label: outcome === "accepted" ? decision.kind : "rejected" }, CALL_TIMEOUT_MS); return true; }
  catch { return false; }
}

export function readRecordKindShadowStatus(home: string, enabled: boolean): { mode: "off" | "shadow"; lastRun?: RecordKindShadowCounts } {
  const lastRun = readStatus(home);
  return { mode: enabled ? "shadow" : "off", ...(lastRun ? { lastRun: { ...lastRun.counts } } : {}) };
}
