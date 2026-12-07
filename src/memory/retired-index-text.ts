import type { RetiredIndexReport } from "./retired-indexes.ts";

const REMEDY: Record<RetiredIndexReport["notices"][number]["cause"], string> = {
  "missing-floor": "Review the writer inventory before raising the floor.",
  "unproved-floor": "Restore a readable floor record or upgrade a reader below its floor.",
  "pending-purge": "Resolve the pending local purge before cleanup.",
  "path-unavailable": "Check ownership, permissions and links on the index paths.",
  "unexpected-sidecar": "Inspect the extra SQLite sidecar before retrying.",
  "changed-or-unreadable": "Recheck the file list and permissions before confirming again.",
};

export function retiredIndexNotice(row: RetiredIndexReport["notices"][number]): string {
  return `Retired indexes: ${row.cause}. ${REMEDY[row.cause]} Run ${row.next}.`;
}

export function retiredIndexLines(report: RetiredIndexReport | undefined): string[] {
  if (!report) return [];
  return [
    `Retired index files eligible: ${report.files} (${report.bytes} bytes).${report.files ? " Run amem gc to preview cleanup." : ""}`,
    ...report.notices.map(retiredIndexNotice),
  ];
}
