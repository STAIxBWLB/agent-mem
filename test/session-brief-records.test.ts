import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CaptureStore } from "../src/memory/capture.ts";
import { buildCaptureBriefCache } from "../src/brief-capture.ts";
import { processSignature } from "../src/memory/platform.ts";
import { sessionStartBrief } from "../src/session-brief.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
function fixture() {
  const f = hookFixture(); cleanup.push(f.close);
  const store = new CaptureStore({ memoryDir: f.base, project: f.project }); let n = 0;
  const append = (excerpt: string, event = "Record", extra: { paths?: string[]; subagent?: boolean; session?: string; at?: string } = {}) => store.append({
    project: f.project, agent: "claude", event, excerpt, paths: ["src/a.ts"], at: new Date(Date.now() - 60_000 + n++).toISOString(), ...extra,
  });
  cleanup.push(() => store.close());
  const options = { cwd: f.cwd, base: f.base, project: f.project, maxTokens: 8000, measureOnly: {}, timeRemaining: () => 2000 };
  return { ...f, append, options, cache: join(store.dir, "brief-capture-v2.json"),
    prepare: () => buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.cwd, builtThrough: store.briefCommitId }),
  };
}
function lines(context: string): { event: string; excerpt: string; paths: string[] }[] {
  return context.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line))
    .filter(line => line.section === "capture").map(line => line.data);
}

const decision = "amem: decision | - | 새결정은 검증 후 보류하고 테스트만 한다";
const sibling = "a".repeat(16), own = "b".repeat(16);
const older = "이전작업 자료입니다. ";
function startup(f: ReturnType<typeof fixture>, budget: number, prepared = () => {}) {
  f.prepare(); prepared();
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ briefBytes: budget }));
  const child = f.runFunctional("SessionStart", { source: "startup" }, {}, 2000, "codex");
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  const context: string = JSON.parse(child.stdout.toString()).hookSpecificOutput.additionalContext;
  expect(Buffer.byteLength(context)).toBeLessThanOrEqual(budget);
  expect(context).toContain("coverage work=");
  return context;
}

for (const budget of [1200, 1000]) for (const repeat of [1, 40]) {
  test(`#1224 a newer decision survives an older sibling recap of ${repeat} phrases at ${budget} bytes`, () => {
    const f = fixture();
    f.append(older.repeat(repeat), "Recap", { paths: [], session: sibling });
    f.append(decision, "Record", { paths: [], session: own });
    const context = startup(f, budget), rows = lines(context);
    expect(rows.map(row => row.event)).toEqual(["Record", "Recap"]);
    expect(rows[0]!.excerpt).toBe(decision);
    expect(rows[1]!.excerpt).toContain("이전작업");
    expect(older.repeat(repeat).startsWith(rows[1]!.excerpt)).toBe(true);
    if (repeat > 1) expect(context).toContain("capture=partial");
  });
}

test("#1224 a lower ceiling leaves a fitting decision whole and reports a skipped sibling summary", () => {
  const f = fixture();
  f.append(older.repeat(40), "Recap", { paths: [], session: sibling });
  f.append(decision, "Record", { paths: [], session: own });
  const context = startup(f, 850);
  expect(lines(context).map(row => row.excerpt)).toEqual([decision]);
  expect(context).toContain("capture=partial");
});

for (const count of [1, 5]) for (const tied of [false, true]) test(`#1224 a newer decision found only in the compatibility cache leads ${count} cached Records${tied ? " of the same instant" : ""}`, () => {
  const f = fixture();
  f.append(older.repeat(40), "Recap", { paths: [], session: sibling });
  const row = { paths: [], session: own, ...(tied ? { at: new Date().toISOString() } : {}) };
  for (let n = 0; n < count; n++) f.append(`amem: decision | - | 이전결정 ${n}`, "Record", row);
  f.prepare();
  const selected = readFileSync(f.cache, "utf8");
  f.append(decision, "Record", row);
  const context = startup(f, 850, () => writeFileSync(f.cache, selected));   // an older writer leaves the selected cache behind
  expect(lines(context)[0]!.excerpt).toBe(decision);
});

test("#1224 header growth shortens or drops the summary before the newer decision at every budget", () => {
  const f = fixture();
  f.append(older.repeat(40), "Recap", { paths: [], session: sibling });
  f.append(decision, "Record", { paths: [], session: own });
  const seen = new Set<string>();
  for (let budget = 700; budget <= 1200; budget += 20) {
    const events = lines(startup(f, budget)).map(row => row.event);
    seen.add(events.join());
    expect(["", "Record", "Record,Recap"], `${budget} bytes`).toContain(events.join());
  }
  expect(seen).toContain("Record");
  expect(seen).toContain("Record,Recap");
});

for (const mode of ["same session", "older record", "subagent"] as const) test(`#1224 ${mode} leaves the summary reservation intact`, () => {
  const f = fixture();
  const record = () => f.append(decision, "Record", { paths: [], session: mode === "same session" ? sibling : own, subagent: mode === "subagent" });
  if (mode === "older record") record();
  f.append(older.repeat(40), "Recap", { paths: [], session: sibling });
  if (mode !== "older record") record();
  const context = startup(f, 1000);
  expect(lines(context).map(row => row.event)).toEqual(["Recap"]);
  expect(context).toContain("이전작업");
});

test("five recent anchored main-session records lead summaries and raw rows, with no sixth Record fallback", async () => {
  const f = fixture();
  for (let n = 0; n < 6; n++) f.append(`amem: finding | src/a.ts | fact ${n}`);
  f.append("summary", "Recap"); f.append("raw", "PostToolUse");
  const result = await sessionStartBrief(f.options), rows = lines(result.context);
  expect(rows.slice(0, 5).map(row => row.excerpt)).toEqual([5, 4, 3, 2, 1].map(n => `amem: finding | src/a.ts | fact ${n}`));
  expect(rows.slice(5).map(row => row.event)).toEqual(["Recap", "PostToolUse"]);
  expect(result.context).not.toContain("fact 0");
  expect(result.coverage.capture).toBe("partial");
});

test("project-bound anchorless decisions/contracts enter the brief but invalid or subagent records stay out", async () => {
  const f = fixture();
  f.append("amem: finding | src/a.ts | allowed");
  f.append("amem: finding | src/a.ts | subagent", "Record", { subagent: true });
  f.append("amem: decision | - | project decision", "Record", { paths: [] });
  f.append("amem: contract | - | project contract", "Record", { paths: [] });
  f.append("amem: fix | - | invalid anchorless -> fix", "Record", { paths: [] });
  f.append("amem: finding | src/a.ts | mismatched", "Record", { paths: ["src/b.ts"] });
  f.append("unstructured excerpt"); f.append("raw allowed", "PostToolUse");
  const result = await sessionStartBrief(f.options);
  expect(lines(result.context).map(row => row.excerpt)).toEqual([
    "amem: contract | - | project contract", "amem: decision | - | project decision", "amem: finding | src/a.ts | allowed", "raw allowed",
  ]);
});

test("whole-row policy is applied before a Record receives brief priority", async () => {
  const f = fixture();
  f.append("amem: finding | src/a.ts | permitted"); f.append("amem: finding | src/a.ts | refused");
  const result = await sessionStartBrief({ ...f.options, policy: { host: { screen: async value => !JSON.stringify(value).includes("refused") } } });
  expect(lines(result.context).map(row => row.excerpt)).toEqual(["amem: finding | src/a.ts | permitted"]);
});

test("Record bytes take priority over raw captures without exceeding the same brief ceiling", async () => {
  const f = fixture();
  f.append("amem: fix | src/a.ts | race -> serialize writes");
  for (let n = 0; n < 4; n++) f.append(`raw-${n}: ` + "x".repeat(230), "PostToolUse");
  const result = await sessionStartBrief({ ...f.options, maxTokens: 500 });
  expect(result.tokens).toBe(Buffer.byteLength(result.context));
  expect(result.tokens).toBeLessThanOrEqual(500);
  expect(lines(result.context)[0]?.excerpt).toBe("amem: fix | src/a.ts | race -> serialize writes");
  expect(lines(result.context).filter(row => row.event === "PostToolUse")).toHaveLength(0);
});

test("native cache preserves canonical Record-before-summary placement without raw fill", async () => {
  const f = fixture();
  f.append("amem: finding | src/a.ts | native record");
  f.append("native summary", "Recap"); f.append("native raw", "PostToolUse");
  f.prepare();
  const result = await sessionStartBrief({ cwd: f.cwd, base: f.base, project: f.project, maxTokens: 1200,
    nativeSession: { signature: processSignature(process.pid)! }, timeRemaining: () => 70 });
  expect(lines(result.context).map(row => row.excerpt)).toEqual(["amem: finding | src/a.ts | native record", "native summary"]);
  expect(result.context).not.toContain("native raw");
});
