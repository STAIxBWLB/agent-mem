// #924 synthetic component experiment. One isolated, single-call MCP child per sample.
// Keep the production scanner, policy, 256-row appends, rankers and response limits.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { fstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { CapturePhases } from "./measure-search-r3-870-child.ts";
import type { CaptureRow } from "../src/memory/capture.ts";
import type { ReadWindow } from "../src/memory/search-fts.ts";

const modes = ["control", "split", "window", "batch"] as const;
type Mode = typeof modes[number];
type Label = "broad" | "selective" | "empty";
const ms = performance.now.bind(performance);
const round = (n: number) => Math.round(n * 1000) / 1000;
function peak() {
  // As in the tagged matrix, read this executable's high-water mark. The child's
  // getrusage maximum can include the fixture-building parent's pre-exec RSS.
  const kib = /^VmHWM:\s+(\d+)\s+kB$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1];
  if (!kib) throw Error("run the capture probe on Linux with /proc/self/status available");
  return round(Number(kib) / 1024);
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function anonymousFiles() {
  const files = new Map<number, number>();
  for (const fd of readdirSync("/proc/self/fd")) {
    try {
      const stat = fstatSync(Number(fd));
      if (stat.isFile() && stat.nlink === 0) files.set(stat.ino, stat.mode & 0o777);
    } catch { /* directory descriptor already closed */ }
  }
  return files;
}
function inspectTemp(db: Database, before: Map<number, number>) {
  const scalar = (sql: string) => Object.values(db.query(sql).get() as Record<string, number>)[0]!;
  const pageBytes = scalar("PRAGMA temp.page_size"), cacheKiB = -scalar("PRAGMA temp.cache_size");
  const spillPages = scalar("PRAGMA temp.cache_spill");
  const files = [...anonymousFiles()].filter(([ino]) => !before.has(ino));
  if (db.inTransaction || scalar("PRAGMA temp_store") !== 1 || cacheKiB !== 2048 || spillPages <= 0
    || spillPages * pageBytes > cacheKiB * 1024 || files.some(([, mode]) => mode !== 0o600)
    || scalar("SELECT count(*) FROM main.sqlite_master") !== 0) throw Error("unexpected TEMP state");
  return { pageBytes, cacheKiB, spillPages, files: files.length, pages: scalar("PRAGMA temp.page_count"),
    segments: scalar("SELECT count(DISTINCT segid) FROM temp.docs_idx") };
}

type Raw = { id: number; at: string };
const interval = () => ({ pages: 0, windows: 0, joined: 0, match: 0, body: 0, convert: 0, current: 0, revision: 0 });
function observe(mode: Mode, expected: number) {
  const quarters = Array.from({ length: 4 }, interval);
  const plans: Record<string, string[]> = {};
  let consumed = 0, commits = 0, batches = 0, ranks = "", temp: ReturnType<typeof inspectTemp> | undefined;
  const quarter = () => quarters[Math.min(3, Math.floor(consumed * 4 / Math.max(1, expected)))]!;
  const before = anonymousFiles();
  const idsHash = createHash("sha256");
  let owner: object | undefined, pending: number[] = [], version = -1, changes = -1;
  const width = mode === "split" ? 256 : 8192;
  const split = mode === "split" || mode === "window";
  const describe = (db: Database, key: string, sql: string, args: (string | number)[]) => {
    if (!plans[key]) plans[key] = (db.query("EXPLAIN QUERY PLAN " + sql).all(...args) as { detail: string }[]).map(row => row.detail);
  };
  // Only this child and this search can see the pending IDs. The injected call
  // follows checkReadBinding, index selection and the normal read-window builder.
  const page = (store: object, db: Database, window: ReadWindow, plan: { from: string; order: string },
    columns: string, where: string[], bind: (string | number)[], toRow: (raw: Raw) => CaptureRow) => {
    if (window.limit !== 256 || window.order !== "id" || plan.order !== "mcp_fts.rowid"
      || where.at(-1) !== "mcp_fts MATCH ?") throw Error("capture query shape changed");
    const q = quarter();
    q.pages++;
    let last: number | undefined;
    let rows: Raw[];
    const cursor = Number(window.after?.id ?? 0);
    if (!split) {
      const sql = `SELECT rows.*, ${columns} FROM ${plan.from} WHERE ${where.join(" AND ")} ORDER BY ${plan.order} LIMIT ?`;
      const args = [...bind, window.limit];
      describe(db, cursor ? "joinedAfter" : "joinedFirst", sql, args);
      const start = ms();
      rows = db.query(sql).all(...args) as Raw[];
      q.joined += ms() - start;
      last = rows.at(-1)?.id;
    } else {
      rows = db.transaction(() => {
        const start = ms();
        // Pin main before reading the external and same-connection revisions.
        const own = db.query("SELECT total_changes() AS n, (SELECT id FROM main.rows LIMIT 1) AS pin").get() as { n: number };
        const other = db.query("PRAGMA main.data_version").get() as { data_version: number };
        if (owner !== store || other.data_version !== version || own.n !== changes) pending = [];
        owner = store; version = other.data_version; changes = own.n;
        q.revision += ms() - start;
        if (!pending.length) {
          const sql = "SELECT rowid AS id FROM mcp_fts WHERE mcp_fts MATCH ? AND rowid > ? ORDER BY rowid LIMIT ?";
          const args = [bind.at(-1)!, cursor, width];
          describe(db, "ids", sql, args);
          const start = ms();
          pending = (db.query(sql).all(...args) as { id: number }[]).map(row => row.id);
          q.match += ms() - start;
          q.windows++;
          if (!pending.length) return [];
        }
        const ids = pending.splice(0, window.limit);
        last = ids.at(-1); // advance only over the consumed slice, even if its project/time filter returned no bodies
        const filters = where.slice(0, -1).map(term => term === "mcp_fts.rowid > ?" ? "id > ?" : term);
        const sql = `SELECT rows.*, ${columns} FROM rows WHERE ${filters.join(" AND ")} AND id IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT ?`;
        const args = [...bind.slice(0, -1), JSON.stringify(ids), window.limit];
        describe(db, cursor ? "bodyAfter" : "bodyFirst", sql, args);
        const bodyStart = ms();
        const raw = db.query(sql).all(...args) as Raw[];
        q.body += ms() - bodyStart;
        return raw;
      }).deferred();
    }
    const start = ms(), converted = rows.map(toRow);
    q.convert += ms() - start;
    consumed += rows.length;
    idsHash.update(JSON.stringify(converted.map(row => row.id)));
    return { rows: converted, engine: "fts5", ...(last === undefined ? {} : { next: { position: last, id: String(last), at: rows.at(-1)?.at ?? "" } }) };
  };
  const experiment = {
    page,
    current(get: () => unknown) {
      const start = ms(), store = get();
      quarter().current += ms() - start;
      return store;
    },
    transaction(db: Database, insert: () => void) {
      if (mode !== "batch") { batches++; commits++; return db.transaction(insert); }
      // Group only writes to the disposable index. The capture database never
      // holds a cursor or transaction during a policy await. No inner savepoints.
      return () => {
        if (batches % 32 === 0) db.run("BEGIN");
        insert();
        batches++;
        if (batches % 32 === 0 || batches === Math.ceil(expected / 256)) { db.run("COMMIT"); commits++; }
      };
    },
    ranks(best: unknown, groups: unknown) { ranks = hash([best, groups]); },
    inspect(db: Database) { temp = inspectTemp(db, before); },
  };
  Object.assign(globalThis, { __experiment: experiment });
  return () => {
    if (!temp || !ranks || consumed !== expected || batches !== Math.ceil(expected / 256)
      || commits !== Math.ceil(batches / (mode === "batch" ? 32 : 1))) throw Error("incomplete capture experiment");
    const spillClosed = [...anonymousFiles()].every(([ino]) => before.has(ino));
    if (!spillClosed) throw Error("anonymous TEMP file survived close");
    return { ranks, ids: idsHash.digest("hex"), peakMiB: peak(), commits, temp, plans,
      quarters: quarters.map(q => Object.values(q).map(round)) };
  };
}

// The preload from #870 handles phase clocks. These additional, anchor-checked
// substitutions run only in the disposable child and leave the checkout intact.
function installExperiment() {
  Bun.plugin({ name: "capture-feasibility", setup(builder) {
    builder.onLoad({ filter: /[/]src[/]memory[/](capture|search-fts)[.]ts$/ }, ({ path }) => {
      let source = readFileSync(path, "utf8");
      const replace = (anchor: string, replacement: string) => {
        const parts = source.split(anchor);
        if (parts.length !== 2) throw Error("check the #924 experiment anchors against the measured revision");
        source = parts.join(replacement);
      };
      if (path.endsWith("/capture.ts")) {
        const select = 'const rows = this.db.query(`SELECT rows.*, ${columns} FROM ${plan.from}';
        replace(select, "if (window.query && window.order === 'id') return globalThis.__experiment.page(this, this.db, window, plan, columns, where, bind, toRow);\n    " + select);
      } else {
        replace("this.db.transaction(() => {", "globalThis.__experiment.transaction(this.db, () => {");
        replace("this.closed = true;", "this.closed = true; globalThis.__experiment.inspect(this.db);");
      }
      return { contents: source, loader: "ts" };
    });
  } });
}

async function child() {
  const [mode, query, count] = process.argv.slice(2), expected = Number(count);
  const root = process.env.HOME, cwd = process.cwd();
  if (!root || !root.includes("/amem-search-r3-870-") || cwd !== join(root, "project") || process.env.TMPDIR !== root
    || process.env.AMEM_HOME !== join(root, "memory") || !modes.includes(mode as Mode) || !query
    || !Number.isSafeInteger(expected) || expected < 0 || !("__captureProbe" in globalThis))
    throw Error("use the isolated --capture-feasibility driver");
  installExperiment();
  const { mcpSessionOptions } = await import("../src/mcp-session.ts");
  const backend = mcpSessionOptions({ version: "0.0.0-bench", skills: false, preload: async () => {} });
  const finish = observe(mode as Mode, expected);
  let response: unknown;
  try {
    response = await backend.tools.amem_search!({ query, limit: 20 }, { cwd, env: { AMEM_HOME: process.env.AMEM_HOME, HOME: root } } as never);
    const result = response as { engine: string; hits: unknown[] };
    if (result.engine !== "fts5" || result.hits.length !== (expected ? 20 : 0)) throw Error("capture results changed");
  } finally { await backend.close?.(); }
  console.log(JSON.stringify({ ...finish(), response: hash(response) }));
}
if (import.meta.main) await child();

export async function measureCaptureFeasibility(root: string, matches: Record<Label, number>, queries: Record<Label, string>,
  env: NodeJS.ProcessEnv, smoke: boolean): Promise<void> {
  const references = new Map<Label, string>();
  const phaseFile = join(root, "capture-times.json"), cwd = join(root, "project");
  const labels: Label[] = ["broad", "selective", "empty"];
  console.log(JSON.stringify({ quarterFields: Object.keys(interval()), timeUnit: "ms" }));
  for (let roundIndex = 0; roundIndex < (smoke ? 1 : 15); roundIndex++) {
    const first = roundIndex < 3 ? roundIndex : 1 + (roundIndex - 3) % 2;
    for (const label of [...labels.slice(first), ...labels.slice(0, first)]) {
      if (roundIndex >= 3 && label === "broad") continue;
      const order = modes.filter(mode => mode !== "split" || label === "broad");
      if (roundIndex % 2) order.reverse();
      for (const mode of order) {
        const proc = Bun.spawn([process.execPath, "--smol", "--preload", join(root, "capture-probe.ts"),
          import.meta.path, mode, queries[label], String(matches[label])], { cwd, env, stdout: "pipe", stderr: "pipe" });
        const [out, err, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        if (status !== 0) throw Error(`check the synthetic ${label}/${mode} child: ${err.slice(-800)}`);
        const { ids, ranks, response, plans, ...sample } = JSON.parse(out) as ReturnType<ReturnType<typeof observe>> & { response: string };
        const phases = JSON.parse(readFileSync(phaseFile, "utf8")) as CapturePhases[];
        rmSync(phaseFile);
        const p = phases[0];
        if (phases.length !== 1 || !p || p.candidates !== matches[label] || p.screened !== p.candidates
          || p.appended !== p.candidates || p.batches !== Math.ceil(p.candidates / 256)) throw Error("check exhaustive capture counts");
        const signature = JSON.stringify([ids, ranks, response]);
        if (!references.has(label)) references.set(label, signature);
        if (signature !== references.get(label)) throw Error(`check ${mode} candidate order, rankings and bounded response`);
        if (!roundIndex && label === "broad" && (mode === "control" || mode === "window")) console.log(JSON.stringify({ mode, plans }));
        console.log(JSON.stringify({ label, round: roundIndex + 1, mode, ...sample,
          read: round(p.readMs), append: round(p.appendMs), rank: round(p.bestMs + p.groupsMs) }));
      }
    }
  }
}
