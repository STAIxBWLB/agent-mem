/** The rare retention rewrite of the Record variant journal, loaded only when a trim is due so ordinary hooks never parse it (#729). */
import { closeSync, constants, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { RECORD_VARIANTS_FILE, row, type JournalRow } from "./record-variant-log.ts";

function readTail(fd: number, size: number, maxBytes: number): string {
  const start = Math.max(0, size - maxBytes), bytes = Buffer.alloc(Math.min(size, maxBytes));
  const length = readSync(fd, bytes, 0, bytes.length, start);
  let text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
  if (start) text = text.slice(text.indexOf("\n") + 1);
  return text;
}
/**
 * ponytail: bounded observational retention may lose concurrent appends/competing trims
 * between snapshot and rename. An already-open old fd appends to the unlinked inode:
 * its line is lost, not misplaced. Each hook opens/closes its fd, so this window is one write.
 * Readers see a whole file.
 * Upgrade: coordinate append and trim under one lock, or use dated per-day files.
 * Count observed trim markers, never infer a number of lost observations.
 */
export function trimRecordVariants(base: string, fd: number, size: number, cutoff: number, maxBytes: number): void {
  const rows: JournalRow[] = [];
  for (const line of readTail(fd, size, maxBytes).split("\n")) {
    if (!line) continue;
    try { const parsed = row(JSON.parse(line)); if (parsed && Date.parse(parsed.at) >= cutoff) rows.push(parsed); } catch { /* Malformed observations are not zeros. */ }
  }
  if (!rows.length) return;
  rows[rows.length - 1]!.trimmed = 1;
  let encoded = rows.map(value => JSON.stringify(value) + "\n");
  let bytes = encoded.reduce((sum, line) => sum + Buffer.byteLength(line), 0), from = 0;
  const capacityTrim = size >= maxBytes;
  const byteTarget = capacityTrim ? Math.floor(maxBytes * 3 / 4) : maxBytes;
  while (from < encoded.length && bytes + 32 > byteTarget) bytes -= Buffer.byteLength(encoded[from++]!);
  if (from || capacityTrim) {
    rows[rows.length - 1]!.capTrimmed = 1;
    encoded[encoded.length - 1] = JSON.stringify(rows[rows.length - 1]) + "\n";
  }
  const kept = encoded.slice(from).join("");
  const temporary = join(base, `${RECORD_VARIANTS_FILE}.tmp-${randomUUID()}`);
  let target: number | undefined;
  try {
    target = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    writeFileSync(target, kept); closeSync(target); target = undefined;
    renameSync(temporary, join(base, RECORD_VARIANTS_FILE));
  } finally {
    if (target !== undefined) closeSync(target);
    try { unlinkSync(temporary); } catch { /* Renamed or not created. */ }
  }
}
