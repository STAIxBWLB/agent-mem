import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJSON } from "./generation.ts";
import { PLAN_ID, plansDir, privatePlansDir } from "./vault-plan-store.ts";
import { VaultPromoteRefusal } from "./vmem-client.ts";

/**
 * #1165 T3/T4: what a confirm did, one private record per plan. It is written before and after every vmem confirm, so an interrupted run can
 * be read back. It holds full IDs, phases, times, digests, states and vmem's issue codes: never note text, a title or a path.
 */
export type VaultFieldState = "ok" | "failed" | "not-expected" | "unknown";
export type VaultResultState = "done" | "already-linked" | "partial" | "refused" | "changed" | "failed" | "unknown" | "not-started";
/** pending: nothing was sent to vmem, or vmem said it wrote nothing. confirming: sent, no answer recorded. confirmed: answered. verified: read back once. */
export type VaultResultPhase = "pending" | "confirming" | "confirmed" | "verified";
export interface VaultResultItem {
  id: string; phase: VaultResultPhase; state: VaultResultState; startedAt?: string;
  /** The exact entry that was sent. */ rowHash?: string;
  /** The hash vmem's receipt gave the note, or that a linked note had. */ noteHash?: string;
  note?: VaultFieldState; link?: VaultFieldState; log?: VaultFieldState; codes?: string[];
}
export interface VaultResultRecord { schema: "agent-mem.vault-result/v1"; planId: string; updatedAt: string; items: VaultResultItem[] }
const MAX_BYTES = 64 * 1024;
const PHASES = ["pending", "confirming", "confirmed", "verified"], STATES = ["done", "already-linked", "partial", "refused", "changed", "failed", "unknown", "not-started"], FIELDS = [undefined, "ok", "failed", "not-expected", "unknown"];
const hex = (value: unknown, size: number) => typeof value === "string" && new RegExp(`^[a-f0-9]{${size}}$`).test(value);
const resultFile = (base: string, id: string) => join(plansDir(base), `${id}.result.json`);

function valid(value: VaultResultRecord, id: string): boolean {
  return value?.schema === "agent-mem.vault-result/v1" && value.planId === id && Number.isFinite(Date.parse(value.updatedAt)) && Array.isArray(value.items) && value.items.every(item =>
    hex(item?.id, 32) && PHASES.includes(item.phase) && STATES.includes(item.state) && FIELDS.includes(item.note) && FIELDS.includes(item.link) && FIELDS.includes(item.log)
    && (item.noteHash === undefined || hex(item.noteHash, 64)) && (item.rowHash === undefined || typeof item.rowHash === "string"));
}
/** Undefined when the plan was never confirmed. An unreadable record is refused: it may hide a write that was already sent. */
export function readVaultResult(base: string, id: string): VaultResultRecord | undefined {
  if (!PLAN_ID.test(id) || !privatePlansDir(plansDir(base))) return undefined;
  const file = resultFile(base, id), stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  try {
    const value = stat.isFile() && stat.size <= MAX_BYTES ? JSON.parse(readFileSync(file, "utf8")) as VaultResultRecord : undefined;
    if (value && valid(value, id)) return value;
  } catch { /* refused below */ }
  throw new VaultPromoteRefusal(`The saved result of ${id} cannot be read, so it is unknown whether notes were written. Check the notes with vmem log grep and amem vault-candidates, then make a new plan for those that are still listed.`);
}
/** Whether vmem may have been asked to write any item of this record. */
export const sentBefore = (record: VaultResultRecord): boolean => record.items.some(item => item.phase !== "pending");
/** Whether an earlier confirm of this plan may have asked vmem to write. Only reads; a record that cannot be read is unknown, never "none". */
export function earlierVaultWrite(base: string, id: string): "none" | "sent" | "unknown" {
  try { const record = readVaultResult(base, id); return record && sentBefore(record) ? "sent" : "none"; } catch { return "unknown"; }
}
/** Replaced as a whole and flushed: after a crash the file holds the old record or the new one. */
export function saveVaultResult(base: string, record: VaultResultRecord): void {
  const dir = plansDir(base), file = resultFile(base, record.planId), temp = join(dir, `${record.planId}.result.${randomBytes(4).toString("hex")}.tmp`);
  if (!privatePlansDir(dir)) throw new VaultPromoteRefusal("The vault-plans directory in the memory home is missing. Make a new plan with amem vault-promote --select.");
  const fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, canonicalJSON(record) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, file);
  const parent = openSync(dir, "r");
  try { fsyncSync(parent); } finally { closeSync(parent); }
}
