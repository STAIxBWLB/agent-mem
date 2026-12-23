import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { hookEvents } from "../test/fakes/hooks-fixture.ts";
import { placementActivationFixture } from "../test/fakes/sync-placement-activation.ts";
import { checkPairCoverage, pairCases } from "./check-compiled-pair.ts";

const repo = join(import.meta.dir, "..");
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));

function invoke(program: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const { status, stdout, stderr, error, signal } = spawnSync(program, args, {
    cwd, env, input: "", encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
  });
  if (error) throw error;
  assert.equal(signal, null);
  assert.notEqual(status, null);
  return { status, stdout, stderr };
}

function success(result: ReturnType<typeof invoke>) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

// Keep illustrative store metadata from store-layout-v1 and bind the selected files to this build.
function installPair(binary: string, scratch: string, version: string, archive?: string) {
  const store = join(scratch, "suite"), bin = join(store, "bin"), pkgs = join(store, "pkgs/amem");
  const install = join(pkgs, version), suffix = "node_modules/@staix/agent-mem", root = join(install, suffix);
  const relative = "compiled/native/amem", image = join(install, relative), entry = join(root, "bin/amem.js");
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  mkdirSync(root, { recursive: true });
  mkdirSync(dirname(image), { recursive: true });
  writeFileSync(join(bin, ".asuite-launcher"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  chmodSync(join(bin, ".asuite-launcher"), 0o755);
  symlinkSync(".asuite-launcher", join(bin, "asuite"));
  symlinkSync(version, join(pkgs, "current"));
  copyFileSync(binary, image);
  const pack = execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--silent", "--pack-destination", scratch],
    { cwd: repo, encoding: "utf8" }).trim();
  execFileSync("tar", ["-xzf", join(scratch, pack), "-C", root, "--strip-components=1"]);
  for (const name of Object.keys(json(join(root, "package.json")).dependencies))
    symlinkSync(join(repo, "node_modules", name), join(install, "node_modules", name));
  const template = json(join(repo, "test/fixtures/store-layout-v1/fixtures/compiled/pkgs/fixture/1.0.0/.suite.json"));
  const receipt = { ...template, version, source: "@staix/agent-mem",
    compiled_sha256: createHash("sha256").update(readFileSync(archive ?? image)).digest("hex"),
    resolved_versions: { [suffix]: version }, binaries: { amem: relative } };
  const update = (changes: object) => writeFileSync(join(install, ".suite.json"),
    JSON.stringify({ ...receipt, ...changes }), { mode: 0o600 });
  update({});
  return { root, image, entry, update, store, bin };
}

async function placementSync(image: string, root: string, store: string) {
  const f = await placementActivationFixture();
  try {
    const env: NodeJS.ProcessEnv = { ...f.env, AGENT_SUITE_HOME: store };
    delete env.CLAUDECODE;
    const remote = join(f.root, "remote.git");
    execFileSync("git", ["init", "--bare", "-q", "--template=", remote], { env });
    const config = join(f.base, "amem.config.json");
    writeFileSync(config, JSON.stringify({ ...json(config), privateRemotes: [remote] }) + "\n");
    const options = f.options("apply");
    assert((await activateSyncPlacement({ ...options, writerRoots: [...options.writerRoots, root] })).active);
    const result = JSON.parse(success(invoke(image, ["sync", "--remote", remote, "--json"], f.cwd, env)));
    assert(result.ok && result.placementRealms?.length, JSON.stringify(result));
    assert(execFileSync("git", ["--git-dir", remote, "rev-list", "--all"], { env, encoding: "utf8" }).trim());
  } finally { f.close(); }
}

export async function proveCompiledPair(binary: string, scratch: string, version: string, archive: string | undefined,
  liveWriter: (image: string, root: string) => Promise<void>): Promise<void> {
  checkPairCoverage(pairCases.map(row => row.path));
  const { root, image, entry, update, store, bin } = installPair(binary, scratch, version, archive);
  const home = join(scratch, "user"), cwd = join(home, "project"), codex = join(home, ".codex");
  const fresh = (marked = false) => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(cwd, { recursive: true });
    return { PATH: [bin, dirname(process.execPath), process.env.PATH].join(":"), HOME: home, TMPDIR: home,
      AMEM_HOME: join(home, "memory"), AGENTHUB_HOME: join(home, ".agenthub"), AGENT_SUITE_HOME: store,
      CODEX_HOME: codex, XDG_CONFIG_HOME: join(home, ".config"), LANG: "C", NO_COLOR: "1",
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0",
      ...(marked ? { CLAUDECODE: "1" } : {}) };
  };
  assert.equal(success(invoke(binary, ["--version"], cwd, fresh())).trim(), "amem " + version);
  const preview = success(invoke(binary, ["setup", "kimi", "--json"], cwd, fresh()));
  assert(preview.includes("@staix/agent-mem@" + version) && !preview.includes("<root>"), preview);
  assert.equal(success(invoke(image, ["--version"], cwd, fresh())).trim(), "amem " + version);
  const refused = (check: string) => {
    const result = invoke(image, ["version"], cwd, fresh());
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert(result.stderr.includes("Suite pair check failed (" + check + ")"), result.stderr);
  };
  update({ version: version + "-wrong" });
  refused("receipt version");
  update({ compiled_sha256: undefined });
  refused("compiled_sha256");
  update({});
  chmodSync(store, 0o755);
  refused("store ownership and mode");
  chmodSync(store, 0o700);

  const env = fresh();
  writeFileSync(join(bin, "claude"), "#!/bin/sh\necho 'claude 1.0.0'\n", { mode: 0o700 });
  mkdirSync(join(home, ".claude"));
  const shim = { command: join(bin, "asuite"), args: ["mcp-shim", "amem"] };
  const config = join(home, ".claude.json");
  writeFileSync(config, JSON.stringify({ mcpServers: { amem: shim } }));
  success(invoke(image, ["setup", "claude", "--apply", "--json"], cwd, env));
  assert.deepEqual(json(config).mcpServers.amem, shim);
  const hooks = json(join(home, ".claude/settings.json")).hooks;
  for (const event of hookEvents) assert(JSON.stringify(hooks[event]).includes("pkgs/amem/current/"), event);

  const sessions = join(codex, "sessions/fixture"), timestamp = new Date().toISOString();
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, "rollout-proof.jsonl"), [
    { type: "session_meta", timestamp, payload: { id: crypto.randomUUID(), cwd, source: "cli" } },
    { type: "response_item", timestamp, payload: { type: "message", id: crypto.randomUUID(), role: "assistant",
      phase: "final_answer", content: [{ type: "output_text", text: "Synthetic paired ingest sample" }] } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const ingest = success(invoke(image, ["ingest", "codex", "--json"], cwd, env));
  assert.equal(JSON.parse(ingest).imported, 1, ingest);
  await placementSync(image, root, store);
  await liveWriter(image, root);

  // Both capacity previews need the same free space even when other jobs write between calls.
  writeFileSync(join(bin, "df"), `#!/bin/sh
[ "$#" -eq 2 ] && [ "$1" = "-k" ] || exit 2
echo 'fixture-disk 1073741824 536870912 536870912 50% /'
`, { mode: 0o700 });
  for (const marked of [false, true]) for (const { path, args } of pairCases) {
    const expected = invoke(entry, args, cwd, fresh(marked));
    const actual = invoke(image, args, cwd, fresh(marked));
    assert.deepEqual(actual, expected, JSON.stringify({ path, marked, actual, expected }));
    if (args.includes("--help")) success(expected);
  }
  console.log(JSON.stringify({ kind: "pair", paths: pairCases.length, marked: true, unmarked: true,
    setup: true, ingest: true, placementSync: true, pairedWriter: true, refusals: 3 }));

  const paired: number[] = [], npm: number[] = [];
  for (let i = 0; i < 20; i++) for (const program of i % 2 ? [image, entry] : [entry, image]) {
    const environment = fresh();
    const start = performance.now();
    const result = invoke(program, ["version"], cwd, environment);
    (program === image ? paired : npm).push(performance.now() - start);
    assert.equal(success(result).trim(), "amem " + version);
  }
  reportPairedStart(paired, npm);
}

export function reportPairedStart(paired: number[], npm: number[], output: Pick<Console, "log" | "warn"> = console) {
  const stats = (values: number[]) => {
    values.sort((a, b) => a - b);
    return { p50: values[9]!, p95: values[18]! };
  };
  const delegatedMs = stats(paired), npmMs = stats(npm), budgetMs = 150;
  // #1138 AC8 compares delegation to the hook budget. Installed hooks use the npm entry directly.
  const withinBudget = delegatedMs.p95 < budgetMs;
  output.log(JSON.stringify({ kind: "paired-start", command: "version", rounds: paired.length,
    delegatedMs, npmMs, deltaP95Ms: delegatedMs.p95 - npmMs.p95, budgetMs, withinBudget }));
  if (!withinBudget) output.warn(`::warning::Delegated start p95 ${delegatedMs.p95.toFixed(2)} ms reached or exceeded the ${budgetMs} ms hook reference. npm p95 ${npmMs.p95.toFixed(2)} ms.`);
}
