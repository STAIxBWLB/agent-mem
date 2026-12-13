import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { CandidateStore } from "../src/memory/candidates.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { appendLifecycle } from "../src/memory/lifecycle.ts";
import { appendRepoLine, REPO_SCHEMA, repoEntryId, type RepoLine } from "../src/memory/repo-scope.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { createPlacementInspectionFixture, inspectionGit } from "./fakes/sync-placement-inspection.ts";
import { CONFIG_FILE } from "../src/memory/config.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { MemoryStore } from "../src/memory/store.ts";

function isolatedMcpEnv(home: string, memory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, AMEM_HOME: memory };
  for (const key of ["AGENTHUB_PEER_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "PI_SESSION_ID"]) delete env[key];
  return env;
}

// Exercise the installed JS entry point under an agent marker; MCP surface is unchanged and ordinary CLI uses the same privacy ceiling.
test("MCP surface stays stable while marked CLI reads are screened and writes retain peer attribution", async () => {
  const root = mkdtempSync(join(tmpdir(), "amem-mcp-cli-"));
  const memory = join(root, "memory"), project = memoryProjectKey(root);
  const store = new MemoryStore({ memoryDir: memory, screen: () => "keep" });
  store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", peer: "person", text: "MCP-CLI public control", about: [], source: "person" });
  store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", peer: "person", text: "MCP-CLI private marker", about: [], source: "person" });
  store.close();
  writeFileSync(join(memory, CONFIG_FILE), JSON.stringify({ piiPatterns: ["MCP-CLI private marker"] }));
  const unmarkedEnv = isolatedMcpEnv(root, memory);
  const env = { ...unmarkedEnv, CODEX_THREAD_ID: "fixture-agent" };
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../bin/amem.js"), "mcp"], { cwd: root, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 5000);
  try {
    child.stdin.write([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cli-test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "amem_remember", arguments: { text: "Durable transaction principle" } } },
    ].map(frame => JSON.stringify(frame)).join("\n") + "\n");
    child.stdin.end();
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit).toBe(0); expect(stderr).toBe("");
    const replies = stdout.trim().split("\n").map(line => JSON.parse(line));
    expect(replies.map(row => row.id)).toEqual([1, 2, 3]);
    expect(replies[1].result.tools).toHaveLength(12);
    expect(replies[1].result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(["amem_brief", "amem_capacity", "amem_correct", "amem_evidence", "amem_graph", "amem_remember", "amem_search", "amem_show", "amem_timeline", "amem_vault_candidates", "amem_work_state_read", "amem_work_state_write"]);
    expect(replies[2].result.isError).toBeUndefined();

    const bin = join(import.meta.dir, "../bin/amem.js");
    const list = Bun.spawnSync([process.execPath, bin, "list", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    expect(list.exitCode).toBe(0); expect(list.stderr.toString()).toBe("");
    const visible = JSON.parse(list.stdout.toString()) as { text: string; peer: string }[];
    expect(visible.some(row => row.text === "MCP-CLI public control")).toBe(true);
    expect(JSON.stringify(visible)).not.toContain("MCP-CLI private marker");
    const history = Bun.spawnSync([process.execPath, bin, "list", "--history"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    expect(history.exitCode).toBe(0); expect(history.stdout.toString()).toContain("retained memory as of"); // #431: history runs the person handler

    const unmarked = Bun.spawnSync([process.execPath, bin, "list", "--json"], { cwd: root, env: unmarkedEnv, stdout: "pipe", stderr: "pipe" });
    expect(unmarked.exitCode).toBe(0); expect(unmarked.stdout.toString()).toContain("MCP-CLI private marker");

    const added = Bun.spawnSync([process.execPath, bin, "note", "add", "MCP-CLI attributed writer", "--json"], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    expect(added.exitCode).toBe(0); expect(added.stderr.toString()).toBe("");
    const id = (JSON.parse(added.stdout.toString()) as { id: string }).id;
    const after = new MemoryStore({ memoryDir: memory });
    try { expect(after.get(id, project)).toMatchObject({ peer: "codex", text: "MCP-CLI attributed writer", source: "person" }); }
    finally { after.close(); }

    const review = Bun.spawnSync([process.execPath, bin, "review", "list"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    expect(review.exitCode).toBe(0); expect(review.stdout.toString()).toMatch(/^[a-f0-9]{64}  memory  pending  /m); // #431: review list runs for agents
  } finally { clearTimeout(timer); if (child.exitCode === null) { child.kill(); await child.exited; } rmSync(root, { recursive: true, force: true }); }
});

test("#734: stdio serves screened capture outside the placement inventory and keeps its guards", async () => {
  const fixture = await createPlacementInspectionFixture();
  const cwd = join(fixture.root, "capture-only");
  let stop: (() => Promise<void>) | undefined;
  try {
    mkdirSync(cwd);
    inspectionGit(cwd, "init", "-q");
    inspectionGit(cwd, "remote", "add", "origin", "https://example.test/placement/capture-only.git");
    const project = memoryProjectKey(cwd);
    const repoNote: Omit<RepoLine, "id"> = { schema: REPO_SCHEMA, op: "note", actor: "person", at: new Date().toISOString(),
      kind: "decision", text: "placement capture repository fixture", about: [] };
    appendRepoLine(cwd, { ...repoNote, id: repoEntryId(repoNote) });
    const capture = new CaptureStore({ memoryDir: fixture.home, project, cwd });
    try {
      capture.append({ project, agent: "test", event: "tool", excerpt: "placement capture public fixture" });
      capture.append({ project, agent: "test", event: "tool", excerpt: "placement capture NEVER_PUBLIC_fixture" });
    } finally { capture.close(); }
    expect(() => createMemoryMcp({ cwd, base: fixture.home })).toThrow("class=capture-only");

    const env = isolatedMcpEnv(fixture.root, fixture.home);
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../bin/amem.js"), "mcp"], {
      cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    const lines = createInterface({ input: Readable.from(child.stdout) });
    const replies = lines[Symbol.asyncIterator](), stderr = new Response(child.stderr).text();
    const timer = setTimeout(() => child.kill(), 10_000);
    stop = async () => {
      clearTimeout(timer);
      lines.close();
      if (child.exitCode === null) child.kill();
      await child.exited;
    };
    const send = (frame: Record<string, unknown>) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
    let id = 0;
    const request = async (method: string, params?: Record<string, unknown>) => {
      send({ id: ++id, method, params });
      const next = await replies.next();
      if (next.done) throw Error("MCP stream ended before replying: " + await stderr);
      const reply = JSON.parse(next.value);
      expect(reply.id).toBe(id);
      return reply.result;
    };
    const call = (name: string, args: Record<string, unknown>) => request("tools/call", { name, arguments: args });
    const checkRefusal = (message: string) => {
      expect(message).toContain("class=capture-only");
      expect(message).toContain("--admit <project> --dry-run");
    };
    expect((await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "placement-fixture", version: "1" } })).serverInfo.name).toBe("amem");
    send({ method: "notifications/initialized" });
    expect((await request("tools/list")).tools).toHaveLength(12);

    const search = await call("amem_search", { query: "placement capture" });
    expect(search.isError).toBeUndefined();
    const found = JSON.parse(search.content[0].text);
    checkRefusal(found.curatedUnavailable);
    expect(found.hits).toHaveLength(2);
    const captured = found.hits.find((row: { source: string }) => row.source === "capture");
    expect(captured).toMatchObject({ capture: { excerpt: "placement capture public fixture" } });
    expect(found.hits).toContainEqual(expect.objectContaining({ source: "repo", view: expect.objectContaining({ text: repoNote.text }) }));
    const captureId = "capture:" + captured.capture.id;

    const graph = await call("amem_graph", { start: "mem:" + "a".repeat(32) });
    expect(graph.isError).toBe(true);
    checkRefusal(graph.content[0].text);
    for (const [name, args] of [
      ["amem_evidence", { question: "placement capture" }],
      ["amem_show", { id: "mem:" + "a".repeat(32) }],
      ["amem_brief", { intent: "placement capture" }],
      ["amem_vault_candidates", {}],
    ] as const) {
      const result = await call(name, args);
      expect(result.isError).toBe(true);
      checkRefusal(result.content[0].text);
    }
    const proposal = await call("amem_remember", { text: "placement candidate fixture" });
    expect(proposal.isError).toBe(true);
    checkRefusal(proposal.content[0].text);

    const timeline = await call("amem_timeline", { id: captureId });
    expect(timeline.isError).toBeUndefined();
    const window = JSON.parse(timeline.content[0].text);
    checkRefusal(window.curatedUnavailable);
    expect(window.entries).toContainEqual(expect.objectContaining({ source: "capture", capture: expect.objectContaining({ excerpt: "placement capture public fixture" }) }));
    expect(JSON.stringify(window.entries)).not.toContain("NEVER_PUBLIC_fixture");
    expect(window.entries).toContainEqual(expect.objectContaining({ source: "repo", view: expect.objectContaining({ text: repoNote.text }) }));
    const show = await call("amem_show", { id: captureId });
    expect(JSON.parse(show.content[0].text)).toMatchObject({ source: "capture", capture: { excerpt: "placement capture public fixture" } });

    appendLifecycle(fixture.home, { op: "archive", key: project, actor: "person", machine: "fixture" });
    const guarded = await call("amem_search", { query: "placement capture" });
    expect(guarded.isError).toBe(true);
    expect(guarded.content[0].text).toBe("Memory operation unavailable or refused; no partial result is shown.");
    child.stdin.end();
    expect(await child.exited).toBe(0);
    expect(await stderr).toBe("");
  } finally { await stop?.(); fixture.close(); }
}, 20_000);

test("#782: only a marked Claude MCP child uses the native session and explicit input wins", async () => {
  const root = mkdtempSync(join(tmpdir(), "amem-mcp-origin-")), memory = join(root, "memory");
  const native = "native-fixture-session", override = "explicit-fixture-session";
  const cases = [
    { text: "Native attribution", host: "claude", explicit: undefined, expected: native },
    { text: "Explicit attribution", host: "claude", explicit: override, expected: override },
    { text: "Inherited Claude environment", host: undefined, explicit: undefined, expected: undefined },
    { text: "Invalid explicit session", host: "claude", explicit: "x".repeat(257), expected: undefined },
  ];
  try {
    for (const { text, host, explicit } of cases) {
      const input = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "origin-test", version: "1" } } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "amem_remember", arguments: { text } } },
      ].map(frame => JSON.stringify(frame)).join("\n") + "\n";
      const env = { ...isolatedMcpEnv(root, memory), CLAUDE_CODE_SESSION_ID: native,
        AMEM_ORIGIN_HOST: host, AMEM_ORIGIN_SESSION: explicit };
      const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "../bin/amem.js"), "mcp"],
        { cwd: root, env, stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe", timeout: 5000 });
      expect(child.exitCode).toBe(0);
      const reply = JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!);
      expect(reply.result.isError).toBeUndefined();
    }
    const candidates = new CandidateStore({ memoryDir: memory });
    try {
      const rows = candidates.list({ project: memoryProjectKey(root) });
      for (const { text, expected } of cases) {
        const row = rows.find(candidate => candidate.input.kind === "memory" && candidate.input.text === text);
        expect(row).toBeDefined();
        expect(row?.origin?.session).toBe(captureSessionKey(expected));
      }
    } finally { candidates.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
