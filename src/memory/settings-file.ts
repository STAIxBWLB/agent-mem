/**
 * #1129 T5: the capture keys of the machine settings file (`<memoryHome()>/settings.json`), readable on the hook path. This
 * module imports nothing from the settings registry, which loads every defining module: the SessionStart and capture hooks
 * reach capture-windows.ts and must not pay for that. The registry imports the built-ins and ranges from here, so nothing is
 * copied, and `loadSettings` stays the one strict reader: it refuses an invalid file where a person runs a command.
 *
 * Here an invalid file (unreadable, a link, not an object, a capture key out of range, or a tool window longer than the
 * authored window) counts as unset for capture, as an oversized capture config already does on the hook path.
 */
import { join } from "node:path";
import { readPlain } from "./config.ts";

/** Built-in tool window (#1104). */
export const CAPTURE_DEFAULT_TOOL_RETENTION_DAYS = 14;
/** Built-in authored window (ruled option A, 2026-12-20). Candidates live 30 days plus a 7-day shown grace (#368). */
export const CAPTURE_SHORT_TERM_AUTHORED_DAYS = 45;
export const CAPTURE_DEFAULT_RETENTION_DAYS = CAPTURE_SHORT_TERM_AUTHORED_DAYS;
export const CAPTURE_DEFAULT_CAP_MB = 512;
/** `amem status` counts authored rows that age out within this many days. */
export const CAPTURE_AGE_OUT_NOTICE_DAYS = 7;

/** Ranges the registry declares for these keys and this reader enforces. */
export const CAPTURE_SETTING_RANGES = {
  "capture.tool_retention_days": { min: 1, max: 3650 },
  "capture.retention_days": { min: 1, max: 3650 },
  "capture.cap_mb": { min: 1, max: 1_048_576 },
  "capture.age_out_notice_days": { min: 1, max: 365 },
} as const;

export interface CaptureSettings {
  toolRetentionDays?: number;
  retentionDays?: number;
  capMb?: number;
  ageOutNoticeDays?: number;
  /** For the derived authored floor (#810, D3): candidate age and shown grace, when the file sets them. */
  candidateAgeDays?: number;
  shownGraceDays?: number;
}

const whole = (value: unknown, min: number, max: number): number | undefined | null =>
  value === undefined ? undefined : typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;

/** The capture keys of the settings file; `{}` when the file is missing or invalid. Never throws. */
export function readCaptureSettings(base: string): CaptureSettings {
  let raw: unknown;
  try { raw = readPlain(join(base, "settings.json"), "settings.json"); } catch { return {}; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const file = raw as Record<string, unknown>, out: CaptureSettings = {};
  const fields = [
    ["capture.tool_retention_days", "toolRetentionDays"], ["capture.retention_days", "retentionDays"],
    ["capture.cap_mb", "capMb"], ["capture.age_out_notice_days", "ageOutNoticeDays"],
  ] as const;
  for (const [key, field] of fields) {
    const value = whole(file[key], CAPTURE_SETTING_RANGES[key].min, CAPTURE_SETTING_RANGES[key].max);
    if (value === null) return {};
    if (value !== undefined) out[field] = value;
  }
  for (const [key, field] of [["candidates.age_days", "candidateAgeDays"], ["candidates.shown_grace_days", "shownGraceDays"]] as const) {
    const value = whole(file[key], 1, 3650);
    if (value === null) return {};
    if (value !== undefined) out[field] = value;
  }
  if (captureSetting(out, "toolRetentionDays") > captureSetting(out, "retentionDays")) return {};
  return out;
}

const BUILT_IN = { toolRetentionDays: CAPTURE_DEFAULT_TOOL_RETENTION_DAYS, retentionDays: CAPTURE_DEFAULT_RETENTION_DAYS, capMb: CAPTURE_DEFAULT_CAP_MB,
  ageOutNoticeDays: CAPTURE_AGE_OUT_NOTICE_DAYS } as const;
/**
 * The lowest two capture layers in one place: the settings file's value, else the built-in. Capture readers put the capture
 * files and amem.config.json above this, so no reader names a built-in constant (settings-coverage.test.ts).
 */
export function captureSetting(settings: CaptureSettings, field: keyof typeof BUILT_IN): number { return settings[field] ?? BUILT_IN[field]; }
