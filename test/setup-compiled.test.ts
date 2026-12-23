import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
import { applySetup, planSetup, refreshAgyWorkspaces, runSetup, SETUP_TARGETS, type SetupContext, type SetupTarget } from "../src/setup.ts";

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
  const note = plan.notes.find(note => note.includes("npm setup first"));
  expect(note).toContain(build.npmRemedy("amem setup kimi --apply"));
  expect(note).toContain("Then run this executable's amem setup kimi --apply for MCP only. Repeat");
  expect(JSON.stringify(plan)).not.toContain("<root>");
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
  '-axo pid=,lstart=,args=') printf '%s\n' ' 998901 Tue Dec 22 08:18:15 2026 unrelated argv' ;;
  '-axo pid=,lstart=,comm=') printf '%s\n' ' 998901 Tue Dec 22 08:18:15 2026 /release path/amem' ;;
  *) exit 2 ;;
esac
`, 0o700);
  const result = Bun.spawnSync([bun, "--smol", npmEntry, "formats", "raise", "home", "0.1.0", "--json"], {
    cwd: f.cwd, env: { ...f.env, TEST_PS_CALLS: calls }, stdout: "pipe", stderr: "pipe", timeout: 8000,
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString()).incomplete).toContain("an amem executable is running; stop it before retrying amem formats raise");
  expect(readFileSync(calls, "utf8")).toBe("-axo pid=,lstart=,args=\n-axo pid=,lstart=,comm=\n");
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
  '-axo pid=,lstart=,args='|'-axo pid=,lstart=,comm=') exit 0 ;;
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
    ]) await expect(runCli(args, ctx)).rejects.toThrow("Install @staix/agent-mem");
  });
  expect(existsSync(join(f.memory, "setup"))).toBe(false);
  expect(existsSync(join(f.memory, "formats.json"))).toBe(false);
});

/** An agent-suite store under a path with a space and a single quote, whose shim is the host's MCP record; no hooks, no receipt. */
function suiteHost(f: ReturnType<typeof fixture>, targets: SetupTarget[]) {
  const store = join(f.root, "it's a suite"), launcher = join(store, "bin", "asuite"), pkgs = join(store, "pkgs", "amem");
  put(join(store, "bin", ".asuite-launcher"), "#!/bin/sh\nexit 99\n", 0o700);
  symlinkSync(".asuite-launcher", launcher);
  const install = join(pkgs, "0.65.0", "node_modules", "@staix", "agent-mem"), entry = join(install, "bin", "amem.js");
  put(join(install, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: "0.65.0" }));
  put(entry, "console.log(JSON.stringify(process.argv.slice(2)));\n");
  symlinkSync("0.65.0", join(pkgs, "current"));
  for (const target of targets) put(f.files[target][0]!, JSON.stringify({ mcpServers: { amem: { command: launcher, args: ["mcp-shim", "amem"] } } }));
  return { entry, unresolve: () => rmSync(join(pkgs, "current")) };
}
/** Every path under the root with its bytes, so a refused apply is shown to leave nothing behind. */
function tree(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(item => { const path = join(dir, item.name);
    return item.isDirectory() ? [path, ...tree(path)] : [`${path} ${item.isFile() ? readFileSync(path).toString("base64") : "link"}`]; }).sort();
}
const NOT_CHECKED = "hooks not checked by this executable (agent-suite manages MCP and skills)";
const message = async (run: () => Promise<unknown>): Promise<string> => { try { await run(); } catch (error) { return (error as Error).message; } throw Error("expected a refusal"); };

test("#1138 an executable behind a suite shim reports hooks as not checked and prints a command that runs", async () => {
  const f = fixture(), suite = suiteHost(f, ["kimi"]);
  const run = (options: object = {}) => withCompiled(f.executable, () => runSetup("kimi", "preview", { ...f.options, ...options }));
  const text = await run(), plan = JSON.parse(await run({ json: true })), action = plan.actions[0];
  expect(action).toMatchObject({ state: NOT_CHECKED, hooks: [], mcpChange: "unchanged", suiteManaged: { hooksCurrent: false, hooksChecked: false } });
  const command = action.suiteManaged.next as string;
  expect(command).toEndWith("setup kimi --json");
  expect(text).toContain(NOT_CHECKED); expect(text).toContain("1 not checked");
  expect(text).toContain(command.replace(" --json", ""));
  for (const output of [text, JSON.stringify(plan)]) {
    expect(output).not.toContain("<root>"); expect(output).not.toContain("0 to change"); expect(output).not.toMatch(/\bcurrent \(agent-suite/);
  }
  // The printed command survives the space and the single quote in the store's path.
  const shell = Bun.spawnSync(["/bin/sh", "-c", command], { env: { PATH: `${dirname(bun)}:/usr/bin:/bin` } });
  expect(shell.stderr.toString()).toBe(""); expect(JSON.parse(shell.stdout.toString())).toEqual(["setup", "kimi", "--json"]);
  expect(command).toContain(suite.entry.replaceAll("'", "'\\''"));
});

test("#1138 an unresolved suite install names the package and version instead of a placeholder", async () => {
  const f = fixture(); suiteHost(f, ["kimi"]).unresolve();
  const version = (JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { version: string }).version;
  const text = await withCompiled(f.executable, () => runSetup("kimi", "preview", f.options));
  expect(text.replace(/\s+/g, " ")).toContain(`@staix/agent-mem@${version}`); expect(text).toContain(NOT_CHECKED);
  expect(text).not.toContain("<root>"); expect(text).not.toContain("0 to change");
  const refusal = await message(() => withCompiled(f.executable, () => runSetup("kimi", "apply", f.options)));
  expect(refusal).toContain(`@staix/agent-mem@${version}`); expect(refusal).toContain("setup kimi --apply"); expect(refusal).not.toContain("<root>");
});

test.each(["kimi", "all"])("#1138 setup %s --apply refuses before any write when a suite-managed host's hooks cannot be checked", async target => {
  const f = fixture(), suite = suiteHost(f, ["kimi", "claude"]), before = tree(f.root);
  const refusal = await message(() => withCompiled(f.executable, () => runSetup(target, "apply", f.options)));
  expect(refusal).toContain("nothing was changed");
  for (const host of target === "all" ? ["kimi", "claude"] : ["kimi"])
    expect(refusal).toContain(`${host}: bun '${suite.entry.replaceAll("'", "'\\''")}' setup ${host} --apply`);
  expect(refusal).not.toContain("codex: ");
  expect(tree(f.root)).toEqual(before); expect(existsSync(join(f.memory, "setup"))).toBe(false);
});

test("#1138 setup all still previews every host, and a changed plan cannot slip past the refusal", async () => {
  const f = fixture(); suiteHost(f, ["kimi"]);
  const plan = await withCompiled(f.executable, () => planSetup("all", "apply", f.options));
  expect(plan.actions.map(action => [action.target, action.state === NOT_CHECKED]).filter(row => row[1])).toEqual([["kimi", true]]);
  expect(plan.actions.length).toBe(SETUP_TARGETS.length - 1);
  const text = await withCompiled(f.executable, () => runSetup("all", "preview", f.options));
  expect(text).toContain("1 not checked"); expect(text).toContain(`${plan.actions.length - 1} to change`);
  // `all --apply` would refuse here, so the preview names each other client's own command instead.
  const next = text.replace(/\s+/g, " ");
  expect(next).not.toContain("amem setup all --apply"); expect(next).not.toContain("amem setup kimi --apply");
  for (const action of plan.actions) if (action.target !== "kimi") expect(next).toContain(`amem setup ${action.target} --apply`);
  const refused = await message(() => withCompiled(f.executable, () => runSetup("all", "apply", f.options)));
  expect(refused).toContain("amem setup <client> --apply");
  expect(await message(() => withCompiled(f.executable, () => runSetup("kimi", "apply", f.options)))).not.toContain("<client>");
  // Planned while the host had no MCP record; the shim appears before apply.
  const g = fixture(), stale = await withCompiled(g.executable, () => planSetup("kimi", "apply", g.options));
  suiteHost(g, ["kimi"]); const before = tree(g.root);
  expect(await message(() => withCompiled(g.executable, async () => applySetup(stale, g.options)))).toContain("nothing was changed");
  expect(tree(g.root)).toEqual(before);
  const undo = await withCompiled(f.executable, () => planSetup("kimi", "undo", f.options));
  expect(undo.actions[0]).toMatchObject({ state: "agent-suite manages MCP and skills", suiteManaged: { hooksCurrent: true } });
});

test.each(["kimi", "all"])("#1138 a marked session sees a fixed cause for setup %s --apply without a path or a partial-change claim", async target => {
  const f = fixture(); suiteHost(f, ["kimi"]);
  put(join(f.bin, "kimi"), "#!/bin/sh\nexit 99\n", 0o700);
  const before = tree(f.root);
  const refusal = await message(() => withCompiled(f.executable, () => runCli(["setup", target, "--apply"], { cwd: f.cwd, env: { ...f.env, PATH: f.bin, AGENTHUB_PEER_ID: "codex" }, stdinTTY: false })));
  expect(refusal).toContain("cause: setup_hooks_unchecked"); expect(refusal).toContain(`amem setup ${target} --json`);
  expect(refusal).not.toContain(f.root); expect(refusal).not.toContain("may already be applied");
  expect(tree(f.root)).toEqual(before);
});

// #1138 follow-up: OpenCode, Antigravity and an older Gemini CLI get no hooks from setup, so "hooks not checked" was the wrong reason for them.
const receiptNotChecked = (target: string) => `setup receipt not checked by this executable (agent-suite manages MCP and skills; amem installs no hooks for ${target})`;
/** Point a hookless host's own MCP record at the suite launcher, in that host's format. */
function suiteRecord(f: ReturnType<typeof fixture>, target: "opencode" | "agy" | "gemini", file = f.files[target][0]!) {
  const command = join(f.root, "it's a suite", "bin", "asuite"), argv = ["mcp-shim", "amem"];
  const next = putMcpRecord(target, image(file), target === "opencode" ? { type: "local", command: [command, ...argv] } : { command, args: argv });
  put(file, Buffer.from(next.bytes!, "base64"));
}

test.each(["opencode", "agy", "gemini"] as const)("#1138 a suite-managed %s without setup hooks names the receipt, not hooks, and prints the npm command", async target => {
  const f = fixture(), suite = suiteHost(f, []), options = { ...f.options, geminiVersion: "0.66.0" }; suiteRecord(f, target);
  const text = await withCompiled(f.executable, () => runSetup(target, "preview", options)), flat = text.replace(/\s+/g, " ");
  const action = (await withCompiled(f.executable, () => planSetup(target, "preview", options))).actions[0]!;
  expect(action).toMatchObject({ state: receiptNotChecked(target), hooks: [], suiteManaged: { hooksCurrent: false, hooksChecked: false, hookless: true } });
  expect(flat).toContain(receiptNotChecked(target)); expect(flat).toContain("1 not checked"); expect(flat).toContain(action.suiteManaged!.next!);
  expect(flat).not.toContain("hooks not checked"); expect(flat).not.toContain("0 to change"); expect(flat).not.toMatch(/\bcurrent \(agent-suite/);
  const before = tree(f.root), refusal = await message(() => withCompiled(f.executable, () => runSetup(target, "apply", options)));
  expect(refusal).toStartWith("this amem executable cannot write the setup receipt for a host whose MCP agent-suite manages; nothing was changed.");
  expect(refusal).toContain(`${target}: bun '${suite.entry.replaceAll("'", "'\\''")}' setup ${target} --apply`);
  expect(tree(f.root)).toEqual(before);
});

test.each([["supported", "0.67.0"], ["unknown after a failed probe", null], ["unparseable", "gemini dev build"]] as const)("#1138 a Gemini CLI whose hook support is %s reports its hooks as not checked", async (_name, geminiVersion) => {
  const f = fixture(), options = { ...f.options, geminiVersion }; suiteHost(f, ["gemini"]);
  const action = (await withCompiled(f.executable, () => planSetup("gemini", "preview", options))).actions[0]!;
  expect(action).toMatchObject({ state: NOT_CHECKED, hooks: [] }); expect(action.suiteManaged).not.toHaveProperty("hookless");
  const before = tree(f.root), refusal = await message(() => withCompiled(f.executable, () => runSetup("gemini", "apply", options)));
  expect(refusal).toStartWith("this amem executable cannot check or install hooks"); expect(tree(f.root)).toEqual(before);
});

test("#1138 a real Gemini version probe that fails is not reported as an old version", async () => {
  const f = fixture(), { geminiVersion: _version, native: _native, ...options } = f.options; suiteHost(f, ["gemini"]);
  const state = async (script: string) => {
    put(join(f.bin, "gemini"), script, 0o700);
    return (await withCompiled(f.executable, () => planSetup("gemini", "preview", options))).actions[0]!.state;
  };
  expect(await state("#!/bin/sh\necho 0.66.0\nexit 1\n")).toBe(NOT_CHECKED);
  expect(await state("#!/bin/sh\necho 0.66.0\n")).toBe(receiptNotChecked("gemini"));
  expect(await state("#!/bin/sh\necho 0.67.0\n")).toBe(NOT_CHECKED);
});

test("#1138 setup all --apply still refuses as a whole for a hookless host, and a hooked one keeps the hook reason", async () => {
  const f = fixture(); suiteHost(f, []); suiteRecord(f, "opencode");
  const refuse = () => message(() => withCompiled(f.executable, () => runSetup("all", "apply", f.options)));
  let before = tree(f.root), refusal = await refuse();
  expect(refusal).toContain("cannot write the setup receipt"); expect(refusal).toContain("Set up any other client on its own with amem setup <client> --apply");
  expect(tree(f.root)).toEqual(before);
  put(f.files.kimi[0]!, JSON.stringify({ mcpServers: { amem: { command: join(f.root, "it's a suite", "bin", "asuite"), args: ["mcp-shim", "amem"] } } }));
  before = tree(f.root); refusal = await refuse();
  expect(refusal).toContain("cannot check or install hooks"); expect(refusal).toContain("opencode: "); expect(refusal).toContain("kimi: ");
  expect(tree(f.root)).toEqual(before);
});

test("#1138 a marked session sees the receipt cause for a hookless host without a path", async () => {
  const f = fixture(); suiteHost(f, []); suiteRecord(f, "agy");
  const before = tree(f.root);
  const refusal = await message(() => withCompiled(f.executable, () => runCli(["setup", "agy", "--apply"], { cwd: f.cwd, env: { ...f.env, AGENTHUB_PEER_ID: "codex" }, stdinTTY: false })));
  expect(refusal).toContain("cause: setup_receipt_unchecked"); expect(refusal).toContain("amem setup agy");
  expect(refusal).not.toContain(f.root); expect(refusal).not.toContain("may already be applied");
  expect(tree(f.root)).toEqual(before);
});

test("#1138 setup agy --refresh agrees with setup agy about a suite-managed workspace and still refreshes the others", async () => {
  const f = fixture(), suite = suiteHost(f, []), other = join(f.root, "other");
  mkdirSync(other); expect(Bun.spawnSync(["git", "init", "-q", "--template=", other], { env: f.env }).exitCode).toBe(0);
  put(join(other, ".gitignore"), ".agents/mcp_config.json\n");
  for (const cwd of [f.cwd, other]) { const options = { ...f.options, cwd, entry: npmEntry }; applySetup(planSetup("agy", "apply", options), options); }
  suiteRecord(f, "agy");
  const refresh = async (...flags: string[]) => {
    const codes: number[] = [];
    const output = await withCompiled(f.executable, () => runCli(["setup", "agy", "--refresh", ...flags], { cwd: f.cwd, env: f.env, stdinTTY: false, onExitCode: code => { codes.push(code); } }));
    return { output, codes };
  };
  const next = (flags: string) => `setup receipt not checked by this executable; in that directory run: bun '${suite.entry.replaceAll("'", "'\\''")}' setup agy${flags}`;
  const config = readFileSync(f.files.agy[0]!, "utf8"), before = tree(f.root), preview = await refresh();
  expect(preview.codes).toEqual([]); expect(tree(f.root)).toEqual(before);
  expect(preview.output).toContain(`not checked: ${f.cwd} (${next("")})`); expect(preview.output).toContain(`would update: ${other}`);
  const applied = await refresh("--apply", "--json"), rows = JSON.parse(applied.output).workspaces;
  expect(applied.codes).toEqual([1]);
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual({ workspace: f.cwd, change: "not-checked", reason: next(" --apply") });
  expect(rows).toContainEqual({ workspace: other, change: "update" });
  expect(readFileSync(f.files.agy[0]!, "utf8")).toBe(config);
  expect(readFileSync(join(other, ".agents", "mcp_config.json"), "utf8")).toContain(f.executable);
});

test("#1138 setup agy --refresh --apply refuses a workspace that stops being suite-managed between its two plans", async () => {
  const f = fixture(), file = f.files.agy[0]!, options = { ...f.options, entry: npmEntry }; suiteHost(f, []);
  applySetup(planSetup("agy", "apply", options), options);
  const direct = readFileSync(file, "utf8"); suiteRecord(f, "agy");
  const open = fs.openSync; let opens = 0, swapAt = Infinity;
  const spy = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof open>) => {
    if (args[0] === file && ++opens === swapAt) { swapAt = Infinity; writeFileSync(file, direct); }
    return open(...args);
  }) as typeof open);
  try {
    await withCompiled(f.executable, () => {
      // A preview refresh reads one plan, so the next open of this file belongs to the apply run's second plan.
      expect(refreshAgyWorkspaces("preview", f.options).workspaces[0]!.change).toBe("not-checked");
      swapAt = opens + 1; opens = 0;
      expect(refreshAgyWorkspaces("apply", f.options).workspaces).toEqual([{ workspace: f.cwd, change: "refused",
        reason: "the workspace's MCP configuration changed during the refresh; run amem setup agy --refresh --apply again" }]);
      expect(swapAt).toBe(Infinity);
    });
  } finally { spy.mockRestore(); }
  expect(readFileSync(file, "utf8")).toBe(direct);
});
