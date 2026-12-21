import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readSetupWriterRoots, type SetupTarget } from "../src/setup.ts";
import { readSetupDrift } from "../src/setup-drift.ts";
import { resolveSetupPaths } from "../src/setup-paths.ts";
import { HOOK_EVENTS } from "../src/hook-contract.ts";
import { doctorReport } from "../src/memory/doctor.ts";
import { memoryGitSync, realPath } from "../src/memory/platform.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { MemoryStore } from "../src/memory/store.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const remove of cleanup.splice(0).reverse()) remove(); });

function put(file: string, contents: string | Buffer, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, contents); chmodSync(file, mode);
}
const encoded = (contents: string | null, mode = 0o600) => ({ bytes: contents === null ? null : Buffer.from(contents).toString("base64"), mode });
const json = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";
const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";

function fixture(extra: Record<string, string | undefined> = {}) {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-setup-drift-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const userHome = join(root, "user home"); mkdirSync(userHome, { recursive: true });
  const memory = join(root, "memory"), env = { HOME: userHome, AMEM_HOME: memory, ...extra };
  const resolved = resolveSetupPaths(env);
  const bun = join(root, "runtime", "bun"), entry = join(root, "installed package", "bin", "amem.js");
  mkdirSync(dirname(entry), { recursive: true });   // an applied receipt names an install that really exists
  return { root, userHome, memory, env, paths: resolved.paths, legacyPaths: resolved.legacyPaths, bun, entry };
}

test("console drift keeps an explicit setup environment independent of the process hub home", () => {
  const f = fixture();
  const shared = join(f.root, "process-hub");
  put(join(shared, "console", "plugins", "amem.json"), "invalid JSON");
  const saved = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = shared;
  try {
    expect(readSetupDrift({ home: f.memory, env: f.env })).toMatchObject({ status: "skipped", checked: 0, entries: [] });
    expect(readSetupDrift({ home: f.memory, env: { ...f.env, AGENTHUB_HOME: shared } }).entries)
      .toContainEqual(expect.objectContaining({ target: "console", kind: "unavailable" }));
  } finally {
    if (saved === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = saved;
  }
});

function receipt(f: ReturnType<typeof fixture>, target: SetupTarget, changes: { path: string; before: string | null; after: string | null }[], phase = "applied"): void {
  const directory = join(f.memory, "setup"); mkdirSync(directory, { recursive: true });
  const body = {
    version: 1, target, intent: "a".repeat(64), phase,
    changes: changes.map((change, index) => ({ key: `${target}:${index}`, path: change.path, before: encoded(change.before), after: encoded(change.after) })),
  };
  writeFileSync(join(directory, `${target}.json`), json(body));
}

function claudePayload(f: ReturnType<typeof fixture>) {
  const mcp = json({ mcpServers: { amem: { command: f.bun, args: ["--smol", f.entry, "mcp"], env: { AMEM_ORIGIN_HOST: "claude" } } } });
  const launch = `${quote(f.bun)} --smol ${quote(f.entry)}`;
  const hooks = Object.fromEntries(HOOK_EVENTS.map(event => [event, [{ hooks: [{ type: "command", command: `${launch} hook ${event}`, timeout: 1 }] }] ]));
  const settings = json({ hooks });
  return { mcp, settings };
}

function appliedClaude(f: ReturnType<typeof fixture>, options: { beforeSettings?: string | null; currentSettings?: string } = {}) {
  const [mcpPath, settingsPath] = f.paths.claude;
  const { mcp, settings } = claudePayload(f);
  put(mcpPath!, mcp); put(settingsPath!, options.currentSettings ?? settings);
  receipt(f, "claude", [
    { path: mcpPath!, before: null, after: mcp },
    { path: settingsPath!, before: options.beforeSettings ?? null, after: settings },
  ]);
  return { mcpPath: mcpPath!, settingsPath: settingsPath!, mcp, settings };
}

function inspect(f: ReturnType<typeof fixture>) { return readSetupDrift({ home: f.memory, env: f.env }); }
function allText(value: unknown): string { return JSON.stringify(value); }

test("applied Claude MCP and hook registrations report missing entries and return clean when restored", () => {
  const f = fixture(), config = appliedClaude(f);
  expect(inspect(f)).toMatchObject({ status: "ok", checked: 1, entries: [] });

  put(config.settingsPath, json({ hooks: {} }));
  const hookMissing = inspect(f);
  expect(hookMissing.status).toBe("attention");
  expect(hookMissing.entries).toContainEqual(expect.objectContaining({ target: "claude", file: config.settingsPath, entry: "hooks.SessionStart", kind: "drift" }));

  put(config.settingsPath, config.settings);
  put(config.mcpPath, json({ mcpServers: { other: { command: "keep", args: [] } } }));
  const mcpMissing = inspect(f);
  expect(mcpMissing.status).toBe("attention");
  expect(mcpMissing.entries).toContainEqual(expect.objectContaining({ target: "claude", file: config.mcpPath, entry: "mcpServers.amem", kind: "drift" }));

  put(config.mcpPath, config.mcp);
  expect(inspect(f)).toMatchObject({ status: "ok", entries: [] });
});

test("an unchanged pre-existing amem hook is still checked after removal", () => {
  const f = fixture(), { settings } = claudePayload(f);
  const current = json({ permissions: { allow: ["Read"] } });
  const config = appliedClaude(f, { beforeSettings: settings, currentSettings: current });
  const report = inspect(f);
  expect(report.status).toBe("attention");
  expect(report.entries.some(row => row.file === config.settingsPath && row.entry === "hooks.SessionStart" && row.kind === "drift")).toBe(true);
});

test("managed Claude hook identity includes handler type, matcher, and timeout", () => {
  for (const change of ["type", "matcher", "timeout"] as const) {
    const f = fixture(), config = appliedClaude(f), live = JSON.parse(config.settings);
    const group = live.hooks.SessionStart[0], handler = group.hooks[0];
    if (change === "type") handler.type = "prompt";
    if (change === "matcher") group.matcher = "Bash";
    if (change === "timeout") handler.timeout = 30;
    put(config.settingsPath, json(live));
    const report = inspect(f);
    expect(report.status, change).toBe("attention");
    expect(report.entries.some(row => row.entry === "hooks.SessionStart" && row.kind === "drift"), change).toBe(true);
  }
});

test("normal Claude manifests match the resolver and Orca legacy paths are reported without opening them", () => {
  const normal = fixture(), normalConfig = appliedClaude(normal);
  expect(inspect(normal)).toMatchObject({ status: "ok", entries: [] });
  expect(normalConfig.settingsPath).toBe(join(normal.userHome, ".claude", "settings.json"));

  const orcaData = join(normal.root, "orca data"), profile = join(orcaData, "claude-profiles", "profile-a", "home");
  const f = fixture({ ORCA_USER_DATA_PATH: orcaData, CLAUDE_CONFIG_DIR: profile });
  const redirected = appliedClaude(f);
  expect(redirected.settingsPath).toBe(join(f.userHome, ".claude", "settings.json"));
  const declaredLegacy = f.legacyPaths.claude[1]!;
  const canary = join(f.root, "private config canary"); put(canary, "PRIVATE_CONFIG_CANARY");
  mkdirSync(dirname(declaredLegacy), { recursive: true }); symlinkSync(canary, declaredLegacy);
  const [mcpChange, hooksChange] = JSON.parse(readFileSync(join(f.memory, "setup", "claude.json"), "utf8")).changes;
  hooksChange.path = declaredLegacy;
  writeFileSync(join(f.memory, "setup", "claude.json"), json({ version: 1, target: "claude", intent: "a".repeat(64), phase: "applied", changes: [mcpChange, hooksChange] }));

  const mismatch = inspect(f);
  expect(mismatch.status).toBe("attention");
  expect(mismatch.entries).toContainEqual(expect.objectContaining({ target: "claude", file: declaredLegacy, expectedFile: redirected.settingsPath, kind: "drift" }));
  expect(mismatch.entries.every(row => row.kind !== "unavailable")).toBe(true);
  expect(allText(mismatch)).not.toContain("PRIVATE_CONFIG_CANARY");
});

test("unsafe and malformed setup inputs fail closed without exposing configuration text", () => {
  const secret = "PRIVATE_CONFIG_CANARY_48D1";
  const symlinked = fixture(), symlinkConfig = appliedClaude(symlinked), target = join(symlinked.root, "private source");
  put(target, secret); rmSync(symlinkConfig.settingsPath); symlinkSync(target, symlinkConfig.settingsPath);
  const symlinkReport = inspect(symlinked);
  expect(symlinkReport.status).toBe("unavailable"); expect(allText(symlinkReport)).not.toContain(secret);

  const malformedConfig = fixture(), malformed = appliedClaude(malformedConfig);
  put(malformed.settingsPath, `{"token":"${secret}`);
  const malformedConfigReport = inspect(malformedConfig);
  expect(malformedConfigReport.status).toBe("unavailable"); expect(allText(malformedConfigReport)).not.toContain(secret);

  const malformedReceipt = fixture();
  const receiptDir = join(malformedReceipt.memory, "setup"); mkdirSync(receiptDir, { recursive: true });
  put(join(receiptDir, "claude.json"), `{"target":"claude","private":"${secret}"`);
  const malformedReceiptReport = inspect(malformedReceipt);
  expect(malformedReceiptReport.status).toBe("unavailable"); expect(allText(malformedReceiptReport)).not.toContain(secret);
});

test("Codex missing trust state is review-needed; a present state record is left byte-for-byte untouched", () => {
  const f = fixture(), [configPath, hooksPath] = f.paths.codex;
  const command = `${quote(f.bun)} --smol ${quote(f.entry)} ingest codex --json`;
  const startCommand = `${quote(f.bun)} --smol ${quote(f.entry)} hook SessionStart --host codex`;
  const config = Bun.TOML.stringify({ mcp_servers: { amem: { command: f.bun, args: ["--smol", f.entry, "mcp"] } } });
  const hookFile = json({ hooks: {
    SessionEnd: [{ hooks: [{ type: "command", command, timeout: 3 }] }],
    SessionStart: [{ hooks: [{ type: "command", command: startCommand, timeout: 1 }] }],
  } });
  put(configPath!, config); put(hooksPath!, hookFile);
  receipt(f, "codex", [
    { path: configPath!, before: null, after: config },
    { path: hooksPath!, before: null, after: hookFile },
  ]);
  const beforeMissing = readFileSync(configPath!);
  const missing = inspect(f);
  expect(missing.status).toBe("attention");
  expect(missing.entries.some(row => row.kind === "review-needed" && row.entry.includes("hooks.state") && row.reason.includes("untrusted"))).toBe(true);
  expect(missing.entries.find(row => row.kind === "review-needed")?.file).toBe(configPath);
  expect(readFileSync(configPath!)).toEqual(beforeMissing);

  const current = Bun.TOML.parse(readFileSync(configPath!, "utf8")) as Record<string, any>;
  const endKey = `${hooksPath}:session_end:0:0`, startKey = `${hooksPath}:session_start:0:0`;
  current.hooks = { state: {
    [endKey]: { trusted_hash: "fixture-only" },
    [startKey]: { trusted_hash: "fixture-start" },
  } };
  put(configPath!, Bun.TOML.stringify(current));
  const before = readFileSync(configPath!);
  const present = inspect(f);
  expect(present.status).toBe("ok");
  expect(present.entries.some(row => row.kind === "review-needed")).toBe(false);
  expect(readFileSync(configPath!)).toEqual(before);
});

test("Codex SessionEnd-only receipts report the missing SessionStart hook with its setup command", () => {
  const f = fixture(), [configPath, hooksPath] = f.paths.codex;
  const command = `${quote(f.bun)} --smol ${quote(f.entry)} ingest codex --json`;
  const config = Bun.TOML.stringify({ mcp_servers: { amem: { command: f.bun, args: ["--smol", f.entry, "mcp"] } } });
  const hookFile = json({ hooks: { SessionEnd: [{ hooks: [{ type: "command", command, timeout: 3 }] }] } });
  put(configPath!, config); put(hooksPath!, hookFile);
  receipt(f, "codex", [
    { path: configPath!, before: null, after: config },
    { path: hooksPath!, before: null, after: hookFile },
  ]);
  expect(inspect(f).entries).toContainEqual(expect.objectContaining({
    target: "codex", file: hooksPath, entry: "hooks.SessionStart", kind: "drift",
    reason: expect.stringContaining("amem setup codex --apply"),
  }));
});

test("Gemini SessionEnd-only receipts request the BeforeAgent upgrade, while MCP-only receipts below 0.67 do not", () => {
  const f = fixture(), settingsPath = f.paths.gemini[0]!;
  const entry = join(f.root, "node_modules", "@staix", "agent-mem", "bin", "amem.js");
  mkdirSync(dirname(entry), { recursive: true }); writeFileSync(entry, "# fixture entry");
  const launch = `${quote(f.bun)} --smol ${quote(entry)}`;
  const mcp = { command: f.bun, args: ["--smol", entry, "mcp"] };
  const end = `${launch} ingest gemini --hook-input --json`;
  const oldSettings = json({ mcpServers: { amem: mcp }, hooks: { SessionEnd: [{ hooks: [{ type: "command", command: end, timeout: 3000 }] }] } });
  put(settingsPath, oldSettings);
  receipt(f, "gemini", [{ path: settingsPath, before: null, after: oldSettings }]);
  const legacy = inspect(f);
  expect(legacy.entries).toContainEqual(expect.objectContaining({ target: "gemini", file: settingsPath, entry: "hooks.BeforeAgent", kind: "drift" }));

  const mcpOnly = json({ mcpServers: { amem: mcp } });
  put(settingsPath, mcpOnly);
  receipt(f, "gemini", [{ path: settingsPath, before: null, after: mcpOnly }]);
  expect(inspect(f)).toMatchObject({ status: "ok", entries: [] });

  const beforeAgent = `${launch} hook BeforeAgent --host gemini`;
  const installed = json({ mcpServers: { amem: mcp }, hooks: {
    SessionEnd: [{ hooks: [{ type: "command", command: end, timeout: 3000 }] }],
    BeforeAgent: [{ hooks: [{ type: "command", command: beforeAgent, timeout: 3000 }] }],
  } });
  put(settingsPath, installed.replace(beforeAgent, `${launch} hook BeforeAgent --host codex`));
  receipt(f, "gemini", [{ path: settingsPath, before: null, after: installed }]);
  expect(inspect(f).entries).toContainEqual(expect.objectContaining({ target: "gemini", file: settingsPath, entry: "hooks.BeforeAgent", kind: "drift" }));
});

test("Codex SessionStart and SessionEnd trust keys are checked separately and a missing SessionStart launcher is reported", () => {
  const f = fixture(), [configPath, hooksPath] = f.paths.codex;
  const install = join(f.root, "node_modules", "@staix", "agent-mem"), bun = join(f.root, "runtime", "bun"), entryPath = join(install, "bin", "amem.js");
  put(join(install, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: "0.58.1" }));
  put(entryPath, "# fixture entry"); put(bun, "# fixture bun");
  const launch = `${quote(bun)} --smol ${quote(entryPath)}`;
  const endCommand = `${launch} ingest codex --json`, startCommand = `${launch} hook SessionStart --host codex`;
  const config = Bun.TOML.stringify({ mcp_servers: { amem: { command: bun, args: ["--smol", entryPath, "mcp"] } } });
  const hookFile = json({ hooks: {
    SessionEnd: [{ hooks: [{ type: "command", command: endCommand, timeout: 3 }] }],
    SessionStart: [{ hooks: [{ type: "command", command: startCommand, timeout: 1 }] }],
  } });
  put(configPath!, config); put(hooksPath!, hookFile);
  receipt(f, "codex", [
    { path: configPath!, before: null, after: config },
    { path: hooksPath!, before: null, after: hookFile },
  ]);

  const missing = inspect(f), startKey = `${hooksPath}:session_start:0:0`, endKey = `${hooksPath}:session_end:0:0`;
  expect(missing.entries.some(row => row.kind === "review-needed" && row.entry.includes(startKey))).toBe(true);
  expect(missing.entries.some(row => row.kind === "review-needed" && row.entry.includes(endKey))).toBe(true);

  const trusted = Bun.TOML.parse(readFileSync(configPath!, "utf8")) as Record<string, any>;
  trusted.hooks = { state: {
    [startKey]: { trusted_hash: "fixture-start" },
    [endKey]: { trusted_hash: "fixture-end" },
  } };
  put(configPath!, Bun.TOML.stringify(trusted));
  const before = readFileSync(configPath!);
  expect(inspect(f)).toMatchObject({ status: "ok", entries: [] });
  expect(readFileSync(configPath!)).toEqual(before);

  rmSync(entryPath);
  expect(inspect(f).entries).toContainEqual(expect.objectContaining({ target: "codex", file: hooksPath, entry: "hooks.SessionStart", kind: "drift" }));
});

test("Orca Codex trust is checked in the active runtime copy, without changing source or trust files", () => {
  const f = fixture(), data = join(f.root, "orca data"), managed = join(data, "codex-accounts", "id", "home");
  Object.assign(f.env, { ORCA_USER_DATA_PATH: data, CODEX_HOME: managed });
  const resolved = resolveSetupPaths(f.env), [configPath, hooksPath] = resolved.paths.codex;
  const [runtimeConfig, runtimeHooks] = resolved.legacyPaths.codex;
  const command = `${quote(f.bun)} --smol ${quote(f.entry)} ingest codex --json`;
  const startCommand = `${quote(f.bun)} --smol ${quote(f.entry)} hook SessionStart --host codex`;
  const config = Bun.TOML.stringify({ mcp_servers: { amem: { command: f.bun, args: ["--smol", f.entry, "mcp"] } } });
  const handler = { hooks: [{ type: "command", command, timeout: 3 }] }, hookFile = json({ hooks: {
    SessionEnd: [handler],
    SessionStart: [{ hooks: [{ type: "command", command: startCommand, timeout: 1 }] }],
  } });
  put(configPath!, config); put(hooksPath!, hookFile);
  receipt(f, "codex", [{ path: configPath!, before: null, after: config }, { path: hooksPath!, before: null, after: hookFile }]);
  expect(inspect(f).entries.some(row => row.kind === "review-needed" && row.file === runtimeHooks)).toBe(true);
  put(runtimeHooks!, json({ hooks: {
    SessionEnd: [{ hooks: [{ type: "command", command: "echo unrelated", timeout: 3 }] }, handler],
    SessionStart: [{ hooks: [{ type: "command", command: startCommand, timeout: 1 }] }],
  } }));
  const endKey = `${runtimeHooks}:session_end:1:0`, startKey = `${runtimeHooks}:session_start:0:0`;
  put(runtimeConfig!, Bun.TOML.stringify({ hooks: { state: {
    [endKey]: { trusted_hash: "fixture-only" },
    [startKey]: { trusted_hash: "fixture-start" },
  } } }));
  const sourceBefore = readFileSync(configPath!), trustBefore = readFileSync(runtimeConfig!);
  expect(inspect(f)).toMatchObject({ status: "ok", entries: [] });
  expect(readFileSync(configPath!)).toEqual(sourceBefore); expect(readFileSync(runtimeConfig!)).toEqual(trustBefore);
  put(runtimeConfig!, "");
  const missing = inspect(f);
  expect(missing.entries.some(row => row.kind === "review-needed" && row.file === runtimeConfig && row.entry.includes(endKey))).toBe(true);
  expect(readFileSync(runtimeConfig!, "utf8")).toBe("");
});

test("target-specific MCP registration names are checked for Gemini, Jcode, and OpenCode", () => {
  const cases: { target: SetupTarget; make: (f: ReturnType<typeof fixture>) => string; missingName: string }[] = [
    { target: "gemini", make: f => json({ mcpServers: { amem: { command: f.bun, args: ["--smol", f.entry, "mcp"] } } }), missingName: "mcpServers.amem" },
    { target: "jcode", make: f => json({ servers: { amem: { command: f.bun, args: ["--smol", f.entry, "mcp"] } } }), missingName: "servers.amem" },
    { target: "opencode", make: f => json({ mcp: { amem: { type: "local", command: [f.bun, "--smol", f.entry, "mcp"], enabled: true } } }), missingName: "mcp.amem" },
  ];
  for (const item of cases) {
    const f = fixture(), path = f.paths[item.target][0]!, after = item.make(f);
    put(path, after); receipt(f, item.target, [{ path, before: null, after }]);
    expect(inspect(f).status, item.target).toBe("ok");
    put(path, "{}");
    const report = inspect(f);
    expect(report.status, item.target).toBe("attention");
    expect(report.entries.some(row => row.entry === item.missingName), item.target).toBe(true);
  }
});

test("prepared receipts do not claim that setup was applied", () => {
  const f = fixture(), [mcpPath, settingsPath] = f.paths.claude;
  receipt(f, "claude", [
    { path: mcpPath!, before: null, after: "{}\n" },
    { path: settingsPath!, before: null, after: "{}\n" },
  ], "prepared");
  expect(inspect(f)).toMatchObject({ status: "skipped", checked: 0, entries: [] });
});

test("#520: a runtime root that exists but is not a directory is not reported as a missing install", () => {
  const f = fixture(), notADirectory = join(f.root, "not a directory");
  writeFileSync(notADirectory, "fixture", { mode: 0o600 });
  const [settingsPath] = f.paths.qwen, after = json({ mcpServers: { amem: { command: f.bun, args: ["--smol", join(notADirectory, "bin", "amem.js"), "mcp"] } } });
  put(settingsPath!, after); receipt(f, "qwen", [{ path: settingsPath!, before: null, after }]);
  // The writer inventory refuses an existing non-directory root anonymously, so doctor reports it as unavailable, never as a missing install.
  const row = inspect(f).entries.find(entry => entry.entry === "amem install");
  expect(row?.kind).toBe("unavailable"); expect(row?.reason).not.toContain("no longer exists");
  for (const [dir, mode] of [[f.memory, 0o700], [join(f.memory, "setup"), 0o700], [join(f.memory, "setup", "qwen.json"), 0o600]] as const) chmodSync(dir, mode);
  let caught: unknown; try { readSetupWriterRoots(f.memory); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ category: "unavailable" }); expect((caught as { target?: string }).target).toBeUndefined();
});

test("#520: an applied receipt whose install root is gone is named by target and phase without a path, and apply makes it clean", async () => {
  const { applySetup, planSetup } = await import("../src/setup.ts");
  const f = fixture(), root = dirname(dirname(f.entry));
  mkdirSync(dirname(f.entry), { recursive: true }); put(f.entry, "// fixture install\n");
  const native = (argv: string[], staged: Record<string, string | undefined>, cwd: string) => {
    const marker = argv.indexOf("--"), launch = argv.slice(marker + 1), file = join(staged.CLAUDE_CONFIG_DIR ?? cwd, ".claude.json");
    const document = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> : {};
    document.mcpServers = { amem: { command: launch[0], args: launch.slice(1) } };
    put(file, json(document));
  };
  const options = { env: f.env, entry: f.entry, bun: f.bun, native } as never;
  applySetup(planSetup("claude", "apply", options), options);
  expect(inspect(f)).toMatchObject({ status: "ok", entries: [] });

  rmSync(root, { recursive: true });
  const missing = inspect(f);
  expect(missing.status).toBe("attention");
  expect(missing.entries).toContainEqual(expect.objectContaining({ target: "claude", file: "setup receipt", entry: "amem install", phase: "applied", kind: "drift" }));
  const row = missing.entries.find(entry => entry.entry === "amem install")!;
  expect(row.reason).toContain("amem setup claude --apply"); expect(row.reason).toContain("amem setup claude --undo");
  expect(allText(missing)).not.toContain(f.root);

  const cwd = join(f.root, "repo"); mkdirSync(cwd, { recursive: true });
  const saved = { HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
  process.env.HOME = f.userHome; process.env.GIT_CONFIG_NOSYSTEM = "1"; process.env.GIT_CONFIG_GLOBAL = join(f.root, "gitconfig"); put(process.env.GIT_CONFIG_GLOBAL, "");
  try {
    expect(memoryGitSync(["init", "-q", cwd], { encoding: "utf8" }).status).toBe(0);
    const report = await doctorReport({ home: f.memory, homeSource: "test", cwd, project: memoryProjectKey(cwd), aliases: [], now: Date.now(), env: f.env,
      openCurated: base => new MemoryStore({ memoryDir: base, deferPromotions: true }) });
    expect(report.sections.setup!.status).toBe("attention");
    expect(allText(report.sections.setup)).not.toContain(f.root);
    expect((report.sections.setup!.entries as { target?: string; phase?: string }[]).some(entry => entry.target === "claude" && entry.phase === "applied")).toBe(true);

    const fresh = join(f.root, "fresh install", "bin", "amem.js"); mkdirSync(dirname(fresh), { recursive: true }); put(fresh, "// fixture install\n");
    const reinstalled = { env: f.env, entry: fresh, bun: f.bun, native } as never;
    applySetup(planSetup("claude", "apply", reinstalled), reinstalled);
    const { readSetupWriterRoots } = await import("../src/setup.ts");
    expect(readSetupWriterRoots(f.memory)).toEqual([dirname(dirname(fresh))]);
    expect(inspect(f)).toMatchObject({ status: "ok", entries: [] });
    const after = await doctorReport({ home: f.memory, homeSource: "test", cwd, project: memoryProjectKey(cwd), aliases: [], now: Date.now(), env: f.env,
      openCurated: base => new MemoryStore({ memoryDir: base, deferPromotions: true }) });
    expect(after.sections.setup).toMatchObject({ status: "ok", entries: [] });
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test("doctor surfaces setup drift and leaves the memory home unchanged", async () => {
  const f = fixture(), config = appliedClaude(f);
  put(config.settingsPath, json({ hooks: {} }));
  const cwd = join(f.root, "repo"); mkdirSync(cwd, { recursive: true });
  const saved = { HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
  const globalConfig = join(f.root, "gitconfig");
  process.env.HOME = f.userHome; process.env.GIT_CONFIG_NOSYSTEM = "1"; process.env.GIT_CONFIG_GLOBAL = globalConfig; put(globalConfig, "");
  try {
    expect(memoryGitSync(["init", "-q", cwd], { encoding: "utf8" }).status).toBe(0);
    const before = tree(f.memory);
    const report = await doctorReport({
      home: f.memory, homeSource: "test", cwd, project: memoryProjectKey(cwd), aliases: [], now: Date.now(), env: f.env,
      openCurated: base => new MemoryStore({ memoryDir: base, deferPromotions: true }),
    });
    expect(report.sections.setup).toBeDefined();
    expect(report.sections.setup!.status).toBe("attention");
    expect((report.sections.setup!.entries as { entry: string }[]).some(row => row.entry === "hooks.SessionStart")).toBe(true);
    expect(tree(f.memory)).toEqual(before);
  } finally {
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
    if (saved.GIT_CONFIG_NOSYSTEM === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = saved.GIT_CONFIG_NOSYSTEM;
    if (saved.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved.GIT_CONFIG_GLOBAL;
  }
});

function tree(root: string): Record<string, string> {
  const output: Record<string, string> = {};
  const visit = (directory: string, prefix = "") => {
    for (const name of readdirSync(directory).sort()) {
      const relative = prefix ? `${prefix}/${name}` : name, path = join(directory, name), stat = lstatSync(path);
      if (stat.isDirectory()) { output[relative] = "directory"; visit(path, relative); }
      else if (stat.isSymbolicLink()) output[relative] = `link:${readlinkSync(path)}`;
      else output[relative] = `${stat.mode & 0o777}:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
    }
  };
  if (existsSync(root)) visit(root);
  return output;
}

for (const version of [1, 2]) test(`doctor reads setup receipt v${version} without rewriting it`, () => {
  const f = fixture(); appliedClaude(f);
  const file = join(f.memory, "setup", "claude.json"), value = JSON.parse(readFileSync(file, "utf8"));
  value.version = version; put(file, json(value));
  const before = readFileSync(file);
  const result = readSetupDrift({ home: f.memory, env: f.env, cwd: f.userHome });
  expect(result.entries.filter(entry => entry.entry === "receipt")).toHaveLength(0);
  expect(result.checked).toBeGreaterThan(0); expect(readFileSync(file)).toEqual(before);
});

function suiteFixture(bareShim = false) {
  const f = fixture();
  const suite = join(f.userHome, ".agenthub", "suite");
  const pkgs = join(suite, "pkgs", "amem");
  const bin = join(suite, "bin");
  const shim = join(bin, "asuite");
  put(join(bin, ".asuite-launcher"), "#!/bin/sh\nexit 99\n", 0o700);
  symlinkSync(".asuite-launcher", shim);
  const suffix = join("node_modules", "@staix", "agent-mem");
  const install = (version: string) => {
    const root = join(pkgs, version, suffix);
    put(join(root, "package.json"), json({ name: "@staix/agent-mem", version }));
    const entry = join(root, "bin", "amem.js");
    put(entry, "// suite fixture\n");
    return entry;
  };
  const entry = install("0.45.0");
  put(f.bun, "#!/bin/sh\nexit 99\n", 0o700);
  const owned = { ...f, entry, env: { ...f.env, PATH: bin } };
  const config = appliedClaude(owned);
  const current = join(pkgs, "current");
  symlinkSync("0.45.0", current);
  put(config.mcpPath, json({ mcpServers: { amem: { command: bareShim ? "asuite" : shim, args: ["mcp-shim", "amem"] } } }));
  put(config.settingsPath, config.settings.replaceAll(entry, join(current, suffix, "bin", "amem.js")));
  return { f: owned, config, current, install };
}

async function suiteDoctor(f: ReturnType<typeof fixture>) {
  const cwd = join(f.root, "repo");
  mkdirSync(cwd, { recursive: true });
  return doctorReport({ home: f.memory, homeSource: "test", cwd, project: "suite-fixture", aliases: [], now: Date.now(), env: f.env,
    openCurated: base => new MemoryStore({ memoryDir: base, deferPromotions: true }) });
}

test("doctor accepts aligned suite wiring and names the pre-suite receipt update", async () => {
  for (const bare of [false, true]) {
    const { f } = suiteFixture(bare);
    const cwd = join(f.root, "repo");
    mkdirSync(cwd);
    const { runCli } = await import("../src/cli.ts");
    const hub = realPath(join(f.userHome, ".agenthub"));
    const prior = { AGENTHUB_HOME: process.env.AGENTHUB_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, AMEM_HOME: process.env.AMEM_HOME, HOME: process.env.HOME, PATH: process.env.PATH };
    let output: string;
    try {
      delete process.env.CLAUDE_CONFIG_DIR;
      process.env.AGENTHUB_HOME = hub;
      process.env.AMEM_HOME = f.memory;
      process.env.HOME = f.userHome;
      process.env.PATH = f.env.PATH + ":" + (prior.PATH ?? "");
      output = await runCli(["doctor", "--json"], { cwd, env: { ...f.env, AGENTHUB_HOME: hub }, stdinTTY: false });
    } finally {
      for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    expect(JSON.parse(output).sections.setup).toMatchObject({ status: "attention", entries: [
      expect.objectContaining({ entry: "receipt", kind: "review-needed", reason: expect.stringContaining("amem setup claude --apply") }),
    ] });
  }
});

test("a suite upgrade reports both mismatches and names the suite-aware receipt update", async () => {
  const { f, config, current, install } = suiteFixture();
  install("0.46.0");
  rmSync(current);
  symlinkSync("0.46.0", current);
  let report = await suiteDoctor(f);
  expect(report.sections.setup).toMatchObject({ status: "attention", entries: expect.arrayContaining([
    expect.objectContaining({ entry: "mcpServers.amem", kind: "drift", reason: expect.stringContaining("agent-suite manages MCP") }),
    expect.objectContaining({ entry: "hooks.SessionStart", kind: "drift", reason: expect.stringContaining("agent-suite manages MCP") }),
  ]) });
  const { doctorText } = await import("../src/memory/doctor-text.ts");
  expect(doctorText(report)).toContain("amem setup claude --apply");
  rmSync(dirname(dirname(f.entry)), { recursive: true });
  report = await suiteDoctor(f);
  expect(doctorText(report)).toContain("amem setup claude --apply");

  put(config.settingsPath, config.settings);
  rmSync(join(f.memory, "setup", "claude.json"));
  report = await suiteDoctor(f);
  expect(doctorText(report)).not.toContain("amem setup claude --apply");
});

test("an unresolved suite shim is unavailable and keeps its ownership", () => {
  const { f, config, current } = suiteFixture();
  put(config.settingsPath, config.settings);
  rmSync(current);
  expect(inspect(f)).toMatchObject({ status: "unavailable", entries: [
    expect.objectContaining({ entry: "mcpServers.amem", kind: "unavailable", reason: expect.stringContaining("agent-suite manages MCP") }),
  ] });
});

test("#1138 a suite shim with missing hooks is never reported as healthy, with or without a receipt", async () => {
  const { f, config } = suiteFixture();
  put(config.settingsPath, json({ hooks: {} }));
  expect(inspect(f).status).toBe("attention"); expect((await suiteDoctor(f)).sections.setup?.status).toBe("attention");
  rmSync(join(f.memory, "setup", "claude.json"));
  expect(inspect(f)).toMatchObject({ status: "skipped", checked: 0 }); expect((await suiteDoctor(f)).sections.setup?.status).toBe("skipped");
});
