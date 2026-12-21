import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { MetricSample } from "./metrics.ts";
import { hookSettings, lazyModule } from "./lazy-module.ts";

export const RECORD_VARIANTS_FILE = "record-variants.jsonl";
export const RECORD_VARIANTS_MAX_BYTES = 4 * 1024 * 1024;
export const RECORD_VARIANTS_DAYS = 8;
const DAY = 86400_000, ROW_BYTES = 1024;
const trimmer = lazyModule(() => require("./record-variant-trim.ts") as typeof import("./record-variant-trim.ts"));
const FIELDS = ["recordEnabled", "recordSessions", "recordTurns", "recordTurnsWithRecords", "recordScanIncomplete", "recordValidRecords", "recordBasisRecords", "recordUnverifiedRecords", "recordInstructionInvalid", "recordInstructionEmitted", "recordBriefBytes", "recordInstructionBytes", "recordInstructionEstimatedTokens"] as const;
type Event = "SessionStart" | "Stop" | "SessionEnd";
export interface JournalRow { at: string; event: Event; variant: "a" | "b"; capTrimmed?: number; [key: string]: string | number | undefined }
export function row(value: unknown): JournalRow | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const input = value as Record<string, unknown>;
  if (typeof input.at !== "string" || !Number.isFinite(Date.parse(input.at)) || !["SessionStart", "Stop", "SessionEnd"].includes(input.event as string) || input.variant !== "a" && input.variant !== "b") return;
  if (new Date(Date.parse(input.at)).toISOString() !== input.at) return;
  const out: JournalRow = { at: input.at, event: input.event as Event, variant: input.variant };
  for (const key of [...FIELDS, "capTrimmed", "trimmed"] as const) if (Number.isSafeInteger(input[key]) && (input[key] as number) >= 0) out[key] = input[key] as number;
  return out;
}
/** One short append per hook. Only explicit numeric fields survive; failures never change a hook outcome. */
export function appendRecordVariant(base: string, event: string, sample: MetricSample, now = Date.now()): void {
  if (!["SessionStart", "Stop", "SessionEnd"].includes(event) || sample.recordVariant !== "a" && sample.recordVariant !== "b") return;
  let fd: number | undefined;
  try {
    mkdirSync(base, { recursive: true, mode: 0o700 });
    fd = openSync(join(base, RECORD_VARIANTS_FILE), constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || typeof process.getuid === "function" && stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0) return;
    const out = row({ ...sample, at: new Date(now).toISOString(), event, variant: sample.recordVariant })!;
    const line = JSON.stringify(out) + "\n";
    if (Buffer.byteLength(line) > ROW_BYTES) return;
    writeSync(fd, line); // One short O_APPEND write; ordinary calls never read the tail or rewrite.
    const after = fstatSync(fd);
    const probe = Buffer.alloc(Math.min(after.size, ROW_BYTES));
    const length = readSync(fd, probe, 0, probe.length, 0);
    const setting = hookSettings(base), maxBytes = setting("record_variants.max_bytes", RECORD_VARIANTS_MAX_BYTES), days = setting("record_variants.days", RECORD_VARIANTS_DAYS);
    let ageTrim = false;
    try {
      const first = row(JSON.parse(probe.subarray(0, length).toString("utf8").split("\n")[0]!));
      ageTrim = !!first && Date.parse(first.at) < now - (days + 1) * DAY;
    } catch { /* No date evidence: only the size trigger can trim it. */ }
    if (ageTrim || after.size >= maxBytes) trimmer().trimRecordVariants(base, fd, after.size, now - days * DAY, maxBytes);
  } catch { /* Metrics never deny a tool or disclose the input. */ }
  finally { if (fd !== undefined) try { closeSync(fd); } catch { /* Fail open. */ } }
}
