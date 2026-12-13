import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { shardDir } from "../src/memory/shard.ts";
import { createPlacementInspectionFixture, inspectionGit } from "./fakes/sync-placement-inspection.ts";
import { CONFIG_FILE } from "../src/memory/config.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { MemoryStore } from "../src/memory/store.ts";

function isolatedMcpEnv(home: string, memory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, AMEM_HOME: memory };
  for (const key of ["AGENTHUB_PEER_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "PI_SESSION_ID"]) delete env[key];
  return env;
}

function initProject(directory: string, remoteName: string): void {
  mkdirSync(directory);
  inspectionGit(directory, "init", "-q");
  inspectionGit(directory, "remote", "add", "origin", `https://example.test/placement/${remoteName}.git`);
}

function markedCli(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  return Bun.spawnSync([process.execPath, join(import.meta.dir, "../bin/amem.js"), ...args], {
    cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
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
    initProject(cwd, "capture-only");
    const project = memoryProjectKey(cwd);
    const repoNote: Omit<RepoLine, "id"> = { schema: REPO_SCHEMA, op: "note", actor: "person", at: new Date().toISOString(),
      kind: "decision", text: "placement capture repository fixture", about: [] };
    appendRepoLine(cwd, { ...repoNote, id: repoEntryId(repoNote) });
    const capture = new CaptureStore({ memoryDir: fixture.home, project, cwd });
    try {
      capture.append({ project, agent: "test", event: "tool", excerpt: "placement capture public fixture" });
      capture.append({ project, agent: "test", event: "tool", excerpt: "placement capture NEVER_PUBLIC_fixture" });
    } finally { capture.close(); }
    const captureShard = shardDir(fixture.home, project);
    const assertCaptureOnly = () => {
      expect(existsSync(captureShard)).toBe(true);
      expect(existsSync(join(captureShard, "generation.json"))).toBe(false);
    };
    expect(() => createMemoryMcp({ cwd, base: fixture.home })).toThrow("class=capture-only");

    const env = isolatedMcpEnv(fixture.root, fixture.home);
    const agentEnv = { ...env, CODEX_THREAD_ID: "fixture-agent" };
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

    const cliSearch = markedCli(cwd, agentEnv, "search", "placement capture", "--json");
    expect(cliSearch.exitCode).toBe(0);
    assertCaptureOnly();
    const cliFound = JSON.parse(cliSearch.stdout.toString());
    expect(cliFound.curatedUnavailable).toBe(found.curatedUnavailable);
    const hitLabels = (rows: { source: string; view?: { text?: string }; capture?: { excerpt?: string } }[]) => rows
      .map(row => `${row.source}:${row.source === "capture" ? row.capture?.excerpt : row.view?.text}`).sort();
    expect(hitLabels(cliFound.hits)).toEqual(hitLabels(found.hits));
    expect(cliFound.hits).toContainEqual(expect.objectContaining({ source: "capture", capture: expect.objectContaining({ excerpt: "placement capture public fixture" }) }));
    expect(JSON.stringify(cliFound.hits)).not.toContain("NEVER_PUBLIC_fixture");
    const humanSearch = markedCli(cwd, agentEnv, "search", "placement capture");
    expect(humanSearch.exitCode).toBe(0);
    assertCaptureOnly();
    expect(humanSearch.stdout.toString()).toContain("Curated memory unavailable:");
    expect(humanSearch.stdout.toString()).toContain("class=capture-only");
    expect(humanSearch.stdout.toString()).toContain("--sync-placement");
    expect(humanSearch.stdout.toString()).toContain("--admit <project>");
    expect(humanSearch.stdout.toString()).toContain("--dry-run");

    const emptySearchTerm = "qv867unmatchedtoken";
    const emptySearch = await call("amem_search", { query: emptySearchTerm });
    const emptyFound = JSON.parse(emptySearch.content[0].text);
    expect(emptyFound.hits).toHaveLength(0);
    const cliEmpty = markedCli(cwd, agentEnv, "search", emptySearchTerm, "--json");
    expect(cliEmpty.exitCode).toBe(0);
    assertCaptureOnly();
    const cliEmptyValue = JSON.parse(cliEmpty.stdout.toString());
    expect(cliEmptyValue.hits).toHaveLength(0);
    expect(cliEmptyValue.curatedUnavailable).toBe(emptyFound.curatedUnavailable);
    const humanEmpty = markedCli(cwd, agentEnv, "search", emptySearchTerm);
    expect(humanEmpty.exitCode).toBe(0);
    assertCaptureOnly();
    expect(humanEmpty.stdout.toString()).toContain("No entries.");
    expect(humanEmpty.stdout.toString()).toContain("class=capture-only");

    const graph = await call("amem_graph", { start: "mem:" + "a".repeat(32) });
    expect(graph.isError).toBe(true);
    checkRefusal(graph.content[0].text);
    const cliGraph = markedCli(cwd, agentEnv, "graph", "mem:" + "a".repeat(32), "--json");
    expect(cliGraph.exitCode).not.toBe(0);
    assertCaptureOnly();
    expect(cliGraph.stderr.toString().trim().replace(/^amem: /, "")).toBe(graph.content[0].text);
    const boundMcp = createMemoryMcp({ cwd, base: fixture.home, allowUnadmittedProject: true });
    try {
      let mismatchError: unknown;
      try { await boundMcp.tools.amem_search({ query: "placement capture", project: "example.test/placement/other" }); }
      catch (error) { mismatchError = error; }
      expect(mismatchError).toBeInstanceOf(Error);
      expect((mismatchError as Error).message).toBe("memory operation unavailable");
    } finally { boundMcp.close(); }
    assertCaptureOnly();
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
    const curatedShow = await call("amem_show", { id: "mem:" + "a".repeat(32) });
    const cliCuratedShow = markedCli(cwd, agentEnv, "show", "mem:" + "a".repeat(32), "--json");
    expect(cliCuratedShow.exitCode).not.toBe(0);
    assertCaptureOnly();
    expect(cliCuratedShow.stderr.toString().trim().replace(/^amem: /, "")).toBe(curatedShow.content[0].text);
    const candidates = await call("amem_vault_candidates", {});
    const cliCandidates = markedCli(cwd, agentEnv, "vault-candidates", "--json");
    expect(cliCandidates.exitCode).not.toBe(0);
    assertCaptureOnly();
    expect(cliCandidates.stderr.toString().trim().replace(/^amem: /, "")).toBe(candidates.content[0].text);
    const proposal = await call("amem_remember", { text: "placement candidate fixture" });
    expect(proposal.isError).toBe(true);
    checkRefusal(proposal.content[0].text);

    const timeline = await call("amem_timeline", {});
    expect(timeline.isError).toBeUndefined();
    const window = JSON.parse(timeline.content[0].text);
    checkRefusal(window.curatedUnavailable);
    expect(window.entries).toContainEqual(expect.objectContaining({ source: "capture", capture: expect.objectContaining({ excerpt: "placement capture public fixture" }) }));
    expect(JSON.stringify(window.entries)).not.toContain("NEVER_PUBLIC_fixture");
    expect(window.entries).toContainEqual(expect.objectContaining({ source: "repo", view: expect.objectContaining({ text: repoNote.text }) }));
    const cliTimeline = markedCli(cwd, agentEnv, "list", "--json");
    expect(cliTimeline.exitCode).toBe(0);
    assertCaptureOnly();
    const cliWindow = JSON.parse(cliTimeline.stdout.toString());
    expect(cliWindow.curatedUnavailable).toBe(window.curatedUnavailable);
    expect(cliWindow.entries).toContainEqual(expect.objectContaining({ source: "capture", capture: expect.objectContaining({ excerpt: "placement capture public fixture" }) }));
    const humanTimeline = markedCli(cwd, agentEnv, "list");
    expect(humanTimeline.exitCode).toBe(0);
    assertCaptureOnly();
    expect(humanTimeline.stdout.toString()).toContain("Curated memory unavailable:");
    expect(humanTimeline.stdout.toString()).toContain("class=capture-only");
    expect(humanTimeline.stdout.toString()).toContain("--admit <project> --dry-run");
    const show = await call("amem_show", { id: captureId });
    expect(JSON.parse(show.content[0].text)).toMatchObject({ source: "capture", capture: { excerpt: "placement capture public fixture" } });
    const cliShow = markedCli(cwd, agentEnv, "show", captureId, "--json");
    expect(cliShow.exitCode).toBe(0);
    assertCaptureOnly();
    expect(JSON.parse(cliShow.stdout.toString())).toMatchObject({ source: "capture", capture: { excerpt: "placement capture public fixture" } });
    const capacity = markedCli(cwd, agentEnv, "capacity", "--json");
    expect(capacity.exitCode).toBe(0);
    assertCaptureOnly();
    expect(JSON.parse(capacity.stdout.toString())).not.toHaveProperty("curatedUnavailable");
    expect(existsSync(join(shardDir(fixture.home, project), "generation.json"))).toBe(false);

    const otherCwd = join(fixture.root, "other-capture");
    initProject(otherCwd, "other-capture");
    const otherProject = memoryProjectKey(otherCwd), otherCapture = new CaptureStore({ memoryDir: fixture.home, project: otherProject, cwd: otherCwd });
    try { otherCapture.append({ project: otherProject, agent: "test", event: "tool", excerpt: "867-other-project-only" }); }
    finally { otherCapture.close(); }
    const mismatchSearch = markedCli(cwd, agentEnv, "search", "867-other-project-only", "--json");
    expect(mismatchSearch.exitCode).toBe(0);
    assertCaptureOnly();
    const mismatchResult = JSON.parse(mismatchSearch.stdout.toString());
    expect(mismatchResult.hits).toHaveLength(0);
    expect(mismatchResult.curatedUnavailable).toBe(found.curatedUnavailable);

    const admittedCwd = join(fixture.root, "admitted");
    initProject(admittedCwd, "inspection");
    expect(memoryProjectKey(admittedCwd)).toBe(fixture.project);
    const admittedCapture = new CaptureStore({ memoryDir: fixture.home, project: fixture.project, cwd: admittedCwd });
    try { admittedCapture.append({ project: fixture.project, agent: "test", event: "tool", excerpt: "867-admitted-capture-control" }); }
    finally { admittedCapture.close(); }
    const admittedCli = markedCli(admittedCwd, agentEnv, "search", "867-admitted-capture-control", "--json");
    expect(admittedCli.exitCode).toBe(0);
    const admittedResult = JSON.parse(admittedCli.stdout.toString());
    expect(admittedResult).not.toHaveProperty("curatedUnavailable");
    expect(admittedResult.hits).toContainEqual(expect.objectContaining({ source: "capture", capture: expect.objectContaining({ excerpt: "867-admitted-capture-control" }) }));

    appendLifecycle(fixture.home, { op: "archive", key: project, actor: "person", machine: "fixture" });
    const guarded = await call("amem_search", { query: "placement capture" });
    expect(guarded.isError).toBe(true);
    expect(guarded.content[0].text).toBe("Memory operation unavailable or refused; no partial result is shown.");
    child.stdin.end();
    expect(await child.exited).toBe(0);
    expect(await stderr).toBe("");
  } finally { await stop?.(); fixture.close(); }
}, 30_000);

test("#867: marked reads keep empty, archived and forgotten projects non-creating", async () => {
  const fixture = await createPlacementInspectionFixture();
  const env = { ...isolatedMcpEnv(fixture.root, fixture.home), CODEX_THREAD_ID: "fixture-agent" };
  try {
    const emptyCwd = join(fixture.root, "empty");
    initProject(emptyCwd, "empty");
    const emptyProject = memoryProjectKey(emptyCwd), emptyShard = shardDir(fixture.home, emptyProject);
    const emptySearchTerm = "qv867emptysearch";
    const commands = [
      ["search", emptySearchTerm, "--json"], ["search", emptySearchTerm], ["list", "--json"], ["list"],
      ["show", "capture:999999", "--json"], ["show", "capture:999999"],
      ["graph", "mem:" + "a".repeat(32), "--json"], ["vault-candidates", "--json"], ["capacity", "--json"],
    ];
    for (const args of commands) {
      const result = markedCli(emptyCwd, env, ...args);
      if (["graph", "vault-candidates"].includes(args[0]!)) expect(result.exitCode).not.toBe(0);
      else expect(result.exitCode).toBe(0);
      expect(existsSync(emptyShard)).toBe(false);
    }
    const emptyJson = markedCli(emptyCwd, env, "search", emptySearchTerm, "--json");
    const emptyResult = JSON.parse(emptyJson.stdout.toString());
    expect(emptyResult.hits).toHaveLength(0);
    expect(emptyResult.curatedUnavailable).toContain("class=no-memory");
    const emptyHuman = markedCli(emptyCwd, env, "search", emptySearchTerm);
    expect(emptyHuman.stdout.toString()).toContain("Curated memory unavailable:");
    expect(emptyHuman.stdout.toString()).toContain("class=no-memory");
    expect(emptyHuman.stdout.toString()).toContain("--sync-placement");
    expect(emptyHuman.stdout.toString()).toContain("--admit <project>");
    expect(emptyHuman.stdout.toString()).toContain("--dry-run");
    expect(existsSync(emptyShard)).toBe(false);

    for (const op of ["archive", "forget"] as const) {
      const cwd = join(fixture.root, `${op}-control`);
      initProject(cwd, `${op}-control`);
      const project = memoryProjectKey(cwd), shard = shardDir(fixture.home, project);
      const descriptor = new CaptureStore({ memoryDir: fixture.home, project, cwd }); descriptor.close();
      appendLifecycle(fixture.home, { op, key: project, actor: "person", machine: "fixture" });
      const result = markedCli(cwd, env, "search", "867-lifecycle-control", "--json");
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout.toString()).toBe("");
      expect(existsSync(shard)).toBe(true);
      expect(existsSync(join(shard, "generation.json"))).toBe(false);
    }
  } finally { fixture.close(); }
}, 30_000);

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
