import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CandidateStore } from "../src/memory/candidates.ts";
import { runCli } from "../src/cli.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { hashJSON } from "../src/memory/generation.ts";
import { openPurgeMatcher } from "../src/memory/purge-matcher.ts";
import { planPurge } from "../src/memory/purge-plan.ts";
import { createPlacementInspectionFixture, inspectionNote } from "./fakes/sync-placement-inspection.ts";

test("purge preview seals the exact target and promotion closure without modifying the home", async () => {
  const f = await createPlacementInspectionFixture({ seed(store, project) {
    const target = store.note(inspectionNote("synthetic purge target", project));
    const promoted = store.note({ ...inspectionNote("synthetic promotion", project), promotedFrom: target });
    const successor = store.note({ ...inspectionNote("independent successor", project), supersedes: target });
    return { target, promoted, successor };
  } });
  try {
    const before = f.snapshot(), plan = planPurge(f.home, { entryId: f.ids.target! });
    expect(plan.remove.map(row => row.id)).toEqual([f.ids.target!, f.ids.promoted!].sort());
    expect(plan.source.epoch).toBe(f.epochHash);
    expect(plan.source.generation).toBe(f.generation);
    const { seal, ...body } = plan;
    expect(seal).toBe(hashJSON(body));
    expect(JSON.stringify(plan)).not.toContain("synthetic purge target");
    expect(plan.next).toContain("Rotate or revoke");
    expect(f.snapshot()).toEqual(before);
  } finally { f.close(); }
}, 30_000);

test("private matcher refuses links, shared permissions and oversize without echoing paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "amem-private-matcher-")), file = join(dir, "private-name"), link = join(dir, "link");
  try {
    writeFileSync(file, "match\nwithout decoding JSON escapes", { mode: 0o600 });
    expect(openPurgeMatcher(file)).toBe("match\nwithout decoding JSON escapes");
    symlinkSync(file, link);
    expect(() => openPurgeMatcher(link)).toThrow("Purge matcher input is unavailable");
    chmodSync(file, 0o644);
    expect(() => openPurgeMatcher(file)).toThrow("Purge matcher input is unavailable");
    chmodSync(file, 0o600);
    writeFileSync(file, "a".repeat(4097));
    expect(() => openPurgeMatcher(file)).toThrow("Purge matcher input is unavailable");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI previews exact capture and candidate matches without publishing the matcher or changing files", async () => {
  const f = await createPlacementInspectionFixture();
  const text = "private synthetic matcher value", file = join(f.root, "matcher");
  const previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.home;
  try {
    const capture = new CaptureStore({ memoryDir: f.home, project: f.project });
    try {
      expect(capture.append({ project: f.project, agent: "test", event: "Record", excerpt: text, paths: [] })).toMatchObject({ id: 1 });
    } finally { capture.close(); }
    const candidates = new CandidateStore({ memoryDir: f.home });
    let candidate: string;
    try { candidate = candidates.put({ project: f.project, kind: "memory", text }, "public"); }
    finally { candidates.close(); }
    writeFileSync(file, text, { mode: 0o600 });
    const before = f.snapshot();
    const plan = JSON.parse(await runCli(["purge", f.ids.project!, "--match-file", "matcher"], { cwd: f.root, env: {} }));
    expect(plan.sidecars?.matches).toEqual([
      { store: "capture", location: expect.stringMatching(/^[a-f0-9]{16}$/), id: "1", rowHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
      { store: "candidate", location: "home", id: candidate, rowHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ]);
    expect(JSON.stringify(plan)).not.toContain(text);
    expect(JSON.stringify(plan)).not.toContain(file);
    expect(f.snapshot()).toEqual(before);
  } finally {
    if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous;
    f.close();
  }
}, 30_000);
