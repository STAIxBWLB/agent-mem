/** #871: the text form of `amem alias compare`; the same fields as its --json, and no note bodies. */
import type { CompareCount, ProjectKeyComparison, ShownProjectKeySide } from "./project-compare.ts";

const count = (value: CompareCount) => typeof value === "number" ? String(value) : value;
function side(label: string, s: ShownProjectKeySide): string[] {
  const state = s.ownState === s.state ? s.state : `${s.state} (own ${s.ownState})`;
  return [
    `${label}: ${s.key}`,
    `  canonical: ${s.canonical}${s.canonical === s.key || s.aliasesIn === "unavailable" ? "" : " (alias)"}`,
    `  aliases onto it: ${s.aliasesIn === "unavailable" ? s.aliasesIn : s.aliasesIn.length ? s.aliasesIn.join(", ") : "none"}`,
    `  folder: ${s.folder ? "present" : "absent"}  lifecycle: ${state}  placement: ${s.placement}`,
    `  curated notes: ${count(s.curated)}  capture rows: ${count(s.capture)}`,
  ];
}
export function projectComparisonText(c: ProjectKeyComparison): string {
  return [
    ...side("old", c.old), ...side("new", c.new),
    `joined: ${c.joined === "unavailable" ? c.joined : c.joined ? "yes" : "no"}`,
    `outcome: ${c.outcome}`,
    `conflicts: ${c.conflicts.length ? c.conflicts.join(", ") : "none"}`,
    `effect: ${c.effect}`,
    `next: ${c.next.reason}`,
    ...c.next.commands.map(command => `  ${command}`),
  ].join("\n");
}
