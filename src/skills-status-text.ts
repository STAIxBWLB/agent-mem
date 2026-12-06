import type { SkillsStatusReport } from "./skills-status.ts";

/** #822: plain table for `amem skills status`; JSON keeps every field. */
export function skillsStatusText(report: SkillsStatusReport): string {
  const lines = [`amem skills status (package ${report.packageVersion}${report.workspace ? `, workspace ${report.workspace}` : ""})`,
    "HOST   SCOPE    NAME           OWNER        VERSION   REPAIR / NOTE"];
  for (const row of report.rows) {
    const tail = [row.repair, row.note].filter(Boolean).join(" / ");
    lines.push(`${row.host.padEnd(6)} ${row.scope.padEnd(8)} ${row.name.padEnd(14)} ${(row.owner + (row.ownerEvidence === "inferred" ? "?" : "")).padEnd(12)} ${(row.version ?? "-").padEnd(9)} ${tail}`.trimEnd());
  }
  const roots = [...new Map(report.rows.filter(row => row.linkedRoot).map(row => [row.linkedRoot!.path, row.linkedRoot!])).values()];
  for (const link of roots) lines.push(`linked root: ${link.path} -> ${link.target || "(unresolved)"}`);
  return lines.join("\n");
}
