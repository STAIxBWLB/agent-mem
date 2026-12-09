import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applySetup, planSetup, runSetup, setupPlanText, undoSetup } from "../src/setup.ts";
import { readSetupDrift } from "../src/setup-drift.ts";
import { resolveSetupPaths } from "../src/setup-paths.ts";
import { setup202Rig } from "./fakes/setup-202.ts";

const rigs: ReturnType<typeof setup202Rig>[] = [];
afterEach(() => { for (const rig of rigs.splice(0)) rig.close(); });
const rig = (bun?: string) => { const r = setup202Rig(bun); rigs.push(r); return r; };

test("setup JSON bytes match main before the report change", async () => {
  const r = rig("/fixture/stable-runtime/bin/bun");
  // Captured from main 78e411bb with the same isolated fixture and normalization.
  for (const [mode, expected] of [
    ["preview", "0f2509139889b4ac492b1b4bfb5b70595788d30f4e5dfcaf21c56100c2595015"],
    ["apply", "aec9399999af38534a692dd74b83ae1831c06a78532fabbabdecc70d885b8d4b"],
    ["undo", "9633125fb95432321e36bf4299ae03d7f06983d818d8a087537fb3d8cf518c6d"],
  ] as const) {
    const output = r.normalize(await runSetup("claude", mode, { ...r.options, json: true }));
    expect(createHash("sha256").update(output).digest("hex")).toBe(expected);
  }
});

for (const target of ["claude", "codex"] as const) test(`Orca ${target} publishes the durable personal source and undo restores exact bytes`, () => {
  const r = rig(), data = join(r.home, "Library", "Application Support", "orca");
  const managed = join(data, target === "claude" ? "claude-profiles" : "codex-accounts", "account", "home");
  r.env[target === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"] = managed;
  const personal = join(r.home, target === "claude" ? ".claude" : ".codex");
  const source = join(personal, target === "claude" ? "settings.json" : "config.toml");
  const original = target === "claude" ? '{\n\t"unrelated": "keep", "hooks": {}\n}\n' : '# personal bytes\nmodel = "keep"\n[hooks.state.existing]\ntrusted_hash = "user-owned"\n';
  r.put(source, original);
  const managedSettings = join(managed, target === "claude" ? "settings.json" : "config.toml");
  r.put(managedSettings, target === "claude" ? '{"managed":"copy"}\n' : 'model = "managed-copy"\n');
  const managedMcp = join(managed, ".claude.json"), personalMcp = join(r.home, ".claude.json");
  if (target === "claude") {
    r.put(managedMcp, '{"profile":"keep"}\n');
    r.put(personalMcp, '{ "personal": "keep", "mcpServers": {} }\n');
  }
  const beforeManagedMcp = target === "claude" ? r.text(managedMcp) : undefined;
  const beforePersonalMcp = target === "claude" ? r.text(personalMcp) : undefined;
  const beforeManaged = r.text(managedSettings), plan = planSetup(target, "preview", r.options);
  expect(plan.actions[0]!.files).toEqual(target === "claude" ? [personalMcp, source] : [source, join(personal, "hooks.json")]);
  expect(setupPlanText(plan)).toContain("Orca re-syncs");
  expect(setupPlanText(plan)).toContain(source);
  if (target === "claude") {
    expect(plan.notes.filter(note => note.includes("Orca re-syncs"))).toHaveLength(2);
    expect(plan.notes.some(note => note.includes(managedMcp) && note.includes(personalMcp))).toBe(true);
    expect(r.text(personalMcp)).toBe(beforePersonalMcp!);
  }
  expect(r.text(source)).toBe(original); expect(r.text(managedSettings)).toBe(beforeManaged); expect(r.calls).toHaveLength(0);
  applySetup(plan, r.options);
  expect(r.text(managedSettings)).toBe(beforeManaged);
  if (target === "claude") {
    expect(r.text(managedMcp)).toBe(beforeManagedMcp!);
    expect(r.text(personalMcp)).toContain("amem");
    expect(readSetupDrift({ home: join(r.home, "memory"), env: r.env })).toMatchObject({ status: "ok", entries: [] });
  }
  const hookFile = target === "claude" ? source : join(personal, "hooks.json");
  expect(r.text(hookFile)).toContain(target === "claude" ? "SessionStart" : "SessionEnd");
  if (target === "codex") {
    const config = Bun.TOML.parse(r.text(source)) as Record<string, any>;
    expect(config.hooks.state).toEqual({ existing: { trusted_hash: "user-owned" } });
    expect(r.text(hookFile)).not.toContain("trusted_hash");
  }
  expect(applySetup(planSetup(target, "apply", r.options), r.options).unchanged).toEqual([target]);
  undoSetup(planSetup(target, "undo", r.options), r.options);
  expect(r.text(source)).toBe(original); expect(r.text(managedSettings)).toBe(beforeManaged);
  if (target === "codex") expect(existsSync(join(personal, "hooks.json"))).toBe(false);
  else {
    expect(r.text(personalMcp)).toBe(beforePersonalMcp!);
    expect(r.text(managedMcp)).toBe(beforeManagedMcp!);
  }
});

test("Orca custom user-data roots and Codex runtime home redirect, lookalike paths do not", () => {
  const r = rig(), root = join(r.home, "custom Orca data"); r.env.ORCA_USER_DATA_PATH = root;
  for (const suffix of [["codex-accounts", "id", "home"], ["codex-runtime-home", "home"]]) {
    r.env.CODEX_HOME = join(root, ...suffix);
    expect(resolveSetupPaths(r.env).paths.codex).toEqual([join(r.home, ".codex", "config.toml"), join(r.home, ".codex", "hooks.json")]);
  }
  for (const candidate of [join(r.home, "other", "orca", "codex-accounts", "id", "home"), join(root, "codex-accounts", "id", "home", "nested"), join(root, "codex-accounts", "home")]) {
    r.env.CODEX_HOME = candidate;
    expect(resolveSetupPaths(r.env).paths.codex[0]).toBe(join(candidate, "config.toml"));
    expect(resolveSetupPaths(r.env).redirects).toHaveLength(0);
  }
});

for (const target of ["claude", "codex"] as const) test(`old Orca ${target} receipts migrate only their declared redirect and retain personal undo bytes`, () => {
  const r = rig(), root = join(r.home, "Library", "Application Support", "orca"), managed = join(root, target === "claude" ? "claude-profiles" : "codex-accounts", "id", "home");
  r.env[target === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"] = managed;
  // Simulate the previous writer with a different app data root, so it owns the managed copy.
  r.env.ORCA_USER_DATA_PATH = join(r.home, "other-app-data");
  applySetup(planSetup(target, "apply", r.options), r.options);
  const oldReceipt = JSON.parse(r.text(join(r.home, "memory", "setup", `${target}.json`)));
  expect(oldReceipt.changes[1].path).toBe(join(managed, target === "claude" ? "settings.json" : "hooks.json"));
  const personalFile = join(r.home, target === "claude" ? ".claude" : ".codex", target === "claude" ? "settings.json" : "config.toml");
  const original = target === "claude" ? '{ "personal": "before" }\n' : '# personal before\nmodel="before"\n';
  r.put(personalFile, original); r.env.ORCA_USER_DATA_PATH = root;
  const undo = planSetup(target, "undo", r.options);
  expect(undo.actions[0]!.files).toEqual(oldReceipt.changes.map((row: { path: string }) => row.path));
  applySetup(planSetup(target, "apply", r.options), r.options);
  const migrated = JSON.parse(r.text(join(r.home, "memory", "setup", `${target}.json`)));
  expect(migrated.changes.map((row: { path: string }) => row.path)).toEqual(resolveSetupPaths(r.env).paths[target]);
  undoSetup(planSetup(target, "undo", r.options), r.options);
  expect(r.text(personalFile)).toBe(original);
});

// 0.20.1 redirected hooks, but still receipted the profile MCP file.
for (const version of [1, 2]) for (const edited of [false, true]) test(`Orca Claude mixed v${version} receipt ${edited ? "refuses an edited MCP copy" : "migrates and preserves personal undo bytes"}`, () => {
  const r = rig(), data = join(r.home, "Library", "Application Support", "orca");
  const profile = join(data, "claude-profiles", "id", "home");
  r.env.CLAUDE_CONFIG_DIR = profile;
  r.env.ORCA_USER_DATA_PATH = join(r.home, "other-app-data");
  applySetup(planSetup("claude", "apply", r.options), r.options);
  const receiptFile = join(r.home, "memory", "setup", "claude.json");
  const receipt = JSON.parse(r.text(receiptFile));
  const personalMcp = join(r.home, ".claude.json"), personalHooks = join(r.home, ".claude", "settings.json");
  const originalMcp = '{ "personal": "keep", "mcpServers": { "other": { "command": "other" } } }\n';
  const originalHooks = '{ "personal": "keep" }\n';
  r.put(personalMcp, originalMcp);
  r.put(personalHooks, r.text(join(profile, "settings.json")));
  receipt.version = version;
  receipt.changes[1].path = personalHooks;
  receipt.changes[1].before = { bytes: Buffer.from(originalHooks).toString("base64"), mode: 0o600 };
  r.put(receiptFile, JSON.stringify(receipt) + "\n");
  const profileMcp = join(profile, ".claude.json");
  const copy = JSON.parse(r.text(profileMcp));
  if (edited) copy.mcpServers.amem.args = ["custom"];
  else copy.unrelated = "outside setup";
  r.put(profileMcp, JSON.stringify(copy) + "\n");
  const beforeCopy = r.text(profileMcp), beforeReceipt = r.text(receiptFile), beforeHooks = r.text(personalHooks);
  r.env.ORCA_USER_DATA_PATH = data;
  const options = { ...r.options, entry: join(r.home, "new package", "bin", "amem.js") };
  const preview = planSetup("claude", "preview", options);
  expect(preview.actions[0]!.files).toEqual([personalMcp, personalHooks]);
  expect(readSetupDrift({ home: join(r.home, "memory"), env: r.env }).entries).toContainEqual(expect.objectContaining({ file: profileMcp, expectedFile: personalMcp, kind: "drift" }));
  if (edited) {
    expect(() => applySetup(preview, options)).toThrow("setup-owned MCP entry changed; refusing to overwrite it");
    expect(r.text(receiptFile)).toBe(beforeReceipt);
    expect(r.text(personalMcp)).toBe(originalMcp);
    expect(r.text(personalHooks)).toBe(beforeHooks);
  } else {
    expect(applySetup(preview, options).applied).toEqual(["claude"]);
    expect(JSON.parse(r.text(personalMcp)).mcpServers.amem.args).toContain(options.entry);
    const migrated = JSON.parse(r.text(receiptFile));
    expect(migrated.changes.map((row: { path: string }) => row.path)).toEqual([personalMcp, personalHooks]);
    undoSetup(planSetup("claude", "undo", options), options);
    expect(r.text(personalMcp)).toBe(originalMcp);
    expect(r.text(personalHooks)).toBe(originalHooks);
  }
  expect(r.text(profileMcp)).toBe(beforeCopy);
});

test("live 2026-11-03 Orca rollback to the receipted old root migrates and undoes the personal MCP file exactly", () => {
  const r = rig(), data = join(r.home, "Library", "Application Support", "orca");
  const profile = join(data, "claude-profiles", "live-layout", "home");
  const profileMcp = join(profile, ".claude.json"), personalMcp = join(r.home, ".claude.json");
  const personalHooks = join(r.home, ".claude", "settings.json");
  const oldEntry = join(r.home, "old root", "bin", "amem.js");
  const oldServer = { command: r.bun, args: ["--smol", oldEntry, "mcp"] };
  const oldProfile = JSON.stringify({ mcpServers: { amem: oldServer } }) + "\n";
  r.env.CLAUDE_CONFIG_DIR = profile;
  r.env.ORCA_USER_DATA_PATH = join(r.home, "other-app-data");
  r.put(profileMcp, oldProfile);
  applySetup(planSetup("claude", "apply", r.options), r.options);
  const receiptFile = join(r.home, "memory", "setup", "claude.json");
  const receipt = JSON.parse(r.text(receiptFile));
  expect(receipt.changes[0].path).toBe(profileMcp);
  expect(JSON.parse(Buffer.from(receipt.changes[0].before.bytes, "base64").toString()).mcpServers.amem).toEqual(oldServer);
  expect(JSON.parse(Buffer.from(receipt.changes[0].after.bytes, "base64").toString()).mcpServers.amem.args).toEqual(["--smol", r.entry, "mcp"]);
  receipt.changes[1].path = personalHooks;
  r.put(personalHooks, r.text(join(profile, "settings.json")));
  r.put(receiptFile, JSON.stringify(receipt) + "\n");
  const other = { command: "other" };
  const originalPersonal = '{\n  "mcpServers": ' + JSON.stringify({ amem: oldServer, other }) + '\n}\n';
  r.put(personalMcp, originalPersonal);
  r.put(profileMcp, oldProfile); // Orca restored the receipt's before image, rather than its after image.
  expect(readFileSync(profileMcp).toString("base64")).toBe(receipt.changes[0].before.bytes);
  const profileBytes = readFileSync(profileMcp), personalBytes = readFileSync(personalMcp);
  r.env.ORCA_USER_DATA_PATH = data;
  const preview = planSetup("claude", "preview", r.options);
  expect(preview.actions[0]!.files).toEqual([personalMcp, personalHooks]);
  expect(applySetup(preview, r.options).applied).toEqual(["claude"]);
  const servers = JSON.parse(r.text(personalMcp)).mcpServers;
  expect(servers.amem.args).toEqual(["--smol", r.entry, "mcp"]);
  expect(servers.other).toEqual(other);
  expect(readFileSync(profileMcp)).toEqual(profileBytes);
  undoSetup(planSetup("claude", "undo", r.options), r.options);
  expect(readFileSync(personalMcp)).toEqual(personalBytes);
  expect(JSON.parse(r.text(personalMcp)).mcpServers.amem).toEqual(oldServer);
  expect(readFileSync(profileMcp)).toEqual(profileBytes);
});

test("ordinary Claude/Codex setup plans and file bytes match the pre-redirect golden", () => {
  const golden = JSON.parse(readFileSync(new URL("./fixtures/setup-non-orca-202.json", import.meta.url), "utf8"));
  for (const target of ["claude", "codex"] as const) for (const custom of [false, true]) {
    // The native seam never executes this binary. Pin its shape so the production
    // version-specific-runtime warning does not depend on the test runner's install path.
    const r = rig("/fixture/stable-runtime/bin/bun");
    if (custom) r.env[target === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"] = join(r.home, "custom config");
    const plan = planSetup(target, "preview", r.options), normalized = JSON.parse(r.normalize(JSON.stringify(plan)));
    expect(plan.skills?.[0]?.report?.actions.every(a => a.change === "install")).toBe(true);
    delete normalized.skills;
    expect(normalized).toEqual(golden[`${target}-${custom ? "custom" : "default"}`].preview.plan);
    expect(JSON.stringify(normalized, null, 2)).toBe(JSON.stringify(golden[`${target}-${custom ? "custom" : "default"}`].preview.plan, null, 2));
    applySetup(plan, r.options);
    const files = plan.actions[0]!.files.map(file => ({ file: r.normalize(file), bytes: r.normalize(r.text(file)) }));
    if (target === "claude") {
      const mcp = files[0]!;
      expect(JSON.parse(mcp.bytes).mcpServers.amem.env).toEqual({ AMEM_ORIGIN_HOST: "claude" });
      mcp.bytes = mcp.bytes.replace(',\n      "env": {\n        "AMEM_ORIGIN_HOST": "claude"\n      }', "");
    }
    expect(files).toEqual(golden[`${target}-${custom ? "custom" : "default"}`].appliedFiles);
    undoSetup(planSetup(target, "undo", r.options), r.options);
    expect(plan.actions[0]!.files.every(file => !existsSync(file))).toBe(true);
  }
});
