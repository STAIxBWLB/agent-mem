import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatCliError, main, runCli } from "../src/cli.ts";
import { READ_FAILURE } from "../src/cli-agent-reads.ts";
import * as configModule from "../src/memory/config.ts";
import * as mcpMemory from "../src/mcp-memory.ts";

const UNAVAILABLE = "Memory operation unavailable or refused; no partial result is shown.";
const MARKERS = /AGENTHUB_PEER_ID|CLAUDECODE|CLAUDE_CODE_SESSION_ID|CODEX_THREAD_ID|PI_SESSION_ID/;
const roots: string[] = [];
const oldHome = process.env.AMEM_HOME;
afterEach(() => {
  if (oldHome === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = oldHome;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function agent(marker: Record<string, string> = { CLAUDECODE: "1" }) {
  const root = mkdtempSync(join(tmpdir(), "amem-agent-errors-")); roots.push(root);
  const cwd = join(root, "repo"), home = join(root, "memory");
  mkdirSync(cwd, { recursive: true });
  process.env.AMEM_HOME = home;
  return { root, cwd, home, context: { cwd, env: { AMEM_HOME: home, HOME: root, ...marker }, stdinTTY: false, stdoutTTY: false } };
}
async function message(args: string[], context: Parameters<typeof runCli>[1]): Promise<string> {
  try { await runCli(args, context); } catch (error) { return (error as Error).message; }
  throw new Error(`expected an error: ${args.join(" ")}`);
}

test("marked usage errors show parseCommand's own message", async () => {
  for (const marker of <Record<string, string>[]>[{ CLAUDECODE: "1" }, { CODEX_THREAD_ID: "x" }, { AGENTHUB_PEER_ID: "kimi" }, { PI_SESSION_ID: "p" }, { CLAUDE_CODE_SESSION_ID: "s" }]) {
    const { context } = agent(marker);
    expect(await message(["serch", "foo"], context)).toBe("unknown command serch");
    expect(await message(["search", "foo", "--bogus"], context)).toBe("unknown option --bogus");
  }
});

test("#431: marked doctor, status and the wider read options run the person handler; read-route value checks stay", async () => {
  const { context } = agent();
  expect(await runCli(["status", "--json"], context)).toContain('"home"');
  expect(JSON.parse(await runCli(["doctor", "--json"], context))).toMatchObject({ schema: "amem.doctor/v1" });
  expect(await runCli(["list", "--history"], context)).toContain("retained memory as of");
  expect(await message(["search", "foo", "--limit", "500"], context)).toBe("--limit takes a whole number from 1 to 100.");
});

test("refusal messages never name a marker or suggest leaving the session", async () => {
  const { context } = agent();
  for (const args of [["serch"], ["show", "a", "b"], ["graph", "x", "--hops", "3"], ["capacity", "--json", "--bogus"], ["search", "foo", "--limit", "500"]]) {
    const text = await message(args, context);
    expect(text).not.toMatch(MARKERS);
    expect(text).not.toMatch(/unset|outside|without the|bypass/i);
  }
});

test("a marked read whose MCP handler fails reports a fixed read failure", async () => {
  const { context } = agent();
  const spy = spyOn(mcpMemory, "createMemoryMcp").mockImplementation(() => { throw new Error("secret path /private/x"); });
  try { expect(await message(["search", "foo"], context)).toBe(READ_FAILURE); }
  finally { spy.mockRestore(); }
});

test("a marked administrative handler failure after the store opens still prints the uniform message", async () => {
  const { context } = agent();
  expect(await message(["forget", "mem:00000000000000000000000000000000"], context)).toBe(UNAVAILABLE);
});


test("#511: marked failed reads never expose caught content in CLI or JSON modes", async () => {
  const { context } = agent(), secret = "ROW_SENTINEL /private/SECRET_PATH token=secret123";
  const spy = spyOn(mcpMemory, "createMemoryMcp").mockImplementation(() => { throw new Error(secret); });
  try {
    for (const args of [["search", "foo"], ["search", "foo", "--json"]]) {
      let caught: unknown; try { await runCli(args, context); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(Error);
      for (const output of [(caught as Error).message, formatCliError(caught), JSON.stringify({ error: (caught as Error).message })]) {
        expect(output).toContain("read_failed");
        for (const hidden of ["ROW_SENTINEL", "/private/SECRET_PATH", "secret123"]) expect(output).not.toContain(hidden);
      }
    }
    const old = process.env.CODEX_THREAD_ID; process.env.CODEX_THREAD_ID = "fixture";
    const logged: string[] = [], output: string[] = [];
    const stderr = spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.join(" ")); });
    const stdout = spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { output.push(String(chunk)); return true; }) as typeof process.stdout.write);
    const oldExit = process.exitCode;
    try { for (const args of [["search", "foo"], ["search", "foo", "--json"]]) {
      logged.length = 0; output.length = 0; await main(args);
      expect(logged.join(" ")).toContain("read_failed"); expect(output).toEqual([]);
      for (const hidden of ["ROW_SENTINEL", "/private/SECRET_PATH", "secret123"]) expect(logged.join(" ")).not.toContain(hidden);
    } }
    finally { stderr.mockRestore(); stdout.mockRestore(); process.exitCode = oldExit ?? 0; if (old === undefined) delete process.env.CODEX_THREAD_ID; else process.env.CODEX_THREAD_ID = old; }
  } finally { spy.mockRestore(); }
});


test("#511: non-MCP read errors use the same fixed failure class", async () => {
  const { context } = agent(), secret = "ROW_SENTINEL /private/SECRET_PATH token=secret123";
  const spy = spyOn(configModule, "loadAmemConfig").mockImplementation(() => { throw new Error(secret); });
  try { for (const args of [["status"], ["status", "--json"]]) { const result = await message(args, context); expect(result).toBe(READ_FAILURE); expect(result).not.toContain(secret); } }
  finally { spy.mockRestore(); }
});


test("#511: a withheld read has a distinct policy cause", async () => {
  const { context } = agent(), original = configModule.configuredPolicy;
  const spy = spyOn(configModule, "configuredPolicy").mockImplementation((...args) => ({ ...original(...args), screenStandalone: () => false }));
  try {
    const result = await message(["review", "targets", "--json"], context);
    expect(result).toContain("policy_withheld"); expect(result).not.toContain("read_failed");
  } finally { spy.mockRestore(); }
});

test("#511: MCP's ambiguous refusal is not misclassified as failure or policy", async () => {
  const { context } = agent();
  const spy = spyOn(mcpMemory, "createMemoryMcp").mockImplementation(() => { throw new Error("memory operation unavailable"); });
  try {
    const output = await message(["search", "foo", "--json"], context);
    expect(output).toContain("cause: unavailable"); expect(output).not.toContain("read_failed"); expect(output).not.toContain("policy_withheld");
    expect(output).toContain("same command from their own shell");
  } finally { spy.mockRestore(); }
});


test("#511: effectful audit sample and project export keep the existing failure treatment", async () => {
  const { context } = agent();
  for (const args of [["eval", "audit", "sample", "--seed", ""], ["project", "export", "fixture", "--to", "/nonexistent/fixture.json"]]) {
    expect(await message(args, context)).toBe(UNAVAILABLE);
  }
});

test("#511: missing and policy-hidden show IDs are indistinguishable in current and historical reads", async () => {
  const { cwd, home, context } = agent();
  const { MemoryStore } = await import("../src/memory/store.ts"), { memoryProjectKey } = await import("../src/memory/project.ts");
  const { writeFileSync } = await import("node:fs");
  const store = new MemoryStore({ memoryDir: home, deferPromotions: true });
  let hidden: string;
  try { hidden = store.note({ op: "note", project: memoryProjectKey(cwd), scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", text: "HIDDEN_FIXTURE_MARKER", about: [] }); } finally { store.close(); }
  writeFileSync(join(home, "amem.config.json"), JSON.stringify({ piiPatterns: ["HIDDEN_FIXTURE_MARKER"] }));
  const absent = "f".repeat(32), asOf = new Date(Date.now() + 60_000).toISOString();
  for (const command of ["show", "graph"]) for (const options of [[], ["--history"], ["--as-of", asOf]]) for (const json of [[], ["--json"]]) {
    const outcome = async (id: string) => { try { return { output: await runCli([command, id, ...options, ...json], context) }; } catch (error) { return { error: (error as Error).message }; } };
    const expected = await outcome(absent), actual = await outcome(hidden);
    expect(actual).toEqual(expected); expect(JSON.stringify(actual)).not.toContain("HIDDEN_FIXTURE_MARKER");
  }
  for (const flags of [["--color=always"], ["--ascii"], ["--color=never", "--ascii"]]) {
    const plain = await runCli(["show", absent, "--json"], context);
    expect(await runCli(["show", absent, "--json", ...flags], context)).toBe(plain);
    expect(await runCli(["show", hidden, "--json", ...flags], context)).toBe(plain);
  }
});

/** #1022: the marked status fixture; the home directory is created only by the cases that write a configuration into it. */
function statusHome({ marker = { CLAUDECODE: "1" }, homeSegments = ["memory"], cwdSegments = ["repo"] }: { marker?: Record<string, string>; homeSegments?: string[]; cwdSegments?: string[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "amem-status-screen-")); roots.push(root);
  const cwd = join(root, ...cwdSegments), home = join(root, ...homeSegments);
  mkdirSync(cwd, { recursive: true });
  process.env.AMEM_HOME = home;
  return { root, cwd, home,
    context: { cwd, env: { AMEM_HOME: home, HOME: root, ...marker }, stdinTTY: false, stdoutTTY: false },
    person: { cwd, env: { AMEM_HOME: home, HOME: root }, stdinTTY: false, stdoutTTY: false } };
}

test("#1022: a machine-only deny literal in the home path is withheld from a marked status and kept for the person", async () => {
  const { home, context, person } = statusHome({ homeSegments: ["synthetic-private-tree", "memory"] });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "amem.config.json"), JSON.stringify({ denyPaths: ["synthetic-private-tree"] }));
  // The person's own report is never screened: it still prints the path the machine's policy names.
  expect(await runCli(["status"], person)).toContain("synthetic-private-tree");
  expect(JSON.parse(await runCli(["status", "--json"], person)).home.path).toContain("synthetic-private-tree");
  for (const args of [["status"], ["status", "--json"]]) {
    const result = await message(args, context);
    expect(result).toContain("policy_withheld"); expect(result).not.toContain("read_failed");
    expect(result).not.toContain("synthetic-private-tree");
  }
});

test("#1022: a repo-only deny path is withheld from a marked status and kept for the person", async () => {
  const { cwd, context, person } = statusHome({ cwdSegments: ["synthetic-repo-tree"] });
  mkdirSync(join(cwd, ".git"), { recursive: true });
  mkdirSync(join(cwd, ".amem"), { recursive: true });
  writeFileSync(join(cwd, ".amem", "config"), JSON.stringify({ denyPaths: ["synthetic-repo-tree"] }));
  expect(await runCli(["status"], person)).toContain("synthetic-repo-tree");
  for (const args of [["status"], ["status", "--json"]]) {
    const result = await message(args, context);
    expect(result).toContain("policy_withheld"); expect(result).not.toContain("synthetic-repo-tree");
  }
});

test("#1022: the human-only recap label is screened by the rendered-text pass while the same report's JSON stays readable", async () => {
  const { home, context, person } = statusHome();
  mkdirSync(home, { recursive: true });
  // No key or value of the status object carries a space, so only the human rendering names this label.
  writeFileSync(join(home, "amem.config.json"), JSON.stringify({ piiPatterns: ["session recap"], showSessionRecap: true }));
  expect(await runCli(["status"], person)).toMatch(/session recap:\s+on/);
  const result = await message(["status"], context);
  expect(result).toContain("policy_withheld"); expect(result).not.toContain("session recap");
  expect(await runCli(["status", "--json"], context)).toBe(await runCli(["status", "--json"], person));
  expect(await runCli(["status", "--json"], context)).toContain('"enabled": true');
});

test("#1022: the recap JSON key alone is withheld from a marked status in both presentations while the person reads it", async () => {
  const { home, context, person } = statusHome();
  mkdirSync(home, { recursive: true });
  // The object's key is camelCase and no rendering spells it, so only the whole-object pass can match this term.
  writeFileSync(join(home, "amem.config.json"), JSON.stringify({ piiPatterns: ["sessionRecap"], showSessionRecap: true }));
  expect(await runCli(["status"], person)).toMatch(/session recap:\s+on/);
  expect(await runCli(["status"], person)).not.toContain("sessionRecap");
  expect(await runCli(["status", "--json"], person)).toContain('"sessionRecap"');
  const human = await message(["status"], context);
  expect(human).toContain("policy_withheld"); expect(human).not.toContain("session recap");
  const json = await message(["status", "--json"], context);
  expect(json).toContain("policy_withheld"); expect(json).not.toContain('"enabled": true');
});

test("#1022: a pattern spanning a quoted path segment is withheld from the JSON report by the object pass alone", async () => {
  const { home, context, person } = statusHome({ homeSegments: ['quoted"segment', "memory"] });
  mkdirSync(home, { recursive: true });
  // JSON escapes the quote, so the serialized report never spells the configured term; the parsed object does.
  writeFileSync(join(home, "amem.config.json"), JSON.stringify({ piiPatterns: ['quoted"segment'] }));
  const personJson = await runCli(["status", "--json"], person);
  expect(personJson).toContain('quoted\\"segment');
  expect(JSON.parse(personJson).home.path).toContain('quoted"segment');
  expect(await runCli(["status"], person)).toContain('quoted"segment');
  for (const args of [["status"], ["status", "--json"]]) {
    const result = await message(args, context);
    expect(result).toContain("policy_withheld"); expect(result).not.toContain("quoted");
  }
});

test("#1022: the human report's merged view is the object screened, and its extra key never narrows the JSON report", async () => {
  const { home, context, person } = statusHome();
  mkdirSync(home, { recursive: true });
  // The default fixture leaves recordKindShadow out of the status object, but the readable rendering always merges it in.
  writeFileSync(join(home, "amem.config.json"), JSON.stringify({ piiPatterns: ["recordKindShadow"] }));
  expect(await runCli(["status"], person)).toContain("record kind shadow");
  expect(await runCli(["status", "--json"], person)).not.toContain("recordKindShadow");
  const human = await message(["status"], context);
  expect(human).toContain("policy_withheld"); expect(human).not.toContain("record kind shadow");
  // The JSON report never carries the key, so the same pattern leaves it readable and byte-identical to the person's.
  expect(await runCli(["status", "--json"], context)).toBe(await runCli(["status", "--json"], person));
});

test("#1022: each marker on its own marks the session, so a denial holds in both presentations", async () => {
  const markers: Record<string, string>[] = [{ CLAUDECODE: "1" }, { CODEX_THREAD_ID: "x" }, { AGENTHUB_PEER_ID: "kimi" }, { PI_SESSION_ID: "p" }, { CLAUDE_CODE_SESSION_ID: "s" }];
  const denied = statusHome({ homeSegments: ["synthetic-private-tree", "memory"] });
  mkdirSync(denied.home, { recursive: true });
  writeFileSync(join(denied.home, "amem.config.json"), JSON.stringify({ denyPaths: ["synthetic-private-tree"] }));
  const clean = statusHome();
  mkdirSync(clean.home, { recursive: true });
  writeFileSync(join(clean.home, "amem.config.json"), JSON.stringify({ showSessionRecap: true }));
  for (const marker of markers) {
    // Each case starts from the person's own environment plus exactly one marker, so nothing is inherited from another.
    process.env.AMEM_HOME = denied.home;
    const marked = { ...denied.person, env: { ...denied.person.env, ...marker } };
    for (const args of [["status"], ["status", "--json"]]) {
      const result = await message(args, marked);
      expect(result).toContain("policy_withheld"); expect(result).not.toContain("synthetic-private-tree");
    }
    process.env.AMEM_HOME = clean.home;
    const cleanMarked = { ...clean.person, env: { ...clean.person.env, ...marker } };
    for (const args of [["status"], ["status", "--json"]]) expect(await runCli(args, cleanMarked)).toBe(await runCli(args, clean.person));
  }
});

test("#1022: clean status output is byte-identical for a marked and an unmarked session in every presentation", async () => {
  const { home, context, person } = statusHome();
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "amem.config.json"), JSON.stringify({ showSessionRecap: true }));
  for (const args of [["status"], ["status", "--json"], ["status", "--ascii"], ["status", "--color=always"], ["status", "--verbose"]]) {
    expect(await runCli(args, context)).toBe(await runCli(args, person));
  }
  const narrow = { ...person, env: { ...person.env, COLUMNS: "40" } }, narrowMarked = { ...context, env: { ...context.env, COLUMNS: "40" } };
  expect(await runCli(["status"], narrowMarked)).toBe(await runCli(["status"], narrow));
  for (const marker of <Record<string, string>[]>[{ CLAUDECODE: "1" }, { CODEX_THREAD_ID: "x" }, { AGENTHUB_PEER_ID: "kimi" }, { PI_SESSION_ID: "p" }, { CLAUDE_CODE_SESSION_ID: "s" }]) {
    // The person's environment holds no marker, so the marker under test is the only one set here.
    expect(await runCli(["status", "--json"], { ...person, env: { ...person.env, ...marker } })).toBe(await runCli(["status", "--json"], person));
  }
  expect(await runCli(["status"], person)).toMatch(/session recap:\s+on/);
});

test("#1022: a missing home is screened the same way, so absence never weakens the report", async () => {
  // The default deny list decides this one; no configuration file exists.
  const { context, person } = statusHome({ homeSegments: [".maru", "secrets", "memory"] });
  expect(await runCli(["status"], person)).toContain(join(".maru", "secrets"));
  for (const args of [["status"], ["status", "--json"]]) expect(await message(args, context)).toContain("policy_withheld");
  const clean = statusHome();
  for (const args of [["status"], ["status", "--json"]]) expect(await runCli(args, clean.context)).toBe(await runCli(args, clean.person));
});

test("#1022: a denied marked status exits nonzero with the fixed cause and prints nothing", async () => {
  const { home } = statusHome({ homeSegments: ["synthetic-private-tree", "memory"] });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "amem.config.json"), JSON.stringify({ denyPaths: ["synthetic-private-tree"] }));
  const logged: string[] = [], output: string[] = [];
  const stderr = spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.join(" ")); });
  const stdout = spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, encoding: unknown, callback?: () => void) => {
    output.push(String(chunk));
    if (typeof encoding === "function") (encoding as () => void)(); else callback?.();
    return true;
  }) as typeof process.stdout.write);
  const oldExit = process.exitCode, oldMarker = process.env.CLAUDECODE;
  process.env.CLAUDECODE = "1";
  try {
    await main(["status"]);
    expect(logged.join(" ")).toContain("policy_withheld");
    expect(logged.join(" ")).not.toContain("synthetic-private-tree");
    expect(output).toEqual([]); expect(process.exitCode).toBe(1);
  } finally {
    stderr.mockRestore(); stdout.mockRestore(); process.exitCode = oldExit ?? 0;
    if (oldMarker === undefined) delete process.env.CLAUDECODE; else process.env.CLAUDECODE = oldMarker;
  }
});

test("#1022: a malformed configuration keeps the fixed read failure class for a marked status", async () => {
  const { home, context, person } = statusHome();
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "amem.config.json"), JSON.stringify({ bogusKey: 1 }));
  expect(await message(["status"], context)).toBe(READ_FAILURE);
  expect(await message(["status", "--json"], context)).toBe(READ_FAILURE);
  const personResult = await message(["status"], person);
  expect(personResult).not.toBe(READ_FAILURE); expect(personResult).toContain("bogusKey");
});

test("#1022: a marked report over the 16 KiB standalone bound is withheld while the person's report is unchanged", async () => {
  const { home, context, person } = statusHome();
  mkdirSync(home, { recursive: true });
  // 128 removed reader leases are the shape's own maximum and render past the 16 KiB per-string bound in JSON.
  const generation = "b".repeat(32), machine = { id: "c".repeat(16), label: "fixture" };
  writeFileSync(join(home, "machine.json"), JSON.stringify(machine));
  writeFileSync(join(home, "shards.json"), JSON.stringify({ schema: "agent-mem.shards/v2", generation, phase: "active", selectorRevision: "rev-1", sources: [], machine,
    deadLeasesRemoved: Array.from({ length: 128 }, (_, index) => ({ lease: `${1000 + index}-${"a".repeat(64)}.json`, at: "2026-11-15T01:07:13.546Z" })) }));
  const plain = await runCli(["status", "--json"], person);
  expect(plain.length).toBeGreaterThan(16 * 1024); expect(plain).toContain("deadLeasesRemoved");
  const result = await message(["status", "--json"], context);
  expect(result).toContain("policy_withheld"); expect(result).not.toContain("deadLeasesRemoved");
  // The human rendering of the same home stays under the bound, so the bound withholds the JSON alone.
  expect(await runCli(["status"], context)).toBe(await runCli(["status"], person));
});
