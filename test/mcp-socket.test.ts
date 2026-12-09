import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import ts from "typescript";
import { manifest, runCli } from "../src/cli.ts";
import { MCP_SESSION_ENV, mcpSessionOptions } from "../src/mcp-session.ts";
import { serveMcp } from "../src/mcp.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { readMetrics } from "../src/memory/metrics.ts";
import { realPath } from "../src/memory/platform.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { appendRepoLine, REPO_SCHEMA, repoEntryId, type RepoLine } from "../src/memory/repo-scope.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { inspectionGit } from "./fakes/sync-placement-inspection.ts";

test("MCP listen requires an absolute path and idle exit requires listening", async () => {
  await expect(runCli(["mcp", "--idle-exit-ms", "100"])).rejects.toThrow("--idle-exit-ms requires a socket listener");
  await expect(runCli(["mcp", "--listen", "relative.sock"])).rejects.toThrow("absolute socket path");
  await expect(runCli(["mcp", "--listen", "/tmp/amem.sock", "--idle-exit-ms", "2147483648"])).rejects.toThrow("outside the timer range");
  expect(JSON.parse(await runCli(["manifest", "--json"])).mcp).toMatchObject({ shared: true, env: [...MCP_SESSION_ENV] });
});

test("session dispatch and binding do not access ambient cwd/env", () => {
  for (const path of ["mcp-session.ts", "mcp.ts", "mcp-memory.ts"]) {
    const source = ts.createSourceFile(path, readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
    const check = (node: ts.Node): void => {
      if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && node.expression.getText(source) === "process") {
        const key = ts.isPropertyAccessExpression(node) ? node.name.text : node.argumentExpression.getText(source).replace(/["']/g, "");
        expect(["cwd", "env"], `${path}: ${node.getText(source)}`).not.toContain(key);
      }
      ts.forEachChild(node, check);
    };
    check(source);
  }
});

const encode = (value: unknown) => JSON.stringify(value) + "\n";
async function client(path: string, cwd: string, env: Record<string, string>) {
  const socket = createConnection(path);
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  socket.write(encode({ v: 1, tool: "amem", version: manifest().version, cwd, env, pid: process.pid }));
  socket.write(encode({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "socket-test", version: "1" },
  } }));
  expect(JSON.parse((await lines.next()).value!).result.serverInfo.name).toBe("amem");
  socket.write(encode({ jsonrpc: "2.0", method: "notifications/initialized" }));
  let id = 1;
  return {
    close: () => socket.end(),
    async call(name: string, args: Record<string, unknown>) {
      const request = ++id;
      socket.write(encode({ jsonrpc: "2.0", id: request, method: "tools/call", params: { name, arguments: args } }));
      const reply = JSON.parse((await lines.next()).value!);
      expect(reply.id).toBe(request);
      return reply.result as { isError?: boolean; content: { text: string }[] };
    },
  };
}

test("one socket backend isolates directory, policy, home, origin and read metrics", async () => {
  const root = realPath(mkdtempSync("/tmp/amem-socket-"));
  const path = join(root, "s"), backendHome = join(root, "backend");
  const childEnv = { ...process.env, AMEM_HOME: backendHome, PATH: join(root, "missing-bin"), TMPDIR: join(root, "missing-tmp"), AMEM_ORIGIN_HOST: "claude", CLAUDE_CODE_SESSION_ID: "spawn-only-origin" };
  const clients: Awaited<ReturnType<typeof client>>[] = [];
  const guard = join(root, "guard.ts");
  const platform = new URL("../src/memory/platform.ts", import.meta.url).href;
  writeFileSync(guard, `
import { memorySessionProcessOptions } from ${JSON.stringify(platform)};
const env = process.env, cwd = process.cwd.bind(process);
function check(name) {
  if (memorySessionProcessOptions().cwd === undefined) return;
  process.stderr.write("ambient " + name + "\\n" + new Error().stack + "\\n");
  throw Error("ambient session access");
}
Object.defineProperty(process, "env", { configurable: true, get() { check("env"); return env; } });
process.cwd = () => { check("cwd"); return cwd(); };
`);
  const child = Bun.spawn([process.execPath, "--preload", guard, join(import.meta.dir, "../bin/amem.js"), "mcp", "--listen", path, "--idle-exit-ms", "3000"],
    { cwd: root, env: childEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const stderr = new Response(child.stderr).text();
  try {
    const seed = (label: string) => {
      const cwd = join(root, `repo-${label}`), home = join(root, `memory-${label}`);
      mkdirSync(cwd);
      inspectionGit(cwd, "init", "-q");
      const project = memoryProjectKey(cwd);
      const store = new MemoryStore({ memoryDir: home, deferPromotions: true });
      const note = (text: string) => store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", peer: "person", text, about: [], source: "person" });
      let id: string;
      try {
        id = note(`socket shared query curated ${label}`);
        note(`socket shared query deny-${label}-repository`);
        note(`socket shared query deny-${label}-home`);
      } finally { store.close(); }
      const capture = new CaptureStore({ memoryDir: home, project, cwd });
      try { capture.append({ project, agent: "codex", event: "Stop", excerpt: `socket shared query capture ${label}` }); }
      finally { capture.close(); }
      const row: Omit<RepoLine, "id"> = { schema: REPO_SCHEMA, op: "note", actor: "person", at: new Date().toISOString(),
        kind: "decision", text: `socket shared query repository ${label}`, about: [] };
      appendRepoLine(cwd, { ...row, id: repoEntryId(row) });
      writeFileSync(join(home, "amem.config.json"), JSON.stringify({ piiPatterns: [`deny-${label}-home`] }));
      const config = join(cwd, ".amem", "config");
      writeFileSync(config, JSON.stringify({ piiPatterns: [`deny-${label}-repository`] }));
      return { cwd, home, project, config, id };
    };
    const a = seed("alpha"), b = seed("bravo"), broken = seed("broken");
    writeFileSync(broken.config, "{broken");
    for (let attempt = 0; attempt < 400 && !existsSync(path) && child.exitCode === null; attempt++) await Bun.sleep(5);
    expect(existsSync(path), child.exitCode === null ? "listener ready" : await stderr).toBe(true);
    const native = "socket-owned-session";
    const [first, second, bad] = await Promise.all([
      client(path, a.cwd, { AMEM_HOME: a.home }),
      client(path, b.cwd, { AMEM_HOME: b.home, AMEM_ORIGIN_HOST: "claude", CLAUDE_CODE_SESSION_ID: native }),
      client(path, broken.cwd, { AMEM_HOME: broken.home }),
    ]);
    clients.push(first, second, bad);
    const search = (c: typeof first) => c.call("amem_search", { query: "socket shared query", includeCapture: true });
    const [x, y, z] = await Promise.all([search(first), search(second), search(bad)]);
    expect(z).toMatchObject({ isError: true });
    expect(z.content[0]!.text).toContain("config");
    for (const [answer, own, foreign] of [[x, "alpha", "bravo"], [y, "bravo", "alpha"]] as const) {
      expect(answer.isError).toBeUndefined();
      const text = answer.content[0]!.text;
      for (const source of ["curated", "capture", "repository"]) expect(text).toContain(`${source} ${own}`);
      expect(text).not.toContain(foreign);
      expect(text).not.toContain(`deny-${own}`);
    }
    expect((await first.call("amem_remember", { text: "first socket proposal" })).isError).toBeUndefined();
    expect((await second.call("amem_remember", { text: "second socket proposal" })).isError).toBeUndefined();
    for (const [name, args] of [
      ["amem_show", { id: a.id }], ["amem_timeline", {}], ["amem_graph", { start: `mem:${a.id}` }],
      ["amem_evidence", { question: "socket shared query" }], ["amem_brief", { intent: "socket shared query" }],
      ["amem_capacity", {}], ["amem_vault_candidates", {}], ["amem_work_state_read", {}],
      ["amem_work_state_write", { list: "fixture", fields: { status: "active" } }],
      ["amem_correct", { id: a.id, proposedText: "verified correction", reason: "fixture change" }],
    ] as const) expect((await first.call(name, args)).isError, name).toBeUndefined();
    for (const c of clients.splice(0)) c.close();
    expect(await child.exited).toBe(0);
    for (const [rig, origin, text] of [[a, undefined, "first"], [b, captureSessionKey(native), "second"]] as const) {
      const proposal = new CandidateStore({ memoryDir: rig.home });
      try {
        const rows = proposal.list({ project: rig.project }).filter(row => row.input.kind === "memory");
        expect(rows).toHaveLength(1);
        expect(rows[0]?.input).toMatchObject({ text: `${text} socket proposal` });
        expect(rows[0]?.origin?.session).toBe(origin);
      } finally { proposal.close(); }
      expect(readMetrics(rig.home).filter(row => row.kind === "search" && row.tool === "amem_search")).toHaveLength(1);
    }
    expect(existsSync(backendHome)).toBe(false);
  } finally {
    for (const c of clients) c.close();
    if (child.exitCode === null) { child.kill(); await child.exited; }
    rmSync(root, { recursive: true, force: true });
    expect(await stderr).toBe("");
  }
}, 20_000);

test("a socket connection reopens its own store after idle retirement", async () => {
  const root = realPath(mkdtempSync("/tmp/amem-idle-"));
  const path = join(root, "s"), home = join(root, "memory");
  inspectionGit(root, "init", "-q");
  const version = manifest().version;
  const server = serveMcp({
    ...mcpSessionOptions({ version, skills: false, preload: async () => {}, storeIdleMs: 30 }),
    socket: path, idleExitMs: 1000,
  });
  let connection: Awaited<ReturnType<typeof client>> | undefined;
  try {
    for (let attempt = 0; attempt < 200 && !existsSync(path); attempt++) await Bun.sleep(5);
    connection = await client(path, root, { AMEM_HOME: home });
    await expect(connection.call("amem_work_state_write", { list: "fixture", fields: { status: "active" } }))
      .resolves.not.toHaveProperty("isError", true);
    // Allow two sweep intervals plus scheduling slack before using the same connection.
    await Bun.sleep(120);
    const result = await connection.call("amem_work_state_read", { list: "fixture" });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain("active");
  } finally {
    connection?.close();
    try { await server; } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
