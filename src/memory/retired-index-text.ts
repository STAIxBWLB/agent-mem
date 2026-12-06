import type { RetiredIndexReport } from "./retired-indexes.ts";

export function retiredIndexLines(report: RetiredIndexReport | undefined): string[] {
  if (!report) return [];
  return [
    `Retired index files eligible: ${report.files} (${report.bytes} bytes).${report.files ? " Run amem gc to preview cleanup." : ""}`,
    ...report.notices.map(row => `Retired index inventory: ${row.cause}. Run ${row.next}.`),
  ];
}
