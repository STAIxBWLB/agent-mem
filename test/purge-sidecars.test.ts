import { canonicalJSON, hashJSON, LOCAL_METADATA_MAX_BYTES, writeProfileJSON } from "../src/memory/generation.ts";
import { buildCaptureBriefCache } from "../src/brief-capture.ts";
import { sessionStartBrief } from "../src/session-brief.ts";
import { seedPrivateModelReviewRow } from "./fakes/model-review-row.ts";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { runCli } from "../src/cli.ts";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { amemReaderVersion } from "../src/memory/formats.ts";
import { applyPurge, MAX_SWAP_PROOFS, readPurgeReplacement, readPurgeState, resumePurge, type PurgeReplacementReceipt } from "../src/memory/purge-generation.ts";
import { decodePurgePlan, planPurge, PURGE_PLAN_MAX_BYTES, type PurgePreview } from "../src/memory/purge-plan.ts";
import * as handleHelper from "../src/memory/purge-handle-helper.ts";
import { assertPurgeSidecarsClosed, decodePurgeHandleProof, scanReadableLinuxHandles, type PurgeHandleProof } from "../src/memory/purge-handles.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { placementActivationFixture } from "./fakes/sync-placement-activation.ts";
import { inspectionFilesystemSnapshot } from "./fakes/sync-placement-inspection.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { machineId } from "../src/memory/machine.ts";
import { appendAlias, shardDir } from "../src/memory/shard.ts";
import { processSignature, realPath } from "../src/memory/platform.ts";
import { buildPurgeSidecar, purgeSidecarRowsFit } from "../src/memory/purge-sidecars.ts";
import { confirmCaptureOffload, previewCaptureOffload } from "../src/memory/capture-offload.ts";
import { confirmCaptureMaintenance, previewCaptureMaintenance } from "../src/memory/capture-prune.ts";
import { importClaudeMemCapture } from "../src/memory/import.ts";
import { previewPurgeMatches, revalidatePurgeSidecars } from "../src/memory/purge-matcher.ts";

test("#1277 counts auxiliary candidate rows against the per-table copy cap before intent", async () => {
  const f = await placementActivationFixture();
  const helper = spyOn(handleHelper, "runLinuxHandleHelper").mockReturnValue("no-match");
  try {
    await activateSyncPlacement(f.options("apply"));
    const file = join(f.base, "candidates.db"), value = "synthetic candidate match", matchFile = join(f.root, "match");
    const store = new CandidateStore({ memoryDir: f.base });
    try { store.put({ project: f.project, kind: "memory", text: value }, "public"); }
    finally { store.close(); }
    writeFileSync(matchFile, value, { mode: 0o600 });
    writeFileSync(join(f.base, "formats.json"), JSON.stringify(["curated", "sync", "capture", "candidates"].map(surface => ({
      surface, minReader: amemReaderVersion(), since: "2026-12-04",
    }))), { mode: 0o600 });
    function insert(sql: string) {
      const db = new Database(file, { create: false });
      try { db.run("PRAGMA journal_mode = DELETE"); db.run(sql); }
      finally { db.close(); }
    }
    insert(`WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM seq WHERE n<4000000)
      INSERT INTO consolidation_reviews(id,project,status) SELECT printf('%07d', n), 'p', 'ok' FROM seq`);
    const machine = machineId(f.base).id;
    const verified = revalidatePurgeSidecars(f.base, machine, previewPurgeMatches(f.base, machine, value));
    expect(verified).toHaveLength(1);
    expect(purgeSidecarRowsFit(verified[0]!)).toBe(true);
    insert("INSERT INTO consolidation_reviews(id,project,status) VALUES ('4000001','p','ok')");
    const plan = planPurge(f.base, { entryId: f.allowed, matchFile });
    const stamp = fs.statSync(file, { bigint: true });
    await expect(applyPurge(f.base, plan)).rejects.toThrow("exceeds a size limit");
    expect(readPurgeState(f.base)).toBeUndefined();
    expect(fs.readdirSync(f.base).some(name => name.startsWith("purge-stage-"))).toBe(false);
    expect(fs.statSync(file, { bigint: true }).ctimeNs).toBe(stamp.ctimeNs);
  } finally { helper.mockRestore(); f.close(); }
}, 120_000);

test("matcher cuts remove host-only proposal bytes while preserving idempotency keys", () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "amem-host-proposal-cut-")));
  try {
    const stage = join(home, "stage"), project = "fixture/project", needle = "host-only purge fixture";
    mkdirSync(stage);
    new CandidateStore({ memoryDir: home }).close();
    seedPrivateModelReviewRow(home, project, needle);
    const machine = "0".repeat(16), preview = previewPurgeMatches(home, machine, needle);
    expect(preview.matches).toHaveLength(1);
    const [cut] = revalidatePurgeSidecars(home, machine, preview);
    const rebuilt = buildPurgeSidecar(stage, cut!);
    expect(readFileSync(rebuilt).includes(needle)).toBe(false);
    const db = new Database(rebuilt, { readonly: true });
    try {
      expect(db.query("SELECT * FROM model_review_candidates").all()).toEqual([]);
      expect(db.query("SELECT * FROM model_review_seen").all()).toHaveLength(1);
    } finally { db.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

function addHoldMeta(file: string) {
  const db = new Database(file);
  try { db.run("INSERT INTO meta(key,value) VALUES ('record-holds-v1','derived'),('held-trim-loss','17')"); }
  finally { db.close(); }
}

test("replacement sidecars contain verified survivors and have no target bytes", () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "amem-sidecar-rebuild-")));
  try {
    const stage = join(home, "stage"), project = "fixture/project", machine = "0".repeat(16);
    const removed = "private synthetic purge target text", survive = "public survivor";
    mkdirSync(stage, { mode: 0o700 });
    const capture = new CaptureStore({ memoryDir: home, project, machine, lifecycle: "ignore" });
    try {
      for (const excerpt of [survive, removed]) capture.append({ project, agent: "test", event: "Record", excerpt, paths: [] });
      capture.readPage({ project, query: "survivor", limit: 1 });
    } finally { capture.close(); }
    addHoldMeta(join(capture.dir, "capture.db"));
    const candidate = new CandidateStore({ memoryDir: home });
    try {
      for (const text of [survive, removed]) candidate.put({ project, kind: "memory", text }, "public");
      expect(candidate.reserveConsolidationModel(1)).toBe(true);
    } finally { candidate.close(); }
    const plan = previewPurgeMatches(home, machine, removed), verified = revalidatePurgeSidecars(home, machine, plan);
    expect(verified.map(row => row.store)).toEqual(["capture", "candidate"]);
    for (const source of verified) {
      const output = buildPurgeSidecar(stage, source), bytes = readFileSync(output);
      expect(bytes.includes(removed)).toBe(false);
      expect(bytes.includes(survive)).toBe(true);
      const db = new Database(output, { readonly: true });
      try {
        if (source.store === "capture") {
          expect(db.query("SELECT key,value FROM meta WHERE key <> 'bytes'").all()).toEqual([{ key: "held-trim-loss", value: "17" }]);
          expect(db.query("SELECT id,excerpt FROM rows").all()).toEqual([{ id: 1, excerpt: survive }]);
          expect(db.query("SELECT seq FROM sqlite_sequence WHERE name='rows'").get()).toEqual({ seq: 2 });
          expect(db.query("SELECT rowid FROM mcp_fts WHERE mcp_fts MATCH 'survivor'").values()).toEqual([[1]]);
        } else {
          expect(db.query("SELECT COUNT(*) AS n FROM candidates").get()).toEqual({ n: 1 });
          expect(db.query("SELECT calls FROM consolidation_budget").get()).toEqual({ calls: 1 });
        }
        expect(db.query("PRAGMA freelist_count").values()).toEqual([[0]]);
      } finally { db.close(); }
    }
    const physical = verified.find(row => row.store === "capture")!;
    for (const [key, value] of [["held-trim-loss", "-1"], ["held-trim-loss", "01"], ["unexpected", "1"]] as const) {
      const changed = new Database(physical.file);
      try {
        changed.run("UPDATE meta SET value='17' WHERE key='held-trim-loss'");
        changed.run("INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)", [key, value]);
      } finally { changed.close(); }
      const fresh = revalidatePurgeSidecars(home, machine, previewPurgeMatches(home, machine, removed));
      expect(() => buildPurgeSidecar(stage, fresh.find(row => row.store === "capture")!)).toThrow();
    }
    const modified = verified.find(source => source.store === "candidate")!;
    const db = new Database(modified.file);
    try { db.run("CREATE TABLE unexpected (body TEXT)"); } finally { db.close(); }
    expect(() => revalidatePurgeSidecars(home, machine, plan)).toThrow("Purge matcher input");
    const now = revalidatePurgeSidecars(home, machine, previewPurgeMatches(home, machine, removed));
    expect(() => buildPurgeSidecar(stage, now.find(source => source.store === "candidate")!)).toThrow("unsupported database schema");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "darwin")("constructor closes a sidecar opened just as the purge barrier appeared", () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "amem-sidecar-race-")));
  const barrier = join(home, "purge-intent.json"), lstat = fs.lstatSync;
  let checks = 0;
  const spy = spyOn(fs, "lstatSync").mockImplementation(((path: string, options?: unknown) => {
    if (path === barrier && ++checks === 2) writeFileSync(barrier, "{}", { mode: 0o600 });
    return Reflect.apply(lstat, fs, [path, options]);
  }) as typeof fs.lstatSync);
  try {
    expect(() => new CandidateStore({ memoryDir: home })).toThrow("local purge is pending");
    expect(checks).toBe(2);
    assertPurgeSidecarsClosed([join(home, "candidates.db")]);
  } finally { spy.mockRestore(); rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "darwin")("sidecar cut refuses open predecessor handles at seal and swap and recovers a completed swap", async () => {
  const f = await placementActivationFixture();
  let handle: number | undefined;
  try {
    await activateSyncPlacement(f.options("apply"));
    const home = f.base, file = join(home, "candidates.db"), matcher = join(f.root, "matcher");
    const value = "private synthetic sidecar fixture", machine = machineId(home).id;
    const capturePath = join(shardDir(home, f.project), "machine", machine, "capture.db");
    const capture = new CaptureStore({ memoryDir: home, project: f.project, machine });
    try {
      for (const excerpt of [value, "surviving capture"]) capture.append({ project: f.project, agent: "test", event: "Record", excerpt, paths: [] });
    } finally { capture.close(); }
    addHoldMeta(join(capture.dir, "capture.db"));
    const candidate = new CandidateStore({ memoryDir: home });
    try {
      candidate.put({ project: f.project, kind: "memory", text: value }, "public");
      candidate.put({ project: f.project, kind: "memory", text: "survivor content" }, "public");
    } finally { candidate.close(); }
    writeFileSync(matcher, value, { mode: 0o600 });
    writeFileSync(join(home, "formats.json"), JSON.stringify(["curated", "sync", "capture", "candidates"].map(surface => ({
      surface, minReader: amemReaderVersion(), since: "2026-12-04",
    }))), { mode: 0o600 });
    const plan = planPurge(home, { entryId: f.allowed, matchFile: matcher });
    const before = readFileSync(file);
    await expect(applyPurge(home, plan, { checkpoint(point) {
      if (point === "before-seal") handle = openSync(file, "r");
    } })).rejects.toThrow("open predecessor handle");
    expect(readFileSync(file)).toEqual(before);
    closeSync(handle!); handle = undefined;
    expect(await resumePurge(home)).toMatchObject({ discarded: true });
    await expect(applyPurge(home, plan, { checkpoint(point) {
      if (point === "selector") handle = openSync(file, "r");
    } })).rejects.toThrow("open predecessor handle");
    expect(readFileSync(file)).toEqual(before);
    expect(readPurgeState(home)).toBeDefined();
    closeSync(handle!); handle = undefined;
    await expect(resumePurge(home, { checkpoint(point) { if (point === "sidecar-swap") throw new Error("fixture swap interruption"); } })).rejects.toThrow("fixture swap interruption");
    expect(readPurgeState(home)).toBeDefined();
    expect(readFileSync(capturePath).includes(value)).toBe(false);
    await expect(resumePurge(home, { checkpoint(point) { if (point === "sidecar-cleanup") throw new Error("fixture cleanup interruption"); } })).rejects.toThrow("fixture cleanup interruption");
    expect(await resumePurge(home)).toMatchObject({ sidecarsRemoved: 2, next: "Rotate or revoke the leaked credential." });
    expect(readPurgeState(home)).toBeUndefined();
    expect(readFileSync(file).includes("survivor content")).toBe(true);
    expect(readFileSync(capturePath).includes("surviving capture")).toBe(true);
    expect(readFileSync(capturePath).includes(value)).toBe(false);
  } finally {
    if (handle !== undefined) closeSync(handle);
    f.close();
  }
}, 30_000);

test("unsupported platforms refuse saving or confirming a matcher plan without writing", async () => {
  const f = await placementActivationFixture(), previous = process.env.AMEM_HOME;
  const platform = spyOn(os, "platform").mockReturnValue("freebsd");
  try {
    process.env.AMEM_HOME = f.base;
    await activateSyncPlacement(f.options("apply"));
    const matcher = join(f.root, "matcher"), output = join(f.root, "saved.json");
    writeFileSync(matcher, "synthetic sidecar bytes", { mode: 0o600 });
    const plan = planPurge(f.base, { entryId: f.allowed, matchFile: matcher });
    const saved = join(f.root, "imported.json");
    writeFileSync(saved, JSON.stringify(plan), { mode: 0o600 });
    const context = { cwd: f.root, env: {} };
    const before = inspectionFilesystemSnapshot(f.base);
    const reason = "open-handle proof unavailable on this platform";
    await expect(runCli(["purge", f.allowed, "--match-file", matcher, "--out", output], context)).rejects.toThrow(reason);
    await expect(runCli(["purge", "--confirm", "--plan", saved], context)).rejects.toThrow(reason);
    expect(fs.existsSync(output)).toBe(false);
    expect(inspectionFilesystemSnapshot(f.base)).toEqual(before);
    expect(readPurgeState(f.base)).toBeUndefined();
  } finally {
    platform.mockRestore();
    if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous;
    f.close();
  }
}, 30_000);

test("readable Linux descriptor scanning finds matches and counts unreadable same-user processes", () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-sidecar-proc-")));
  try {
    const uid = process.getuid!(), target = join(root, "target");
    writeFileSync(target, "fixture", { mode: 0o600 });
    for (const [pid, owner] of [["1", uid], ["2", uid], ["3", uid + 1]] as const) {
      mkdirSync(join(root, pid));
      writeFileSync(join(root, pid, "status"), `Name: fixture\nUid:\t${owner}\t${owner}\t${owner}\t${owner}\n`);
    }
    mkdirSync(join(root, "2", "fd"));
    fs.symlinkSync(target, join(root, "2", "fd", "5"));
    const stat = fs.statSync(target, { bigint: true });
    expect(scanReadableLinuxHandles(new Set([`${stat.dev}:${stat.ino}`]), uid, root))
      .toMatchObject({ matched: true });
    expect(scanReadableLinuxHandles(new Set(["0:0"]), uid, root))
      .toEqual({ matched: false, unreadableProcesses: 1 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Linux helper proof is sufficient and an acknowledged helper match still refuses", () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-sidecar-helper-mode-")));
  const platform = spyOn(os, "platform").mockReturnValue("linux");
  const helper = spyOn(handleHelper, "runLinuxHandleHelper").mockReturnValue("no-match");
  try {
    const file = join(root, "fixture");
    writeFileSync(file, "fixture");
    expect(assertPurgeSidecarsClosed([file], {}, "preview")).toEqual({ phase: "preview", handleProof: "helper", unreadableProcesses: 0 });
    helper.mockReturnValue("match");
    expect(() => assertPurgeSidecarsClosed([file], { acceptUnprovenHandles: true })).toThrow("open predecessor handle");
  } finally {
    helper.mockRestore(); platform.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

/** Use the v1 files from the Linux recovery test, varying widths only. No retries are run here. */
function checkFinishCapacity(locked: PurgePreview, replacement: PurgeReplacementReceipt,
  ledger: { entries: { sidecar: string; proof: PurgeHandleProof }[] }, done: Record<string, unknown>) {
  const bytes = (value: unknown) => Buffer.byteLength(canonicalJSON(value)) + 1;
  const row = locked.remove[0]!;
  // Even a compact submitted plan must pass the pretty size check during locked revalidation.
  const pretty = (n: number) => Buffer.byteLength(JSON.stringify({ ...locked, remove: Array(n).fill(row) }, null, 2)) + 1;
  const maxRows = 1 + Math.floor((PURGE_PLAN_MAX_BYTES - pretty(1)) / (pretty(2) - pretty(1)));
  expect(maxRows).toBe(1801);
  expect(pretty(maxRows + 1)).toBeGreaterThan(PURGE_PLAN_MAX_BYTES);

  // Minimize the replacement. Drop projects, segments, optional predecessor files and
  // preview proof. Every cut needs one database and a descriptor. Only one can be a candidate.
  const shortest = (file: PurgeReplacementReceipt["artifacts"][number]) => ({ ...file, bytes: 0 });
  const artifacts = replacement.artifacts.filter(file => !file.path.startsWith("projects/") && !file.path.endsWith(".jsonl")).map(shortest);
  const predecessorCurated = replacement.predecessorCurated.filter(file =>
    ["user/generation.json", "user/generation-seal.json", "user/migration-sources.json"].includes(file.path)).map(shortest);
  const db = artifacts.filter(file => file.path.startsWith("sidecars/"));
  expect(db).toHaveLength(1);
  const candidate = { ...replacement.sidecarCut![0]!, stamp: "0:0:0:0:0", companions: { "-wal": null, "-shm": null, "-journal": null } };
  const key = "0".repeat(16);
  const capture = { ...candidate, store: "capture", location: key, path: `projects/${key}/machine/${key}/capture.db`, briefFiles: {} };
  const helper = { phase: "seal", handleProof: "helper", unreadableProcesses: 0 };
  const first = bytes({ ...replacement, artifacts, predecessorCurated, sidecarCut: [candidate], handleProof: [helper, helper], remove: [row] });
  const extraCut = bytes(db[0]) + bytes(capture); // LF in each measurement stands for the array comma.
  expect(extraCut).toBe(409);

  const swap = { phase: "swap", handleProof: "unproven", unreadableProcesses: 16_384 } as const;
  expect(decodePurgeHandleProof(swap)).toEqual(swap);
  expect(decodePurgeHandleProof({ ...swap, unreadableProcesses: 16_385 })).toBeUndefined();
  const entry = { ...ledger.entries[0]!, proof: swap };
  const ledgerBytes = bytes({ ...ledger, entries: Array(MAX_SWAP_PROOFS).fill(entry) });
  expect(ledgerBytes).toBe(235_669);
  expect(ledgerBytes).toBeLessThanOrEqual(LOCAL_METADATA_MAX_BYTES);

  // The real unproven receipt includes the extra unreached text. Charge all three
  // pre-swap proofs at maximum width, plus the widest legal total match count.
  const proofs = ["preview", "seal", "seal", "swap"].map(phase => ({ ...swap, phase }));
  const one = bytes({ ...done, removed: [row], sidecarsRemoved: 1000, handleProof: proofs });
  let worst = 0, mostCuts = 0;
  for (let n = 0; n <= maxRows; n++) {
    const extraRows = (n - 1) * bytes(row);
    const cuts = 1 + Math.floor((LOCAL_METADATA_MAX_BYTES - first - extraRows) / extraCut);
    mostCuts = Math.max(mostCuts, cuts);
    worst = Math.max(worst, one + extraRows + (cuts - 1) * bytes(swap) + (n === 0 ? 1 : 0));
  }
  expect(worst).toBeLessThanOrEqual(223_063);
  expect(mostCuts + 558).toBeLessThanOrEqual(MAX_SWAP_PROOFS);
  expect(worst + 558 * bytes(swap)).toBeLessThanOrEqual(LOCAL_METADATA_MAX_BYTES);
}

test.skipIf(process.platform !== "linux")("Linux requires fresh acknowledgement and preserves swap proof across resume", async () => {
  const f = await placementActivationFixture(), previous = process.env.AMEM_HOME;
  const helper = spyOn(handleHelper, "runLinuxHandleHelper").mockReturnValue("incomplete");
  let handle: number | undefined;
  try {
    process.env.AMEM_HOME = f.base;
    await activateSyncPlacement(f.options("apply"));
    const home = f.base, file = join(home, "candidates.db"), matcher = join(f.root, "matcher"), saved = join(f.root, "plan.json");
    const value = "private fixture text for Linux sidecar proof";
    const candidate = new CandidateStore({ memoryDir: home });
    try { candidate.put({ project: f.project, kind: "memory", text: value }, "public"); }
    finally { candidate.close(); }
    writeFileSync(matcher, value, { mode: 0o600 });
    writeFileSync(join(home, "formats.json"), JSON.stringify(["curated", "sync", "capture", "candidates"].map(surface => ({
      surface, minReader: amemReaderVersion(), since: "2026-12-05",
    }))), { mode: 0o600 });
    const preview = ["purge", f.allowed, "--match-file", matcher, "--out", saved], context = { cwd: f.root, env: {} };
    const acknowledge = "--accept-unproven-handles", unavailable = "Linux handle proof unavailable";
    await expect(runCli(preview, context)).rejects.toThrow(unavailable);
    expect(fs.existsSync(saved)).toBe(false);
    handle = openSync(file, "r");
    await expect(runCli([...preview, acknowledge], context)).rejects.toThrow("open predecessor handle");
    closeSync(handle); handle = undefined;
    const announced = JSON.parse(await runCli([...preview, acknowledge], context));
    expect(announced.handleProof).toMatchObject({ phase: "preview", handleProof: "unproven" });
    const plan = decodePurgePlan(readFileSync(saved, "utf8"));
    const locked = planPurge(home, { entryId: f.allowed });
    await expect(runCli(["purge", "--confirm", "--plan", saved], context)).rejects.toThrow(unavailable);
    expect(readPurgeState(home)).toBeUndefined();
    const before = readFileSync(file);
    await expect(applyPurge(home, plan, { acceptUnprovenHandles: true, checkpoint(point) {
      if (point === "selector") throw new Error("interrupted before Linux swap");
    } })).rejects.toThrow("interrupted before Linux swap");
    await expect(runCli(["purge", "--resume"], context)).rejects.toThrow(unavailable);
    expect(readFileSync(file)).toEqual(before);
    await expect(resumePurge(home, { acceptUnprovenHandles: true, checkpoint(point) {
      if (point === "sidecar-swap") throw new Error("interrupted after Linux swap");
    } })).rejects.toThrow("interrupted after Linux swap");
    const replacement = readPurgeReplacement(home);
    const stage = join(home, "purge-stage-" + readPurgeState(home)!.successor.generation);
    const ledger = JSON.parse(readFileSync(join(stage, "linux-handle-proofs.json"), "utf8"));
    const receipt = await resumePurge(home);
    checkFinishCapacity(locked, replacement, ledger, receipt);
    expect(receipt).toMatchObject({ sidecarsRemoved: 1, handleProof: [
      { phase: "preview", handleProof: "unproven" },
      { phase: "seal", handleProof: "unproven" }, { phase: "seal", handleProof: "unproven" },
      { phase: "swap", handleProof: "unproven" },
    ], unreached: expect.arrayContaining(["open handles in unreadable processes"]) });
    expect(readPurgeState(home)).toBeUndefined();
    expect(readFileSync(file).includes(value)).toBe(false);
  } finally {
    helper.mockRestore();
    if (handle !== undefined) closeSync(handle);
    if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous;
    f.close();
  }
}, 30_000);

const META_REFUSAL = "Purge sidecar refused (capture metadata is not recognized); run amem purge --resume to discard the incomplete stage and reopen the home, then update amem and run amem purge <full-entry-id> for a fresh preview.";
const metaDay = 86_400_000, metaNow = Date.parse("2026-12-20T00:00:00.000Z");

/** A placement home whose capture metadata came from the real writer of one key, plus one row to purge and one to keep. */
async function metadataHome(key: "offload-through-id" | "offload-cap-loss" | "claude-mem-pruned-through") {
  const f = await placementActivationFixture();
  try {
    await activateSyncPlacement(f.options("apply"));
    const home = f.base, project = f.project, machine = machineId(home).id, value = "private synthetic metadata fixture";
    const source = join(f.root, "claude-mem.db"), archive = join(f.root, "archive");
    const file = join(shardDir(home, project), "machine", machine, "capture.db");
    const capture = (excerpts: string[], opts: { capMb?: number } = {}) => {
      const store = new CaptureStore({ memoryDir: home, project, machine, now: () => metaNow, ...opts });
      try {
        for (const excerpt of excerpts) store.append({ project, agent: "test", event: "PostToolUse", excerpt, paths: [] });
        return opts.capMb === undefined ? undefined : store.evict();
      } finally { store.close(); }
    };
    const offload = { to: archive, project };
    const imports = { base: home, project, cwd: f.root, now: metaNow, db: source, days: 10 };
    if (key === "claude-mem-pruned-through") {
      appendAlias(home, { alias: "source-project", key: project, actor: "person", machine: "fixture" });
      const db = new Database(source);
      try {
        db.run("CREATE TABLE observations (id INTEGER PRIMARY KEY, project TEXT, title TEXT, text TEXT, narrative TEXT, created_at_epoch INTEGER)");
        db.run("INSERT INTO observations (id, project, text, created_at_epoch) VALUES (1, 'source-project', 'pruned import', ?)", [metaNow - metaDay]);
      } finally { db.close(); }
      expect(await importClaudeMemCapture(imports)).toMatchObject({ added: 1 });
      const request = { action: "prune", classes: ["claude-mem-import"], project } as const;
      expect(confirmCaptureMaintenance(home, request, previewCaptureMaintenance(home, request).fingerprint).shards[0]).toMatchObject({ removedRows: 1 });
      capture([value, "surviving capture"]);
    } else if (key === "offload-through-id") {
      mkdirSync(archive);
      capture([value, "surviving capture"]);
      await confirmCaptureOffload(home, offload, (await previewCaptureOffload(home, offload)).fingerprint);
    } else {
      writeFileSync(join(home, "capture-config.json"), '{"offload_hold":true}\n');
      capture(["evicted before archive"]);
      expect(capture([], { capMb: 0.00001 })).toMatchObject({ trimmed: 1 });
      capture([value, "surviving capture"]);
    }
    const matcher = join(f.root, "matcher");
    writeFileSync(matcher, value, { mode: 0o600 });
    writeFileSync(join(home, "formats.json"), JSON.stringify(["curated", "sync", "capture", "candidates"].map(surface => ({
      surface, minReader: amemReaderVersion(), since: "2026-12-25",
    }))), { mode: 0o600 });
    return { f, home, file, value, capture, offload, imports, plan: () => planPurge(home, { entryId: f.allowed, matchFile: matcher }) };
  } catch (error) { f.close(); throw error; }
}
function metaValue(file: string, key: string): unknown {
  const db = new Database(file, { readonly: true });
  try { return (db.query("SELECT value FROM meta WHERE key=?").get(key) as { value: unknown } | null)?.value; }
  finally { db.close(); }
}
/** Every file's bytes and mode and every directory's names. Taking the profile locks changes timestamps only. */
function contentSnapshot(home: string) {
  return Object.fromEntries(Object.entries(inspectionFilesystemSnapshot(home)).map(([path, entry]) => {
    const { kind, mode, bytes, names } = entry as Record<string, unknown>;
    return [path, { kind, mode, bytes, names }];
  }));
}
const metadataPlatform = process.platform === "darwin" || process.platform === "linux";

for (const [key, expected] of [["offload-through-id", "2"], ["offload-cap-loss", "1"],
  ["claude-mem-pruned-through", new Date(metaNow - metaDay).toISOString()]] as const) {
  test.skipIf(!metadataPlatform)(`#1190 a matcher purge completes and keeps ${key}`, async () => {
    const helper = spyOn(handleHelper, "runLinuxHandleHelper").mockReturnValue("no-match");
    const h = await metadataHome(key);
    try {
      expect(metaValue(h.file, key)).toBe(expected);
      // #1117: exercise new, legacy and compacted schemas through real matcher purges.
      const source = new Database(h.file);
      try {
        if (key !== "offload-through-id") source.run("DROP INDEX rows_tool_at");
        else for (const name of ["tool-sweep-v1", "age-sweep-v1"]) {
          source.run("INSERT INTO meta(key,value) VALUES(?,?)", [name, JSON.stringify({ after: [new Date(metaNow).toISOString(), 1], end: [new Date(metaNow).toISOString(), 2], forward: true })]);
        }
      } finally { source.close(); }
      if (key === "claude-mem-pruned-through") {
        const request = { action: "compact" } as const;
        expect(confirmCaptureMaintenance(h.home, request, previewCaptureMaintenance(h.home, request).fingerprint).shards[0]).toHaveProperty("fileBytes");
      }
      expect(await applyPurge(h.home, h.plan())).toMatchObject({ sidecarsRemoved: 1 });
      expect(readPurgeState(h.home)).toBeUndefined();
      for (const name of ["tool-sweep-v1", "age-sweep-v1"]) expect(metaValue(h.file, name)).toBeUndefined();
      expect(metaValue(h.file, key)).toBe(expected);
      expect(readFileSync(h.file).includes(h.value)).toBe(false);
      expect(readFileSync(h.file).includes("surviving capture")).toBe(true);
      if (key === "offload-through-id") {
        expect((await previewCaptureOffload(h.home, h.offload)).shards[0]).toMatchObject({ rows: 0 });
        h.capture(["captured after purge"]);
        expect((await previewCaptureOffload(h.home, h.offload)).shards[0]).toMatchObject({ rows: 1, first: 3, through: 3 });
      } else if (key === "claude-mem-pruned-through") {
        expect(await importClaudeMemCapture({ ...h.imports, restart: true })).toMatchObject({ read: 1, added: 0, skipped: 1 });
      }
    } finally { helper.mockRestore(); h.f.close(); }
  }, 30_000);
}

test.skipIf(!metadataPlatform)("#1190 unrecognized capture metadata is refused, and --resume reopens an unchanged home", async () => {
  const helper = spyOn(handleHelper, "runLinuxHandleHelper").mockReturnValue("no-match");
  const h = await metadataHome("offload-through-id"), previous = process.env.AMEM_HOME;
  try {
    process.env.AMEM_HOME = h.home;
    const db = new Database(h.file);
    try { db.run("INSERT INTO meta(key,value) VALUES ('synthetic-key','synthetic-value')"); } finally { db.close(); }
    const saved = join(h.f.root, "plan.json"), context = { cwd: h.f.root, env: {} };
    writeFileSync(saved, JSON.stringify(h.plan()), { mode: 0o600 });
    const before = contentSnapshot(h.home), bytes = readFileSync(h.file);
    const refused = await runCli(["purge", "--confirm", "--plan", saved], context).then(() => undefined, (error: Error) => error);
    expect(refused?.message).toBe(META_REFUSAL);
    expect(readFileSync(h.file)).toEqual(bytes);
    expect(readPurgeState(h.home)).toBeDefined();
    expect(JSON.parse(await runCli(["purge", "--resume"], context))).toMatchObject({ discarded: true });
    expect(readPurgeState(h.home)).toBeUndefined();
    expect(contentSnapshot(h.home)).toEqual(before);
  } finally {
    helper.mockRestore();
    if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous;
    h.f.close();
  }
}, 30_000);

test("#1190 malformed values of each carried key are refused without printing them or changing the source", () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "amem-sidecar-meta-")));
  try {
    const stage = join(home, "stage"), project = "fixture/project", machine = "0".repeat(16), needle = "purge target text";
    mkdirSync(stage, { mode: 0o700 });
    const store = new CaptureStore({ memoryDir: home, project, machine, lifecycle: "ignore" });
    try { store.append({ project, agent: "test", event: "Record", excerpt: needle, paths: [] }); } finally { store.close(); }
    const file = join(store.dir, "capture.db");
    const counts = ["held-trim-loss", "offload-through-id", "offload-cap-loss"].flatMap(key =>
      ["-1", "017", "1.5", "9007199254740992", "leaked-text"].map(value => [key, value]));
    const marks = ["", "2026-12-19", "2026-12-19T00:00:00Z", "2026-12-19T00:00:00.000+00:00", "2026-02-30T00:00:00.000Z", "leaked-text"]
      .map(value => ["claude-mem-pruned-through", value]);
    for (const [key, value] of [...counts, ...marks, ["unknown-key", "leaked-text"]] as [string, string][]) {
      const db = new Database(file);
      try { db.run("DELETE FROM meta WHERE key <> 'bytes'"); db.run("INSERT INTO meta(key,value) VALUES (?,?)", [key, value]); }
      finally { db.close(); }
      const [source] = revalidatePurgeSidecars(home, machine, previewPurgeMatches(home, machine, needle)), before = readFileSync(file);
      let message = "";
      try { buildPurgeSidecar(stage, source!); } catch (error) { message = (error as Error).message; }
      expect(message, `${key}=${value}`).toBe(META_REFUSAL);
      expect(readFileSync(file)).toEqual(before);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

const briefNames = ["brief-capture.json", "brief-capture-v2.json"];
const tempNames = briefNames.flatMap(name => [name + ".tmp", name + ".42.0123456789abcdef.tmp"]);
async function briefHome() {
  const f = await placementActivationFixture();
  const helper = spyOn(handleHelper, "runLinuxHandleHelper").mockReturnValue("no-match");
  const close = () => { helper.mockRestore(); f.close(); };
  try {
    await activateSyncPlacement(f.options("apply"));
    const home = f.base, project = f.project, machine = machineId(home).id;
    const value = "synthetic discarded recap", survivor = "synthetic retained summary";
    const options = { base: home, project, cwd: f.root };
    const build = (seed = false) => {
      const writer = new CaptureStore({ memoryDir: home, project, machine });
      try {
        if (seed) for (const excerpt of [survivor, value]) writer.append({ project, agent: "test", event: "Recap", excerpt, paths: [] });
        buildCaptureBriefCache(writer, { ...options, builtThrough: writer.briefCommitId });
        return writer.dir;
      } finally { writer.close(); }
    };
    const dir = build(true), file = (name: string) => join(dir, name);
    for (const name of briefNames) expect(readFileSync(file(name), "utf8")).toContain(value);
    for (const name of tempNames) writeFileSync(file(name), value, { mode: 0o600 });
    const matcher = join(f.root, "matcher");
    writeFileSync(matcher, value, { mode: 0o600 });
    writeFileSync(join(home, "formats.json"), JSON.stringify(["curated", "sync", "capture", "candidates"].map(surface => ({
      surface, minReader: amemReaderVersion(), since: "2026-12-25",
    }))), { mode: 0o600 });
    const plan = planPurge(home, { entryId: f.allowed, matchFile: matcher });
    return { home, file, plan, value, survivor, build, options, close };
  } catch (error) { close(); throw error; }
}

test.skipIf(!metadataPlatform)("#1204 purge removes capture briefs and publication temps before SessionStart", async () => {
  const h = await briefHome();
  try {
    const other = ["brief-other.json", "brief-capture.json.other.tmp"];
    for (const name of other) writeFileSync(h.file(name), "unrelated");
    expect(await applyPurge(h.home, h.plan)).toMatchObject({ sidecarsRemoved: 1 });
    expect(readFileSync(h.file("capture.db")).includes(h.value)).toBeFalse();
    for (const name of [...briefNames, ...tempNames]) expect(fs.existsSync(h.file(name))).toBeFalse();
    for (const name of other) expect(readFileSync(h.file(name), "utf8")).toBe("unrelated");
    const start = () => sessionStartBrief({ ...h.options, nativeSession: { signature: processSignature(process.pid)! }, timeRemaining: () => 2000 });
    expect((await start()).context).not.toContain(h.value);
    h.build();
    for (const name of briefNames) expect(readFileSync(h.file(name), "utf8")).not.toContain(h.value);
    const { context } = await start();
    expect(context).toContain(h.survivor);
    expect(context).not.toContain(h.value);
    expect(await resumePurge(h.home)).toMatchObject({ sidecarsRemoved: 1 });
  } finally { h.close(); }
}, 30000);

test.skipIf(!metadataPlatform)("#1204 unsafe or excessive capture temps refuse before intent", async () => {
  const h = await briefHome();
  try {
    const temp = h.file(tempNames[0]!);
    const refuse = async () => {
      const before = contentSnapshot(h.home);
      await expect(applyPurge(h.home, h.plan)).rejects.toThrow("Unsafe or unreadable capture brief");
      expect(readPurgeState(h.home)).toBeUndefined();
      expect(contentSnapshot(h.home)).toEqual(before);
    };
    fs.chmodSync(temp, 0o644);
    await refuse();
    rmSync(temp);
    fs.linkSync(h.file(briefNames[1]!), temp);
    await refuse();
    rmSync(temp);
    fs.symlinkSync(briefNames[1]!, temp);
    await refuse();
    rmSync(temp);
    for (let i = 100; i < 165; i++) writeFileSync(h.file(`brief-capture.json.${i}.0123456789abcdef.tmp`), "", { mode: 0o600 });
    await refuse();
  } finally { h.close(); }
}, 30000);

test.skipIf(!metadataPlatform)("#1204 changed and added files block the swap until removed", async () => {
  const h = await briefHome();
  try {
    await expect(applyPurge(h.home, h.plan, { checkpoint(point) {
      if (point === "after-seal") throw new Error("sealed fixture");
    } })).rejects.toThrow("sealed fixture");
    // 0.67 validates exactly seven intent keys before checking the replacement or final receipt.
    expect(readPurgeState(h.home)?.captureBriefCut).toBe(2);
    expect(() => h.build()).toThrow("local purge is pending");
    const extra = "brief-capture.json.77.0123456789abcdef.tmp";
    const changed = [...briefNames, tempNames[1]!, extra];
    for (const name of changed) writeFileSync(h.file(name), "replacement", { mode: 0o600 });
    const refusal = await resumePurge(h.home).then(() => "", error => String(error));
    expect(refusal).toMatch(/projects\/[a-f0-9]{16}\/machine\/[a-f0-9]{16}/);
    expect(refusal).toContain("Stop writers, remove only these files and retry amem purge --resume");
    for (const name of changed) expect(refusal).toContain(name);
    expect(refusal).not.toContain(tempNames[0]!);
    expect(readFileSync(h.file("capture.db")).includes(h.value)).toBeTrue();
    for (const name of changed) rmSync(h.file(name));
    const temp = h.file(tempNames[0]!);
    await expect(resumePurge(h.home, { checkpoint(point) {
      if (point === "sidecar-swap") throw new Error("swapped fixture");
    } })).rejects.toThrow("swapped fixture");
    writeFileSync(temp, "replacement");
    await expect(resumePurge(h.home)).rejects.toThrow("Capture briefs changed");
    expect(readFileSync(temp, "utf8")).toBe("replacement");
    rmSync(temp);
    expect(await resumePurge(h.home)).toMatchObject({ sidecarsRemoved: 1 });
    for (const name of [...briefNames, ...tempNames]) expect(fs.existsSync(h.file(name))).toBeFalse();
  } finally { h.close(); }
}, 60000);

// Restore the exact legacy field sets, including the linked seals in the Linux proof ledger.
function legacyJournal(home: string) {
  const intent = join(home, "purge-intent.json");
  const stage = join(home, "purge-stage-" + readPurgeState(home)!.successor.generation);
  function reseal(file: string, edit: (body: Record<string, unknown>) => void) {
    const body = JSON.parse(readFileSync(file, "utf8"));
    delete body.seal;
    edit(body);
    const seal = hashJSON(body);
    writeProfileJSON(file, { ...body, seal });
    return seal;
  }
  const intentSeal = reseal(intent, body => { delete body.captureBriefCut; });
  const file = join(stage, "replacement.json");
  const replacement = fs.existsSync(file) ? reseal(file, body => {
    body.intentSeal = intentSeal;
    for (const cut of body.sidecarCut as Record<string, unknown>[]) delete cut.briefFiles;
  }) : undefined;
  const ledger = join(stage, "linux-handle-proofs.json");
  if (fs.existsSync(ledger)) reseal(ledger, body => { body.replacement = replacement; });
  const last = join(home, "purge-last-receipt.json");
  if (fs.existsSync(last)) reseal(last, body => {
    body.intentSeal = intentSeal;
    if (replacement) body.replacementSeal = replacement;
  });
}

for (const interruption of ["after-seal", "sidecar-swap", "cleanup", "stage-cleaned"]) {
  test.skipIf(!metadataPlatform)(`#1204 0.67 resume at ${interruption} requires clearing unrecorded leftovers`, async () => {
    const h = await briefHome();
    try {
      await expect(applyPurge(h.home, h.plan, { checkpoint(point) {
        if (point === interruption) throw new Error("legacy fixture");
      } })).rejects.toThrow("legacy fixture");
      legacyJournal(h.home);
      if (interruption === "after-seal") rmSync(h.file(briefNames[0]!));
      for (const name of [briefNames[1]!, ...tempNames]) writeFileSync(h.file(name), h.value, { mode: 0o600 });
      await expect(resumePurge(h.home)).rejects.toThrow(/projects\/[a-f0-9]{16}\/machine\/.*brief-capture-v2.json.*amem purge --resume/);
      for (const name of [briefNames[1]!, ...tempNames]) {
        expect(readFileSync(h.file(name), "utf8")).toBe(h.value);
        rmSync(h.file(name));
      }
      expect(await resumePurge(h.home)).toMatchObject({ sidecarsRemoved: 1 });
      expect(readPurgeState(h.home)).toBeUndefined();
      expect(fs.existsSync(h.file(briefNames[0]!))).toBeFalse();
      expect(readFileSync(h.file("capture.db")).includes(h.value)).toBeFalse();
    } finally { h.close(); }
  }, 30000);
}

type BriefHome = Awaited<ReturnType<typeof briefHome>>;
const legacyTemps = Array.from({ length: 65 }, (_, i) => `brief-capture.json.${100 + i}.0123456789abcdef.tmp`);

async function pendingLegacyReceipt(h: BriefHome, interruption: "cleanup" | "stage-cleaned") {
  await expect(applyPurge(h.home, h.plan, { checkpoint(point) {
    if (point === interruption) throw new Error("legacy fixture");
  } })).rejects.toThrow("legacy fixture");
  legacyJournal(h.home);
  const stage = join(h.home, "purge-stage-" + readPurgeState(h.home)!.successor.generation);
  expect(fs.existsSync(stage)).toBe(interruption === "cleanup");
}

async function legacyRefusal(h: BriefHome, resume: () => Promise<unknown>) {
  const before = contentSnapshot(h.home);
  const message = await resume().then(() => "", (error: Error) => error.message);
  expect(contentSnapshot(h.home)).toEqual(before);
  expect(readPurgeState(h.home)).toBeDefined();
  expect(message).not.toContain(h.value);
  return message;
}

function clearListedTemps(h: BriefHome, remaining: Set<string>, message: string) {
  expect(message).toContain("amem purge --resume");
  const batch = message.match(/Older purge cannot verify capture caches in projects\/[a-f0-9]{16}\/machine\/[a-f0-9]{16}: (.+)\. Stop writers,/)?.[1]?.split(", ") ?? [];
  expect(batch.length).toBeGreaterThan(0);
  expect(batch.length).toBeLessThanOrEqual(64);
  for (const name of batch) {
    expect(remaining.delete(name)).toBeTrue();
    expect(readFileSync(h.file(name), "utf8")).toBe(h.value);
    rmSync(h.file(name));
  }
}

for (const interruption of ["cleanup", "stage-cleaned"] as const) {
  test.skipIf(!metadataPlatform)(`#1211 0.67 resume lists all 65 temps in batches at ${interruption}`, async () => {
    const h = await briefHome(), previous = process.env.AMEM_HOME;
    try {
      await pendingLegacyReceipt(h, interruption);
      process.env.AMEM_HOME = h.home;
      const resume = () => runCli(["purge", "--resume"], { cwd: h.options.cwd, env: {} });
      const remaining = new Set(legacyTemps);
      for (const name of remaining) writeFileSync(h.file(name), h.value, { mode: 0o600 });
      // The original cache can occupy one slot in a batch but must never be listed.
      const original = h.file(briefNames[0]!);
      writeFileSync(original, h.survivor, { mode: 0o600 });
      while (remaining.size) clearListedTemps(h, remaining, await legacyRefusal(h, resume));
      expect(JSON.parse(await resume())).toMatchObject({ sidecarsRemoved: 1 });
      expect(readPurgeState(h.home)).toBeUndefined();
      expect(readFileSync(original, "utf8")).toBe(h.survivor);
    } finally {
      if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous;
      h.close();
    }
  }, 30000);
}

test.skipIf(!metadataPlatform)("#1211 0.67 resume stops at unsafe temps even across batches", async () => {
  const h = await briefHome();
  try {
    await pendingLegacyReceipt(h, "stage-cleaned");
    const refuse = () => legacyRefusal(h, () => resumePurge(h.home));
    const unsafe = "Unsafe or unreadable capture brief files";
    const temp = h.file(tempNames[0]!), target = h.file("synthetic-target");
    writeFileSync(target, h.value, { mode: 0o600 });
    fs.symlinkSync(target, temp);
    expect(await refuse()).toContain(unsafe);
    rmSync(temp);
    fs.linkSync(target, temp);
    expect(await refuse()).toContain(unsafe);
    rmSync(temp);
    writeFileSync(temp, h.value, { mode: 0o600 });
    const lstat = fs.lstatSync;
    const owner = spyOn(fs, "lstatSync").mockImplementation(((path: string, options?: { bigint?: boolean }) => {
      const stat = Reflect.apply(lstat, fs, [path, options]);
      if (path === temp && options?.bigint) Object.defineProperty(stat, "uid", { value: stat.uid + 1n });
      return stat;
    }) as typeof fs.lstatSync);
    try { expect(await refuse()).toContain(unsafe); } finally { owner.mockRestore(); }

    // Directory order is unspecified. A safe batch may precede the unsafe temp.
    fs.chmodSync(temp, 0o644);
    const remaining = new Set(legacyTemps);
    for (const name of remaining) writeFileSync(h.file(name), h.value, { mode: 0o600 });
    let message = await refuse();
    if (!message.includes(unsafe)) {
      clearListedTemps(h, remaining, message);
      message = await refuse();
    }
    expect(message).toContain(unsafe);
    expect(readFileSync(temp, "utf8")).toBe(h.value);
  } finally { h.close(); }
}, 30000);

test.skipIf(!metadataPlatform)("#1204 missing brief and temp before swap need no restoration", async () => {
  const h = await briefHome();
  try {
    const done = await applyPurge(h.home, h.plan, { checkpoint(point) {
      if (point === "after-seal") for (const name of [briefNames[1]!, tempNames[0]!]) rmSync(h.file(name));
    } });
    expect(done).toMatchObject({ sidecarsRemoved: 1 });
    expect(readPurgeState(h.home)).toBeUndefined();
    for (const name of [...briefNames, ...tempNames]) expect(fs.existsSync(h.file(name))).toBeFalse();
  } finally { h.close(); }
}, 30000);

test.skipIf(!metadataPlatform)("#1204 a refresh without a new row before sealing leaves a discardable stage", async () => {
  const h = await briefHome();
  try {
    const db = readFileSync(h.file("capture.db"));
    for (const at of ["intent", "before-seal"]) {
      await expect(applyPurge(h.home, h.plan, { checkpoint(point) {
        if (point === at) writeFileSync(h.file(briefNames[1]!), "synthetic refresh " + at);
      } })).rejects.toThrow(/before sealing.*amem purge --resume/);
      const state = readPurgeState(h.home)!;
      expect(fs.existsSync(join(h.home, "purge-stage-" + state.successor.generation, "replacement.json"))).toBeFalse();
      expect(await resumePurge(h.home)).toMatchObject({ discarded: true });
      expect(readPurgeState(h.home)).toBeUndefined();
      expect(readFileSync(h.file("capture.db"))).toEqual(db);
    }
  } finally { h.close(); }
}, 30000);

test.skipIf(!metadataPlatform)("#1204 resume names the added temp even with 64 already sealed", async () => {
  const h = await briefHome();
  try {
    const recorded = Array.from({ length: 64 - tempNames.length }, (_, i) => `brief-capture.json.${100 + i}.0123456789abcdef.tmp`);
    for (const name of recorded) writeFileSync(h.file(name), h.value, { mode: 0o600 });
    const added = "brief-capture.json.1.0123456789abcdef.tmp";
    await expect(applyPurge(h.home, h.plan, { checkpoint(point) {
      if (point === "after-seal") {
        writeFileSync(h.file(added), h.value, { mode: 0o600 });
        throw new Error("sealed fixture");
      }
    } })).rejects.toThrow("sealed fixture");
    const refusal = await resumePurge(h.home).then(() => "", error => String(error));
    expect(refusal).toContain(added);
    expect(refusal).toContain("amem purge --resume");
    for (const name of [...recorded, ...tempNames]) expect(refusal).not.toContain(name);
    rmSync(h.file(added));
    expect(await resumePurge(h.home)).toMatchObject({ sidecarsRemoved: 1 });
    for (const name of [...recorded, ...tempNames]) expect(fs.existsSync(h.file(name))).toBeFalse();
  } finally { h.close(); }
}, 30000);
