import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { amemReaderVersion } from "../src/memory/formats.ts";
import { exportProject } from "../src/memory/project-export.ts";
import { planPurge } from "../src/memory/purge-plan.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { migrate } from "../src/memory/migrate.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { syncMemory } from "../src/memory/sync.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { prepareVaultPlan, saveVaultPlan } from "../src/memory/vault-plan-store.ts";
import { placementActivationFixture } from "./fakes/sync-placement-activation.ts";
import { createPlacementInspectionFixture, inspectionNote } from "./fakes/sync-placement-inspection.ts";

// #1165: `vault-plans/` is a new directory in the memory home. No other command may stage, copy or refuse because of it.
const cleanup: (() => void)[] = [], prior = process.env.AMEM_HOME;
afterEach(() => { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; for (const fn of cleanup.splice(0).reverse()) fn(); });
const MARK = "vaultplanmarker";
function plant(base: string, id = "a".repeat(32)): () => string {
  const plan = prepareVaultPlan({ createdAt: "2026-12-23T03:00:00.000Z", expiresAt: "2026-12-23T04:00:00.000Z", vmemVersion: "0.26.2", vault: { id: MARK, rootDigest: "b".repeat(64), policyDigest: "c".repeat(64) },
    items: [{ id, project: "synthetic/project", values: { domain: "research", topics: ["pipelines"], logProject: "-" }, state: "ready", action: "create", contentDigest: "d".repeat(64) }] });
  saveVaultPlan(base, plan);
  return () => readFileSync(join(base, "vault-plans", `${plan.id}.json`), "utf8");
}
function rig() {
  const root = mkdtempSync(join(tmpdir(), "amem-1165-home-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, "memory"), project = memoryProjectKey(root), store = new MemoryStore({ memoryDir: base, deferPromotions: true });
  store.note({ op: "note", project, scope: "shared", tier: "long", kind: "decision", peer: "person", source: "person", text: "Keep the portable format.", about: [] });
  process.env.AMEM_HOME = base;
  return { root, base, project, store };
}

test("sync stages no vault plan", async () => {
  const f = rig(), remote = join(f.root, "remote.git"); cleanup.push(() => f.store.close());
  execFileSync("git", ["init", "-q", "--bare", remote]);
  const read = plant(f.base), before = read();
  const result = await syncMemory(f.store, { remote });
  expect(result.ok).toBe(true);
  const files = execFileSync("git", ["-C", remote, "log", "--all", "--name-only", "--format="], { encoding: "utf8" });
  expect(files).toContain("log/"); expect(files).not.toContain("vault-plans"); expect(read()).toBe(before);
}, 30_000);

test("project export, doctor and prune give the same result with a vault plan present", async () => {
  const f = rig(); f.store.close();
  await migrate({ memoryDir: f.base, mode: "apply", generation: "a".repeat(32), authorizedPerson: true, tty: true });
  const context = { cwd: f.root, env: { HOME: f.root }, stdinTTY: false };
  const look = async (name: string) => {
    const bundle = await exportProject(f.base, f.project, { to: join(f.root, name) });
    const doctor = JSON.parse(await runCli(["doctor", "--json"], context)), prune = JSON.parse(await runCli(["prune", "--dry-run", "--cutoff", "2026-01-01T00:00:00.000Z", "--json"], context));
    return { counts: bundle.counts, bytes: readFileSync(bundle.file, "utf8"), doctor, prune };
  };
  await look("warm"); // the first run may create derived indexes
  const without = await look("without"), read = plant(f.base), before = read(), present = await look("with");
  expect(present.counts).toEqual(without.counts);
  const statuses = (report: { status: string; sections: Record<string, { status: string }> }) => [report.status, Object.entries(report.sections).map(([name, section]) => [name, section.status])];
  expect(statuses(present.doctor)).toEqual(statuses(without.doctor)); expect(present.doctor.sections.duplicates).toEqual(without.doctor.sections.duplicates);
  expect(present.prune.schema).toBe("agent-mem.prune-plan/v1");
  for (const key of ["generation", "selectorRevision", "rows", "counts", "hasMore"]) expect(present.prune[key], key).toEqual(without.prune[key]);
  for (const value of [present.bytes, JSON.stringify(present.doctor), JSON.stringify(present.prune)]) { expect(value).not.toContain(MARK); expect(value).not.toContain("vault-plans"); }
  expect(read()).toBe(before);
}, 60_000);

test("purge previews and confirms the same with a vault plan present, and the plan holds no note text", async () => {
  const f = await createPlacementInspectionFixture({ seed: (store, project) => ({ target: store.note(inspectionNote("synthetic purge target", project)) }) });
  try {
    const without = planPurge(f.home, { entryId: f.ids.target! }), read = plant(f.home, f.ids.target!), present = planPurge(f.home, { entryId: f.ids.target! });
    expect({ ...present, seal: "" }).toEqual({ ...without, seal: "" }); expect(read()).not.toContain("synthetic purge target");
  } finally { f.close(); }
  const g = await placementActivationFixture();
  try {
    process.env.AMEM_HOME = g.base;
    const read = plant(g.base, g.allowed), before = read();
    await activateSyncPlacement(g.options("apply"));
    writeFileSync(join(g.base, "formats.json"), JSON.stringify(["curated", "sync"].map(surface => ({ surface, minReader: amemReaderVersion(), since: "2026-12-03" }))), { mode: 0o600 });
    const plan = join(g.root, "purge-fixture.json"), cli = (args: string[]) => runCli(["purge", ...args], { cwd: g.cwd, env: {}, stdinTTY: false });
    await cli([g.allowed, "--out", plan]);
    expect(JSON.parse(await cli(["--confirm", "--plan", plan]))).toMatchObject({ schema: "agent-mem.purge-local-receipt/v1", removed: [expect.objectContaining({ id: g.allowed })] });
    expect(read()).toBe(before);
  } finally { g.close(); }
}, 60_000);
