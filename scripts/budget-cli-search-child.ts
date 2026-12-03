import { Database } from "bun:sqlite";
import { join } from "node:path";
import { walkShards } from "../src/memory/catalog.ts";
import { readCaptureConfig } from "../src/memory/capture.ts";
import { searchAllProjects } from "../src/memory/cross-project.ts";
import { ftsTerms } from "../src/memory/search-fts.ts";
import { peakRssKB } from "./budget-rss.ts";

const home = process.env.AMEM_HOME, query = process.argv[2];
if (!home || !query) throw Error("expected a synthetic AMEM_HOME and query");
const limit = 50, start = performance.now();
const result = searchAllProjects(home, query, { limit });
const searchMs = performance.now() - start, searchPeakMiB = peakRssKB() / 1024;
const renderStart = performance.now();
const outputBytes = Buffer.byteLength(JSON.stringify(result, null, 2));
const serializationMs = performance.now() - renderStart;

// Replay the capture-only fixture's default cross-project SQL separately.
// SQLite execution and Bun row fetch share a timer.
const scanStart = performance.now(), shards = walkShards(home), catalogMs = performance.now() - scanStart;
const match = ftsTerms(query);
let openCloseMs = 0, ftsFetchMs = 0, decodeMs = 0, candidateRows = 0;
for (const shard of shards) for (const dir of shard.machineDirs) {
  const cutoff = new Date(Date.now() - readCaptureConfig(dir, home).retentionDays * 86_400_000).toISOString();
  let tick = performance.now();
  const db = new Database(join(dir, "capture.db"), { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 3000");
    if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'fts' AND type = 'table'").get()) throw Error("fixture lacks FTS");
    openCloseMs += performance.now() - tick;
    tick = performance.now();
    const rows = db.query("SELECT r.*, bm25(fts) AS rank FROM fts JOIN rows r ON r.id = fts.rowid WHERE fts MATCH ? AND r.at >= ? ORDER BY rank LIMIT ?")
      .all(match, cutoff, limit * 4) as { paths: string }[];
    ftsFetchMs += performance.now() - tick;
    tick = performance.now();
    for (const row of rows) JSON.parse(row.paths);
    decodeMs += performance.now() - tick;
    candidateRows += rows.length;
  } finally {
    tick = performance.now();
    db.close();
    openCloseMs += performance.now() - tick;
  }
}
console.log(JSON.stringify({ query, searchMs, searchPeakMiB, serializationMs, outputBytes, catalogMs, openCloseMs, ftsFetchMs, decodeMs,
  candidateRows, returnedHits: result.hits.length,
  note: "Search includes cross-project merging and row construction. Replay phases are separate estimates and do not sum to search time. Person all-projects JSON does not run a per-hit read policy screen." }));
