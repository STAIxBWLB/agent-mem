import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatCliError, main, runCli } from "../src/cli.ts";
import { READ_FAILURE } from "../src/cli-agent-reads.ts";
import * as configModule from "../src/memory/config.ts";
import * as doctorModule from "../src/memory/doctor.ts";
import * as doctorTextModule from "../src/memory/doctor-text.ts";
import type { DoctorReport } from "../src/memory/doctor.ts";
import { createStandalonePolicy } from "../src/memory/policy.ts";
import * as mcpMemory from "../src/mcp-memory.ts";
import { PURGE_PUBLICATION_BLOCK_FILE } from "../src/memory/purge-intent.ts";
import { writePurgeState } from "../src/memory/purge-generation.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { entryId, MEMORY_SCHEMA, MemoryStore, openShardStore, type NoteEntry } from "../src/memory/store.ts";
import { withPlacementActivationFences } from "../src/memory/sync-placement-activation-locks.ts";
import { hookBin } from "./fakes/hooks-fixture.ts";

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

/** #1048: the marked doctor is screened the way a marked status is, on the payload it returns and on the string it prints. */
function doctorHome({ homeSegments = ["memory"], config }: { homeSegments?: string[]; config?: unknown } = {}) {
  const { root, cwd, home, context, person } = statusHome({ homeSegments });
  mkdirSync(home, { recursive: true });
  chmodSync(home, 0o700);                                                // purge preparation refuses a home other users can reach
  if (config !== undefined) writeFileSync(join(home, "amem.config.json"), JSON.stringify(config));
  return { root, cwd, home, context, person };
}
/** The coverage window's start is the report's own clock, so the JSON copies are compared with that one value pinned. */
const clockFree = (json: string) => json.replace(/"since": "[^"]*"/g, '"since": "<clock>"');
/** The five markers are stripped from the inherited environment so a spawn from any session starts as the person. */
function plainEnv(): Record<string, string> {
  const env = { ...process.env } as Record<string, string>;
  for (const name of ["AGENTHUB_PEER_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "PI_SESSION_ID"]) delete env[name];
  return env;
}

test("#1048: a clean home's marked doctor is byte-identical to the person's in every presentation", async () => {
  const { context, person } = doctorHome();
  await runCli(["doctor"], person);                                      // the person's first report warms the home
  expect(await runCli(["doctor"], context)).toBe(await runCli(["doctor"], person));
  expect(await runCli(["doctor", "--ascii"], context)).toBe(await runCli(["doctor", "--ascii"], person));
  const mine = await runCli(["doctor", "--json"], person), agent = await runCli(["doctor", "--json"], context);
  expect(clockFree(mine)).not.toBe(mine);                                // the pin covers a value both reports carry
  expect(clockFree(agent)).toBe(clockFree(mine));
});

test("#1048: a report key alone is withheld from a marked doctor in both presentations while the person reads it", async () => {
  const { context, person } = doctorHome({ config: { piiPatterns: ["sections"] } });
  // Every report carries this top-level key and no rendering spells it, so only the whole-object pass can match.
  expect(await runCli(["doctor", "--json"], person)).toContain('"sections"');
  expect(await runCli(["doctor"], person)).not.toContain("sections");
  for (const args of [["doctor"], ["doctor", "--json"]]) {
    const result = await message(args, context);
    expect(result).toContain("policy_withheld"); expect(result).not.toContain("curatedLookup");
  }
});

test("#1048: a rendered-only term is withheld from a marked doctor's text while the same report's JSON stays readable", async () => {
  const { context, person } = doctorHome({ config: { piiPatterns: ["machine-wide unknown"] } });
  // The capture row renders this phrase for an unknown machine-wide state; the JSON carries the section's numbers only.
  expect(await runCli(["doctor"], person)).toContain("machine-wide unknown");
  expect(await runCli(["doctor", "--json"], person)).not.toContain("machine-wide unknown");
  const result = await message(["doctor"], context);
  expect(result).toContain("policy_withheld"); expect(result).not.toContain("machine-wide");
  expect(clockFree(await runCli(["doctor", "--json"], context))).toBe(clockFree(await runCli(["doctor", "--json"], person)));
});

test("#1048: a machine-only deny literal in the home path is withheld from a marked doctor and kept for the person", async () => {
  const { context, person } = doctorHome({ homeSegments: ["synthetic-private-tree", "memory"], config: { denyPaths: ["synthetic-private-tree"] } });
  expect(await runCli(["doctor"], person)).toContain("synthetic-private-tree");
  expect(JSON.parse(await runCli(["doctor", "--json"], person)).home.path).toContain("synthetic-private-tree");
  for (const args of [["doctor"], ["doctor", "--json"]]) {
    const result = await message(args, context);
    expect(result).toContain("policy_withheld"); expect(result).not.toContain("synthetic-private-tree");
  }
});

test("#1048: a pending purge's one-liner is withheld from a marked doctor while the person reads it", async () => {
  const { home, context, person } = doctorHome({ config: { piiPatterns: ["Local purge pending"] } });
  writeFileSync(join(home, "purge-intent.json"), "{}");                  // malformed evidence still blocks, with no phase
  expect(await runCli(["doctor"], person)).toContain("Local purge pending (purge-intent.json)");
  expect(JSON.parse(await runCli(["doctor", "--json"], person)).purge).toMatchObject({ status: "pending", file: "purge-intent.json" });
  // "Local purge pending" is the rendered sentence alone; the payload spells `"status": "pending"` and never this prefix.
  const result = await message(["doctor"], context);
  expect(result).toContain("policy_withheld"); expect(result).not.toContain("Local purge");
  expect(await runCli(["doctor", "--json"], context)).toBe(await runCli(["doctor", "--json"], person));
});

test("#1048: a pending purge's optional phase is inside the screened payload", async () => {
  const { home, context, person } = doctorHome({ config: { piiPatterns: ["prepared"] } });
  const input = {
    source: { generation: "a".repeat(32), epoch: "b".repeat(64), binding: "c".repeat(64), writerRevision: "d".repeat(64), journal: "e".repeat(64) },
    successor: { generation: "f".repeat(32) }, planSeal: "1".repeat(64), replaySeal: "2".repeat(64),
  };
  await withPlacementActivationFences(home, [], async (_mutation, owner) => { writePurgeState(home, input, owner); });
  expect(JSON.parse(await runCli(["doctor", "--json"], person)).purge).toMatchObject({ status: "pending", phase: "prepared" });
  expect(await runCli(["doctor"], person)).not.toContain("prepared");    // the phase is a payload field, never rendered
  for (const args of [["doctor"], ["doctor", "--json"]]) {
    const result = await message(args, context);
    expect(result).toContain("policy_withheld"); expect(result).not.toContain("retain the barrier");
  }
});

test("#1048: the remote-move payload wrapping the whole report is withheld from a marked doctor in both presentations", async () => {
  const { home, context, person } = doctorHome({ config: { piiPatterns: ["remote-move-required"] } });
  writeFileSync(join(home, PURGE_PUBLICATION_BLOCK_FILE), "{}");         // no successor binding, so the report is wrapped
  expect(JSON.parse(await runCli(["doctor", "--json"], person)).purge).toMatchObject({ status: "remote-move-required", remote: "unreached" });
  for (const args of [["doctor"], ["doctor", "--json"]]) {
    const result = await message(args, context);
    expect(result).toContain("policy_withheld"); expect(result).not.toContain("remote-move-required");
  }
});

test("#1048: the remote-move tail alone is withheld from a marked doctor's text while the report's JSON stays readable", async () => {
  const { home, context, person } = doctorHome({ config: { piiPatterns: ["Local purge publication block"] } });
  writeFileSync(join(home, PURGE_PUBLICATION_BLOCK_FILE), "{}");
  expect(await runCli(["doctor"], person)).toContain("Local purge publication block.");
  expect(await runCli(["doctor", "--json"], person)).not.toContain("publication block");
  const result = await message(["doctor"], context);
  expect(result).toContain("policy_withheld"); expect(result).not.toContain("publication block");
  expect(clockFree(await runCli(["doctor", "--json"], context))).toBe(clockFree(await runCli(["doctor", "--json"], person)));
});

test("#1048: the real CLI screens a marked doctor in both presentations and leaves the person's report untouched", () => {
  const { root, cwd, home } = doctorHome({ homeSegments: ["synthetic-private-tree", "memory"], config: { denyPaths: ["synthetic-private-tree"] } });
  const base = plainEnv(), person = { ...base, AMEM_HOME: home, HOME: root }, marked = { ...person, CLAUDECODE: "1" };
  const run = (args: string[], env: Record<string, string>) => Bun.spawnSync([process.execPath, hookBin, ...args],
    { cwd, env, stdout: "pipe", stderr: "pipe", timeout: 60_000, killSignal: "SIGKILL" });
  for (const args of [["doctor"], ["doctor", "--json"]]) {
    const plain = run(args, person), agent = run(args, marked);
    expect(plain.exitCode).toBe(0); expect(plain.stdout.toString()).toContain("synthetic-private-tree");
    expect(agent.exitCode).toBe(1); expect(agent.stdout.toString()).toBe("");
    expect(agent.stderr.toString()).toContain("policy_withheld");
    expect(agent.stderr.toString()).not.toContain("synthetic-private-tree");
  }
});

test("#1048: a marked keep-separate with no transition keeps the person's exit code, message and page", () => {
  const { root, cwd, home } = doctorHome();
  const base = plainEnv(), person = { ...base, AMEM_HOME: home, HOME: root }, marked = { ...person, CLAUDECODE: "1" };
  const run = (env: Record<string, string>) => Bun.spawnSync([process.execPath, hookBin, "project", "keep-separate"],
    { cwd, env, stdout: "pipe", stderr: "pipe", timeout: 60_000, killSignal: "SIGKILL" });
  const plain = run(person), agent = run(marked);
  expect(plain.exitCode).toBe(2); expect(agent.exitCode).toBe(2);
  // A plain error would have been replaced by the uniform line and exit 1; this refusal is its own typed exit 2.
  expect(agent.stderr.toString()).toBe(plain.stderr.toString());
  expect(agent.stderr.toString()).toContain("no project key transition for this directory: nothing to keep apart.");
  expect(agent.stderr.toString()).toContain("Usage: amem project keep-separate [options]");
  expect(agent.stdout.toString()).toBe("");
});

/**
 * #1048: a home whose one duplicate group joins `count` ids, so the rendered report passes the standalone policy's 16 KiB
 * per-string bound while its payload stays inside the policy's 4096-node bound. The log lines are written by hand because
 * 1,700 stored notes cost seconds to append and reach only 16,000 rendered bytes.
 */
async function largeDoctorHome(count: number, config?: unknown) {
  const { root, cwd, home, context, person } = statusHome();
  mkdirSync(home, { recursive: true });
  chmodSync(home, 0o700);                                                // purge preparation refuses a home other users can reach
  if (config !== undefined) writeFileSync(join(home, "amem.config.json"), JSON.stringify(config));
  new MemoryStore({ memoryDir: home, deferPromotions: true }).close();
  await migrateShards({ memoryDir: home, generation: "d".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  const project = memoryProjectKey(cwd);
  openShardStore({ memoryDir: home, project, now: () => Date.parse("2026-12-01T00:00:00.000Z"), deferPromotions: true, screen: () => "promote" }).close();
  const shard = readdirSync(join(home, "projects"), { withFileTypes: true }).find(row => row.isDirectory())?.name;
  if (shard === undefined) throw new Error("the migration left no project shard");
  const machine = (JSON.parse(readFileSync(join(home, "projects", shard, "machine.json"), "utf8")) as { id: string }).id;
  const lines: string[] = [];
  let at = Date.parse("2026-12-01T00:00:00.000Z");
  for (let index = 0; index < count; index++) {
    at += 1000;
    const body = { schema: MEMORY_SCHEMA, at: new Date(at).toISOString(), machine, op: "note", project, scope: "project", tier: "long",
      kind: "decision", peer: "person", source: "person", text: "identical fixture body", about: ["path:public.ts"] };
    lines.push(JSON.stringify({ ...body, id: entryId(body as unknown as Omit<NoteEntry, "id">) }));
  }
  writeFileSync(join(home, "projects", shard, "log", `${machine}.jsonl`), `${lines.join("\n")}\n`);
  return { root, cwd, home, context, person };
}

test("#1048: a clean report past the 16 KiB per-string bound reaches a marked doctor in both presentations", async () => {
  const { context, person } = await largeDoctorHome(1_700, { piiPatterns: ["absent-from-this-home"] });
  const text = await runCli(["doctor"], person);
  expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(16 * 1024);    // the size the whole-string policy snapshot refuses
  expect(await runCli(["doctor"], context)).toBe(text);
  const mine = await runCli(["doctor", "--json"], person), agent = await runCli(["doctor", "--json"], context);
  expect(Buffer.byteLength(mine, "utf8")).toBeGreaterThan(16 * 1024);    // the payload alone passes, so the text arm is the sized one
  expect(clockFree(agent)).toBe(clockFree(mine));
}, 120_000);

test("#1048: above the bound a marked doctor is screened as the whole rendered report, at and past the per-string bound", async () => {
  const { home, context, person } = await largeDoctorHome(1_700, { piiPatterns: ["absent-from-this-home"] });
  const clean = await runCli(["doctor"], person), payload = await runCli(["doctor", "--json"], person);
  // The duplicates row spells one 1,700-id group as `abcdef12 = 3456789a = ...`, so the text carries a run the JSON payload
  // never joins. A pattern taken from that run is rendered-only: the payload pass screens each id string alone, so only the
  // whole rendered string can refuse it.
  const bound = 16 * 1024, bytes = Buffer.from(clean, "utf8");
  const atBound = bytes.subarray(bound - 4, bound + 8).toString("utf8"), pastBound = bytes.subarray(bound + 1024, bound + 1036).toString("utf8");
  // Hex ids, spaces and the join's `=` only: a window from the joined run, never from a row's prose.
  expect(atBound).toMatch(/^[0-9a-f =]+$/); expect(pastBound).toMatch(/^[0-9a-f =]+$/);
  for (const pattern of [atBound, pastBound]) {
    expect(clean.split(pattern)).toHaveLength(2);                        // one occurrence, inside the joined run
    expect(payload).not.toContain(pattern);                              // none anywhere in the payload
  }
  for (const pattern of [atBound, pastBound]) {
    writeFileSync(join(home, "amem.config.json"), JSON.stringify({ piiPatterns: [pattern] }));
    expect(await runCli(["doctor"], person)).toContain(pattern);         // the person still reads the whole report
    const result = await message(["doctor"], context);
    expect(result).toContain("policy_withheld"); expect(result).not.toContain(pattern);
    // The same report's payload passes the object pass, so the refusal above is the rendered string's alone.
    expect(clockFree(await runCli(["doctor", "--json"], context))).toBe(clockFree(await runCli(["doctor", "--json"], person)));
  }
}, 120_000);

/**
 * #1048: the cap and the rendered-only tails are pinned through the two exports `doctor` already calls, `doctorReport` and
 * `doctorText`, so no source seam is added. `doctorText` supplies the rendering and `doctorReport` a payload that stays
 * inside the policy's own bounds, so each refusal can only come from the rendered string.
 */
test("#1048: a rendered report is screened up to the policy's 256 KiB cap and withheld past it", async () => {
  const { context, person } = statusHome();
  const reportSpy = spyOn(doctorModule, "doctorReport").mockImplementation(async () => ({ schema: "amem.doctor/v1" }) as unknown as DoctorReport);
  const atCap = "가 ".repeat(65_536);
  expect(Buffer.byteLength(atCap, "utf8")).toBe(256 * 1024);
  const textSpy = spyOn(doctorTextModule, "doctorText").mockImplementation(() => atCap);
  try {
    expect(await runCli(["doctor"], context)).toBe(atCap);              // exactly at the cap reaches a marked session unchanged
    const overCap = `${atCap}x`;
    expect(Buffer.byteLength(overCap, "utf8")).toBe(256 * 1024 + 1);
    textSpy.mockImplementation(() => overCap);
    expect(await runCli(["doctor"], person)).toBe(overCap);             // the person's read is never screened or trimmed
    expect(await message(["doctor"], context)).toBe(TOO_LARGE);          // #1051: withheld for its size, which no policy edit clears
  } finally { textSpy.mockRestore(); reportSpy.mockRestore(); }
});

test("#1048: past the per-string bound a rendered-only secret or deny tail withholds the marked doctor", async () => {
  const { home, context, person } = statusHome();
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "amem.config.json"), JSON.stringify({ denyPaths: ["synthetic-denied-tree"] }));
  const base = "quiet local copy. ".repeat(1_200);                      // 21,600 bytes: past the 16 KiB arm, inside the cap
  const reportSpy = spyOn(doctorModule, "doctorReport").mockImplementation(async () => ({ schema: "amem.doctor/v1" }) as unknown as DoctorReport);
  const textSpy = spyOn(doctorTextModule, "doctorText").mockImplementation(() => base);
  try {
    expect(await runCli(["doctor"], context)).toBe(base);              // the clean rendering is not refused for its size alone
    // The payload is `{schema}` and each tail appears only in the rendering; the quote-split token fails `looksSecret` whole
    // and matches once both quote characters are removed.
    for (const tail of [`sk-${"a".repeat(24)}`, `sk-"${"a".repeat(26)}`, "synthetic-denied-tree"]) {
      textSpy.mockImplementation(() => `${base}${tail}`);
      expect(await runCli(["doctor"], person)).toContain(tail);
      const result = await message(["doctor"], context);
      expect(result).toContain("policy_withheld"); expect(result).not.toContain(tail);
    }
  } finally { textSpy.mockRestore(); reportSpy.mockRestore(); }
});

test("#1048: a payload inside the policy's bounds whose pretty-printed form passes the cap is withheld", async () => {
  const { context, person } = statusHome();
  // 256 strings of 1,020 bytes stay inside MAX_BYTES 256 KiB and MAX_NODES 4096, while the indented JSON they print to is
  // larger than the cap, so the size that refuses belongs to the rendering and not to the payload.
  const report = { schema: "amem.doctor/v1", items: Array.from({ length: 256 }, () => "x".repeat(1_020)) } as unknown as DoctorReport;
  expect(Buffer.byteLength(JSON.stringify(report, null, 2), "utf8")).toBeGreaterThan(256 * 1024);
  expect(createStandalonePolicy().screenStandalone(report)).toBe(true);
  const reportSpy = spyOn(doctorModule, "doctorReport").mockImplementation(async () => report);
  try {
    expect(JSON.parse(await runCli(["doctor", "--json"], person))).toEqual(report);
    expect(await message(["doctor", "--json"], context)).toBe(TOO_LARGE);   // #1051: the rendering's size, not a policy match
  } finally { reportSpy.mockRestore(); }
});

const POLICY_WITHHELD = "Memory read withheld [cause: policy_withheld]; no partial result is shown. Ask the person to check the configured policy.";
const TOO_LARGE = "Doctor report withheld from this agent session [cause: report_too_large]; no partial result is shown. Ask the person to run amem doctor.";
/** Two lists of 2,100 short ids: past the policy snapshot's 4,096-node bound, far inside every byte bound. */
/** doctorText reads the real report's fields, so a spied report renders as this fixed line; doctorOut screens the payload first. */
const withText = <T>(rendered: string, body: () => Promise<T>) => {
  const textSpy = spyOn(doctorTextModule, "doctorText").mockImplementation(() => rendered);
  return body().finally(() => textSpy.mockRestore());
};
const overNodes = () => ({ schema: "amem.doctor/v1", groups: [0, 1].map(g => Array.from({ length: 2_100 }, (_, i) => `${g}${String(i).padStart(7, "0")}`)) }) as unknown as DoctorReport;

test("#1051: a clean report past the policy's node bound reads report_too_large in a marked doctor, never policy_withheld", async () => {
  const { context, person } = statusHome();
  const report = overNodes();
  expect(createStandalonePolicy().screenStandalone(report)).toBe(false);   // the size alone refuses it: no pattern is configured
  const reportSpy = spyOn(doctorModule, "doctorReport").mockImplementation(async () => report);
  try {
    await withText("rendered 00002099", async () => { for (const args of [["doctor"], ["doctor", "--json"]]) {
      expect(await runCli(args, person)).toContain("00002099");          // the person reads the whole report
      const result = await message(args, context);
      expect(result).toBe(TOO_LARGE); expect(result).not.toContain("policy_withheld"); expect(result).not.toContain("0000");
    } });
  } finally { reportSpy.mockRestore(); }
});

test("#1051: a small report with a privacy-flag key stays policy_withheld, never report_too_large", async () => {
  const { context } = statusHome();
  for (const flag of ["private", "pii", "isPrivate", "is_pii", "privateTurn"]) {
    const reportSpy = spyOn(doctorModule, "doctorReport").mockImplementation(async () => ({ schema: "amem.doctor/v1", [flag]: true }) as unknown as DoctorReport);
    try { await withText("rendered", async () => { for (const args of [["doctor"], ["doctor", "--json"]]) expect(await message(args, context)).toBe(POLICY_WITHHELD); }); }
    finally { reportSpy.mockRestore(); }
  }
  // Past the node bound as well: the flag is a content refusal, and it keeps the policy cause.
  const reportSpy = spyOn(doctorModule, "doctorReport").mockImplementation(async () => ({ ...overNodes(), private: true }) as unknown as DoctorReport);
  try { expect(await message(["doctor", "--json"], context)).toBe(POLICY_WITHHELD); } finally { reportSpy.mockRestore(); }
});

test("#1052: a false flag never hides a size-only overrun, and a key-only overflow reads report_too_large", async () => {
  const { context, person } = statusHome();
  const sparseKeys = { schema: "amem.doctor/v1", ...Object.fromEntries(Array.from({ length: 4_100 }, (_, i) => [`k${i}`, 0])) };
  const cases: [string, DoctorReport, string][] = [
    // A false flag anywhere is valid, so the report reads exactly as the person reads it.
    ["explicit false flags alone", { schema: "amem.doctor/v1", private: false, pii: false, status: "ok" } as unknown as DoctorReport, "amem.doctor/v1"],
    // A false flag after a size-only overrun is no content refusal, so the size cause stands on its own.
    ["false flag with a size-only overrun", { ...overNodes(), private: false, status: "ok" } as unknown as DoctorReport, TOO_LARGE],
    // Keys alone overflow the node bound without any flag or secret: the size cause, not the policy cause.
    ["key-only overflow past the node bound", sparseKeys as unknown as DoctorReport, TOO_LARGE],
  ];
  for (const [name, report, expected] of cases) {
    const reportSpy = spyOn(doctorModule, "doctorReport").mockImplementation(async () => report);
    try {
      await withText("rendered", async () => {
        expect(await runCli(["doctor"], person)).toBe("rendered");             // the person is never screened
        const allowed = expected === "amem.doctor/v1";
        const text = allowed ? await runCli(["doctor"], context) : await message(["doctor"], context);
        expect([name, text]).toEqual([name, allowed ? "rendered" : expected]);
        const json = allowed ? (JSON.parse(await runCli(["doctor", "--json"], context)) as { schema: string }).schema : await message(["doctor", "--json"], context);
        expect([name, json]).toEqual([name, expected]);
      });
    } finally { reportSpy.mockRestore(); }
  }
});

test("#1051: a large report that also carries a configured pattern shows neither the pattern nor report text, whichever cause it reads", async () => {
  const { home, context, person } = statusHome();
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "amem.config.json"), JSON.stringify({ piiPatterns: ["synthetic-pattern-1051"] }));
  const report = overNodes() as unknown as { groups: string[][] };
  report.groups[1]!.push("synthetic-pattern-1051");
  const reportSpy = spyOn(doctorModule, "doctorReport").mockImplementation(async () => report as unknown as DoctorReport);
  try {
    await withText("rendered synthetic-pattern-1051 00002099", async () => { for (const args of [["doctor"], ["doctor", "--json"]]) {
      expect(await runCli(args, person)).toContain("synthetic-pattern-1051");
      const result = await message(args, context);
      expect([TOO_LARGE, POLICY_WITHHELD]).toContain(result);
      expect(result).not.toContain("synthetic-pattern-1051"); expect(result).not.toContain("0000"); expect(result).not.toContain("amem.doctor");
    } });
  } finally { reportSpy.mockRestore(); }
});

test("#1051: report_too_large leaves main() with the stream and exit code of policy_withheld", async () => {
  const run = async (report: DoctorReport) => {
    statusHome();
    const logged: string[] = [], output: string[] = [];
    const reportSpy = spyOn(doctorModule, "doctorReport").mockImplementation(async () => report);
    const stderr = spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.join(" ")); });
    const stdout = spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, encoding: unknown, callback?: () => void) => {
      output.push(String(chunk));
      if (typeof encoding === "function") (encoding as () => void)(); else callback?.();
      return true;
    }) as typeof process.stdout.write);
    const oldExit = process.exitCode, oldMarker = process.env.CLAUDECODE;
    process.env.CLAUDECODE = "1"; process.exitCode = 0;
    try { await main(["doctor", "--json"]); return { logged: logged.join("\n"), output, exit: process.exitCode }; }
    finally {
      reportSpy.mockRestore(); stderr.mockRestore(); stdout.mockRestore(); process.exitCode = oldExit ?? 0;
      if (oldMarker === undefined) delete process.env.CLAUDECODE; else process.env.CLAUDECODE = oldMarker;
    }
  };
  const size = await run(overNodes()), policy = await run({ schema: "amem.doctor/v1", private: true } as unknown as DoctorReport);
  expect(size.logged).toBe(policy.logged.replace(POLICY_WITHHELD, TOO_LARGE));
  expect(size.logged).toContain(TOO_LARGE); expect(policy.logged).toContain(POLICY_WITHHELD);
  expect(size.output).toEqual([]); expect(policy.output).toEqual([]);
  expect(size.exit).toBe(policy.exit); expect(size.exit).toBe(1);
});

test("#1051: a real home past the node bound reads report_too_large in a marked doctor while the person reads it all", async () => {
  const { context, person } = await largeDoctorHome(4_200, { piiPatterns: ["absent-from-this-home"] });
  for (const args of [["doctor"], ["doctor", "--json"]]) {
    expect(Buffer.byteLength(await runCli(args, person), "utf8")).toBeGreaterThan(16 * 1024);
    expect(await message(args, context)).toBe(TOO_LARGE);
  }
}, 300_000);

test("#1048: a run only the rendered JSON carries withholds a marked doctor's JSON while its text presentation passes", async () => {
  const { home, context, person } = statusHome();
  mkdirSync(home, { recursive: true });
  // Quoted key and value: `"status": "ok"` occurs in the rendered JSON and nowhere else. The payload walk sees the same pair
  // unquoted as `status: ok`, and the short text presentation never carries either form.
  writeFileSync(join(home, "amem.config.json"), JSON.stringify({ piiPatterns: ['"status": "ok"'] }));
  const report = { schema: "amem.doctor/v1", status: "ok", items: Array.from({ length: 4 }, () => "x".repeat(5_200)) } as unknown as DoctorReport;
  expect(createStandalonePolicy({ piiPatterns: ['"status": "ok"'] }).screenStandalone(report)).toBe(true);  // the payload passes
  const reportSpy = spyOn(doctorModule, "doctorReport").mockImplementation(async () => report);
  const textSpy = spyOn(doctorTextModule, "doctorText").mockImplementation(() => "quiet local report");
  try {
    const json = await runCli(["doctor", "--json"], person);            // the person reads the run the marked JSON refuses
    expect(JSON.parse(json).status).toBe("ok");
    expect(Buffer.byteLength(json, "utf8")).toBeGreaterThan(16 * 1024);  // so this JSON string is screened above the per-string bound
    expect(json).toContain('"status": "ok"');
    expect(await runCli(["doctor"], context)).toBe("quiet local report"); // the short text arm is the ordinary one and stays clean
    const result = await message(["doctor", "--json"], context);
    expect(result).toContain("policy_withheld"); expect(result).not.toContain('"status": "ok"');
  } finally { textSpy.mockRestore(); reportSpy.mockRestore(); }
});
