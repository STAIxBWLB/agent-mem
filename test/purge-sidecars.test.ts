import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { amemReaderVersion } from "../src/memory/formats.ts";
import { applyPurge, readPurgeState, resumePurge } from "../src/memory/purge-generation.ts";
import { planPurge } from "../src/memory/purge-plan.ts";
import { assertPurgeSidecarsClosed, hasLinuxMatch } from "../src/memory/purge-handles.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { placementActivationFixture } from "./fakes/sync-placement-activation.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { machineId } from "../src/memory/machine.ts";
import { shardDir } from "../src/memory/shard.ts";
import { realPath } from "../src/memory/platform.ts";
import { buildPurgeSidecar } from "../src/memory/purge-sidecars.ts";
import { previewPurgeMatches, revalidatePurgeSidecars } from "../src/memory/purge-matcher.ts";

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
    const modified = verified.find(source => source.store === "candidate")!;
    const db = new Database(modified.file);
    try { db.run("CREATE TABLE unexpected (body TEXT)"); } finally { db.close(); }
    expect(() => revalidatePurgeSidecars(home, machine, plan)).toThrow("Purge matcher input");
    const now = revalidatePurgeSidecars(home, machine, previewPurgeMatches(home, machine, removed));
    expect(() => buildPurgeSidecar(stage, now.find(source => source.store === "candidate")!)).toThrow("unsupported database schema");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// Keep the real kernel FD lookup for this process without depending on external runner daemons.
function ownProcOnly() {
  const read = fs.readdirSync;
  return spyOn(fs, "readdirSync").mockImplementation(((path: string, options?: unknown) =>
    process.platform === "linux" && path === "/proc" ? [String(process.pid)] : Reflect.apply(read, fs, [path, options])) as typeof fs.readdirSync);
}

test("constructor closes a sidecar opened just as the purge barrier appeared", () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "amem-sidecar-race-")));
  const proc = ownProcOnly();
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
  } finally { spy.mockRestore(); proc.mockRestore(); rmSync(home, { recursive: true, force: true }); }
});

test("sidecar cut refuses open predecessor handles at seal and swap and recovers a completed swap", async () => {
  const f = await placementActivationFixture();
  const proc = ownProcOnly();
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
    proc.mockRestore();
    f.close();
  }
}, 30_000);

test("Linux handle proof uses locks for inaccessible same-user fds", () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-proc-fixture-")));
  const uid = process.getuid!(), foreign = uid + 1;
  const denied = join(root, "1", "fd"), read = fs.readdirSync;
  const spy = spyOn(fs, "readdirSync").mockImplementation(((path: string, options?: unknown) => {
    if (path === denied) throw Object.assign(new Error("fixture denied"), { code: "EACCES" });
    return Reflect.apply(read, fs, [path, options]);
  }) as typeof fs.readdirSync);
  try {
    mkdirSync(join(root, "1"), { mode: 0o700 });
    const status = join(root, "1", "status");
    writeFileSync(status, `Uid:\t${foreign}\t${foreign}\t${foreign}\t${foreign}\n`);
    const scan = (ids = new Set<string>()) => hasLinuxMatch(ids, uid, performance.now() + 1500, root);
    expect(scan()).toBe(false);
    writeFileSync(status, `Uid:\t${foreign}\t${uid}\t${foreign}\t${foreign}\n`);
    expect(() => scan()).toThrow("process lock table unavailable");
    const ids = new Set(["2049:123"]); // Linux dev 8:1, inode 123.
    writeFileSync(join(root, "locks"), "1: POSIX ADVISORY READ 1 08:01:999 128 128\n");
    expect(scan(ids)).toBe(false);
    writeFileSync(join(root, "locks"), "1: POSIX ADVISORY READ 1 08:01:123 128 128\n");
    expect(scan(ids)).toBe(true);
    rmSync(join(root, "locks"));
    expect(() => scan(ids)).toThrow("process lock table unavailable");
    mkdirSync(join(root, "2", "fd"), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, "2", "status"), `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    const file = join(root, "2", "fd", "3");
    writeFileSync(file, "");
    const identity = fs.statSync(file, { bigint: true });
    expect(scan(new Set([`${identity.dev}:${identity.ino}`]))).toBe(true);
  } finally { spy.mockRestore(); rmSync(root, { recursive: true, force: true }); }
});
