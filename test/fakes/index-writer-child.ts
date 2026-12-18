// #1041 test child: a writer of the home in AMEM_HOME in its own process, so the parent's whole-home hashing (plain descriptors opened
// and closed there) cannot drop this writer's POSIX locks. argv: <layout shared-v1|split> <project> <mode note|delete|shm> <index file>
// It prints "ready" once its frames are committed and then holds its connection; the parent kills it with SIGKILL, which leaves the
// sidecars as a crash would. note: a curated note through the store. delete: one index row deleted on a raw connection, the frame kept
// in the WAL. shm: a read and a truncating checkpoint, so a kill leaves -wal at 0 B beside a full -shm.
import { Database } from "bun:sqlite";
import { MemoryStore, openShardStore } from "../../src/memory/store.ts";

const [layout, project, mode, file] = process.argv.slice(2) as [string, string, string, string];
const memoryDir = process.env.AMEM_HOME!;
let held: unknown;
if (mode === "note") {
  const store = layout === "split" ? openShardStore({ memoryDir, project, deferPromotions: true }) : new MemoryStore({ memoryDir, deferPromotions: true });
  store.note({ op: "note", project, scope: "project", tier: "long", kind: "contract", text: "#1041 second note, still in the WAL", peer: "person", source: "person", about: [] });
  held = store;
} else {
  const db = new Database(file);
  db.run("PRAGMA wal_autocheckpoint = 0");
  if (mode === "delete") db.run("DELETE FROM entries WHERE rowid = (SELECT MIN(rowid) FROM entries)");
  else { db.query("SELECT count(*) FROM sqlite_master").get(); db.run("PRAGMA wal_checkpoint(TRUNCATE)"); }
  held = db;
}
process.stdout.write("ready\n");
// Keeps the connection reachable: a collected Database closes, and its close checkpoints the WAL.
setInterval(() => held, 1 << 30);
