import { captureSessionKey } from "./memory/capture-input.ts";
import { parseRecordLines, RECORD_INPUT_BYTES, type ParsedRecordTurn, type RecordDropReason } from "./hook-record.ts";
import { stripPrivateSpans } from "./memory/private-spans.ts";
import { assertFormatFloor } from "./memory/formats.ts";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readSync } from "node:fs";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { canonicalPath, realPath } from "./memory/platform.ts";
import { configuredPolicyOptions, recordsEnabled } from "./memory/config.ts";
import { createStandalonePolicy, type StandalonePolicyOptions } from "./memory/policy.ts";
import { hookCaptureScope, HookSpoolFull, stageTranscriptCapture, type PendingHookCapture } from "./hook-spool.ts";
import { appendMetrics } from "./memory/metrics.ts";
import type { HookTranscriptProgress } from "./hook-contract.ts";

export const HOOK_TRANSCRIPT_BYTES = RECORD_INPUT_BYTES;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type SummaryEvent = "Title" | "Recap" | "Compact";
interface Cursor { offset: number; dev: string; ino: string; size: number; title: string; at: string; readStart: number; readAt: string; skipping: number }
/** `deadline` is the hard end of the scan. With `workBudgetMs`, the line loop gets that budget measured from the end of setup
 * (policy, cursor database, read), never past `deadline` (#226 task 110: on a slow runner setup ate a fixed window). */
interface Options { cwd: string; base: string; deadline: number; workBudgetMs?: number; maxReadBytes?: number; sourceCwdFromTranscript?: boolean; policy?: StandalonePolicyOptions;
  /** #526: a final hook (Stop, SessionEnd) keeps going past `workBudgetMs` up to `deadline`, but only through summary and
   * non-capturing lines of the tail it already read; a Record-bearing line stops it before the cursor passes that line. */
  finishSummaries?: boolean;
  allowAhead?: () => boolean;
  /** Older parents reject additional progress keys. Only report lag on explicit request. */
  backlog?: boolean;
  /** Worker-local replay opportunities; no text crosses these callbacks. */
  onPublication?: (pending: PendingHookCapture) => Promise<void>;
  onBackpressure?: () => Promise<boolean>;
  /** Internal worker-only receipt: reports source cwd, never transcript text or paths. */
  onSourceCwd?: (cwd: string) => void;
}
const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const timestamp = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined;
function transcriptCwd(row: Record<string, unknown>): string | undefined {
  const cwd = row.cwd;
  return typeof cwd === "string" && cwd.length <= 4096 && isAbsolute(cwd) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(cwd) ? cwd : undefined;
}
function hasDotSegment(path: string): boolean { return path.split(sep).some(segment => segment === "." || segment === ".."); }
function repositoryRootMarker(root: string): boolean {
  try {
    const directory = lstatSync(root), marker = lstatSync(join(root, ".git"));
    return directory.isDirectory() && !directory.isSymbolicLink() && !marker.isSymbolicLink() && (marker.isFile() || marker.isDirectory());
  } catch { return false; }
}
function resolveRemovedWorktreeCwd(recordedCwd: string, timeRemaining?: () => number): { root: string; cwd: string } | undefined {
  if (!isAbsolute(recordedCwd) || hasDotSegment(recordedCwd)) return;
  const missing: string[] = [];
  let ancestor = recordedCwd, canonicalAncestor: string | undefined;
  while (canonicalAncestor === undefined) {
    if (timeRemaining && timeRemaining() <= 0) return;
    try { lstatSync(ancestor); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
      const parent = dirname(ancestor), segment = basename(ancestor);
      if (parent === ancestor || !segment) return;
      missing.unshift(segment);
      ancestor = parent;
      continue;
    }
    try { canonicalAncestor = realPath(ancestor); } catch { return; }
    let stat: ReturnType<typeof lstatSync>;
    try { stat = lstatSync(canonicalAncestor); } catch { return; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
  }
  if (timeRemaining && timeRemaining() <= 0) return;
  let root: string;
  if (missing.length >= 2 && missing[0] === ".worktrees") root = canonicalAncestor;
  else if (missing.length >= 1 && basename(canonicalAncestor) === ".worktrees") root = dirname(canonicalAncestor);
  else return;
  if (timeRemaining && timeRemaining() <= 0) return;
  if (!repositoryRootMarker(root) || timeRemaining && timeRemaining() <= 0) return;
  return { root, cwd: join(canonicalAncestor, ...missing) };
}
function transcriptCwdFromLine(line: string): string | undefined {
  if (!line.includes('"cwd"')) return;
  let depth = 0;
  for (let index = 0; index < line.length; index++) {
    if (line[index] === '"') {
      const start = index++;
      for (; index < line.length; index++) {
        if (line[index] === "\\") index++;
        else if (line[index] === '"') break;
      }
      if (depth === 1 && line.slice(start, index + 1) === '"cwd"') {
        const value = /^\s*:\s*("(?:[^"\\]|\\.)*")/.exec(line.slice(index + 1));
        if (!value) return;
        try { return transcriptCwd({ cwd: JSON.parse(value[1]!) }); } catch { return; }
      }
    } else if (line[index] === "{" || line[index] === "[") depth++;
    else if (line[index] === "}" || line[index] === "]") depth--;
  }
}

export interface TranscriptInput { transcript_path: string; session_id: string; modified: number }
export interface TranscriptRecapCandidate { event: "Recap"; at: string; session: string; excerpt: string; cwd: string }

/** #846: the whole directory is enumerated up to this safety cap; a larger directory reports a truncated scan. */
export const SIBLING_SCAN_CAP = 4096;
export const SIBLING_RECAP_SCAN_BYTES = 16 * 1024 * 1024;
const PRIMARY_SIBLINGS = 8, FALLBACK_SIBLINGS = 8;
const SIBLING_RECAP_CHUNK_BYTES = 256 * 1024;
export const SIBLING_RECAP_LINE_BYTES = 64 * 1024;
const SIBLING_RECAP_MARKER = Buffer.from('"away_summary"');
interface SiblingEntry { name: string; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }
export interface SiblingScanOptions {
  /** Test seam: the entry cap. Defaults to SIBLING_SCAN_CAP and never exceeds it. */
  maxEntries?: number; maxFiles?: number; timeRemaining?: () => number;
  /** Called when the cap or the enumeration time stopped the listing before the directory ended. */
  onTruncated?: () => void;
  /** Test seam: the directory listing in enumeration order. Defaults to opendirSync. */
  listing?: (directory: string) => Iterable<SiblingEntry>;
}
function* directoryEntries(directory: string): Generator<SiblingEntry> {
  const reader = opendirSync(directory);
  try { for (let entry = reader.readSync(); entry; entry = reader.readSync()) yield entry; }
  finally { try { reader.closeSync(); } catch { /* The listing is read-only. */ } }
}

/**
 * Enumerate only regular top-level transcripts beside this hook's transcript. Never crosses into another Claude project directory.
 * #846: the newest transcripts are chosen from the whole directory, not from the first entries in readdir order. The loop does one
 * lstat per name-filtered entry; realPath and the directory checks run only on the newest candidates until maxFiles pass. With a
 * deadline, the first 32 entries stop only when no time is left; entries after them may use at most half of the time left when
 * enumeration started, so the tail reads keep their budget.
 */
export function readSiblingTranscriptInputs(input: unknown, options: SiblingScanOptions = {}): TranscriptInput[] {
  return Array.from(orderedSiblingInputs(input, options, PRIMARY_SIBLINGS));
}

// The worker collects only its primary batch. Display can resume the same listing
// after an empty batch, without resolving older names on a primary hit.
function* orderedSiblingInputs(input: unknown, options: SiblingScanOptions, ceiling: number): Generator<TranscriptInput> {
  const value = object(input);
  if (!value || typeof value.transcript_path !== "string" || !value.transcript_path || typeof value.session_id !== "string" || !captureSessionKey(value.session_id)) return;
  const requestedEntries = options.maxEntries ?? SIBLING_SCAN_CAP, requestedFiles = options.maxFiles ?? ceiling;
  if (!Number.isSafeInteger(requestedEntries) || requestedEntries < 1 || !Number.isSafeInteger(requestedFiles) || requestedFiles < 1) return;
  const maxEntries = Math.min(requestedEntries, SIBLING_SCAN_CAP), maxFiles = Math.min(requestedFiles, ceiling);
  let current: string, directory: string;
  try {
    const transcript = lstatSync(value.transcript_path);
    if (transcript.isSymbolicLink()) return;
    current = realPath(value.transcript_path); directory = dirname(current);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    try {
      directory = realPath(dirname(value.transcript_path));
      current = join(directory, basename(value.transcript_path));
    } catch { return; }
  }
  try {
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
  } catch { return; }
  // The share is measured on the caller's own clock: enumeration stops once half of the time left at its start is used.
  const timed = options.timeRemaining, floor = timed ? Math.max(0, timed()) / 2 : 0;
  const enumerationLeft = () => timed ? timed() - floor : Infinity;
  const found: TranscriptInput[] = [];
  let truncated = false;
  try {
    const entries = (options.listing ?? directoryEntries)(directory);
    let count = 0;
    for (const entry of entries) {
      // #846 review: the first 32 entries keep the old rule (stop only when no time is left), so a small directory survives the same
      // listing stall as before; only a longer listing is held to the enumeration share that protects the tail reads.
      if (count >= maxEntries || (count < 32 ? (timed ? timed() : Infinity) : enumerationLeft()) <= 0) { truncated = true; break; }
      count++;
      if (!entry.name.endsWith(".jsonl") || entry.isSymbolicLink() || entry.isDirectory()) continue;
      const rawSession = basename(entry.name, ".jsonl");
      if (!rawSession || rawSession === value.session_id || !captureSessionKey(rawSession)) continue;
      const candidate = join(directory, entry.name);
      try {
        const named = lstatSync(candidate);
        if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1) continue;
        found.push({ transcript_path: candidate, session_id: rawSession, modified: named.mtimeMs });
      } catch { /* A sibling that races enumeration is skipped. */ }
    }
  } catch { return; }
  if (truncated) options.onTruncated?.();
  found.sort((a, b) => b.modified - a.modified || a.transcript_path.localeCompare(b.transcript_path));
  let yielded = 0;
  for (const sibling of found) {
    if (yielded >= maxFiles) break;
    if (timed && timed() <= 0) {
      if (!truncated) options.onTruncated?.();
      break;
    }
    try {
      // Every returned file passes the same checks as before: still a single-link regular file, resolving inside this directory, not the current one.
      const named = lstatSync(sibling.transcript_path);
      if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1) continue;
      const path = realPath(sibling.transcript_path);
      if (path === current || dirname(path) !== directory) continue;
      yielded++;
      yield { ...sibling, transcript_path: path };
    } catch { /* A sibling that races enumeration is skipped. */ }
  }
}

/** SessionStart's bounded display projection. It reads only transcript tails and never opens or advances a cursor. */
export async function readSiblingRecapTails(input: unknown, options: {
  cwd: string; base: string; timeRemaining: () => number; screen: (value: unknown) => Promise<boolean>;
  /** False is a known mismatch. An unresolved lookup leaves coverage partial. */
  isCurrentProject: (sourceCwd: string) => Promise<boolean | undefined>;
  maxEntries?: number; maxFiles?: number; maxBytesPerFile?: number; policy?: StandalonePolicyOptions;
  onTruncated?: () => void; listing?: SiblingScanOptions["listing"];
  /** Test seam: mutate a candidate file after its screens and project check, before final byte/identity verification. */
  afterRead?: () => void;
}): Promise<TranscriptRecapCandidate[]> {
  const maxBytesPerFile = options.maxBytesPerFile ?? SIBLING_RECAP_SCAN_BYTES;
  if (!Number.isSafeInteger(maxBytesPerFile) || maxBytesPerFile < 1 || maxBytesPerFile > SIBLING_RECAP_SCAN_BYTES) return [];
  const started = performance.now(), remaining = () => Math.min(options.timeRemaining(), 30 - (performance.now() - started));
  let truncated = false, timedOut = false;
  const markTruncated = () => { if (!truncated) { truncated = true; options.onTruncated?.(); } };
  const cwd = realPath(options.cwd), base = canonicalPath(options.base), paths = orderedSiblingInputs(input, {
    ...(options.maxEntries !== undefined ? { maxEntries: options.maxEntries } : {}), ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
    timeRemaining: remaining, onTruncated: markTruncated, ...(options.listing ? { listing: options.listing } : {}),
  }, PRIMARY_SIBLINGS + FALLBACK_SIBLINGS);
  // One chunk plus one maximum-line overlap finds boundary-split markers without allocating by file size.
  const bytes = Buffer.alloc(SIBLING_RECAP_CHUNK_BYTES + SIBLING_RECAP_LINE_BYTES + 1), decoder = new TextDecoder("utf-8", { fatal: true });
  const policies = new Map<string, ReturnType<typeof createStandalonePolicy>>();
  const policyFor = (sourceCwd: string) => {
    let policy = policies.get(sourceCwd);
    if (!policy) { policy = createStandalonePolicy(configuredPolicyOptions(base, sourceCwd, options.policy)); policies.set(sourceCwd, policy); }
    return policy;
  };
  const candidates = new Map<string, TranscriptRecapCandidate>();
  for (let siblingIndex = 0; ; siblingIndex++) {
    if (siblingIndex === PRIMARY_SIBLINGS && candidates.size) break;
    const next = paths.next();
    if (next.done) break;
    const shallow = siblingIndex >= PRIMARY_SIBLINGS;
    if (remaining() <= 0) { markTruncated(); break; }
    const sibling = next.value;
    let fd: number | undefined;
    try {
      if (!await options.screen({ transcript_path: sibling.transcript_path })) {
        if (remaining() <= 0) { markTruncated(); timedOut = true; }
        if (timedOut) break;
        continue;
      }
      if (remaining() <= 0) { markTruncated(); timedOut = true; break; }
      fd = openSync(sibling.transcript_path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const initial = fstatSync(fd), named = lstatSync(sibling.transcript_path);
      if (!initial.isFile() || initial.nlink !== 1 || named.isSymbolicLink() || !named.isFile()
        || named.nlink !== 1 || initial.dev !== named.dev || initial.ino !== named.ino) continue;
      const window = shallow ? Math.min(maxBytesPerFile, SIBLING_RECAP_LINE_BYTES) : maxBytesPerFile;
      const scanStart = Math.max(0, initial.size - window);
      let chunkEnd = initial.size, foundForSibling = false;
      while (chunkEnd > scanStart && !foundForSibling) {
        if (remaining() <= 0) { markTruncated(); timedOut = true; break; }
        const chunkStart = Math.max(scanStart, chunkEnd - SIBLING_RECAP_CHUNK_BYTES);
        // Own newline offsets only within this chunk; the overlap supplies a complete preceding line when it crosses a boundary.
        // In a shallow tail only one preceding byte is needed to prove a line starts at the boundary.
        const readStart = shallow ? Math.max(0, scanStart - 1) : Math.max(scanStart, chunkStart - SIBLING_RECAP_LINE_BYTES - 1);
        const readLength = chunkEnd - readStart;
        const length = readSync(fd, bytes, 0, readLength, readStart);
        if (length !== readLength) break;
        for (let newline = bytes.lastIndexOf(10, length - 1); newline >= 0; newline = newline === 0 ? -1 : bytes.lastIndexOf(10, newline - 1)) {
          const newlineOffset = readStart + newline;
          if (newlineOffset < chunkStart || newlineOffset >= chunkEnd) continue;
          if (remaining() <= 0) { markTruncated(); timedOut = true; break; }
          const previousNewline = newline === 0 ? -1 : bytes.lastIndexOf(10, newline - 1), lineStartIndex = previousNewline + 1;
          const lineLength = newline - lineStartIndex;
          const lineStart = readStart + lineStartIndex;
          // Oversized and scan-window-edge lines are intentional limits, not a timed-out scan.
          if (lineLength > SIBLING_RECAP_LINE_BYTES || lineStart < scanStart
            || previousNewline < 0 && lineStart !== 0) continue;
          const lineBytes = bytes.subarray(lineStartIndex, newline);
          if (lineBytes.indexOf(SIBLING_RECAP_MARKER) < 0) continue;
          if (remaining() <= 0) { markTruncated(); timedOut = true; break; }
          let line: string;
          try { line = decoder.decode(lineBytes); } catch { continue; }
          if (remaining() <= 0) { markTruncated(); timedOut = true; break; }
          let summary: ReturnType<typeof transcriptSummary>;
          try { summary = transcriptSummary(line); } catch { /* Malformed native JSON is not display data. */ }
          if (summary?.event !== "Recap" || summary.subagent || !summary.at || !summary.cwd) continue;
          if (remaining() <= 0) { markTruncated(); timedOut = true; break; }
          let raw: unknown;
          try { raw = JSON.parse(line); } catch { continue; }
          if (!mainSessionRow(raw, sibling.session_id)) continue;
          const screenedLine = Buffer.from(bytes.subarray(lineStartIndex, newline + 1));
          const recordedCwd = summary.cwd;
          let exists = false;
          try { lstatSync(recordedCwd); exists = true; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue; }
          let sourceCwd: string, removedCwd: { root: string; cwd: string } | undefined;
          if (exists) {
            try { sourceCwd = realPath(recordedCwd); } catch { continue; }
          } else {
            removedCwd = resolveRemovedWorktreeCwd(recordedCwd, remaining);
            if (remaining() <= 0) { markTruncated(); timedOut = true; break; }
            if (!removedCwd) continue;
            sourceCwd = removedCwd.root;
          }
          const sourcePolicy = policyFor(sourceCwd);
          let pathAllowed = true;
          for (const screenedCwd of new Set(removedCwd ? [sourceCwd, recordedCwd, removedCwd.cwd] : [sourceCwd])) {
            const allowed = await sourcePolicy.screen({ transcript_path: sibling.transcript_path, cwd: screenedCwd });
            if (remaining() <= 0) { markTruncated(); timedOut = true; break; }
            if (!allowed) { pathAllowed = false; break; }
          }
          if (timedOut) break;
          if (!pathAllowed) continue;
          const sourceAllowed = await sourcePolicy.screen(raw);
          if (remaining() <= 0) { markTruncated(); timedOut = true; break; }
          if (!sourceAllowed) continue;
          const displayAllowed = await options.screen(raw);
          if (remaining() <= 0) { markTruncated(); timedOut = true; break; }
          if (!displayAllowed) continue;
          let projectAllowed: boolean | undefined;
          try { projectAllowed = await options.isCurrentProject(sourceCwd); }
          catch { projectAllowed = undefined; }
          if (remaining() <= 0) { markTruncated(); timedOut = true; break; }
          if (projectAllowed === undefined) { markTruncated(); continue; }
          if (!projectAllowed) continue;

          options.afterRead?.();
          const reread = readSync(fd, bytes, 0, screenedLine.length, lineStart);
          if (reread !== screenedLine.length || !bytes.subarray(0, reread).equals(screenedLine)) { foundForSibling = true; break; }
          // A live append may grow this same inode; the selected complete line must remain byte-identical and the file must not shrink or be replaced.
          const after = fstatSync(fd), live = lstatSync(sibling.transcript_path);
          if (!after.isFile() || after.nlink !== 1 || live.isSymbolicLink() || !live.isFile() || live.nlink !== 1
            || after.dev !== initial.dev || after.ino !== initial.ino || live.dev !== initial.dev || live.ino !== initial.ino
            || after.size < initial.size || live.size < initial.size || realPath(sibling.transcript_path) !== sibling.transcript_path) {
            foundForSibling = true; break;
          }
          const candidate = { event: "Recap" as const, at: summary.at, session: captureSessionKey(sibling.session_id)!, excerpt: stripPrivateSpans(summary.text), cwd: sourceCwd };
          const prior = candidates.get(candidate.session);
          if (!prior || Date.parse(candidate.at) > Date.parse(prior.at)) candidates.set(candidate.session, candidate);
          foundForSibling = true;
          break;
        }
        if (timedOut) break;
        chunkEnd = chunkStart;
      }
    } catch { /* A missing, changing or policy-refused sibling contributes no display row. */ }
    finally { if (fd !== undefined) closeSync(fd); }
    if (timedOut) break;
  }
  return [...candidates.values()].sort((a, b) => b.at.localeCompare(a.at) || a.session.localeCompare(b.session)).slice(0, 3);
}

/** Legacy rows can lack the session field. Contradictions never bind to a transcript. */
export function mainSessionRow(value: unknown, session: string) {
  const row = object(value);
  return !!row && (row.sessionId === undefined || row.sessionId === session) && (row.session_id === undefined || row.session_id === session)
    && !row.agentId && !row.agent_id && !row.isSidechain && !row.is_sidechain && !row.subagent;
}

/** Claude's three free texts only; ordinary transcript lines never enter JSON.parse. */
export function transcriptSummary(line: string): { event: SummaryEvent; text: string; at?: string; cwd?: string; subagent?: true } | undefined {
  if (!line.includes('"ai-title"') && !line.includes('"away_summary"') && !line.includes('"isCompactSummary"')) return undefined;
  const row = object(JSON.parse(line)); if (!row) return undefined;
  let event: SummaryEvent, text: unknown;
  if (row.type === "ai-title") { event = "Title"; text = row.aiTitle; }
  else if (row.type === "system" && row.subtype === "away_summary") { event = "Recap"; text = row.content; }
  else if (row.type === "user" && row.isCompactSummary === true) {
    event = "Compact"; text = object(row.message)?.content;
    if (Array.isArray(text)) text = text.flatMap(part => { const value = object(part); return value?.type === "text" && typeof value.text === "string" ? [value.text] : []; }).join("\n");
  } else return undefined;
  if (typeof text !== "string" || !text.trim()) return undefined;
  const visibleText = event === "Recap" ? text.replace(/\s*\((?:disable|turn off) recaps in \/config\)\s*$/, "") : text;
  const at = timestamp(row.timestamp), cwd = transcriptCwd(row);
  return { event, text: visibleText, ...(at ? { at } : {}), ...(cwd ? { cwd } : {}), ...(row.isSidechain === true || typeof row.agentId === "string" && row.agentId.length > 0 ? { subagent: true as const } : {}) };
}

/** Only Claude main-session assistant text is a record source. Check the marker before parsing JSON. */
export function transcriptRecords(line: string, shouldStop?: () => boolean): { messageId?: string; at?: string; cwd?: string; parsed: ParsedRecordTurn } | undefined {
  if (!line.includes("amem:")) return;
  const row = object(JSON.parse(line));
  if (!row || row.type !== "assistant" || row.isSidechain === true || typeof row.agentId === "string" && row.agentId.length > 0) return;
  const message = object(row.message);
  if (!message || message.role !== undefined && message.role !== "assistant") return;
  const content = message.content;
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.flatMap(part => { const value = object(part); return value?.type === "text" && typeof value.text === "string" ? [value.text] : []; }).join("\n") : undefined;
  if (text === undefined || !stripPrivateSpans(text).includes("amem:")) return;
  const messageId = typeof message.id === "string" && message.id.length > 0 && message.id.length <= 256 && message.id.trim() === message.id
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(message.id) ? message.id : undefined;
  const cwd = transcriptCwd(row);
  if (!messageId) return { ...(cwd ? { cwd } : {}), parsed: { records: [], drops: { record_identity: 1 } } };
  const at = timestamp(row.timestamp);
  if (!at) return { ...(cwd ? { cwd } : {}), parsed: { records: [], drops: { record_timestamp: 1 } } };
  return { messageId, at, ...(cwd ? { cwd } : {}), parsed: parseRecordLines(text, shouldStop) };
}

/** Read only a top-level timestamp token, without parsing ordinary message bodies. */
function transcriptTimestamp(line: string): string | undefined {
  if (!line.includes('"timestamp"')) return;
  let depth = 0, at: string | undefined;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (character === '"') {
      const start = index++;
      for (; index < line.length; index++) {
        if (line[index] === "\\") index++;
        else if (line[index] === '"') break;
      }
      if (depth === 1 && line.slice(start, index + 1) === '"timestamp"') {
        const value = /^\s*:\s*"([^"\\]+)"/.exec(line.slice(index + 1));
        if (value) at = timestamp(value[1]);
      }
    } else if (character === "{" || character === "[") depth++;
    else if (character === "}" || character === "]") depth--;
  }
  return at;
}

export function privateDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("transcript cursor unavailable");
  chmodSync(dir, 0o700);
}
export function cursorDatabase(file: string, dev: string, ino: string, size: number): Database {
  const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd), named = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 || named.isSymbolicLink() || stat.dev !== named.dev || stat.ino !== named.ino) throw new Error("transcript cursor unavailable");
    chmodSync(file, 0o600);
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      const sidecar = lstatSync(file + suffix, { throwIfNoEntry: false });
      if (sidecar && (!sidecar.isFile() || sidecar.isSymbolicLink() || sidecar.nlink !== 1 || sidecar.size > 1024 * 1024)) throw new Error("transcript cursor unavailable");
      if (sidecar) chmodSync(file + suffix, 0o600);
    }
  } finally { closeSync(fd); }
  const db = new Database(file);
  try {
    db.run("PRAGMA busy_timeout = 0");
    db.transaction(() => {
      db.run("CREATE TABLE IF NOT EXISTS fallback (digest TEXT PRIMARY KEY, at TEXT NOT NULL)");
      db.run("CREATE TABLE IF NOT EXISTS cursor (id INTEGER PRIMARY KEY CHECK(id=1), offset INTEGER NOT NULL, dev TEXT NOT NULL, ino TEXT NOT NULL, size INTEGER NOT NULL, title TEXT NOT NULL, at TEXT NOT NULL, readStart INTEGER NOT NULL, readAt TEXT NOT NULL, skipping INTEGER NOT NULL CHECK(skipping IN (0,1)))");
      // One durable initialization commit; persist fallback time and known identity before publication.
      db.query("INSERT OR IGNORE INTO cursor VALUES (1,0,?,?,?,'','',0,?,0)").run(dev, ino, size, new Date().toISOString());
    }).immediate();
    return db;
  } catch (error) { db.close(); throw error; }
}

/** Private per-session transaction serializes screens and cursor advancement. No path or raw id is persisted. */
export async function scanHookTranscriptTail(input: unknown, options: Options): Promise<HookTranscriptProgress | undefined> {
  const value = object(input);
  if (!value || options.policy?.host || typeof value.transcript_path !== "string" || typeof value.session_id !== "string" || !value.session_id || value.session_id.length > 256) return;
  const readLimit = Math.min(HOOK_TRANSCRIPT_BYTES, options.maxReadBytes ?? HOOK_TRANSCRIPT_BYTES);
  if (!Number.isSafeInteger(readLimit) || readLimit < 1) return;
  if (performance.now() >= options.deadline) return { stopReason: "deadline" };
  const cwd = realPath(options.cwd), base = canonicalPath(options.base);
  assertFormatFloor(base, "hook-spool");
  if (!options.sourceCwdFromTranscript && value.cwd !== undefined && (typeof value.cwd !== "string" || realPath(value.cwd) !== cwd)) return;
  const policy = createStandalonePolicy(configuredPolicyOptions(base, cwd, options.policy));
  if (!await policy.screen(value)) return;
  const policies = new Map<string, ReturnType<typeof createStandalonePolicy>>([[cwd, policy]]);
  const policyFor = (sourceCwd: string) => {
    let sourcePolicy = policies.get(sourceCwd);
    if (!sourcePolicy) { sourcePolicy = createStandalonePolicy(configuredPolicyOptions(base, sourceCwd, options.policy)); policies.set(sourceCwd, sourcePolicy); }
    return sourcePolicy;
  };
  const allowRecords = !(typeof value.agent_id === "string" && value.agent_id.length > 0);
  const session = captureSessionKey(value.session_id)!;
  if (lstatSync(value.transcript_path).isSymbolicLink()) throw new Error("transcript unavailable");
  const transcript = realPath(value.transcript_path);
  // Parent aliases must not hide a configured deny path behind an allowed spelling.
  if (!await policy.screen({ transcript_path: transcript })) return;
  const fd = openSync(transcript, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let db: Database | undefined;
  try {
    const stat = fstatSync(fd), named = lstatSync(value.transcript_path);
    if (!stat.isFile() || stat.nlink !== 1 || named.isSymbolicLink() || stat.dev !== named.dev || stat.ino !== named.ino) return;
    const dir = join(base, "hook-transcripts"); privateDirectory(dir);
    db = cursorDatabase(join(dir, `${session}.db`), String(stat.dev), String(stat.ino), stat.size); db.run("BEGIN IMMEDIATE");
    let cursor = db.query("SELECT * FROM cursor WHERE id=1").get() as Cursor;
    if (!Number.isSafeInteger(cursor.offset) || cursor.offset < 0 || !Number.isSafeInteger(cursor.size) || cursor.size < 0 || cursor.at !== "" && !timestamp(cursor.at)
      || !Number.isSafeInteger(cursor.readStart) || cursor.readStart < 0 || !timestamp(cursor.readAt) || ![0, 1].includes(cursor.skipping) || !/^(?:[a-f0-9]{64})?$/.test(cursor.title)) throw new Error("transcript cursor unavailable");
    const reset = cursor.dev !== String(stat.dev) || cursor.ino !== String(stat.ino) || stat.size < cursor.size || stat.size < cursor.offset;
    const existingLedger = async (reset: boolean) => db!.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ahead'").get()
      ? new (await import("./hook-transcript-ahead.ts")).AheadLedger(db!, reset) : undefined;
    let ledger = await existingLedger(reset);
    if (reset || cursor.offset !== cursor.readStart || cursor.size === 0 && stat.size > 0) {
      // Commit reset metadata before staging too: titles without a native timestamp
      // retain their fallback time if the process dies between publication and cursor advance.
      if (reset) { cursor.offset = 0; cursor.at = ""; cursor.skipping = 0; }
      db.query("UPDATE cursor SET offset=?,dev=?,ino=?,size=?,at=?,readStart=?,readAt=?,skipping=? WHERE id=1")
        .run(cursor.offset, String(stat.dev), String(stat.ino), stat.size, cursor.at, cursor.offset, new Date().toISOString(), cursor.skipping);
      ledger?.save(cursor.offset);
      db.run("COMMIT"); db.run("BEGIN IMMEDIATE");
      cursor = db.query("SELECT * FROM cursor WHERE id=1").get() as Cursor;
      if (cursor.dev !== String(stat.dev) || cursor.ino !== String(stat.ino) || cursor.size > stat.size) return;
      ledger = await existingLedger(false);
    }
    const bytes = Buffer.alloc(Math.min(readLimit, Math.max(0, stat.size - cursor.offset)));
    const length = readSync(fd, bytes, 0, bytes.length, cursor.offset);
    const after = fstatSync(fd), live = lstatSync(value.transcript_path);
    if (length !== bytes.length || after.size < stat.size || live.dev !== stat.dev || live.ino !== stat.ino || realPath(value.transcript_path) !== transcript) return;
    let start = 0, stopReason: HookTranscriptProgress["stopReason"];
    const recordMetrics = { recordValidRecords: 0, recordBasisRecords: 0, recordUnverifiedRecords: 0 };
    // ponytail: the two-record cap is per native message.id within this scan only; no durable count.
    // A crash after staging but before cursor save has the summaries' duplicate window.
    // Upgrade to a msgid+ordinal receipt if the AC6 live week demonstrates duplicates.
    const recordCounts = new Map<string, number>(), recordDrops: Partial<Record<RecordDropReason, number>> = {};
    const dropRecord = (reason: RecordDropReason, count = 1) => { recordDrops[reason] = (recordDrops[reason] ?? 0) + count; };
    const workStart = performance.now();
    // The caller's deadline is read live (a caller may move it); the work budget only adds an earlier end after setup.
    const hardDue = () => performance.now() >= options.deadline;
    const budgetDue = () => options.workBudgetMs !== undefined && performance.now() - workStart >= options.workBudgetMs;
    let finishing = false; // #526: past the work budget, only the hard deadline ends the loop.
    const due = () => hardDue() || !finishing && budgetDue();
    while (start < length && !hardDue()) {
      if (!finishing && budgetDue()) { if (!options.finishSummaries) break; finishing = true; }
      const newline = bytes.indexOf(10, start);
      if (cursor.skipping) {
        start = newline < 0 ? length : newline + 1;
        if (newline >= 0) cursor.skipping = 0;
        continue;
      }
      if (newline < 0) {
        // ponytail: a JSONL line exceeding the invocation's 256 KiB ceiling is
        // lost, not buffered in memory/home. Upgrade with a bounded streaming extractor.
        if (start === 0 && length === HOOK_TRANSCRIPT_BYTES && stat.size - cursor.offset > length) {
          cursor.skipping = 1; start = length;
          appendMetrics(base, [{ at: new Date().toISOString(), kind: "hook", captureDrops: 1, captureDropReason: "transcript_line_bound" }]);
        }
        break;
      }
      let line: string;
      try { line = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start, newline)); }
      catch { start = newline + 1; continue; }
      let lineCwd = cwd;
      if (options.sourceCwdFromTranscript) {
        const sourceCwd = transcriptCwdFromLine(line);
        if (sourceCwd) try { lineCwd = realPath(sourceCwd); } catch { lineCwd = ""; }
      }
      // #526: Record staging keeps the work budget; the cursor stays before a genuine Record row for the next hook.
      // A summary that merely mentions "amem:" is not a Record source (transcriptRecords parses assistant rows only).
      // The one parse below feeds both this classification and the ordinary Record path, so they cannot disagree.
      let records: ReturnType<typeof transcriptRecords>;
      if (allowRecords && lineCwd && line.includes("amem:") && recordsEnabled(base, lineCwd)) {
        try { records = transcriptRecords(line, due); } catch { /* Malformed native JSON is not a record source. */ }
      }
      if (finishing && (records?.parsed.records.length ?? 0) > 0 || finishing && hardDue()) { stopReason = "deadline"; break; }
      // Privacy flags and policy metadata belong to the source row, not just its extracted text.
      const rowPolicy = lineCwd ? policyFor(lineCwd) : undefined;
      if (records && (!rowPolicy || options.sourceCwdFromTranscript && !records.cwd || !await rowPolicy.screen(JSON.parse(line))
        || options.sourceCwdFromTranscript && !await rowPolicy.screen({ transcript_path: transcript, cwd: lineCwd }))) {
        dropRecord("record_policy", Math.max(1, records.parsed.records.length)); records = undefined;
      }
      if (records && options.sourceCwdFromTranscript && lineCwd) options.onSourceCwd?.(lineCwd);
      let recordPublication: PendingHookCapture | undefined;
      if (records) {
        for (const [reason, count] of Object.entries(records.parsed.drops)) dropRecord(reason as RecordDropReason, count!);
        if (records.parsed.incomplete) { stopReason = "deadline"; break; }
        if (records.messageId && records.at) {
          const admitted = records.parsed.records.slice(0, Math.max(0, 2 - (recordCounts.get(records.messageId) ?? 0)));
          recordMetrics.recordValidRecords += admitted.length;
          recordMetrics.recordBasisRecords += admitted.filter(record => record.text.includes("basis:")).length;
          recordMetrics.recordUnverifiedRecords += admitted.filter(record => record.text.startsWith("?")).length;
        }
        if (records.messageId && records.at) for (const record of records.parsed.records) {
          const count = recordCounts.get(records.messageId) ?? 0;
          if (count >= 2) { dropRecord("record_count"); continue; }
          recordCounts.set(records.messageId, count + 1);
          if (due()) { stopReason = "deadline"; break; }
          const publish = () => stageTranscriptCapture({ agent: "claude", event: "Record", excerpt: record.line, paths: record.anchors,
            at: records!.at, session }, { cwd: lineCwd, base, policy: options.policy, deferAtCapacity: true }, undefined, dropRecord);
          try {
            let staged: PendingHookCapture | undefined;
            try { staged = await publish(); }
            catch (error) {
              if (!(error instanceof HookSpoolFull) || due() || !options.onBackpressure || !await options.onBackpressure() || due()) throw error;
              staged = await publish();
            }
            if (staged) recordPublication = staged;
          } catch (error) {
            if (error instanceof HookSpoolFull) { stopReason = "spool_full"; break; }
            throw error;
          }
        }
        if (stopReason) break;
      }
      let summary: ReturnType<typeof transcriptSummary>;
      try { summary = transcriptSummary(line); } catch { /* Malformed native JSON is not capture. */ }
      if (summary && (!rowPolicy || options.sourceCwdFromTranscript && (!summary.cwd || !lineCwd)
        || !await rowPolicy.screen(JSON.parse(line)) || options.sourceCwdFromTranscript && !await rowPolicy.screen({ transcript_path: transcript, cwd: lineCwd }))) summary = undefined;
      // Only an exact, previously staged summary can be skipped. The timestamp and the
      // forward position below still advance, and Records never consult this ledger.
      if (summary && summary.event !== "Title" && ledger?.matches(cursor.offset + start, bytes.subarray(start, newline + 1),
        session, hookCaptureScope(lineCwd, base))) summary = undefined;
      if (summary) {
        if (options.sourceCwdFromTranscript) options.onSourceCwd?.(lineCwd);
        const title = summary.event === "Title" ? hash(summary.text) : "";
        if (!title || title !== cursor.title) {
          try {
            let at = summary.at ?? cursor.at;
            if (!at) {
              // Native timestamps normally identify summaries. Untimed content retains its
              // first fallback across rotation, so an unchanged row cannot get a new receipt.
              const digest = hash(JSON.stringify([summary.event, summary.text, summary.subagent ?? false]));
              db.query("INSERT OR IGNORE INTO fallback VALUES (?,?)").run(digest, cursor.readAt);
              at = (db.query("SELECT at FROM fallback WHERE digest=?").get(digest) as { at: string }).at;
              if (!timestamp(at)) throw new Error("transcript cursor unavailable");
            }
            const publish = () => stageTranscriptCapture({ agent: "claude", event: summary!.event, excerpt: summary!.text, at, session,
              ...(summary!.subagent || typeof value.agent_id === "string" && value.agent_id.length > 0 ? { subagent: true } : {}) }, { cwd: lineCwd, base, policy: options.policy, deferAtCapacity: true }, summary!.event === "Title" ? `title:${cursor.offset + start}` : undefined);
            let staged: PendingHookCapture | undefined;
            try { staged = await publish(); }
            catch (error) {
              if (!(error instanceof HookSpoolFull) || due() || !options.onBackpressure || !await options.onBackpressure() || due()) throw error;
              staged = await publish(); // Same line/receipt, no second read or cursor advance on backpressure.
            }
            if (staged && title) cursor.title = title;
            // #526: past the work budget a final hook only stages; its final replay commits, as SessionEnd stage-first does.
            if (staged && !finishing) await options.onPublication?.(staged);
          } catch (error) {
            // Advance only through durable/refused rows; a full spool retries this line
            // after the ordinary hook worker drains earlier publications.
            if (error instanceof HookSpoolFull) { stopReason = "spool_full"; break; }
            throw error;
          }
        }
      }
      // Carry timestamps without parsing ordinary messages (including across invocation boundaries).
      const at = transcriptTimestamp(line); if (at) cursor.at = at;
      start = newline + 1;
      // Stage the whole row before optional replay. A slow replay must not restart
      // its first Record forever; the remaining durable publications replay later.
      if (recordPublication && !due()) await options.onPublication?.(recordPublication);
    }
    if (!stopReason && start < length && due()) stopReason = "deadline";
    if (!stopReason && cursor.offset + start < stat.size && length === readLimit) stopReason = "cap";
    if (Object.keys(recordDrops).length) appendMetrics(base, Object.entries(recordDrops).map(([reason, count]) => ({
      at: new Date().toISOString(), kind: "hook", captureDrops: count!, captureDropReason: reason as RecordDropReason,
    })));
    const offset = cursor.offset + start;
    let aheadDeferred: number | undefined;
    if (options.finishSummaries && !options.sourceCwdFromTranscript && stat.size - offset > HOOK_TRANSCRIPT_BYTES
      && mainSessionRow(value, value.session_id)) {
      const allow = options.allowAhead ?? (() => true);
      const late = () => budgetDue() || options.deadline - performance.now() < 5;
      if (stopReason === "deadline" || late()) aheadDeferred = 1;
      else if (stopReason === "spool_full" || !allow()) aheadDeferred = 2;
      else if (stopReason === "cap" && bytes.length === HOOK_TRANSCRIPT_BYTES) {
        const { stageAhead } = await import("./hook-transcript-ahead.ts");
        const result = await stageAhead({ path: value.transcript_path, sessionId: value.session_id, cwd, base, policy: options.policy,
          db, ledger, read: { fd, stat, offset, bytes }, allow, due: late, screen: raw => policy.screen(raw) });
        ledger = result.ledger;
        aheadDeferred = result.deferred;
      }
    }
    assertFormatFloor(base, "hook-spool");
    db.query("UPDATE cursor SET offset=?,dev=?,ino=?,size=?,title=?,at=?,skipping=? WHERE id=1").run(offset, String(stat.dev), String(stat.ino), stat.size, cursor.title, cursor.at, cursor.skipping);
    ledger?.save(offset);
    db.run("COMMIT");
    const progress: HookTranscriptProgress = { offset, ...recordMetrics, ...(stopReason ? { stopReason } : {}) };
    if (options.backlog && !options.sourceCwdFromTranscript) {
      // Compare the file snapshot with the last consumed native timestamp, never with hook wall time.
      progress.backlogBytes = stat.size - offset;
      if (aheadDeferred) progress.aheadDeferred = aheadDeferred;
      const ms = progress.backlogBytes ? Math.max(0, Math.floor(stat.mtimeMs) - Date.parse(cursor.at)) : 0;
      if (Number.isSafeInteger(ms)) progress.backlogMs = ms;
    }
    return progress;
  } finally {
    try { if (db) { try { db.run("ROLLBACK"); } catch { /* Already committed. */ } db.close(); } } finally { closeSync(fd); }
  }
}

export interface SiblingTranscriptScanOptions extends Omit<Options, "maxReadBytes" | "sourceCwdFromTranscript" | "onSourceCwd"> {
  timeRemaining: () => number; maxEntries?: number; maxFiles?: number; maxBytesPerFile?: number;
  onTruncated?: () => void; listing?: SiblingScanOptions["listing"];
}
/** Stop/SessionEnd recovery: each sibling uses its own transcript key and cursor transaction; busy or unsafe siblings are deferred. */
export async function scanSiblingTranscriptTails(input: unknown, options: SiblingTranscriptScanOptions): Promise<{ scanned: number; skipped: number; sourceCwds: string[] }> {
  const started = performance.now(), deadline = Math.min(options.deadline, started + 30);
  const remaining = () => Math.min(options.timeRemaining(), deadline - performance.now());
  const requestedBytes = options.maxBytesPerFile ?? 64 * 1024;
  if (!Number.isSafeInteger(requestedBytes) || requestedBytes < 1) return { scanned: 0, skipped: 0, sourceCwds: [] };
  const maxBytesPerFile = Math.min(requestedBytes, 64 * 1024);
  const transcripts = readSiblingTranscriptInputs(input, {
    ...(options.maxEntries !== undefined ? { maxEntries: options.maxEntries } : {}), maxFiles: options.maxFiles ?? PRIMARY_SIBLINGS, timeRemaining: remaining,
    ...(options.onTruncated ? { onTruncated: options.onTruncated } : {}), ...(options.listing ? { listing: options.listing } : {}),
  });
  const sourceCwds = new Set<string>();
  let scanned = 0, skipped = 0;
  for (const transcript of transcripts) {
    if (remaining() <= 0) break;
    try {
      const progress = await scanHookTranscriptTail(transcript, {
        ...options, deadline, maxReadBytes: maxBytesPerFile, sourceCwdFromTranscript: true,
        onSourceCwd: cwd => sourceCwds.add(cwd),
      });
      if (!progress || progress.stopReason === "unavailable") skipped++;
      else scanned++;
    } catch { skipped++; } // A held per-session BEGIN IMMEDIATE lock leaves this sibling for its owner.
  }
  return { scanned, skipped, sourceCwds: [...sourceCwds] };
}
