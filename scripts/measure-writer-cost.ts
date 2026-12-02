/** #702: per-sync writer measurement cost on N copies of this package's runtime (no network, no home). */
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { measureSyncPlacementWriters } from "../src/memory/sync-placement-writers.ts";

const counts = [13, 17], runs = 5, repo = fileURLToPath(new URL("..", import.meta.url));
const base = mkdtempSync(join(tmpdir(), "amem-writer-cost-"));
try {
  const roots: string[] = [];
  for (let i = 0; i < Math.max(...counts); i++) {
    const root = join(base, `writer-${i}`); mkdirSync(root, { mode: 0o755 });
    for (const name of ["package.json", "src", "bin", "hooks", ".claude-plugin"]) try { cpSync(join(repo, name), join(root, name), { recursive: true }); } catch { /* optional */ }
    roots.push(root);
  }
  for (const n of counts) {
    const ms: number[] = []; let files = 0, bytes = 0;
    for (let r = 0; r < runs; r++) {
      const start = performance.now(), m = measureSyncPlacementWriters(roots.slice(0, n)); ms.push(performance.now() - start);
      files = m.sizes!.reduce((s, x) => s + x.files, 0); bytes = m.sizes!.reduce((s, x) => s + x.bytes, 0);
    }
    ms.sort((a, b) => a - b);
    console.log(JSON.stringify({ roots: n, files, bytes, runs, medianMs: Math.round(ms[Math.floor(runs / 2)]!), maxMs: Math.round(ms.at(-1)!) }));
  }
} finally { rmSync(base, { recursive: true, force: true }); }
