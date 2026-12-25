import { parseRecordLines } from "./hook-record.ts";
import type { CaptureRow, CaptureStore } from "./memory/capture.ts";
import { configuredPolicyOptions } from "./memory/config.ts";
import { createStandalonePolicy, type StandalonePolicyOptions } from "./memory/policy.ts";
import { BRIEF_CACHE_BYTES, cleanLegacyCaptureTemps, pendingBriefEvictions, writeBriefCache, type BriefCache, type BriefCacheRow } from "./brief-cache.ts";

const flatten = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
/** Bound display values only after complete-row policy; flatten controls before serialization. */
export function displayText(text: string, maximum: number): { text: string; partial: boolean } {
  const flattened = flatten(text);
  let out = "", bytes = 0;
  for (const character of flattened) {
    const size = Buffer.byteLength(character);
    if (bytes + size > maximum) return { text: out, partial: true };
    out += character; bytes += size;
  }
  return { text: out, partial: flattened !== text };
}

export const captureLine = (data: unknown) => JSON.stringify({ section: "capture", evidence: false, data });
const excerptBytes = (event: string) => event === "Recap" ? 480 : 240;
let graphemes: Intl.Segmenter | undefined;

/** Only the terminal display retains the two Unicode join controls. */
export const flattenRecapControls = (text: string) => text.replace(/(?!\p{Join_Control})[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");

/** Restore joiners only inside the screened model prefix. Segment the whole
 * display source so a model cut inside a joined cluster drops that cluster. */
export function recapDisplayExcerpt(source: string, fitted: string, event: string): string {
  if (!/\p{Join_Control}/u.test(source)) return fitted;
  const text = flattenRecapControls(source);
  // Each retained joiner occupies one UTF-16 unit, just like its model space.
  if (!flatten(text).startsWith(fitted)) return "";
  graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let end = 0, remaining = excerptBytes(event);
  for (const { segment } of graphemes.segment(text)) {
    if (end + segment.length > fitted.length) break;
    remaining -= Buffer.byteLength(segment);
    if (remaining < 0) break;
    end += segment.length;
  }
  return text.slice(0, end);
}

/** Fit only the native summary excerpt. The caller validates and screens the source and
 * canonical data before this step and screens any changed projection before display. */
export function fitSummaryProjection(data: unknown, sourceText: string, maxLineBytes: number) {
  const fields = data as { event: string; excerpt: string };
  const fixed = Buffer.byteLength(captureLine({ ...fields, excerpt: "" }));
  let encoded = maxLineBytes - fixed, raw = excerptBytes(fields.event);
  if (encoded <= 0) return;
  // Segment before either cut. The cached excerpt may already end partway through
  // a cluster. Flattening includes format controls such as an emoji joiner.
  const text = flatten(sourceText);
  if (text === fields.excerpt && text.trim() && !/\p{Cs}/u.test(text) && Buffer.byteLength(captureLine(data)) <= maxLineBytes) return data;
  graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let end = 0;
  for (const { segment } of graphemes.segment(text)) {
    const bytes = Buffer.byteLength(segment);
    if (bytes > raw || /\p{Cs}/u.test(segment)) break;
    const escaped = Buffer.byteLength(JSON.stringify(segment)) - 2;
    if (escaped > encoded) break;
    raw -= bytes;
    encoded -= escaped;
    end += segment.length;
  }
  const excerpt = text.slice(0, end);
  if (!excerpt.trim()) return;
  return excerpt === fields.excerpt ? data : { ...fields, excerpt };
}

export function captureDisplay(row: CaptureRow): { data: unknown; partial: boolean } {
  const excerpt = displayText(row.excerpt, excerptBytes(row.event)), event = displayText(row.event, 64);
  const paths = row.paths.slice(0, 2).map(path => displayText(path, 80));
  return { data: { id: row.id, at: row.at, event: event.text, paths: paths.map(path => path.text), excerpt: excerpt.text },
    partial: excerpt.partial || event.partial || row.paths.length > paths.length || paths.some(path => path.partial) };
}

/** Three newest summary-bearing sessions; prefer each session's newest Recap over its Compact. */
export function selectBriefSummaries(rows: readonly CaptureRow[], maximumSessions = 3): CaptureRow[] {
  const sessions = new Map<string, { latest: CaptureRow; recap?: CaptureRow; compact?: CaptureRow }>();
  const newer = (left: CaptureRow, right: CaptureRow) => left.at > right.at || left.at === right.at && left.id > right.id;
  for (const row of rows) {
    if (row.event !== "Recap" && row.event !== "Compact") continue;
    const key = row.session ? `session:${row.session}` : `row:${row.id}`;
    let group = sessions.get(key);
    if (!group) { group = { latest: row }; sessions.set(key, group); }
    else if (newer(row, group.latest)) group.latest = row;
    if (row.event === "Recap" && (!group.recap || newer(row, group.recap))) group.recap = row;
    if (row.event === "Compact" && (!group.compact || newer(row, group.compact))) group.compact = row;
  }
  return [...sessions.values()].sort((a, b) => newer(a.latest, b.latest) ? -1 : newer(b.latest, a.latest) ? 1 : 0)
    .slice(0, maximumSessions).map(group => group.recap ?? group.compact).filter((row): row is CaptureRow => !!row);
}
/** The newest Compact a Recap's session keeps after the Recap ages out; an older one leaves the window first. */
function newerCompact(rows: readonly CaptureRow[], recap: CaptureRow): CaptureRow | undefined {
  if (!recap.session) return undefined;
  return rows.filter(row => row.event === "Compact" && row.session === recap.session && row.at > recap.at)
    .sort((a, b) => a.at === b.at ? b.id - a.id : a.at > b.at ? -1 : 1)[0];
}
/** Preserve #313 whole canonical Records before summaries. */
export function recordDisplay(row: CaptureRow): { data: unknown; partial: boolean } | undefined {
  const parsed = parseRecordLines(row.excerpt), record = parsed.records[0];
  if (!record || parsed.records.length !== 1 || Object.keys(parsed.drops).length || record.line !== row.excerpt
    || JSON.stringify(record.anchors) !== JSON.stringify(row.paths)) return;
  return { data: { event: "Record", paths: record.anchors, excerpt: record.line }, partial: false };
}

export interface CaptureBriefOptions { base: string; project: string; cwd: string; builtThrough: number; policy?: StandalonePolicyOptions }
/** Reuse the library's #201 summary query, full-row screen, recap-first session selection and display. */
export function buildCaptureBriefCache(store: CaptureStore, options: CaptureBriefOptions): void {
  if (options.policy?.host) throw new Error("prebuilt capture requires synchronous standalone screening");
  const policy = createStandalonePolicy(configuredPolicyOptions(options.base, options.cwd, options.policy));
  store.withBriefCaptureSnapshot((summaries, builtThrough) => {
    const records = store.readBriefRecords(), recordRows: BriefCacheRow[] = [], summaryRows: BriefCacheRow[] = [];
    const watermark = Math.max(options.builtThrough, builtThrough);
    let partial = summaries.partial || records.partial, count = 0;
    let storedBytes = Buffer.byteLength(JSON.stringify({ schema: "agent-mem.brief-cache/v1", project: options.project,
      section: "capture", builtThrough: watermark, partial: false, captureSelection: 2, rows: [] })) + 1;
    const keep = (target: BriefCacheRow[], source: CaptureRow, shown: { data: unknown; partial: boolean }) => {
      const row = { source, ...shown }, bytes = Buffer.byteLength(JSON.stringify(row)) + (count ? 1 : 0);
      // An escaped summary can fit after display-time shortening. Records must fit whole.
      if ((target === recordRows && Buffer.byteLength(captureLine(shown.data)) > 768)
        || storedBytes + bytes > BRIEF_CACHE_BYTES) { partial = true; return false; }
      target.push(row); count++; storedBytes += bytes; partial ||= shown.partial; return true;
    };
    // Screen complete candidates before grouping so a refused Recap can fall back to its session's Compact.
    const screenedSummaries: CaptureRow[] = [];
    for (const source of summaries.rows) {
      if (source.project !== options.project || source.subagent === true || !policy.screenStandalone(source)) continue;
      if (!policy.screenStandalone(captureDisplay(source).data)) continue;
      screenedSummaries.push(source);
    }
    for (const source of selectBriefSummaries(screenedSummaries)) {
      const shown = captureDisplay(source);
      if (!policy.screenStandalone(shown.data)) continue;
      keep(summaryRows, source, shown);
    }
    let selectedRecords = 0;
    for (const source of records.rows) {
      if (source.project !== options.project || source.subagent === true) continue;
      if (selectedRecords >= 5) { partial = true; break; }
      if (!policy.screenStandalone(source)) continue;
      const shown = recordDisplay(source);
      if (!shown || !policy.screenStandalone(shown.data)) continue;
      if (keep(recordRows, source, shown)) selectedRecords++;
    }
    const binding = { directory: store.dir, project: options.project, section: "capture" as const };
    const cache: BriefCache = {
      schema: "agent-mem.brief-cache/v1", project: options.project, section: "capture", builtThrough: watermark, partial,
      rows: [...recordRows, ...summaryRows],
    };
    // #1121: fallbacks come last and only into free space, so they never displace a row, and only into the selection-2 file.
    const own = summaries.rows.filter(row => row.project === options.project && row.subagent !== true);
    const withFallback = summaryRows.map((row): BriefCacheRow => {
      const source = row.source as CaptureRow;
      if (source.event !== "Recap") return row;
      const compact = newerCompact(screenedSummaries, source);
      if (!compact && newerCompact(own, source)) return row;   // refused by policy: unknown to the reader, never "none"
      const fallback = compact ? { source: compact, ...captureDisplay(compact) } : null;
      const bytes = Buffer.byteLength(JSON.stringify({ fallback })) - 1;   // the braces become one comma
      if (storedBytes + bytes > BRIEF_CACHE_BYTES) return row;
      storedBytes += bytes;
      return { ...row, fallback };
    });
    // The selection-2 path is isolated from older writers; the shared path remains usable by N-1 readers.
    writeBriefCache(binding, { ...cache, rows: [...recordRows, ...withFallback], captureSelection: 2 }, 2);
    writeBriefCache(binding, cache);
    cleanLegacyCaptureTemps(store.dir);
  });
  pendingBriefEvictions.delete(store);
}

/** Cache files are untrusted derived data: require the same project and canonical summary display. */
export function validCachedCapture(row: BriefCacheRow, project: string): boolean {
  const source = row.source as CaptureRow | null;
  if (!source || source.project !== project || source.subagent === true || !["Record", "Recap", "Compact"].includes(source.event)
    || !Number.isSafeInteger(source.id) || source.id < 1 || typeof source.at !== "string" || !Number.isFinite(Date.parse(source.at))
    || typeof source.excerpt !== "string" || !Array.isArray(source.paths) || source.paths.some(value => typeof value !== "string")) return false;
  const shown = source.event === "Record" ? recordDisplay(source) : captureDisplay(source);
  return !!shown && JSON.stringify(shown.data) === JSON.stringify(row.data) && shown.partial === row.partial;
}
