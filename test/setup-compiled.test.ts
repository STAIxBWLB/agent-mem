import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../src/cli.ts";
import * as build from "../src/compiled-build.ts";
import { unrecognizedAmemProcess } from "../src/memory/formats-raise.ts";
import { realPath } from "../src/memory/platform.ts";
import { readSetupDrift } from "../src/setup-drift.ts";
import { compiledMcpLauncher, mcpLauncher, mcpRecord, putMcpRecord, type ConfigImage } from "../src/setup-owned.ts";
import { resolveSetupPaths } from "../src/setup-paths.ts";
import { planSetup, runSetup, SETUP_TARGETS, type SetupContext, type SetupTarget } from "../src/setup.ts";

const roots: string[] = [];
const bun = process.execPath;
const npmEntry = fileURLToPath(new URL("../bin/amem.js", import.meta.url));
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function put(path: string, bytes: string | Buffer, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes, { mode });
}

function image(path: string): ConfigImage {
  return existsSync(path) ? { bytes: readFileSync(path).toString("base64"), mode: lstatSync(path).mode & 0o777 }
    : { bytes: null, mode: 0o600 };
}

function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-compiled-setup-")));
  roots.push(root);
  const home = join(root, "home"), memory = join(home, "memory"), cwd = join(root, "project"), bin = join(root, "bin");
  mkdirSync(memory, { recursive: true, mode: 0o700 });
  mkdirSync(cwd);
  const executable = join(root, "relocated executable", "amem");
  put(executable, "fixture executable", 0o700);
  const env = { HOME: home, AMEM_HOME: memory, PATH: `${bin}:/usr/bin:/bin` };
  expect(Bun.spawnSync(["git", "init", "-q", "--template=", cwd], { env }).exitCode).toBe(0);
  put(join(cwd, ".gitignore"), ".agents/mcp_config.json\n");
  const native: NonNullable<SetupContext["native"]> = (argv, stage, stageCwd) => {
    const target = argv[0] as SetupTarget;
    const marker = argv.indexOf("--"), verb = argv[2];
    const launch = target === "qwen" || target === "gemini" ? [argv[marker - 1], ...argv.slice(marker + 1)] : argv.slice(marker + 1);
    expect(stage.HOME).toBe(stageCwd);
    expect(stageCwd).not.toBe(home);
    expect(verb === "add" || verb === "remove").toBe(true);
    const file = resolveSetupPaths(stage).paths[target][0]!;
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    const document = (text ? target === "codex" ? Bun.TOML.parse(text) : JSON.parse(text) : {}) as Record<string, unknown>;
    const key = target === "codex" ? "mcp_servers" : "mcpServers";
    const servers = (document[key] ?? {}) as Record<string, unknown>;
    if (verb === "remove") delete servers.amem;
    else servers.amem = { command: launch[0], args: launch.slice(1) };
    document[key] = servers;
    put(file, target === "codex" ? Bun.TOML.stringify(document) : JSON.stringify(document) + "\n");
  };
  const options: SetupContext = { env, cwd, bun, native, geminiVersion: "0.67.0" };
  const files = resolveSetupPaths(env, home, cwd).paths;
  return { root, home, memory, cwd, bin, executable, env, options, files, drift: () => readSetupDrift({ home: memory, env, cwd }) };
}

async function withCompiled<T>(executable: string, run: () => T | Promise<T>): Promise<T> {
  const probe = spyOn(build, "compiledBuild").mockReturnValue(true);
  const original = Object.getOwnPropertyDescriptor(process, "execPath")!;
  Object.defineProperty(process, "execPath", { ...original, value: executable });
  try { return await run(); }
  finally {
    Object.defineProperty(process, "execPath", original);
    probe.mockRestore();
  }
}

test("#1113 npm setup first leaves npm hooks and the executable MCP registration", async () => {
  const f = fixture(), target = "kimi", [mcp, hooks] = f.files.kimi as [string, string];
  const applyNpm = () => runSetup(target, "apply", { ...f.options, entry: npmEntry, json: true });
  const applyExecutable = () => withCompiled(f.executable, () => runSetup(target, "apply", { ...f.options, json: true }));
  await applyNpm();
  expect(mcpLauncher(mcpRecord(target, image(mcp)), target)).toEqual({ bun, entry: npmEntry });
  const npmHooks = image(hooks);
  expect(npmHooks.bytes).not.toBeNull();

  const plan = await withCompiled(f.executable, () => planSetup(target, "preview", f.options));
  expect(plan.notes.some(note => note.includes("npm setup first") && note.includes("MCP only"))).toBe(true);
  await applyExecutable();
  expect(compiledMcpLauncher(mcpRecord(target, image(mcp)), target)).toBe(f.executable);
  expect(image(hooks)).toEqual(npmHooks);
  expect(f.drift()).toMatchObject({ status: "ok", checked: 1, entries: [] });
});

test("#1113 applying npm setup after executable setup switches MCP back to Bun", async () => {
  const f = fixture(), mcp = f.files.kimi[0]!;
  await withCompiled(f.executable, () => runSetup("kimi", "apply", f.options));
  expect(compiledMcpLauncher(mcpRecord("kimi", image(mcp)), "kimi")).toBe(f.executable);
  await runSetup("kimi", "apply", { ...f.options, entry: npmEntry });
  expect(mcpLauncher(mcpRecord("kimi", image(mcp)), "kimi")).toEqual({ bun, entry: npmEntry });
});

test.each(SETUP_TARGETS)("#1113 compiled %s launcher, drift, stale receipt and undo", async target => {
  const f = fixture(), [mcp, hooks] = f.files[target] as [string, string?];
  const apply = () => withCompiled(f.executable, () => runSetup(target, "apply", { ...f.options, json: true }));
  put(mcp, target === "codex" ? 'model = "kept"\n' : "{}\n");
  const original = image(mcp);
  await apply();
  const installed = image(mcp), record = mcpRecord(target, installed);
  expect(target === "opencode" ? record : { command: (record as { command: string }).command, args: (record as { args: string[] }).args })
    .toMatchObject(target === "opencode" ? { type: "local", command: [f.executable, "mcp"] } : { command: f.executable, args: ["mcp"] });
  expect(compiledMcpLauncher(record, target)).toBe(f.executable);
  expect(f.drift()).toMatchObject({ status: "ok", checked: 1, entries: [] });

  const relocated = join(f.root, "moved", "amem");
  mkdirSync(dirname(relocated));
  renameSync(f.executable, relocated);
  expect(f.drift().entries).toContainEqual(expect.objectContaining({ target, entry: "amem install", kind: "drift" }));
  renameSync(relocated, f.executable);
  chmodSync(f.executable, 0o600);
  expect(f.drift().entries).toContainEqual(expect.objectContaining({ target, entry: "amem install", kind: "unavailable" }));
  chmodSync(f.executable, 0o700);

  const replacement = target === "opencode" ? { ...(record as object), command: [relocated, "mcp"] }
    : { ...(record as object), command: relocated };
  const rewritten = putMcpRecord(target, installed, replacement);
  writeFileSync(mcp, Buffer.from(rewritten.bytes!, "base64"));
  const plan = await withCompiled(f.executable, () => planSetup(target, "apply", f.options));
  expect(plan.actions[0]!.state).toBe("stale receipt; apply needs --adopt-current");
  await expect(apply()).rejects.toThrow("--adopt-current");
  expect(image(mcp)).toEqual(rewritten);
  writeFileSync(mcp, Buffer.from(installed.bytes!, "base64"));

  if (hooks) put(hooks, target === "pi" ? "// External extension change.\n"
    : hooks.endsWith(".toml") ? "# External hook settings.\n" : '{"external":true}\n');
  const hookImage = hooks ? image(hooks) : undefined;
  await withCompiled(f.executable, () => runSetup(target, "undo", { ...f.options, json: true }));
  expect(image(mcp)).toEqual(original);
  if (hooks) expect(hookImage).toEqual(image(hooks));
});

test("#1113 direct launcher recognition is strict for JSON and OpenCode records", () => {
  expect(compiledMcpLauncher({ command: "amem", args: ["mcp"] })).toBeUndefined();
  expect(compiledMcpLauncher({ command: "/release/amem", args: ["mcp", "--extra"] })).toBeUndefined();
  expect(compiledMcpLauncher({ type: "remote", command: ["/release/amem", "mcp"] }, "opencode")).toBeUndefined();
  expect(compiledMcpLauncher({ type: "local", command: ["/release/amem", "mcp"] }, "opencode")).toBe("/release/amem");
});

test("#1113 formats raise checks ps comm for unrecognized executable writers", () => {
  const f = fixture(), calls = join(f.root, "ps-calls");
  const names = " 998901 /release path/amem\n", args = " 998901 unrelated argv\n";
  expect(unrecognizedAmemProcess(args, [])).toBe(false);
  expect(unrecognizedAmemProcess(args, [], names)).toBe(true);
  expect(unrecognizedAmemProcess(args, [{ pid: 998901, root: "/known" }], names)).toBe(false);
  put(join(f.bin, "ps"), `#!/bin/sh
printf '%s\n' "$*" >> "$TEST_PS_CALLS"
case "$*" in
  '-axo pid=,args=') printf '%s\n' ' 998901 unrelated argv' ;;
  '-axo pid=,comm=') printf '%s\n' ' 998901 /release path/amem' ;;
  *) exit 2 ;;
esac
`, 0o700);
  const result = Bun.spawnSync([bun, "--smol", npmEntry, "formats", "raise", "home", "0.1.0", "--json"], {
    cwd: f.cwd, env: { ...f.env, TEST_PS_CALLS: calls }, stdout: "pipe", stderr: "pipe", timeout: 8000,
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString()).incomplete).toContain("an amem executable is running; stop it before retrying amem formats raise");
  expect(readFileSync(calls, "utf8")).toBe("-axo pid=,args=\n-axo pid=,comm=\n");
  expect(existsSync(join(f.memory, "formats.json"))).toBe(false);
});

test("#1113 a quiescent compiled receipt still blocks format raise until npm setup restores writer evidence", async () => {
  const f = fixture(), mcp = f.files.kimi[0]!, floors = join(f.memory, "formats.json");
  const npmSetup = () => runSetup("kimi", "apply", { ...f.options, entry: npmEntry });
  const compiledSetup = () => withCompiled(f.executable, () => runSetup("kimi", "apply", f.options));
  const raise = (...flags: string[]) => {
    const result = Bun.spawnSync([bun, "--smol", npmEntry, "formats", "raise", "home", "0.1.0", "--json", ...flags], {
      cwd: f.cwd, env: f.env, stdout: "pipe", stderr: "pipe", timeout: 8000,
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString());
  };
  put(join(f.bin, "ps"), `#!/bin/sh
case "$*" in
  '-axo pid=,args='|'-axo pid=,comm=') exit 0 ;;
  *) exit 2 ;;
esac
`, 0o700);

  await npmSetup();
  await compiledSetup();
  expect(compiledMcpLauncher(mcpRecord("kimi", image(mcp)), "kimi")).toBe(f.executable);
  expect(raise()).toMatchObject({
    ready: false, incomplete: [expect.stringContaining("setup receipts: Setup writer inventory unsupported")],
  });
  expect(existsSync(floors)).toBe(false);

  await npmSetup();
  expect(mcpLauncher(mcpRecord("kimi", image(mcp)), "kimi")).toEqual({ bun, entry: npmEntry });
  expect(raise()).toMatchObject({
    ready: true, incomplete: [], refusal: null, writers: expect.arrayContaining([expect.objectContaining({ source: "setup" })]),
  });
  expect(existsSync(floors)).toBe(false);
  expect(raise("--confirm")).toMatchObject({ appended: { surface: "home", minReader: "0.1.0" } });
  expect(JSON.parse(readFileSync(floors, "utf8"))).toEqual([expect.objectContaining({ surface: "home", minReader: "0.1.0" })]);
});

test("#1113 compiled CLI refuses npm-only setup and format writes before dispatch", async () => {
  const f = fixture(), ctx = { cwd: f.cwd, env: f.env };
  await withCompiled(f.executable, async () => {
    for (const args of [
      ["setup", "hook-runtime", "--apply"], ["setup", "console", "--apply"], ["setup", "kimi", "--root", f.home],
      ["setup", "kimi", "--retire-receipt"], ["formats", "raise", "home", "0.1.0", "--confirm"],
    ]) await expect(runCli(args, ctx)).rejects.toThrow("Run from the npm install (bun <root>/bin/amem.js)");
  });
  expect(existsSync(join(f.memory, "setup"))).toBe(false);
  expect(existsSync(join(f.memory, "formats.json"))).toBe(false);
});
