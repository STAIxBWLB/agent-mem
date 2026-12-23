import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJSON, hashJSON } from "./generation.ts";
import { VaultPromoteRefusal } from "./vmem-client.ts";

/**
 * #1165 D1: one private, machine-local record per vault-promote plan. It holds full note IDs, values the caller chose and digests.
 * The chosen values include the existing note named for a link, which can be a vault path. It never holds note text, a note title or a
 * path taken from vmem's output. An expired record stays on disk until the next plan is saved, and purge does not visit this directory.
 */
export interface VaultPlanValues { domain?: string; topics?: string[]; type?: string; stem?: string; logProject?: string; linkTo?: string }
export interface StoredVaultPlanItem { id: string; project: string; values: VaultPlanValues; state: "ready" | "already-linked"; action: "create" | "link"; contentDigest: string }
export interface VaultPlanBody {
  schema: "agent-mem.vault-plan/v1"; nonce: string; createdAt: string; expiresAt: string; vmemVersion: string;
  vault: { id: string; rootDigest: string; policyDigest: string }; items: StoredVaultPlanItem[];
}
export const VAULT_PLAN_MAX_AGE_MS = 3600_000;
const MAX_BYTES = 64 * 1024, NAME = /^vp-[a-f0-9]{12}\.json$/, ID = /^vp-[a-f0-9]{12}$/;
const plansDir = (base: string) => join(base, "vault-plans");
const planId = (body: VaultPlanBody) => `vp-${hashJSON(body).slice(0, 12)}`;

/** One hour, or the next local midnight if sooner: vmem's previewed text contains the local date. */
export function vaultPlanExpiry(now: number): number {
  const midnight = new Date(now); midnight.setHours(24, 0, 0, 0);
  return Math.min(now + VAULT_PLAN_MAX_AGE_MS, midnight.getTime());
}

function privateDir(dir: string): boolean {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new VaultPromoteRefusal("The vault-plans directory in the memory home is not a private directory of this user. Inspect it, then run amem vault-promote again.");
  return true;
}
function readBody(file: string): VaultPlanBody | undefined {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return undefined;
    const body = JSON.parse(readFileSync(file, "utf8")) as VaultPlanBody;
    return body?.schema === "agent-mem.vault-plan/v1" && Number.isFinite(Date.parse(body.expiresAt)) && Array.isArray(body.items) ? body : undefined;
  } catch { return undefined; }
}

export interface PreparedVaultPlan { id: string; bytes: string }
/** The plan and its ID in memory, so the whole report can be screened before anything is written. */
export function prepareVaultPlan(input: Omit<VaultPlanBody, "schema" | "nonce">): PreparedVaultPlan {
  const body: VaultPlanBody = { schema: "agent-mem.vault-plan/v1", nonce: randomBytes(16).toString("hex"), ...input };
  const bytes = canonicalJSON(body) + "\n";
  if (Buffer.byteLength(bytes) > MAX_BYTES) throw new VaultPromoteRefusal("The plan is too large to save. Select fewer notes with amem vault-promote --select.");
  return { id: planId(body), bytes };
}
export function saveVaultPlan(base: string, plan: PreparedVaultPlan): void {
  const dir = plansDir(base);
  mkdirSync(dir, { recursive: true, mode: 0o700 }); privateDir(dir);
  writeFileSync(join(dir, `${plan.id}.json`), plan.bytes, { mode: 0o600, flag: "wx" });
}

/** The exact plan that was saved, or a refusal. The ID is recomputed, so an edited record is never accepted. */
export function readVaultPlan(base: string, id: string, now: number): VaultPlanBody {
  const dir = plansDir(base), body = ID.test(id) && privateDir(dir) ? readBody(join(dir, `${id}.json`)) : undefined;
  if (!body || planId(body) !== id) throw new VaultPromoteRefusal("No such vault plan, or it was changed. Make a new one with amem vault-promote --select.");
  if (now >= Date.parse(body.expiresAt) || now < Date.parse(body.createdAt)) throw new VaultPromoteRefusal("This vault plan has expired. Make a new one with amem vault-promote --select.");
  return body;
}

/** Remove expired plans, and unreadable ones after a day. Only exact plan file names are ever touched. */
export function expireVaultPlans(base: string, now: number): void {
  const dir = plansDir(base);
  if (!privateDir(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!NAME.test(name)) continue;
    const file = join(dir, name), body = readBody(file);
    try { if (body ? now >= Date.parse(body.expiresAt) : now - lstatSync(file).mtimeMs > 24 * 3600_000) unlinkSync(file); } catch { /* another run removed it */ }
  }
}
