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
import { applyPurge, readPurgeState, resumePurge } from "../src/memory/purge-generation.ts";
import { decodePurgePlan, planPurge } from "../src/memory/purge-plan.ts";
import * as handleHelper from "../src/memory/purge-handle-helper.ts";
import { assertPurgeSidecarsClosed, scanReadableLinuxHandles } from "../src/memory/purge-handles.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { placementActivationFixture } from "./fakes/sync-placement-activation.ts";
import { inspectionFilesystemSnapshot } from "./fakes/sync-placement-inspection.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { machineId } from "../src/memory/machine.ts";
import { shardDir } from "../src/memory/shard.ts";
import { realPath } from "../src/memory/platform.ts";
import { buildPurgeSidecar } from "../src/memory/purge-sidecars.ts";
import { previewPurgeMatches, revalidatePurgeSidecars } from "../src/memory/purge-matcher.ts";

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
    const receipt = await resumePurge(home);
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
