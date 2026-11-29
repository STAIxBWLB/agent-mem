import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAlias } from "../src/memory/aliases.ts";
import { CaptureStore } from "../src/memory/capture.ts";

type Filters = NonNullable<Parameters<CaptureStore["rowsFiltered"]>[0]>;
const TOTAL = 21_025, WINDOW = 128;
const since = "2026-11-28T00:00:01.000Z";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "amem-capture-filtered-")), memoryDir = join(root, "memory");
  const project = "fixture/current", alias = "fixture/previous";
  try {
    const writer = new CaptureStore({ memoryDir, project }), dir = writer.dir;
    writer.close();
    const db = new Database(join(dir, "capture.db"));
    try {
      const insert = db.query("INSERT INTO rows (at,project,agent,event,tool,paths,status,excerpt,bytes) VALUES (?,?,?,?,?,'[]',NULL,?,?)");
      db.transaction(() => {
        for (let id = 1; id <= TOTAL; id++) {
          const at = id > TOTAL - 47 ? since : "2026-11-28T00:00:00.000Z";
          const body = `synthetic row ${id}`;
          insert.run(at, id % 2 ? project : alias, "fixture", id % 3 ? "PostToolUse" : "Record",
            id % 5 ? (id % 2 ? "Read" : "Bash") : null, body, Buffer.byteLength(body));
        }
      })();
      expect(db.query("SELECT count(*) AS n FROM rows").get()).toEqual({ n: TOTAL });
    } finally { db.close(); }
    appendAlias(memoryDir, { alias, key: project, actor: "person", machine: "a".repeat(16) });
    const reader = new CaptureStore({ memoryDir, project: alias, readOnly: true, recentReadRows: true, maxReadRows: WINDOW });
    return { reader, project, alias, close: () => { try { reader.close(); } finally { rmSync(root, { recursive: true, force: true }); } } };
  } catch (error) { rmSync(root, { recursive: true, force: true }); throw error; }
}

test("#676: SQL filters have rows().filter() parity inside a tied, aliased window over 20k rows", () => {
  const { reader, project, alias, close } = fixture();
  try {
    const raw = reader.rows();
    expect(reader.recentReadTruncated).toBe(true);
    expect(raw).toHaveLength(WINDOW);
    expect(raw[0]?.id).toBe(TOTAL - WINDOW + 1);
    expect(raw.at(-1)?.id).toBe(TOTAL);
    expect(raw.some(row => row.project === alias)).toBe(true);
    expect(raw.some(row => row.project === project)).toBe(true);
    const matrix: Filters[] = [
      {}, { kinds: [] }, { toolNames: [] }, { since },
      { kinds: ["Record"], since, limit: 23 },
      { toolNames: ["Read", "Bash"], kinds: ["PostToolUse", "Record"], since, sinceId: TOTAL - 56 },
      { project: alias, sinceId: TOTAL - 110, limit: 22, toolNames: ["Bash"] },
      { project, toolNames: ["Read"], kinds: ["PostToolUse"] },
      { kinds: ["record"], toolNames: ["read"] },
    ];
    for (const options of matrix) {
      const { kinds, toolNames, since, ...window } = options;
      const expected = reader.rows(window).filter(row =>
        (kinds === undefined || kinds.includes(row.event))
        && (toolNames === undefined || row.tool !== null && toolNames.includes(row.tool))
        && (since === undefined || row.at >= since));
      expect(reader.rowsFiltered(options), JSON.stringify(options)).toEqual(expected);
    }
    expect(reader.rowsFiltered({ limit: 1, since })).toEqual([]);
    expect(reader.rowsFiltered({ since })[0]?.at).toBe(since);
    expect(reader.rows()).toEqual(raw);
  } finally { close(); }
});

test("#676: the actual filter query seeks the retained IDs and loads matched bodies by rowid", () => {
  const { reader, alias, close } = fixture();
  const original = Database.prototype.query;
  let plan: string[] = [];
  const probe = spyOn(Database.prototype, "query").mockImplementation((function(this: Database, sql: string) {
    const statement = original.call(this, sql);
    if (!sql.startsWith("WITH raw_window AS MATERIALIZED")) return statement;
    return { all: (...bindings: (string | number)[]) => {
      plan = (original.call(this, `EXPLAIN QUERY PLAN ${sql}`).all(...bindings) as { detail: string }[]).map(row => row.detail);
      return statement.all(...bindings);
    } } as typeof statement;
  }) as typeof Database.prototype.query);
  try {
    const rows = reader.rowsFiltered({ project: alias, kinds: ["Record"], toolNames: ["Bash"], since, sinceId: TOTAL - 56, limit: 40 });
    expect(rows.length).toBeGreaterThan(0);
    expect(plan.filter(detail => /^SEARCH rows USING INTEGER PRIMARY KEY/i.test(detail))).toHaveLength(2);
    expect(plan.some(detail => /^SCAN rows\b/i.test(detail))).toBe(false);
    if (process.env.AMEM_CAPTURE_FILTER_PLAN === "1") for (const detail of plan) console.log(detail);
  } finally { probe.mockRestore(); close(); }
});
