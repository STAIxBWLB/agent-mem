import { strict as assert } from "node:assert";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { CaptureStore } from "../src/memory/capture.ts";
import { canonicalJSON } from "../src/memory/generation.ts";
import { realPath } from "../src/memory/platform.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { entryId, MEMORY_SCHEMA, MemoryStore, type NoteEntry } from "../src/memory/store.ts";

const repo = resolve(import.meta.dir, "..");
const root = realPath(mkdtempSync(join("/tmp", "amem-compiled-proof-")));
const home = join(root, "fixture"), projectRoot = join(home, "project"), relocatedCwd = join(projectRoot, "subdir");
const originalMemory = join(home, "memory");
const version = (await Bun.file(join(repo, "package.json")).json()).version as string;
const rounds = process.argv.includes("--quick") ? 1 : 3;
const sequential = rounds === 1 ? 3 : 100, batches = rounds === 1 ? 1 : 4, width = rounds === 1 ? 2 : 16;
const count = 5001;
const envFor = (memory: string) => ({ PATH: process.env.PATH ?? "", HOME: home, AMEM_HOME: memory, TMPDIR: root, LANG: "C", NO_COLOR: "1" });
const digest = (value: unknown) => createHash("sha256").update(canonicalJSON(value)).digest("hex");
const jit = [process.execPath, "--smol", join(repo, "bin/amem.js")];
const binary = join(root, "moved executable", "amem");
const v2Meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const initialize = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "compiled-proof", version: "1" } };

function command(argv: string[], cwd: string, env: NodeJS.ProcessEnv = envFor(originalMemory)): string {
  const { status, stdout, stderr, error } = spawnSync(argv[0]!, argv.slice(1), { cwd, env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 120_000 });
  if (status !== 0) throw new Error([argv[0], argv[1], status, error?.message, stderr].filter(Boolean).join(" "));
  return stdout.trim();
}

const archiveIndex = process.argv.indexOf("--archive");
const archive = archiveIndex < 0 ? undefined : process.argv[archiveIndex + 1];

function buildCandidate() {
  mkdirSync(join(root, "moved executable"));
  const candidate = join(root, "amem");
  if (archiveIndex >= 0) {
    assert(archive, "Expected --archive <file>");
    command(["tar", "-xzf", archive, "-C", root, "amem"], repo);
  } else command([process.execPath, "scripts/build-amem-executable.ts", candidate], repo);
  renameSync(candidate, binary);
}

async function seed() {
  mkdirSync(relocatedCwd, { recursive: true });
  command(["git", "init", "-q"], projectRoot);
  const project = memoryProjectKey(projectRoot), start = Date.now() - count * 2000;
  const at = (i: number, offset = 0) => new Date(start + i * 2000 + offset).toISOString();
  let anchor = "";
  const memory = new MemoryStore({ home });
  try {
    const machine = memory.machine.id;
    const rows = Array.from({ length: count }, (_, i) => {
      const body: Omit<NoteEntry, "id"> = { schema: MEMORY_SCHEMA, op: "note", machine, project, at: at(i),
        scope: "project", tier: "long", kind: "finding", peer: "fixture", source: "person", about: [],
        text: "synthetic storage retrieval t1needle note " + i };
      const id = entryId(body);
      if (i === count - 1) anchor = id;
      return JSON.stringify({ ...body, id }) + "\n";
    });
    writeFileSync(join(memory.dir, "log", machine + ".jsonl"), rows.join(""), { mode: 0o600 });
    memory.rebuild();
    assert.equal(memory.list({ project, limit: count + 1 }).length, count);
  } finally { memory.close(); }
  await migrateShards({ memoryDir: originalMemory, mode: "apply", generation: "b".repeat(32), authorizedPerson: true, tty: true });
  const capture = new CaptureStore({ home, project });
  try {
    for (let i = 0; i < count; i++) {
      const added = capture.append({ project, at: at(i, 1000), agent: "claude", event: "PostToolUse", tool: "Edit",
        paths: ["src/storage.ts"], status: "ok", excerpt: "synthetic t1needle t1capture row " + i + " bounded retrieval ".repeat(10) });
      assert("id" in added);
    }
    assert.equal(capture.stats().rows, count);
  } finally { capture.close(); }
  return { anchor, since: at(count - 12) };
}

class Rpc {
  private id = 0;
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  constructor(input: Readable, private readonly output: Writable) {
    const lines = createInterface({ input });
    const fail = (error: Error) => {
      for (const request of this.pending.values()) request.reject(error);
      this.pending.clear();
    };
    lines.once("error", fail);
    lines.once("close", () => fail(new Error("MCP response stream closed")));
    lines.on("line", line => {
      try {
        const value = JSON.parse(line);
        const pending = this.pending.get(value.id);
        if (!pending) return;
        this.pending.delete(value.id);
        if (value.error) pending.reject(new Error(JSON.stringify(value.error)));
        else pending.resolve(value.result);
      } catch (error) { fail(error as Error); }
    });
  }
  notify(method: string, params: unknown) {
    this.output.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }
  async request(method: string, params: unknown = {}): Promise<any> {
    const id = ++this.id;
    const result = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    const timer = setTimeout(() => this.pending.get(id)?.reject(new Error("MCP timed out: " + method)), 25_000);
    this.output.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    try { return await result; } finally { clearTimeout(timer); this.pending.delete(id); }
  }
  async start() {
    const result = await this.request("initialize", initialize);
    assert.equal(result.serverInfo.name, "amem");
    this.notify("notifications/initialized", {});
    return this.request("tools/list");
  }
  async call(name: string, args: unknown) {
    const result = await this.request("tools/call", { name, arguments: args });
    assert(!result.isError, name + " returned an error");
    if (result.structuredContent !== undefined) return result.structuredContent;
    const payload = result.content.find((entry: { type: string }) => entry.type === "text").text;
    return JSON.parse(payload);
  }
}

function childFor(argv: string[], cwd: string, memory: string) {
  const child = spawn(argv[0]!, argv.slice(1), { cwd, env: envFor(memory), stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", data => { stderr = (stderr + String(data)).slice(-8192); });
  const exited = new Promise<number | null>((accept, reject) => {
    child.once("error", reject);
    child.once("close", code => accept(code));
  });
  void exited.catch(() => {});
  return { child, exited, stderr: () => stderr };
}
type Running = ReturnType<typeof childFor>;
async function stop({ child, exited, stderr }: Running, graceful: boolean): Promise<number> {
  const started = performance.now();
  child.stdin.end();
  if (!graceful && child.exitCode === null) child.kill("SIGKILL");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    const code = await exited;
    if (graceful) assert.equal(code, 0, stderr() || "MCP did not exit cleanly on EOF or idle timeout");
    return performance.now() - started;
  } finally { clearTimeout(timeout); }
}
function rssKiB(child: ChildProcess): number {
  assert(child.pid);
  const rss = Number(command(["ps", "-o", "rss=", "-p", String(child.pid)], root));
  assert(rss > 0);
  return rss;
}
function percentile(samples: number[], fraction: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1]!;
}

const search = (variant = 0) => ({ query: variant === 1 ? "t1capture" : "t1needle", includeCapture: variant !== 2, limit: 10 });
function normalizeSearch(result: { hits: ({ score: number } & Record<string, unknown>)[] }) {
  // Scores incorporate recency at the real request time. Compare exact result identities, order and fields apart from that clock-dependent score.
  return { ...result, hits: result.hits.map(({ score, ...hit }) => {
    assert(Number.isFinite(score));
    return hit;
  }) };
}
const samples = async (label: string, argv: string[], cwd: string, round: number) => {
  const started = performance.now(), server = childFor([...argv, "mcp"], cwd, originalMemory);
  const rpc = new Rpc(server.child.stdout, server.child.stdin);
  try {
    const tools = await rpc.start(), readyMs = performance.now() - started, readyRssKiB = rssKiB(server.child);
    assert.equal(tools.tools.length, 12);
    const hashes: string[] = [], times: number[] = [];
    for (let i = 0; i < sequential; i++) {
      const begin = performance.now(), result = await rpc.call("amem_search", search(i % 3));
      times.push(performance.now() - begin);
      assert.equal(result.hits.length, 10);
      hashes.push(digest(normalizeSearch(result)));
    }
    const parallel = performance.now();
    for (let i = 0; i < batches; i++) {
      const results = await Promise.all(Array.from({ length: width }, (_, j) => rpc.call("amem_search", search(j % 3))));
      hashes.push(...results.map(result => digest(normalizeSearch(result))));
    }
    const requestsPerSecond = batches * width * 1000 / (performance.now() - parallel);
    const afterRssKiB = rssKiB(server.child), eofMs = await stop(server, true);
    const steady = times.slice(Math.floor(times.length / 3));
    const receipt = { kind: "timing", label, round, readyMs, readyRssKiB, afterRssKiB, p50Ms: percentile(steady, .5),
      p95Ms: percentile(steady, .95), requestsPerSecond, eofMs, result: digest(hashes) };
    console.log(JSON.stringify(receipt));
    return receipt;
  } finally { await stop(server, false); }
};

async function socketResult(argv: string[], cwd: string, path: string) {
  const server = childFor([...argv, "mcp", "--listen", path, "--idle-exit-ms", "3000"], cwd, originalMemory);
  let socket: ReturnType<typeof createConnection> | undefined;
  try {
    const deadline = performance.now() + 5000;
    while (!existsSync(path) && server.child.exitCode === null && performance.now() < deadline) await Bun.sleep(25);
    assert(existsSync(path), "MCP socket missing: " + server.stderr());
    socket = createConnection(path);
    socket.write(JSON.stringify({ v: 1, tool: "amem", version, cwd, env: envFor(originalMemory), pid: process.pid }) + "\n");
    const rpc = new Rpc(socket, socket);
    const tools = await rpc.start(), result = await rpc.call("amem_search", search());
    socket.end();
    await stop(server, true);
    return { tools, result: normalizeSearch(result) };
  } finally { socket?.destroy(); await stop(server, false); }
}

async function equivalence(label: string, argv: string[], cwd: string, fixture: { anchor: string; since: string }) {
  const memory = join(home, label);
  cpSync(originalMemory, memory, { recursive: true });
  const results: Record<string, string> = {};
  const record = async (name: string, test: () => unknown) => {
    try { results[name] = digest(await test()); }
    catch (error) { results[name] = "error"; console.log(JSON.stringify({ kind: "case-error", label, name, error: String(error).slice(0, 800) })); }
  };
  const server = childFor([...argv, "mcp"], cwd, memory);
  try {
    const rpc = new Rpc(server.child.stdout, server.child.stdin);
    await record("tools/list", () => rpc.start());
    await record("search", async () => normalizeSearch(await rpc.call("amem_search", search())));
    await record("search-filters", async () => normalizeSearch(await rpc.call("amem_search", { ...search(1), since: fixture.since })));
    await record("show", () => rpc.call("amem_show", { id: fixture.anchor }));
    await record("write", async () => {
      const result = await rpc.call("amem_work_state_write", { list: "compiled-proof", fields: { task: "fixture", status: "doing" } });
      assert.match(result.id, /^[a-f0-9]{64}$/);
      assert.equal(result.already, false);
      return { already: result.already, view: await rpc.call("amem_work_state_read", { list: "compiled-proof" }) };
    });
    await stop(server, true);
  } finally { await stop(server, false); }
  await record("skills", async () => {
    const skills = childFor([...argv, "mcp", "--skills"], cwd, memory);
    try {
      const rpc = new Rpc(skills.child.stdout, skills.child.stdin);
      const discover = await rpc.request("server/discover", { _meta: v2Meta });
      const listing = await rpc.request("skills/list", { _meta: v2Meta });
      assert.equal(listing.skills.length, 5);
      const resources = [];
      for (const skill of listing.skills) {
        for (const resource of skill.resources) resources.push(await rpc.request("resources/read", { uri: resource.uri, _meta: v2Meta }));
      }
      await stop(skills, true);
      return { discover, listing, resources };
    } finally { await stop(skills, false); }
  });
  await record("listen", () => socketResult(argv, cwd, join(root, label + ".sock")));
  await record("version", () => command([...argv, "--version"], cwd, envFor(memory)));
  await record("read-cli", () => ["show", "search"].map(action => JSON.parse(command(
    [...argv, action, action === "show" ? fixture.anchor : "t1needle", "--json"], cwd, envFor(memory)))));
  await record("eval-assets", () => [[], ["--set", "ko"]].map(args =>
    JSON.parse(command([...argv, "eval", ...args, "--json"], cwd, envFor(memory)))));
  return results;
}

function expectRefusal(argv: string[], cwd: string, env: NodeJS.ProcessEnv, message: RegExp) {
  const result = spawnSync(argv[0]!, argv.slice(1), { cwd, env, encoding: "utf8", timeout: 30_000 });
  assert(!result.error && result.status !== null && result.status !== 0, argv.slice(1).join(" ") + " did not refuse");
  assert.match(result.stderr + result.stdout, message);
}

async function pairedLiveWriter(image: string, npmRoot: string) {
  const memory = join(root, "paired-writer");
  mkdirSync(memory, { mode: 0o700 });
  const server = childFor([image, "mcp"], relocatedCwd, memory);
  try {
    await new Rpc(server.child.stdout, server.child.stdin).start();
    const raise = [image, "formats", "raise", "home", "0.1.0", "--json"];
    const preview = JSON.parse(command(raise, relocatedCwd, envFor(memory)));
    assert(preview.ready, JSON.stringify(preview));
    assert(preview.writers.some((w: { source: string; pid: number; root: string; version: string }) =>
      w.source === "running" && w.pid === server.child.pid && w.root === npmRoot && w.version === version));
    const result = JSON.parse(command([...raise, "--confirm"], relocatedCwd, envFor(memory)));
    assert.equal(result.appended.minReader, "0.1.0");
    await stop(server, true);
  } finally { await stop(server, false); }
}

async function releaseContract() {
  const host = join(root, "host"), memory = join(host, "memory"), fakeBin = join(host, "bin"), kimi = join(host, ".kimi");
  mkdirSync(memory, { recursive: true, mode: 0o700 });
  mkdirSync(fakeBin);
  mkdirSync(kimi);
  writeFileSync(join(fakeBin, "kimi"), "#!/bin/sh\nprintf '%s\\n' 'kimi 1.0.0'\n", { mode: 0o700 });
  const env = { ...envFor(memory), HOME: host, KIMI_CODE_HOME: kimi, PATH: [fakeBin, process.env.PATH ?? ""].join(":") };
  const mcp = join(kimi, "mcp.json"), hooks = join(kimi, "config.toml");
  const original = '{"mcpServers":{"fixture":{"command":"fixture"}}}\n', hookBytes = "# Preserve existing hook configuration.\n";
  writeFileSync(mcp, original);
  writeFileSync(hooks, hookBytes);
  const installed = JSON.parse(command([binary, "setup", "kimi", "--apply", "--json"], relocatedCwd, env));
  assert.deepEqual(installed.applied, ["kimi"]);
  assert.deepEqual(JSON.parse(readFileSync(mcp, "utf8")).mcpServers.amem, { command: binary, args: ["mcp"] });
  assert.equal(readFileSync(hooks, "utf8"), hookBytes);
  const doctor = JSON.parse(command([binary, "doctor", "--json"], relocatedCwd, env));
  assert.equal(doctor.sections.setup.status, "ok", JSON.stringify(doctor.sections.setup));
  command([...jit, "setup", "kimi", "--undo", "--json"], relocatedCwd, env);
  assert.equal(readFileSync(mcp, "utf8"), original);
  assert.equal(readFileSync(hooks, "utf8"), hookBytes);

  const absent = join(root, "refusal only"), refusalEnv = { ...envFor(absent), HOME: absent };
  const npm = /Install @staix\/agent-mem@\d+\.\d+\.\d+/;
  for (const args of [
    ["hook", "SessionStart"], ["ingest", "kimi"], ["setup", "hook-runtime", "--apply"], ["setup", "console", "--apply"],
    ["formats", "raise", "home", "0.1.0", "--confirm"], ["skills", "status"],
    ["migrate", "--sync-placement", "--writers"], ["migrate", "--sync-placement", "--admit", "github.com/fixture/realm", "--apply"],
  ]) expectRefusal([binary, ...args], relocatedCwd, refusalEnv, npm);
  assert(!existsSync(absent), "a refused operation created state");

  const missing = join(root, "missing-version");
  command([process.execPath, "compile", "src/cli-entry.ts", "--outfile", missing], repo);
  expectRefusal([missing, "--version"], relocatedCwd, refusalEnv, /no valid package version/);

  const highFloor = join(root, "high-floor");
  cpSync(originalMemory, highFloor, { recursive: true });
  writeFileSync(join(highFloor, "formats.json"), '[{"surface":"home","minReader":"99.0.0","since":"2026-12-20"}]\n');
  for (const argv of [jit, [binary]]) expectRefusal([...argv, "search", "fixture", "--json"], relocatedCwd, envFor(highFloor),
    new RegExp("amem " + version.replaceAll(".", "\\.") + " is below the curated format floor 99\\.0\\.0"));

  const server = childFor([binary, "mcp"], relocatedCwd, originalMemory);
  try {
    await new Rpc(server.child.stdout, server.child.stdin).start();
    expectRefusal([...jit, "formats", "raise", "home", "0.1.0", "--confirm"], relocatedCwd, env, /writer inventory is incomplete.*an amem executable is running/i);
    assert(!existsSync(join(memory, "formats.json")), "the live writer guard must leave the floor unchanged");
    await stop(server, true);
  } finally { await stop(server, false); }
  console.log(JSON.stringify({ kind: "release-contract", setup: true, refusals: true, version: true, liveWriter: true }));
}

try {
  assert.equal(Bun.version, "1.5.0", "use the release runtime");
  buildCandidate();
  const aot = [binary];
  const fixture = await seed();
  await releaseContract();
  const { proveCompiledPair } = await import("./compiled-pair-proof.ts");
  await proveCompiledPair(binary, join(root, "pair-proof"), version, archive, pairedLiveWriter);
  console.log(JSON.stringify({ kind: "fixture", os: process.platform, arch: process.arch, bun: Bun.version, rowsPerTier: count,
    rounds, sequential, batches, width, binaryBytes: statSync(binary).size, version }));
  const base: Awaited<ReturnType<typeof samples>>[] = [], compiled: Awaited<ReturnType<typeof samples>>[] = [];
  for (let i = 0; i < rounds; i++) {
    if (i % 2) {
      compiled.push(await samples("compiled", aot, relocatedCwd, i));
      base.push(await samples("jit", jit, projectRoot, i));
    } else {
      base.push(await samples("jit", jit, projectRoot, i));
      compiled.push(await samples("compiled", aot, relocatedCwd, i));
    }
  }
  const jitCases = await equivalence("jit", jit, projectRoot, fixture);
  const aotCases = await equivalence("compiled", aot, relocatedCwd, fixture);
  const parity = Object.fromEntries(Object.entries(jitCases).map(([name, hash]) => [name, hash !== "error" && hash === aotCases[name]]));
  const p50Ratio = percentile(compiled.map(row => row.p50Ms), .5) / percentile(base.map(row => row.p50Ms), .5);
  const loadParity = base.every((row, i) => row.result === compiled[i]!.result);
  console.log(JSON.stringify({ kind: "comparison", parity, jitCases, aotCases, loadParity, p50Ratio, advisory25Percent: p50Ratio <= 1.25 }));
  if (!loadParity || Object.values(parity).some(pass => !pass)) process.exitCode = 1;
} finally { rmSync(root, { recursive: true, force: true }); }
