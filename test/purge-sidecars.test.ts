import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureStore } from "../src/memory/capture.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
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
    expect(() => buildPurgeSidecar(stage, now.find(source => source.store === "candidate")!)).toThrow("schema");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
