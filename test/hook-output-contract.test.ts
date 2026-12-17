import { test, expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { styleText } from "node:util";
import { buildCaptureBriefCache, recapDisplayExcerpt } from "../src/brief-capture.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { RECORD_INSTRUCTION, recordContextData } from "../src/hook-record.ts";
import { appendMetrics, readMetrics } from "../src/memory/metrics.ts";
import { hookFixture, recapDeadlineProbe } from "./fakes/hooks-fixture.ts";
import { HOOK_OUTPUT_BYTES } from "../src/hook-contract.ts";
import { repoConfigPath } from "../src/memory/config.ts";
import { withSessionRecap } from "../src/session-recap.ts";

function hasSystemMessage(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Object.hasOwn(value, "systemMessage")) return true;
  return Object.values(value).some(hasSystemMessage);
}

test("normal SessionStart hook emits only additionalContext and stays silent on stderr", async () => {
  const f = hookFixture();
  try {
    await f.seed();
    const result = f.runFunctional("SessionStart");
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
    const output = JSON.parse(result.stdout.toString());
    expect(typeof output.hookSpecificOutput?.additionalContext).toBe("string");
    expect(output.hookSpecificOutput.additionalContext.length).toBeGreaterThan(0);
    expect(hasSystemMessage(output)).toBe(false);
  } finally { f.close(); }
});

test("#1001 the optional display is bounded, plain text and safe to discard", async () => {
  const context = "model context", policy = { screen: async () => true };
  const plain = { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } } as const;
  // A reserved row: the model excerpt is final, and the renderer restores joiners from its source.
  const row = (sourceText: string, excerpt = sourceText) => ({ data: { excerpt, event: "Recap" }, sourceText });
  const outcome = (excerpts: (string | ReturnType<typeof row>)[], deadline = Infinity, allow = async () => true, model = context) =>
    withSessionRecap({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: model } },
      { rows: () => ({ candidates: excerpts.map(text => typeof text === "string" ? row(text) : text), otherSession: false }), source: "startup", policy }, deadline, allow);
  const render = async (...args: Parameters<typeof outcome>) => (await outcome(...args)).output;
  // #1016: the metric counts only bullets in the returned systemMessage, and a dropped display reports a fixed reason.
  expect(await outcome(["one", "two"])).toMatchObject({ shown: 2 });
  expect(await outcome(["one"])).not.toHaveProperty("skip");
  for (const [rows, skip] of [[[], "no-rows"], [["  "], "no-rows"], [["one", "two", "three", "four"], "too-many-rows"], [["한".repeat(161)], "line-bytes"]] as const)
    expect(await outcome([...rows])).toMatchObject({ shown: 0, skip });
  expect(await outcome(["one"], Infinity, async () => false)).toMatchObject({ shown: 0, skip: "policy" });
  expect(await outcome(["one"], 0)).toMatchObject({ shown: 0, skip: "deadline" });
  const red = styleText("red", "example", { validateStream: false });
  expect(red).not.toBe("example");
  expect(await render([red + "\ttext"])).toEqual({ ...plain, systemMessage: "Recent session recaps\n- example text" });
  // Keep the family emoji's ZWJs and the Persian ZWNJ, but flatten the zero-width space.
  const joined = "👨‍👩‍👧​می‌روم";
  expect(await render([row(joined, joined.replace(/[\p{Cc}\p{Cf}]/gu, " "))])).toEqual({ ...plain, systemMessage: "Recent session recaps\n- 👨‍👩‍👧 می‌روم" });
  for (const rows of [[], ["  "], ["one", "two", "three", "four"], ["한".repeat(161)], Array(3).fill("a".repeat(400))])
    expect(await render(rows)).toEqual(plain);
  expect(await render(["valid"], 0)).toEqual(plain);
  expect(await render(["valid"], Infinity, async () => { throw Error("screen unavailable"); })).toEqual(plain);
  const nearLimit = "a".repeat(HOOK_OUTPUT_BYTES - 100);
  expect(await render(["b".repeat(200)], Infinity, undefined, nearLimit))
    .toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: nearLimit } });
});

test("#1001 joined graphemes must fit both the retained model prefix and the display byte cap", () => {
  const family = "👨‍👩‍👧", flat = "👨 👩 👧";
  expect(recapDisplayExcerpt("ok " + family + " hidden", "ok 👨 👩", "Recap")).toBe("ok ");
  expect(recapDisplayExcerpt("ok " + family + " hidden", "ok " + flat, "Recap")).toBe("ok " + family);
  for (const [event, cap] of [["Recap", 480], ["Compact", 240]] as const) {
    const exact = "x".repeat(cap - Buffer.byteLength(family));
    expect(recapDisplayExcerpt(exact + family, exact + flat, event)).toBe(exact + family);
    expect(recapDisplayExcerpt("x" + exact + family, "x" + exact + flat, event)).toBe("x" + exact);
  }
});

test("#1001 the only opt-in change is a screened user message with the fitted excerpt", () => {
  const f = hookFixture();
  try {
    const cfg = join(f.base, "amem.config.json"), current = join(f.root, "new.jsonl");
    const text = "👨‍👩‍👧 hello " + "안녕👍🏿".repeat(90);
    writeFileSync(join(f.root, "previous.jsonl"), JSON.stringify({
      type: "system", subtype: "away_summary", timestamp: new Date().toISOString(), cwd: f.cwd, content: text,
    }) + "\n");
    const start = (source = "startup") => f.runFunctional("SessionStart", { source, session_id: "new", transcript_path: current });
    const plain = start().stdout.toString();
    const baseline = JSON.parse(plain);
    expect(hasSystemMessage(baseline)).toBe(false);
    const context = baseline.hookSpecificOutput.additionalContext as string;
    const excerpt = JSON.parse(context.split("\n").at(-1)!).data.excerpt as string;
    expect(excerpt.length).toBeGreaterThan(0);
    expect(excerpt.length).toBeLessThan(text.length);
    expect(excerpt).toStartWith("👨 👩 👧 ");
    expect(text.replace(/\p{Join_Control}/gu, " ").startsWith(excerpt)).toBe(true);
    expect(Buffer.byteLength(context)).toBeLessThanOrEqual(1200);
    mkdirSync(join(f.cwd, ".amem"), { recursive: true });
    writeFileSync(repoConfigPath(f.cwd), JSON.stringify({ showSessionRecap: true }));
    expect(start().stdout.length).toBe(0); // invalid repository policy fails closed
    unlinkSync(repoConfigPath(f.cwd));
    writeFileSync(cfg, JSON.stringify({ showSessionRecap: true }));
    const enabled = start();
    expect(enabled.exitCode).toBe(0);
    expect(enabled.stderr.length).toBe(0);
    expect(enabled.stdout.length).toBeLessThanOrEqual(HOOK_OUTPUT_BYTES);
    const { systemMessage, ...rest } = JSON.parse(enabled.stdout.toString());
    expect(rest).toEqual(baseline);
    expect(systemMessage).toBe("Recent session recaps\n- " + excerpt.replace("👨 👩 👧", "👨‍👩‍👧"));
    writeFileSync(cfg, JSON.stringify({ showSessionRecap: true, briefBytes: 680 }));
    const limited = JSON.parse(start().stdout.toString());
    expect(limited.hookSpecificOutput.additionalContext).not.toContain('"event":"Recap"');
    expect(limited.systemMessage).toBeUndefined();
    writeFileSync(cfg, JSON.stringify({ showSessionRecap: true }));
    for (const source of ["resume", "clear", "other"]) expect(JSON.parse(start(source).stdout.toString()).systemMessage).toBeUndefined();
    writeFileSync(cfg, JSON.stringify({ showSessionRecap: true, piiPatterns: ["Recent session recaps"] }));
    expect(start().stdout.toString()).toBe(plain);
    writeFileSync(cfg, JSON.stringify({ showSessionRecap: false }));
    expect(start().stdout.toString()).toBe(plain);
  } finally { f.close(); }
});

test("#1005 the recap accessor stays off the package root, and expired collection skips projection", async () => {
  const root = await import("../src/index.ts");
  expect("approvedRecapRows" in root).toBe(false);
  expect(typeof root.sessionStartBrief).toBe("function");
  const output = { hookSpecificOutput: { hookEventName: "SessionStart" as const, additionalContext: "context" } };
  const policy = { screen: async () => true } as unknown as Parameters<typeof withSessionRecap>[1]["policy"];
  const deadline = performance.now() + 20;
  let projected = 0, collected = false;
  const data = { get excerpt() { projected++; return "text"; }, event: "Recap" };
  const rows = () => { while (performance.now() <= deadline); collected = true; return { candidates: [{ data, sourceText: "text" }], otherSession: false }; };
  expect(await withSessionRecap(output, { rows, source: "startup", policy }, deadline, async () => true)).toEqual({ output, shown: 0, skip: "deadline" });
  expect(collected).toBe(true);
  expect(projected).toBe(0);
});

test("#1005 equal summary lines from two sessions show one bullet per retained row", () => {
  const f = hookFixture();
  try {
    const cfg = join(f.base, "amem.config.json"), at = new Date().toISOString();
    for (const session of ["first", "second"]) writeFileSync(join(f.root, session + ".jsonl"), JSON.stringify({
      type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content: "same recap text",
    }) + "\n");
    mkdirSync(f.base, { recursive: true });
    let checked = 0;
    for (let briefBytes = 400; briefBytes <= 900; briefBytes += 25) {
      writeFileSync(cfg, JSON.stringify({ showSessionRecap: true, briefBytes }));
      const run = f.runFunctional("SessionStart", { source: "startup", session_id: "new", transcript_path: join(f.root, "new.jsonl") });
      if (!run.stdout.length) continue;
      const output = JSON.parse(run.stdout.toString()), context = output.hookSpecificOutput.additionalContext as string;
      const rows = context.split("\n").filter(line => line.startsWith('{"section":"capture"')).length;
      const bullets = typeof output.systemMessage === "string" ? output.systemMessage.split("\n").length - 1 : 0;
      expect(bullets).toBe(rows);
      if (rows === 1) checked++;
    }
    expect(checked).toBeGreaterThan(0); // some budget keeps only one of the two equal rows
  } finally { f.close(); }
});

// The display work jumps the clock past every deadline: while deciding that the display is enabled, while
// collecting the retained rows or while projecting an excerpt. All three run only after the parent approved
// the context, so the context cannot change. The first stage probes the enabled-only decision itself (#1012).
const skew = " globalThis.displaySkew();";
for (const [stage, file, anchor, injected] of [
  ["enabled decision", "session-brief.ts", "  return entry?.enabled ? entry.rows : undefined;", "  if (entry?.enabled)" + skew + "\n  return entry?.enabled ? entry.rows : undefined;"],
  ["candidate collection", "session-brief.ts", "nativeRecaps.set(result, { enabled: showSessionRecap === true, rows: () => {", undefined],
  ["excerpt projection", "brief-capture.ts", "export function recapDisplayExcerpt(source: string, fitted: string, event: string): string {", undefined],
] as const) for (const entry of ["hookMain", "runHook"] as const) test("#1005 " + stage + " that exhausts the deadline leaves the " + entry + " model context unchanged", () => {
  const f = hookFixture();
  try {
    const cfg = join(f.base, "amem.config.json"), marker = join(f.root, "display-ran");
    // The recap comes from the capture brief cache, not a sibling transcript: SessionStart gives the sibling scan its
    // own 30 ms window, which a slow runner can miss in only one of the two runs.
    const store = new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.cwd });
    try {
      store.append({ project: f.project, agent: "claude", event: "Recap", session: captureSessionKey("previous"), at: new Date().toISOString(), paths: [], excerpt: "tight deadline recap" });
      buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.cwd, builtThrough: store.briefCommitId });
    } finally { store.close(); }
    const source = readFileSync(resolve(import.meta.dir, "../src", file), "utf8");
    expect(source.split(anchor).length).toBe(2);
    // BUN_OPTIONS splits on spaces: name the preload relative to the hook's cwd (f.root/project).
    writeFileSync(join(f.root, "display-clock.ts"), `import { writeFileSync } from "node:fs";
const now = performance.now.bind(performance);
globalThis.displaySkew = () => { writeFileSync(${JSON.stringify(marker)}, "ran"); skew += 60_000; };
let skew = 0; performance.now = () => now() + skew;
Bun.plugin({ name: "display-clock", setup(b) {
  b.onLoad({ filter: /[/]${file.replace(".", "[.]")}$/ }, () => ({ loader: "ts", contents: ${JSON.stringify(source.replace(anchor, injected ?? anchor + skew))} }));
} });`);
    const payload = { source: "startup", session_id: "new" }, env = { BUN_OPTIONS: "--preload=../display-clock.ts" };
    // runHook screens the assembled context once more before it returns: the display must wait for that screen too.
    // A 2 s budget, as hookMain gets through its host port, keeps a slow runner from skipping approved(); the injected 60 s jump still exhausts it.
    const library = join(f.root, "library-hook.ts");
    writeFileSync(library, `import { runHook } from ${JSON.stringify(resolve(import.meta.dir, "../src/hooks.ts"))};
const receipt = await runHook("SessionStart", { session_id: "p3-fixture", hook_event_name: "SessionStart", cwd: process.cwd(), ...${JSON.stringify(payload)} }, { cwd: process.cwd() }, { deadlineMs: 2000 });
if (receipt.output) console.log(JSON.stringify(receipt.output));`);
    const start = () => entry === "hookMain" ? f.runFunctional("SessionStart", payload, env)
      : Bun.spawnSync([process.execPath, "--smol", library], { cwd: f.cwd, env: { ...f.env, ...env }, stdout: "pipe", stderr: "pipe", timeout: 5000 });
    const plain = start();
    expect(plain.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(false);
    const context = JSON.parse(plain.stdout.toString()).hookSpecificOutput.additionalContext as string;
    expect(context).toContain("tight deadline recap");
    writeFileSync(cfg, JSON.stringify({ showSessionRecap: true }));
    const enabled = start();
    expect(enabled.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(enabled.stdout.toString()).toBe(plain.stdout.toString());
  } finally { f.close(); }
});

for (const source of ["cache", "sibling", "compact"]) test("#932 native " + source + " fits a screened prefix after notices and the Record instruction", () => {
  for (const text of ["한".repeat(430), '한A"\\👍🏿'.repeat(90), '"\\'.repeat(300)]) {
    const f = hookFixture();
    try {
      const session = "summary", at = new Date().toISOString();
      if (source === "cache") {
        const store = new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.cwd });
        try {
          store.append({ project: f.project, agent: "claude", event: "Recap", session: captureSessionKey(session), at, paths: [], excerpt: text });
          buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.cwd, builtThrough: store.briefCommitId });
        } finally { store.close(); }
      } else writeFileSync(join(f.root, session + ".jsonl"), JSON.stringify({
        type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, sessionId: session, content: text,
      }) + "\n");
      const session_id = source === "compact" ? session : "new";
      const probe = source === "compact" ? recapDeadlineProbe(f.root, "compact") : undefined;
      const start = () => {
        const run = f.runFunctional("SessionStart", { source: source === "compact" ? "compact" : "startup", session_id,
          ...(source === "cache" ? {} : { transcript_path: join(f.root, session_id + ".jsonl") }) }, probe?.env);
        expect(run.exitCode).toBe(0);
        expect(run.stderr.length).toBe(0);
        const output = JSON.parse(run.stdout.toString());
        expect(hasSystemMessage(output)).toBe(false);
        const context = output.hookSpecificOutput.additionalContext as string;
        expect(context).toStartWith(RECORD_INSTRUCTION + "\n");
        expect(context).toContain("work cache missing");
        expect(context).toContain("capture=partial");
        return context;
      };
      const context = start(), lines = recordContextData(context).split("\n");
      if (source === "sibling") expect(lines[0]).toContain("capture cache missing");
      const rows = lines.slice(1).map(line => JSON.parse(line));
      expect(Buffer.byteLength(context)).toBeLessThanOrEqual(1200);
      expect(rows.length).toBeLessThanOrEqual(1);
      const deadline = probe?.stopped();
      if (deadline) console.warn(`#970: compact transcript deadline, ${rows.length} recap rows`);
      if (deadline && !rows.length) {
        const metric = readMetrics(f.base).find(row => row.kind === "hook" && row.wallMs !== undefined);
        expect(metric?.brief).toMatchObject({ capture: "partial", captureReason: "history_deferred" });
        expect(lines[0]).toContain("capture history deferred for current session");
        continue;
      }
      expect(rows).toHaveLength(1);
      const row = rows[0], excerpt = row.data.excerpt as string;
      expect(row).toMatchObject({ section: "capture", evidence: false, data: { event: "Recap", at } });
      expect(JSON.stringify(row)).toBe(lines[1]!);
      expect(Buffer.byteLength(lines[1]!)).toBeLessThanOrEqual(768);
      expect(Buffer.byteLength(excerpt)).toBeLessThanOrEqual(480);
      expect(excerpt.length).toBeGreaterThan(0);
      expect(text.startsWith(excerpt)).toBe(true);
      const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text);
      const next = segments.containing(excerpt.length)!;
      expect(next.index).toBe(excerpt.length);
      expect(Buffer.byteLength(context) + Buffer.byteLength(JSON.stringify(next.segment)) - 2).toBeGreaterThan(1200);
      if (source !== "sibling" || text !== "한".repeat(430)) continue;

      // A real lower configuration with a required loss notice and room for exactly one syllable.
      appendMetrics(f.base, [{ at, kind: "hook", captureDrops: 1, captureDropReason: "spool_full" }]);
      const notice = "capture dropped: spool full (1)";
      const minimum = [RECORD_INSTRUCTION, lines[0], notice, JSON.stringify({ ...row, data: { ...row.data, excerpt: "한" } })].join("\n");
      mkdirSync(f.base, { recursive: true });
      const configure = (briefBytes: number) => writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ briefBytes }));
      configure(Buffer.byteLength(minimum));
      expect(start()).toBe(minimum);
      configure(Buffer.byteLength(minimum) - 1);
      const omitted = start();
      expect(omitted).toContain(notice);
      expect(omitted).not.toContain('"event":"Recap"');
      expect(Buffer.byteLength(omitted)).toBeLessThan(Buffer.byteLength(minimum));
    } finally { f.close(); }
  }
});
