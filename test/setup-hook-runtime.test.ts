import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync, chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as runtime from "../src/hook-runtime.ts";
import { applyHookRuntimeRetirement, planHookRuntimeRetirement, prepareHookRuntime, previewHookRuntimeRetirement, QualificationMetricError, type QualifyAttempt } from "../src/setup-hook-runtime.ts";
import { hookRuntimeTargets, planSetup, runHookRuntimeRetirement, runSetup, type SetupTarget } from "../src/setup.ts";
import { fingerprint, hash, imageStamp, protocol, readRuntime, resolveHookRuntime, runtimeDirectory, supportedRuntime } from "../src/hook-runtime.ts";
import { realPath } from "../src/memory/platform.ts";
import { drainHookCaptures, readHookSpoolStatus, stageHookCapture } from "../src/hook-spool.ts";
import { briefHeader } from "../src/brief-result.ts";
import { RECORD_INSTRUCTION } from "../src/hook-record.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { SEEDED_REPEATS, hostCallDiagnostics, qualificationLog, seededDifference, seededSessionStart, sessionStartCell, verifyFallbackCapture } from "../scripts/check-hook-runtime.ts";
import { cacheSkipDiagnostic, comparableRow, omissionDiagnostic, runArm, type CallResult } from "../scripts/measure-hook-aot.ts";

const homes: string[] = [];
afterEach(() => { for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const native = test.skipIf(!supportedRuntime());

// This is deliberately not an executable format. A real failed exec must still leave
// stdin unread for exactly one source call. Never build or register on the user's HOME.
function fixture(install?: string) {
  const home = realPath(mkdtempSync(join(tmpdir(), "amem-runtime-")));
  homes.push(home);
  return installFixture(home, install ?? join(home, "install"), install === undefined);
}

function installFixture(home: string, root: string, create: boolean) {
  const dir = runtimeDirectory(home, root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const inputs = ["src", "src/hook-entry.ts", "src/session-brief-worker.ts", "bin", "bin/amem.js", "package.json"];
  if (create) {
    mkdirSync(root, { recursive: true });
    for (const name of ["src", "bin"]) mkdirSync(join(root, name));
    for (const name of inputs) if (name.includes("/")) writeFileSync(join(root, name), "");
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: "99.0.0" }));
  }
  const image = "hook-" + "1".repeat(32), file = join(dir, image), active = join(dir, "active.json");
  const bytes = "invalid test image";
  writeFileSync(file, bytes, { mode: 0o700 });
  const record = { root, protocol, version: JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version,
    platform: process.platform + "-" + process.arch, bun: Bun.version, inputs, fingerprint: fingerprint(root, inputs),
    owners: ["plugin"], image, sha256: hash(bytes), stamp: imageStamp(file) };
  const write = (overrides = {}) => writeFileSync(active, JSON.stringify({ ...record, ...overrides }), { mode: 0o600 });
  write();
  return { home, root, dir, file, active, write, eligible: () => resolveHookRuntime(root, home) };
}

function inventorySnapshot(path: string): unknown {
  const st = lstatSync(path, { bigint: true });
  const content = st.isDirectory() ? readdirSync(path).sort().map(name => [name, inventorySnapshot(join(path, name))])
    : st.isSymbolicLink() ? readlinkSync(path) : readFileSync(path).toString("base64");
  return { mode: st.mode, mtime: st.mtimeNs, content };
}

function unchangedInventory(home: string) {
  const before = inventorySnapshot(home);
  const result = previewHookRuntimeRetirement(home);
  expect(inventorySnapshot(home)).toEqual(before);
  return result;
}

test("#1079 two install roots stay unresolved across rebuild, move, removal and offline volume", () => {
  const first = fixture();
  const second = installFixture(first.home, join(first.home, "second-volume", "install"), true);
  const rebuilt = join(first.dir, "hook-" + "2".repeat(32));
  writeFileSync(rebuilt, "rebuilt", { mode: 0o700 });
  first.write({ image: "hook-" + "2".repeat(32), stamp: imageStamp(rebuilt) });
  const present = unchangedInventory(first.home);
  expect(present).toMatchObject({ complete: false, inspected: 2, counts: { "references-unverified": 2 } });
  expect(JSON.stringify(present)).not.toContain(first.home);
  const moved = join(first.home, "renamed");
  renameSync(first.root, moved);
  expect(unchangedInventory(first.home).counts["root-unavailable"]).toBe(1);
  renameSync(moved, first.root);
  rmSync(first.root, { recursive: true });
  expect(unchangedInventory(first.home).counts["root-unavailable"]).toBe(1);
  renameSync(dirname(second.root), join(first.home, "offline"));
  expect(unchangedInventory(first.home).counts["root-unavailable"]).toBe(2);
});

test("#1079 interrupted builds, bad receipts and linked or changed objects are reported", () => {
  const f = fixture(), cache = dirname(f.dir);
  const interrupted = join(cache, "a".repeat(64));
  mkdirSync(interrupted, { mode: 0o700 });
  const unknown = "unknown-private-name";
  writeFileSync(join(cache, unknown), "");
  const linked = join(cache, "b".repeat(64));
  symlinkSync(f.dir, linked);
  const counts = unchangedInventory(f.home);
  expect(counts).toMatchObject({ complete: false, inspected: 4, counts: {
    "unknown-entry": 1, "unsafe-directory": 1, "receipt-unavailable": 1, "references-unverified": 1,
  } });
  expect(JSON.stringify(counts)).not.toContain(unknown);
  writeFileSync(f.active, "{");
  expect(unchangedInventory(f.home).counts["receipt-unavailable"]).toBe(2);
  f.write({ root: f.home });
  expect(unchangedInventory(f.home).counts["foreign-receipt"]).toBe(1);
  f.write({ image: "hook-" + "3".repeat(32) });
  expect(unchangedInventory(f.home).counts["image-unverified"]).toBe(1);
  f.write();
  const alias = join(f.dir, "alias");
  linkSync(f.file, alias);
  expect(unchangedInventory(f.home).counts["image-unverified"]).toBe(1);
  unlinkSync(alias);
  renameSync(f.file, alias);
  symlinkSync(alias, f.file);
  expect(unchangedInventory(f.home).counts["image-unverified"]).toBe(1);
  unlinkSync(f.file);
  linkSync(f.active, f.file);
  expect(unchangedInventory(f.home).counts["receipt-unavailable"]).toBe(2);
  unlinkSync(f.file);
  renameSync(f.active, f.file);
  symlinkSync(f.file, f.active);
  expect(unchangedInventory(f.home).counts["receipt-unavailable"]).toBe(2);
});

test("#1079 cache preview reads at most 64 entries and leaves an empty home empty", () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "amem-empty-runtime-")));
  homes.push(home);
  expect(unchangedInventory(home)).toMatchObject({ complete: true, inspected: 0, issues: [] });
  expect(readdirSync(home)).toEqual([]);
  const cache = join(home, ".amem-hooks");
  mkdirSync(cache, { mode: 0o700 });
  for (let i = 0; i < 64; i++) writeFileSync(join(cache, `unrecognized-${i}`), "");
  expect(unchangedInventory(home)).toMatchObject({ inspected: 64, counts: { "unknown-entry": 64 }, issues: [] });
  writeFileSync(join(cache, "one-more"), "");
  expect(unchangedInventory(home)).toMatchObject({
    complete: false, inspected: 64, counts: { "unknown-entry": 64 }, issues: ["entry-limit"],
  });
  expect(planHookRuntimeRetirement(home)).toMatchObject({ complete: false, fingerprint: null, inspected: 64 });
  renameSync(cache, cache + "-old");
  symlinkSync(cache + "-old", cache);
  expect(unchangedInventory(home)).toMatchObject({ complete: false, inspected: 0, issues: ["cache-unavailable"] });
});

native("#1079 confirmed retirement keeps the current image, offline installs and unknown siblings", () => {
  const current = fixture();
  const stale = installFixture(current.home, join(current.home, "stale"), true);
  const offline = installFixture(current.home, join(current.home, "volume", "install"), true);
  const sibling = join(stale.dir, "unknown");
  writeFileSync(sibling, "keep me");
  renameSync(stale.root, stale.root + "-moved");
  renameSync(dirname(offline.root), join(current.home, "offline"));
  const before = inventorySnapshot(current.home);
  const plan = planHookRuntimeRetirement(current.home);
  expect(inventorySnapshot(current.home)).toEqual(before);
  expect(plan).toMatchObject({ complete: true, inspected: 3, counts: { active: 1, "root-removed": 1, manual: 1 } });
  expect(JSON.stringify(plan)).not.toContain(current.home);
  const lock = <T>(dir: string, run: () => T) => {
    expect(dir).toBe(stale.dir);
    const marker = join(dir, "setup.lock");
    writeFileSync(marker, "held", { flag: "wx" });
    try { return run(); } finally { unlinkSync(marker); }
  };
  const active = () => true, idle = () => false;
  expect(applyHookRuntimeRetirement(current.home, plan.fingerprint!, lock, active)).toMatchObject({ status: "refused" });
  expect(existsSync(stale.active)).toBeTrue();
  expect(applyHookRuntimeRetirement(current.home, plan.fingerprint!, lock, idle)).toEqual({
    status: "retired", removed: 1, bytes: plan.bytes,
  });
  expect(existsSync(stale.file)).toBeFalse();
  expect(existsSync(stale.active)).toBeFalse();
  expect(readFileSync(sibling, "utf8")).toBe("keep me");
  expect(existsSync(current.file)).toBeTrue();
  expect(existsSync(offline.file)).toBeTrue();
  const after = planHookRuntimeRetirement(current.home);
  expect(after.counts).toEqual({ active: 1, manual: 2, "root-removed": 0, "runtime-mismatch": 0 });
  expect(applyHookRuntimeRetirement(current.home, after.fingerprint!, lock, idle)).toEqual({ status: "unchanged", removed: 0, bytes: 0 });
});

native("#1079 production confirmation takes the setup lock and removes the exact pair", () => {
  const f = fixture();
  f.write({ version: "98.0.0" });
  const plan = planHookRuntimeRetirement(f.home);
  const marker = join(f.dir, "setup.lock");
  writeFileSync(marker, "unverifiable owner", { mode: 0o600 });
  expect(runHookRuntimeRetirement({ HOME: f.home }, true, plan.fingerprint!).result).toMatchObject({ status: "refused" });
  expect(existsSync(f.file)).toBeTrue();
  unlinkSync(marker);
  expect(runHookRuntimeRetirement({ HOME: f.home }, true, plan.fingerprint!).result)
    .toEqual({ status: "retired", removed: 1, bytes: plan.bytes });
  expect(readdirSync(f.dir)).toEqual([]);
});

native("#1079 a running launcher referencing a removed root blocks confirmation", async () => {
  const f = fixture();
  renameSync(f.root, f.root + "-moved");
  const plan = planHookRuntimeRetirement(f.home);
  const child = Bun.spawn([process.execPath, "-e", 'console.log("started"); await Bun.sleep(10000)', join(f.root, "bin", "amem.js")],
    { stdout: "pipe", stderr: "ignore" });
  try {
    const first = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(first.value).trim()).toBe("started");
    expect(runHookRuntimeRetirement({ HOME: f.home }, true, plan.fingerprint!).result).toMatchObject({ status: "refused" });
    expect(existsSync(f.file)).toBeTrue();
    expect(existsSync(f.active)).toBeTrue();
  } finally {
    child.kill();
    await child.exited;
  }
});

native.each([
  { version: "98.0.0" }, { bun: "0.0.1" }, { platform: "freebsd-x64" }, { fingerprint: "0".repeat(64) },
])("#1079 accessible install with a proved mismatch is eligible: %j", overrides => {
  const f = fixture();
  f.write(overrides);
  expect(f.eligible()).toBeUndefined();
  expect(planHookRuntimeRetirement(f.home)).toMatchObject({ counts: { "runtime-mismatch": 1 } });
  chmodSync(f.root, 0);
  try {
    if (process.getuid?.() !== 0) expect(planHookRuntimeRetirement(f.home)).toMatchObject({ counts: { manual: 1 } });
  } finally { chmodSync(f.root, 0o755); }
  rmSync(join(f.root, "src", "hook-entry.ts"));
  expect(planHookRuntimeRetirement(f.home)).toMatchObject({ counts: { manual: 1 } });
});

native("#1079 confirmation refuses a changed receipt, a busy setup and linked or substituted images", () => {
  const f = fixture();
  f.write({ version: "98.0.0" });
  const lock = <T>(_dir: string, run: () => T) => run(), idle = () => false;
  const original = planHookRuntimeRetirement(f.home);
  const busyLock = () => { throw Error("busy"); };
  expect(applyHookRuntimeRetirement(f.home, original.fingerprint!, busyLock, idle)).toMatchObject({ status: "refused" });
  const replaced = <T>(_dir: string, run: () => T) => { f.write(); return run(); };
  expect(applyHookRuntimeRetirement(f.home, original.fingerprint!, replaced, idle)).toMatchObject({ status: "refused" });
  expect(f.eligible()).toBe(f.file);
  f.write({ version: "98.0.0", sha256: "0".repeat(64) });
  const invalidDigest = planHookRuntimeRetirement(f.home);
  expect(applyHookRuntimeRetirement(f.home, invalidDigest.fingerprint!, lock, idle)).toMatchObject({ status: "refused" });
  linkSync(f.file, join(f.dir, "alias"));
  expect(planHookRuntimeRetirement(f.home)).toMatchObject({ counts: { manual: 1 } });
  expect(existsSync(f.active)).toBeTrue();
  expect(existsSync(f.file)).toBeTrue();
});

test("#1076 the runtime is optional and native only on the two qualified OS/arch pairs", () => {
  expect(supportedRuntime("darwin", "arm64")).toBeTrue();
  expect(supportedRuntime("linux", "x64")).toBeTrue();
  expect(supportedRuntime("linux", "arm64")).toBeFalse();
  expect(supportedRuntime("darwin", "x64")).toBeFalse();
  expect(supportedRuntime("win32", "x64")).toBeFalse();
});

native("#1076 dispatch preserves the setup fingerprint for every file, directory and Bun", () => {
  const f = fixture(), inputs = readRuntime(f.dir)!.inputs;
  const expected = createHash("sha256");
  const add = (name: string, file: string) => {
    const s = lstatSync(file, { bigint: true });
    expected.update(name).update([s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode].join(":"));
  };
  for (const name of inputs) add(name, join(f.root, name));
  const bun = realPath(process.execPath);
  add(bun, bun);
  expect(fingerprint(f.root, inputs)).toBe(expected.digest("hex"));
  for (const name of ["src/../package.json", "src//hook-entry.ts", "/bin/amem.js", "src/link"]) {
    if (name === "src/link") symlinkSync(join(f.root, "package.json"), join(f.root, name));
    expect(() => fingerprint(f.root, [name])).toThrow();
  }
});

native("#1076 stale, mixed, interrupted or redirected generations never dispatch", () => {
  const f = fixture();
  expect(f.eligible()).toBe(f.file);
  for (const patch of [{ version: "1.0.0" }, { bun: "other" }, { platform: "other" }, { protocol: 0 }, { owners: [] },
    { root: f.home }, { stamp: "other" }, { inputs: ["../bad"] }, { image: "../outside" }, { sha256: "short" }]) {
    f.write(patch);
    expect(f.eligible()).toBeUndefined();
  }
  f.write();
  renameSync(f.active, join(f.dir, "pending-1"));
  expect(f.eligible()).toBeUndefined();
  writeFileSync(f.active, "{", { mode: 0o600 });
  expect(f.eligible()).toBeUndefined();
  expect(readRuntime(f.dir, true)).toBeUndefined();
  f.write();
  expect(f.eligible()).toBe(f.file);
  writeFileSync(join(f.root, "src/hook-entry.ts"), "same version, new source");
  expect(f.eligible()).toBeUndefined();
  expect(resolveHookRuntime(join(f.home, "other"), f.home)).toBeUndefined();
});

native("#1076 a missing or changed image, links and unsafe permissions fall back without altering the files", () => {
  for (const fault of ["mode", "cache", "hardlink", "symlink", "modify", "remove", "receipt"]) {
    const f = fixture(), other = join(f.dir, "other");
    if (fault === "mode") chmodSync(f.file, 0o600);
    if (fault === "cache") chmodSync(dirname(f.dir), 0o755);
    if (fault === "hardlink") linkSync(f.file, other);
    if (fault === "modify") writeFileSync(f.file, "changed image");
    if (fault === "remove") unlinkSync(f.file);
    if (fault === "symlink") { renameSync(f.file, other); symlinkSync(other, f.file); }
    if (fault === "receipt") {
      renameSync(f.active, other); symlinkSync(other, f.active);
      expect(() => readRuntime(f.dir, true)).toThrow();
    }
    expect(f.eligible()).toBeUndefined();
    expect(existsSync(f.active)).toBeTrue();
  }
});

test.each(["released", "held", "missing"])("#1146 fallback capture recovery: %s", async mode => {
  const f = hookFixture(), previous = process.env.HOME;
  try {
    process.env.HOME = f.env.HOME;
    await f.seed();
    const { base, cwd, project } = f;
    const verify = () => verifyFallbackCapture(f, 7, f.env.HOME!, 0);
    if (mode === "missing") {
      await expect(verify()).rejects.toThrow("exactly once");
      return;
    }
    expect(await stageHookCapture("PreToolUse", { hook_event_name: "PreToolUse", session_id: "aot-PreToolUse-7",
      cwd, prompt: "aot 7", tool_name: "Bash", tool_input: { command: "echo 7" } }, { base, cwd })).toBeDefined();
    const store = new CaptureStore({ memoryDir: base, project, cwd });
    const holder = new Database(join(store.dir, "capture.db"));
    try {
      holder.run("BEGIN IMMEDIATE");
      const pending = () => readdirSync(join(store.dir, "spool")).filter(name => name !== ".writing");
      if (mode === "held") {
        await expect(verify()).rejects.toMatchObject({
          message: "capture recovery timed out (store spool still pending, last observed spool segments: 1). Check for a live capture writer.",
        });
        expect(pending()).toHaveLength(1);
        return;
      }
      // Release only after append has actually deferred the row to the store.
      const release = setInterval(() => {
        if (pending().length) {
          clearInterval(release);
          holder.run("ROLLBACK");
        }
      }, 5);
      try { await verify(); } finally { clearInterval(release); }
      expect(pending()).toEqual([]);
      expect(store.rows({ limit: 3 })).toHaveLength(2);
    } finally { holder.close(); store.close(); }
  } finally {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    f.close();
  }
});

test("#1146: a receipt can survive the commit of its own row", async () => {
  const f = hookFixture(), previous = process.env.HOME;
  try {
    process.env.HOME = f.env.HOME;
    await f.seed();
    const { base, cwd, project } = f;
    const input = { hook_event_name: "PreToolUse", session_id: "aot-PreToolUse-7", cwd,
      prompt: "aot 7", tool_name: "Bash", tool_input: { command: "echo 7" } };
    expect(await stageHookCapture("PreToolUse", input, { base, cwd })).toBeDefined();
    const store = new CaptureStore({ memoryDir: base, project, cwd });
    try {
      const result = await drainHookCaptures({ base, project, cwd }, (row, _receipt, options) => {
        store.append(row, options);
        throw Error("interrupt after append before unlink");
      });
      expect(result.blocked).toBe(1);
      expect(store.rows({ limit: 3 })).toHaveLength(2);
    } finally { store.close(); }
    const pending = readHookSpoolStatus(base);
    expect(pending.claimed).toBe(1);
    expect(pending.active.files + pending.reserve.files).toBe(1);
    await verifyFallbackCapture(f, 7, f.env.HOME!, 0);
  } finally {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    f.close();
  }
});

native.each(["ENOEXEC", "EACCES", "ENOENT"])("#1076/#1079 %s before intake preserves stdin, uses JIT once and emits no warning or host decision", async code => {
  const install = realPath(join(import.meta.dir, "..")), runtime = fixture(install), f = hookFixture();
  try {
    expect(runtime.eligible()).toBe(runtime.file);
    await f.seed();
    const preload = join(runtime.home, "attempt.ts"), observed = join(runtime.home, "exec-error");
    // Revoke execute permission or remove the image after validation to exercise the real failed exec,
    // not just the launcher's much earlier eligibility check.
    writeFileSync(preload, `import { appendFileSync, chmodSync, unlinkSync } from "node:fs";
const exec = process.execve;
process.execve = (image, args, env) => {
  if (${code === "EACCES"}) chmodSync(image, 0o600);
  if (${code === "ENOENT"}) unlinkSync(image);
  try { return exec(image, args, env); }
  catch (error) { appendFileSync(${JSON.stringify(observed)}, error.code); throw error; }
};`);
    const call = await runArm({ name: "jit", argv: [process.execPath, "--smol", "--preload", preload, join(install, "bin/amem.js"), "hook"],
      env: { AMEM_HOOK_WORKER: '["not-an-installed-worker"]' } }, f, "PreToolUse", 7, runtime.home);
    expect(readFileSync(observed, "utf8")).toBe(code);
    expect(call.masked).toEqual({ stdout: "", stderr: "" });
    expect(call.exit).toBe(0);
    expect(call.signal).toBeNull();
    expect(call.hookRuntime).toBeUndefined();
    expect(call.metric).not.toBe("none");
    expect(call.spoolAfter).toBeDefined();
    expect(call.spoolAfter!).toBeLessThanOrEqual(1);
    await verifyFallbackCapture(f, 7, runtime.home, call.wallMs);
  } finally { f.close(); }
});

test("#1076 host selection follows installed hooks, available clients and the resolved package", () => {
  const f = hookFixture();
  try {
    const opts = { cwd: f.cwd, env: f.env, native: () => {}, geminiVersion: "0.67.0" };
    const plan = planSetup("all", "preview", opts);
    const hosts: SetupTarget[] = ["claude", "codex", "gemini", "jcode", "kimi", "qwen"];
    const select = () => hookRuntimeTargets(plan, {}).sort();
    expect(select()).toEqual(hosts);
    const gemini = plan.actions.find(action => action.target === "gemini")!;
    gemini.hooks = []; // no-change reapply still targets BeforeAgent
    expect(select()).toEqual(hosts);
    plan.mode = "apply";
    gemini.lifecycle = "manual transcript ingest with amem ingest gemini";
    plan.actions.find(action => action.target === "kimi")!.available = false;
    expect(select()).toEqual(hosts.filter(host => host !== "gemini" && host !== "kimi"));
    plan.mode = "undo";
    expect(select()).toEqual(hosts);
    for (const context of [{ env: f.env }, { native: () => {} }, { entry: "different-entry" }])
      expect(hookRuntimeTargets(plan, context)).toEqual([]);
    plan.root = { path: f.root, version: "1.0.0" };
    expect(select()).toEqual([]);
  } finally { f.close(); }
});

test("#1076 unsupported and overridden setup contexts never promise a build", async () => {
  const previous = process.env.HOME;
  process.env.HOME = "relative-unusable-home";
  const spy = spyOn(runtime, "supportedRuntime").mockReturnValue(false);
  try {
    const preview = await runSetup("hook-runtime", "preview");
    expect(preview).toBe("This platform uses the Bun source hook.");
    expect(await runSetup("hook-runtime", "apply")).toBe(preview);
    expect(JSON.parse(await runSetup("hook-runtime", "apply", { json: true }))).toEqual({ hookRuntime: preview, hookRuntimeStatus: "source" });
  } finally { spy.mockRestore(); if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; }
  for (const mode of ["preview", "apply", "undo"] as const) {
    const { hookRuntime: message, hookRuntimeStatus } = JSON.parse(await runSetup("hook-runtime", mode, { env: {}, json: true }));
    expect(hookRuntimeStatus).toBe("unchanged");
    expect(message).toContain("not changed");
    expect(message).not.toContain("Build and verify");
  }
});

native("#1076 owner set survives no-op reapply, partial undo and a busy setup lock", () => {
  const f = fixture(realPath(join(import.meta.dir, ".."))), previous = process.env.HOME;
  process.env.HOME = f.home;
  const owners = () => readRuntime(f.dir)!.owners.sort();
  const lock = <T>(_dir: string, run: () => T) => run();
  try {
    const before = readFileSync(f.active, "utf8");
    expect(prepareHookRuntime(["plugin"], "preview", lock)).toEqual({ status: "reuse", message: expect.stringContaining("Reuse") });
    expect(readFileSync(f.active, "utf8")).toBe(before);
    expect(prepareHookRuntime(["codex"], "apply", () => { throw Error("private lock details"); })).toEqual({ status: "unavailable", message: expect.stringContaining("lock") });
    expect(owners()).toEqual(["plugin"]);
    for (const target of ["claude", "codex", "claude"])
      expect(prepareHookRuntime([target], "apply", lock)).toEqual({ status: "reuse", message: expect.stringContaining("current") });
    expect(owners()).toEqual(["claude", "codex", "plugin"]);
    expect(prepareHookRuntime(["claude"], "undo", lock)).toEqual({ status: "active", message: expect.stringContaining("Other targets") });
    expect(owners()).toEqual(["codex", "plugin"]);
    expect(f.eligible()).toBe(f.file);
    prepareHookRuntime(["plugin"], "undo", lock);
    expect(owners()).toEqual(["codex"]);
    expect(f.eligible()).toBe(f.file);
    expect(prepareHookRuntime(["codex"], "undo", lock)).toEqual({ status: "retired", message: expect.stringContaining("Retired") });
    expect(existsSync(f.file)).toBeFalse();
    expect(existsSync(f.active)).toBeFalse();
    expect(prepareHookRuntime(["codex"], "undo", lock).status).toBe("absent");
    expect(prepareHookRuntime(["codex"], "preview", lock).status).toBe("build");
  } finally { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; }
});

const RETRY_PASSED = "The first verification left an abandoned worker, so setup verified the same build once more.";
const RETRY_REFUSED = "Setup had already retried once after an abandoned worker.";
interface QualifyCall { image: string; stamp: string; scratch: string; seeded: boolean }
/** A real build in a temporary home over a previous generation. `step` stands in for each verification case; without it the shipped one runs. */
function retryRig(step?: (call: QualifyCall, calls: QualifyCall[]) => void) {
  const f = fixture(realPath(join(import.meta.dir, ".."))), previous = process.env.HOME; f.write({ fingerprint: "stale" });
  const receipt = readFileSync(f.active, "utf8"), calls: QualifyCall[] = [];
  const attempt: QualifyAttempt = (image, scratch, env, seeded) => {
    calls.push({ image, stamp: imageStamp(image), scratch, seeded });
    if (env.HOME !== scratch || env.TMPDIR !== scratch) throw Error("the case is not isolated in its own directory");
    step!(calls.at(-1)!, calls);
  };
  process.env.HOME = f.home;
  try {
    const outcome = prepareHookRuntime(["plugin"], "apply", (_dir, run) => run(), ...(step ? [attempt] : []));
    return { f, calls, outcome, names: readdirSync(f.dir).sort(), unchanged: readFileSync(f.active, "utf8") === receipt && existsSync(f.file) };
  } finally { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; }
}
const previousOnly = ["active.json", "hook-" + "1".repeat(32)];
const abandoned = (seeded: boolean) => new QualificationMetricError(seeded, "abandoned worker");

native("#1146 the shipped verification activates on the first attempt or after one retry", () => {
  const r = retryRig();
  const message = "Verified and activated the compiled hook.";
  expect([
    { status: "active", message },
    { status: "active", message: message + " " + RETRY_PASSED },
  ]).toContainEqual(r.outcome);
  expect(r.names).toEqual(["active.json", readRuntime(r.f.dir)!.image]);
}, 60_000);

native("#1146 a clean first attempt activates without a retry note", () => {
  const r = retryRig(() => {});
  expect(r.outcome).toEqual({ status: "active", message: "Verified and activated the compiled hook." });
  expect(r.calls.map(call => call.seeded)).toEqual([true, false]);
  expect(r.names).toEqual(["active.json", readRuntime(r.f.dir)!.image]);
}, 60_000);

for (const failing of [1, 2]) native(`#1146 an abandoned worker in case ${failing}, then a clean attempt, activates and reports the retry`, () => {
  let kept = false;
  const r = retryRig((call, calls) => {
    if (calls.length === failing) { writeFileSync(join(call.scratch, "first"), ""); throw abandoned(call.seeded); }
    if (calls.length === failing + 2) kept = existsSync(join(calls[0]!.scratch, "first")); // nothing of attempt 1 goes before attempt 2 ends
  });
  expect(r.outcome).toEqual({ status: "active", message: "Verified and activated the compiled hook. " + RETRY_PASSED });
  expect(r.calls.map(call => call.seeded)).toEqual([true, false].slice(0, failing).concat(true, false));
  expect(new Set(r.calls.map(call => call.image + call.stamp)).size).toBe(1);
  expect([...new Set(r.calls.map(call => call.scratch))]).toEqual([r.calls[0]!.scratch, r.calls.at(-1)!.scratch]);
  expect(r.calls.at(-1)!.scratch).not.toBe(r.calls[0]!.scratch);
  expect(kept).toBeTrue();
  expect(r.names).toEqual(["active.json", readRuntime(r.f.dir)!.image]);
}, 60_000);

const refusals: [string, (seeded: boolean) => Error][] = [
  ...(["missing", "unreadable", "invalid", "parent", "fallback", "wrong runtime", "capture drop"] as const).map(category =>
    [category, (seeded: boolean) => new QualificationMetricError(seeded, category)] as [string, (seeded: boolean) => Error]),
  ...["fixture init", "hook qualification process", "hook qualification spool", "hook verification"].map(reason =>
    [reason, () => runtime.runtimeError(reason)] as [string, () => Error]),
  ["an unexpected error", () => Error("private /path")],
];
for (const [name, error] of refusals) native(`#1146 ${name} refuses at once, and also after a retry`, () => {
  const once = retryRig(call => { throw error(call.seeded); });
  expect(once.calls).toHaveLength(1);
  expect(once.outcome.status).toBe("unavailable");
  expect(once.outcome.message).not.toContain(RETRY_REFUSED);
  const retried = retryRig((call, calls) => { throw calls.length === 1 ? abandoned(call.seeded) : error(call.seeded); });
  expect(retried.calls).toHaveLength(2);
  expect(retried.outcome).toEqual({ status: "unavailable", message: `${once.outcome.message} ${RETRY_REFUSED}` });
  expect(retried.outcome.message).not.toContain("private");
  for (const r of [once, retried]) { expect(r.unchanged).toBeTrue(); expect(r.names).toEqual(previousOnly); }
}, 60_000);

native("#1146 a second abandoned worker refuses, keeps the previous generation and is not retried again", () => {
  const r = retryRig(call => { throw abandoned(call.seeded); });
  expect(r.calls).toHaveLength(2);
  expect(r.outcome).toEqual({ status: "unavailable", message: expect.stringMatching(/Qualification \(seeded\): abandoned worker\. Setup had already retried once after an abandoned worker\.$/) });
  expect(r.unchanged).toBeTrue(); expect(r.names).toEqual(previousOnly);
}, 60_000);

native("#1146 a retry that cannot get its own directory refuses without claiming a second attempt", () => {
  const real = fs.mkdtempSync; let refusedDirectory = false;
  const restore = () => { fs.mkdtempSync = real; syncBuiltinESMExports(); };
  try {
    const r = retryRig(call => {
      fs.mkdtempSync = ((prefix: string) => { refusedDirectory = true; throw Object.assign(Error(`ENOSPC ${prefix}`), { code: "ENOSPC" }); }) as typeof real;
      syncBuiltinESMExports();
      throw abandoned(call.seeded);
    });
    expect(refusedDirectory).toBeTrue();
    expect(r.calls).toHaveLength(1);
    expect(r.outcome).toEqual({ status: "unavailable", message: "Compiled hook unavailable. Check permissions and free space in the private hook cache." });
    expect(r.unchanged).toBeTrue(); expect(r.names).toEqual(previousOnly);
  } finally { restore(); }
}, 60_000);

for (const passes of [true, false]) native(`#1146 a first directory that cannot be removed changes nothing else when the retry ${passes ? "passes" : "fails"}`, () => {
  let locked = "";
  const r = retryRig((call, calls) => {
    if (calls.length === 1) {
      locked = join(call.scratch, "locked"); mkdirSync(locked); writeFileSync(join(locked, "file"), ""); chmodSync(locked, 0o500);
      throw abandoned(call.seeded);
    }
    if (!passes) throw abandoned(call.seeded);
  });
  try {
    expect(existsSync(locked)).toBeTrue(); // the removal really failed
    expect(r.outcome.status).toBe(passes ? "active" : "unavailable");
    expect(r.outcome.message).toEndWith(passes ? RETRY_PASSED : RETRY_REFUSED);
    expect(r.names.filter(name => name.startsWith("build-"))).toEqual([basename(r.calls[0]!.scratch)]);
    expect(r.names.filter(name => name.startsWith("hook-"))).toEqual([passes ? readRuntime(r.f.dir)!.image : previousOnly[1]!]);
    expect(r.unchanged).toBe(!passes);
  } finally { chmodSync(locked, 0o700); }
}, 60_000);

native("#1076 setup reports the unsafe location or foreign receipt without disclosing it", async () => {
  const f = fixture(realPath(join(import.meta.dir, ".."))), previous = process.env.HOME;
  process.env.HOME = f.home;
  try {
    for (const mode of ["preview", "apply"] as const) {
      chmodSync(f.home, 0o770);
      const result = await runSetup("hook-runtime", mode);
      expect(result).toContain("HOME");
      expect(result).not.toContain(f.home);
      chmodSync(f.home, 0o700);
      f.write({ root: join(f.home, "private-name") });
      const foreign = await runSetup("hook-runtime", mode);
      expect(foreign).toContain("another installation");
      expect(foreign).not.toContain("private-name");
      expect(existsSync(f.file)).toBeTrue();
    }
  } finally { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; }
});

const qualificationCases = [
  ["missing metric", "unavailable", "Qualification (fresh): missing."],
  ["invalid metric", "unavailable", "Qualification (fresh): invalid."],
  ["parent", "unavailable", "Qualification (fresh): parent."],
  ["fallback", "unavailable", "Qualification (fresh): fallback."],
  ["queued", "active", "Verified and activated"],
  ["lost", "unavailable", "expected rows"],
  ["duplicate", "unavailable", "expected rows"],
  ["extra pending", "unavailable", "spool could not be verified"],
  ["wrong runtime", "unavailable", "Qualification (fresh): wrong runtime."],
  ["abandoned", "unavailable", "Qualification (fresh): abandoned worker. " + RETRY_REFUSED],
  ["abandoned diagnostic", "unavailable", "Qualification (fresh): abandoned worker. " + RETRY_REFUSED],
  ["abandoned pending", "unavailable", "Qualification (fresh): abandoned worker. " + RETRY_REFUSED],
  ["abandoned once", "active", "Verified and activated the compiled hook. " + RETRY_PASSED],
  ["drop", "unavailable", "Qualification (fresh): capture drop."],
  ["nonzero", "unavailable", "did not exit cleanly"],
  ["output", "unavailable", "did not exit cleanly"],
  ["crash", "unavailable", "did not exit cleanly"],
] as const;
for (const [outcome, status, message] of qualificationCases) native(`#1076 qualify a fresh capture with outcome ${outcome}`, () => {
  const diagnostic = outcome === "abandoned diagnostic" || outcome === "abandoned pending";
  const f = fixture(realPath(join(import.meta.dir, "..")));
  unlinkSync(f.active);
  unlinkSync(f.file);
  // Stub only the compiler and its image. Exercise setup's real isolated stores,
  // seed verification and publication without invoking a compiler in a unit test.
  const preload = join(f.home, "qualify.ts"), evidence = join(f.home, "attempts");
  const queue = join(f.home, "queue.ts");
  writeFileSync(queue, `import { stageHookCapture } from ${JSON.stringify(join(f.root, "src/hook-spool.ts"))};
const cwd = process.cwd(), input = JSON.parse(await Bun.stdin.text());
if (!await stageHookCapture("PreToolUse", input, { base: process.env.AMEM_HOME, cwd })) process.exit(1);`);
  writeFileSync(preload, `import { writeFileSync, appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CaptureStore } from ${JSON.stringify(join(f.root, "src/memory/capture.ts"))};
import { memoryProjectKey } from ${JSON.stringify(join(f.root, "src/memory/project.ts"))};
const spawn = Bun.spawnSync.bind(Bun);
let image;
Bun.spawnSync = (args, opts) => {
  if (Array.isArray(args) && args.includes("--compile")) {
    image = args[args.indexOf("--outfile") + 1];
    writeFileSync(image, "test only");
  } else if (image && args[0] === image) {
    const base = opts.env.AMEM_HOME, cwd = opts.cwd, seeded = existsSync(join(base, "machine.json"));
    appendFileSync(${JSON.stringify(evidence)}, seeded ? "seed" : "fresh");
    const once = ${JSON.stringify(outcome === "abandoned once")}, again = readFileSync(${JSON.stringify(evidence)}, "utf8") === "seedfreshseedfresh";
    const scenario = seeded || once && again ? "immediate" : once ? "abandoned" : ${JSON.stringify(outcome)};
    if (opts.env.AMEM_REAP_DIAGNOSTIC !== ${diagnostic ? '"1"' : 'undefined'}) throw Error("unexpected diagnostic switch");
    const empty = Buffer.alloc(0);
    if (scenario === "nonzero" || scenario === "crash" || scenario === "output")
      return {exitCode:scenario === "nonzero" ? 1 : 0, signalCode:scenario === "crash" ? "SIGKILL" : null,
        stdout:scenario === "output" ? Buffer.from("fixture output") : empty, stderr:empty};
    if (scenario === "missing metric") return {exitCode:0, stdout:empty, stderr:empty};
    mkdirSync(base, { recursive: true });
    if (scenario === "queued" || scenario === "extra pending" || scenario === "abandoned pending") {
      for (let i = 0; i < (scenario === "extra pending" ? 2 : 1); i++) {
        const queued = spawn([process.execPath, ${JSON.stringify(queue)}], opts);
        if (queued.exitCode !== 0) throw new Error(queued.stderr.toString());
      }
    } else if (scenario === "immediate" || scenario === "duplicate" || scenario === "abandoned diagnostic" && !again) {
      const project = memoryProjectKey(cwd, { repositoryIsolation: true });
      const store = new CaptureStore({ memoryDir:base, project, cwd });
      try {
        for (let i = 0; i < (scenario === "duplicate" ? 2 : 1); i++)
          store.append({project, agent:"claude", event:"PreToolUse", excerpt:"echo 0\\naot 0"});
      } finally { store.close(); }
    }
    writeFileSync(join(base, "metrics.jsonl"), scenario === "invalid metric" ? "private-fixture-input" : JSON.stringify({hookRuntime:scenario === "wrong runtime" ? "private-fixture-input" : ["parent", "fallback"].includes(scenario) ? scenario : "pair",
      ...(scenario.startsWith("abandoned") ? {abandonedChildren:1, workerReapEvidence:[{
        pid: 2100000000 + Number(again), groupKill: true, signature: again ? undefined : "d".repeat(64), private: "private-fixture-input"
      }]} : {}), ...(scenario === "drop" ? {captureDrops:1} : {})}));
  } else if (Array.isArray(args) && args.includes("--eval")) {
    if (!existsSync(${JSON.stringify(join(f.dir, "setup.lock"))})) throw new Error("recovery ran outside the setup lock");
    appendFileSync(${JSON.stringify(evidence)}, "drain");
    return spawn(args, opts);
  } else return spawn(args, opts);
  return {exitCode:0, stdout:Buffer.alloc(0), stderr:Buffer.alloc(0)};
};`);
  const result = Bun.spawnSync([process.execPath, "--smol", "--preload", preload, join(f.root, "bin/amem.js"), "setup", "hook-runtime", "--apply", "--json"],
    { cwd: f.home, env: { HOME: f.home, AMEM_REAP_DIAGNOSTIC: "1", ...(diagnostic ? { AMEM_QUALIFICATION_DIAGNOSTIC: "1" } : {}), PATH: process.env.PATH, TMPDIR: f.home, AMEM_HOME: join(f.home, "memory") }, stdout: "pipe", stderr: "pipe", timeout: 8000 });
  expect(result.exitCode).toBe(0);
  expect(readFileSync(evidence, "utf8")).toBe(outcome === "queued" ? "seedfreshdrain" : outcome.startsWith("abandoned") ? "seedfreshseedfresh" : "seedfresh"); // only an abandoned worker is verified twice
  expect(existsSync(join(f.home, "memory"))).toBeFalse();
  if (diagnostic) {
    const raw = result.stderr.toString();
    for (const secret of [f.home, "d".repeat(64), "private-fixture-input", "echo 0", "aot-PreToolUse"]) expect(raw).not.toContain(secret);
    const records = qualificationLog(raw);
    expect(records).toEqual([
      { attempt: 1, fixture: "fresh", pid: 2100000000, exit: "exited", observedAfterHookReturnMs: expect.any(Number),
        limitMs: 200, capture: outcome === "abandoned pending" ? "pending" : "stored" },
      { attempt: 2, fixture: "fresh", pid: 2100000001, exit: "unknown", observedAfterHookReturnMs: null,
        limitMs: 200, capture: outcome === "abandoned pending" ? "pending" : "missing" },
    ]);
    expect(records[0]!.observedAfterHookReturnMs).toBeLessThanOrEqual(200);
  } else expect(result.stderr.toString()).toBe("");
  const report = JSON.parse(result.stdout.toString());
  expect(report.hookRuntimeStatus).toBe(status);
  expect(report.hookRuntime).toContain(message);
  expect(report.hookRuntime).not.toContain("private-fixture-input");
  if (message.startsWith("Qualification")) expect(report.hookRuntime).toContain("The first capture metric did not confirm a compiled pair with no dropped captures or abandoned workers. Check the local Bun install and storage latency.");
  expect(existsSync(f.active)).toBe(status === "active");
  expect(!!f.eligible()).toBe(status === "active");
});

test("#1146 SessionStart records an omitted context independently of recap display", () => {
  const f = hookFixture();
  try {
    for (const host of [undefined, "codex"] as const) {
      for (const deadline of [1, 2000]) {
        const result = f.runFunctional("SessionStart", { source: "startup" }, {}, deadline, host);
        expect(result.exitCode).toBe(0);
        const metric = JSON.parse(readFileSync(join(f.base, "metrics.jsonl"), "utf8").trim().split("\n").at(-1)!);
        expect(metric.recapSkip).toBe("off");
        expect(result.stdout.length === 0).toBe(deadline === 1);
        const reason = deadline === 1 ? "deadline" : undefined;
        expect(metric.sessionStartOmission).toBe(reason);
        expect(hostCallDiagnostics("SessionStart", metric, 1, result.stdout).sessionStartOmission).toBe(reason);
      }
    }
  } finally { f.close(); }
});

test("#1146 diagnostics accept only fixed reasons for silent SessionStart calls", () => {
  for (const sessionStartOmission of ["deadline", "policy", "error", "unavailable"] as const) {
    const metric = { sessionStartOmission };
    expect(omissionDiagnostic("SessionStart", metric, 0).sessionStartOmission).toBe(sessionStartOmission);
    expect(omissionDiagnostic("SessionStart", metric, 1)).toEqual({});
    expect(omissionDiagnostic("Stop", metric, 0)).toEqual({});
  }
  expect(omissionDiagnostic("SessionStart", { wallMs: 200, recapSkip: "deadline" }, 0)).toEqual({});
  expect(omissionDiagnostic("SessionStart", { sessionStartOmission: "private" }, 0)).toEqual({});
});

const sessionSeed = comparableRow({ project: "project@<hex8>", paths: [], agent: "fixture", event: "PostToolUse",
  excerpt: "p3 public capture fixture", tool: null, status: null });
const sessionCache = ["hook-project", "hook-project/<hex64>.json"];
function sessionCall(arm: "compiled" | "jit", empty: boolean): CallResult {
  const stdout = empty ? "" : JSON.stringify({ hookSpecificOutput: { additionalContext: "p3-work-marker" } });
  return { arm, run: 0, event: "SessionStart", exit: 0, signal: null, masked: { stdout, stderr: "" },
    stdoutBytes: stdout.length, wallMs: 150, handlerMs: 125, rssMB: 31, home: empty ? [] : sessionCache, rows: [sessionSeed],
    spoolAfter: 1, ownRow: "none", transpilerFiles: 0, outcome: "complete", metric: "[]",
    ...(arm === "compiled" && { hookRuntime: "parent" }), ...(empty && { sessionStartOmission: "deadline" }) };
}

for (const arm of ["compiled", "jit"] as const) {
  test("#1146 seeded SessionStart requires a clean deadline and limits " + arm, async () => {
    const replace = sessionStartCell("seeded"), empty = sessionCall(arm, true), good = sessionCall(arm, false);
    const compare = (row: CallResult) => seededDifference("SessionStart", 0,
      arm === "jit" ? row : sessionCall("jit", false), arm === "compiled" ? row : sessionCall("compiled", false));
    const unexpected = async (): Promise<never> => { throw new Error("unexpected replacement"); };
    for (const patch of [{ run: -1 }, { exit: 1 }, { signal: "SIGTERM" }, { rows: [] }, { spoolAfter: 0 },
      { metric: "none" }, { metric: '[["captureDrops",1]]' }, { metric: '[["abandonedChildren",1]]' },
      { masked: { stdout: "", stderr: "error" } }, { event: "Stop" }]) {
      const row = { ...empty, ...patch };
      expect(await replace(arm, row, unexpected)).toBe(row);
    }
    for (const sessionStartOmission of [undefined, "unavailable", "policy", "error"] as const)
      expect(compare(await replace(arm, { ...empty, sessionStartOmission }, unexpected))).toBeDefined();
    expect(compare(await replace(arm, empty, async () => good))).toBeUndefined();
    expect(compare(await replace(arm, empty, unexpected))).toBeDefined();
    expect(compare(await sessionStartCell("seeded")(arm, empty, async () => empty))).toBeDefined();
  });

  test("#1146 host SessionStart limits " + arm + " independently per host", async () => {
    const view = { exit: 0, signal: null, stdout: "", stderr: "", paths: [], spool: 0, rows: [sessionSeed] };
    const metric = { wallMs: 120, rssMB: 31, sessionStartOmission: "deadline", hookRuntime: arm === "compiled" ? "parent" : undefined };
    const empty = { view, metric, wallMs: 145 }, good = { ...empty, view: { ...view, stdout: "p3-work-marker" } };
    const replace = sessionStartCell("codex");
    const unexpected = async (): Promise<never> => { throw new Error("unexpected host replacement"); };
    for (const patch of [{ sessionStartOmission: undefined }, { sessionStartOmission: "error" },
      { abandonedChildren: 1 }, { captureDrops: 1 }])
      expect((await replace(arm, { ...empty, metric: { ...metric, ...patch } }, unexpected)).view.stdout).toBe("");
    for (const patch of [{ exit: 1 }, { signal: "SIGTERM" }, { stderr: "error" }, { rows: null }, { spool: 1 }])
      expect((await replace(arm, { ...empty, view: { ...view, ...patch } }, unexpected)).view.stdout).toBe("");
    expect(await replace(arm, empty, async () => good)).toBe(good);
    expect(await replace(arm, empty, unexpected)).toBe(empty);
    expect(await sessionStartCell("kimi")(arm, empty, async () => empty)).toBe(empty);
    expect(await sessionStartCell("qwen")(arm, empty, async () => good)).toBe(good);
  });
}

test("#1093 and #1146 share one JIT host retake in either order", async () => {
  const call = (stdout: string) => ({
    view: { exit: 0, signal: null, stdout, stderr: "", paths: [], spool: 0, rows: [sessionSeed] },
    metric: { wallMs: 125, sessionStartOmission: stdout ? undefined : "deadline" }, wallMs: 145,
  });
  const exhausted = call(sessionOutput(partialHeader("work"))), empty = call("");
  for (const [first, second] of [[exhausted, empty], [empty, exhausted]] as const) {
    const replace = sessionStartCell("codex");
    let retakes = 0;
    const take = async () => ++retakes === 1 ? second : call("p3-work-marker");
    const observed = await replace("jit", first, take);
    expect(observed).toBe(second);
    expect(await replace("jit", observed, take)).toBe(second);
    expect(retakes).toBe(1);
  }
});

function sessionOutput(additionalContext: string) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } });
}
function partialHeader(section: "work" | "curated" | "capture" | "repo", reason = "deadline exhausted; use amem_brief") {
  return briefHeader({ work: "complete", curated: "complete", capture: "complete", [section]: "unavailable" }, { [section]: reason });
}

for (const arm of ["compiled", "jit"] as const) {
  const good = sessionCall(arm, false), empty = sessionCall(arm, true);
  const partial = (stdout: string) => ({ ...good, stdoutBytes: Buffer.byteLength(stdout), masked: { stdout, stderr: "" } });
  const unexpected = async (): Promise<never> => { throw Error("unexpected SessionStart retake"); };
  const compare = (row: CallResult) => seededDifference("SessionStart", 0,
    arm === "jit" ? row : sessionCall("jit", false), arm === "compiled" ? row : sessionCall("compiled", false));

  test("#1146 only the SessionStart coverage header qualifies for " + arm, async () => {
    const replace = sessionStartCell("seeded 0");
    const header = partialHeader("work");
    for (const stdout of [sessionOutput(partialHeader("work", "lock busy")), sessionOutput(partialHeader("work", "deadline exhausted later")),
      sessionOutput(briefHeader({ work: "unavailable", curated: "complete", capture: "complete" })),
      sessionOutput("memory entry\n" + header), sessionOutput(partialHeader("work", "read unavailable") + "\n" + header),
      JSON.stringify({ systemMessage: header }), "work: deadline exhausted"]) {
      expect(compare(await replace(arm, partial(stdout), unexpected))).toBeDefined();
    }
    const row = partial(sessionOutput(header));
    for (const patch of [{ exit: 1 }, { signal: "SIGTERM" }, { run: -1 }, { event: "Stop" }, { rows: [] },
      { rows: [sessionSeed, sessionSeed] }, { rows: ["wrong"] }, { spoolAfter: 0 }, { metric: "none" },
      { metric: '[["captureDrops",1]]' }, { metric: '[["abandonedChildren",1]]' }, { hookRuntime: "pair" },
      { masked: { ...row.masked, stderr: "error" } }, { outcome: "unfinished" as const }, ...(arm === "compiled" ? [{ rssMB: 150 }] : [])]) {
      const bad = { ...row, ...patch };
      expect(await replace(arm, bad, unexpected)).toBe(bad);
    }
    for (const section of ["work", "curated", "capture", "repo"] as const) {
      const original = partial(sessionOutput(RECORD_INSTRUCTION + "\n" + partialHeader(section)));
      const cell = sessionStartCell("seeded 0");
      expect(await cell(arm, original, async () => good)).toBe(good);
      expect(compare(await cell(arm, empty, unexpected))).toBeDefined();
    }
    expect(compare(await replace(arm, empty, async () => row))).toBeDefined();
    expect(compare(await replace(arm, row, unexpected))).toBeDefined();
    const mismatch = partial(sessionOutput("p3-work-marker changed"));
    expect(compare(await sessionStartCell("seeded 0")(arm, row, async () => mismatch))).toBeDefined();
  });

  test("#1146 host SessionStart partial and empty share a clean allowance for " + arm, async () => {
    const view = { exit: 0, signal: null, stdout: sessionOutput(partialHeader("work")), stderr: "", paths: [], spool: 0, rows: [sessionSeed] };
    const metric = { wallMs: 110, rssMB: 31, hookRuntime: arm === "compiled" ? "parent" : undefined };
    const row = { view, metric, wallMs: 125 }, silent = { ...row, view: { ...view, stdout: "" }, metric: { ...metric, sessionStartOmission: "deadline" } };
    const cell = sessionStartCell("codex");
    for (const patch of [{ rows: [] }, { rows: [sessionSeed, sessionSeed] }, { exit: 1 }, { signal: "SIGTERM" },
      { stderr: "error" }, { spool: 1 }, { stdout: sessionOutput("entry: work: deadline exhausted") }]) {
      const bad = { ...row, view: { ...view, ...patch } };
      expect(await cell(arm, bad, unexpected)).toBe(bad);
    }
    for (const patch of [{ abandonedChildren: 1 }, { captureDrops: 1 }, { hookRuntime: "pair" }, ...(arm === "compiled" ? [{ rssMB: 150 }] : [])]) {
      const bad = { ...row, metric: { ...metric, ...patch } };
      expect(await cell(arm, bad, unexpected)).toBe(bad);
    }
    expect(await cell(arm, row, async () => silent)).toBe(silent);
    expect(await cell(arm, silent, unexpected)).toBe(silent);
  });
}

const cacheProblems = (logs: { mock: { calls: unknown[][] } }): string[] =>
  logs.mock.calls.map(([line]) => JSON.parse(String(line))).findLast(row => row.kind === "comparison")
    .incomplete.filter((line: string) => line.includes("roject cache") || line.includes("projectCacheSkip"));

test("#1232 diagnostics accept only the exact recorded cache skip of a SessionStart", () => {
  const skip = { projectCacheSkip: "deadline" as const };
  expect(cacheSkipDiagnostic("SessionStart", skip)).toEqual(skip);
  expect(hostCallDiagnostics("SessionStart", skip, 1, Buffer.from("brief"))).toMatchObject(skip);
  expect(cacheSkipDiagnostic("Stop", skip)).toEqual({});
  for (const metric of [undefined, {}, { projectCacheSkip: "private" }, { projectCacheSkip: true }, { recapSkip: "deadline", wallMs: 200 }])
    expect(cacheSkipDiagnostic("SessionStart", metric)).toEqual({});
});

for (const arm of ["compiled", "jit"] as const) {
  const cached = [...sessionCache, "roots.jsonl"], other = arm === "jit" ? "compiled" : "jit";
  const full = (side: "compiled" | "jit"): CallResult => ({ ...sessionCall(side, false), home: cached });
  const skipped = (side: "compiled" | "jit"): CallResult => ({ ...full(side), home: ["hook-project", "roots.jsonl"], projectCacheSkip: "deadline" });
  const unexpected = async (): Promise<never> => { throw Error("unexpected SessionStart retake"); };
  const compare = (row: CallResult, other?: CallResult) => arm === "jit"
    ? seededDifference("SessionStart", 0, row, other ?? full("compiled")) : seededDifference("SessionStart", 0, other ?? full("jit"), row);

  test("#1232 a recorded project cache skip is repeated once for " + arm, async () => {
    const good = full(arm), skip = skipped(arm), logs = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(compare(good)).toBeUndefined();
      const cell = sessionStartCell("seeded 0");
      expect(await cell(arm, skip, async () => good)).toBe(good);
      const event = logs.mock.calls.map(([line]) => JSON.parse(line)).find(row => row.kind === "session-start-replacement");
      expect(event).toMatchObject({ arm, reason: "project-cache-skip", form: "cache-skip" });
      expect(event).not.toHaveProperty("changed");
      // The allowance is shared with the empty and partial forms, in either order.
      expect(compare(await cell(arm, skip, unexpected))).toBeDefined();
      expect(compare(await cell(arm, sessionCall(arm, true), unexpected))).toBeDefined();
      const used = sessionStartCell("seeded 0");
      expect(await used(arm, sessionCall(arm, true), async () => skip)).toBe(skip);
      expect(compare(await used(arm, skip, unexpected))).toBeDefined();
      // A second skip fails, also when the other arm skipped and every file matches.
      const again = await sessionStartCell("seeded 0")(arm, skip, async () => skip);
      expect(compare(again)).toBeDefined();
      expect(compare(again, skipped(other))).toBeDefined();
      expect(cacheProblems(logs)).toEqual(["compiled", "jit"].map(side => `${side} call records projectCacheSkip ` + (side === arm
        ? `even after a repeat; see the session-start-replacement event for arm ${arm}` : "and did not qualify for a repeat")));
    } finally { logs.mockRestore(); }
  });

  test("#1232 a missing cache file, a dirty call or changed output stays a failure for " + arm, async () => {
    const good = full(arm), skip = skipped(arm), logs = spyOn(console, "log").mockImplementation(() => {});
    try {
      const silent = { ...skip, projectCacheSkip: undefined };
      expect(await sessionStartCell("seeded 0")(arm, silent, unexpected)).toBe(silent);
      expect(compare(silent)).toBeDefined();
      // Equal inventories do not excuse two arms that both lack the file for no recorded reason.
      const uncached = (side: "compiled" | "jit") => ({ ...full(side), home: ["hook-project", "roots.jsonl"] });
      expect(compare(uncached(arm), uncached(other))).toBeDefined();
      expect(cacheProblems(logs)).toEqual(["compiled", "jit"].map(side => `${side} call has no project cache file and recorded no projectCacheSkip. Check src/hook-project-cache.ts.`));
      expect(compare(await sessionStartCell("seeded 0")(arm, skip, async () => uncached(arm)), uncached(other))).toBeDefined();
      for (const patch of [{ exit: 1 }, { signal: "SIGTERM" }, { rows: [] }, { spoolAfter: 0 }, { metric: "none" },
        { metric: '[["captureDrops",1]]' }, { hookRuntime: "pair" }, { event: "Stop" }, { masked: { ...skip.masked, stderr: "error" } }]) {
        const bad = { ...skip, ...patch };
        expect(await sessionStartCell("seeded 0")(arm, bad, unexpected)).toBe(bad);
      }
      // A deadline that cut the brief explains the missing file by itself.
      expect(compare({ ...sessionCall(arm, true), home: [] })).toBeDefined();
      expect(cacheProblems(logs)).toEqual([]);
      const stdout = sessionOutput("p3-work-marker changed");
      // The skip explains only the cache entries. The original stands when anything else differs.
      const cases: [CallResult, CallResult, string][] = [
        [skip, { ...good, masked: { stdout, stderr: "" }, stdoutBytes: stdout.length }, "stdout"],
        [{ ...skip, home: ["hook-project"] }, good, "home paths"],
        [{ ...skip, home: [...skip.home!, "unexpected"] }, good, "home paths"],
        [skip, { ...good, rows: [sessionSeed, "extra"] }, "capture rows"],
        [{ ...skip, home: cached }, good, "project cache entries"],
        [skip, { ...good, home: ["roots.jsonl"] }, "project cache entries"],
        [skip, { ...good, home: [...sessionCache, sessionCache[1]!, "roots.jsonl"] }, "project cache entries"],
      ];
      for (const [first, next, changed] of cases) {
        const kept = await sessionStartCell("seeded 0")(arm, first, async () => next);
        expect(kept).toBe(first);
        expect(logs.mock.calls.map(([line]) => JSON.parse(line)).findLast(row => row.kind === "session-start-replacement")).toMatchObject({ arm, changed: [changed] });
        expect(compare(kept)).toBeDefined();
        expect(cacheProblems(logs)).toEqual([`${arm} call skipped its project cache and its repeat changed ${changed}; see the session-start-replacement event for arm ${arm}`]);
      }
    } finally { logs.mockRestore(); }
  });
}

test("#1146 each seeded comparison has its own SessionStart replacements per arm", async () => {
  const takes: string[] = [];
  for (const run of [0, 1, 2]) {
    const original = (arm: "compiled" | "jit") => ({ ...sessionCall(arm, true), run });
    const [candidate, reference] = await seededSessionStart(run, original("compiled"), original("jit"), async arm => {
      takes.push(`${arm} ${run}`);
      return { ...sessionCall(arm, false), run };
    });
    expect(seededDifference("SessionStart", run, reference, candidate)).toBeUndefined();
  }
  expect(takes).toEqual(["compiled 0", "jit 0", "compiled 1", "jit 1", "compiled 2", "jit 2"]);
  const stdout = sessionOutput(partialHeader("curated") + "\np3-work-marker");
  const [candidate, reference] = await seededSessionStart(0, sessionCall("compiled", true), sessionCall("jit", true),
    async arm => ({ ...sessionCall(arm, false), masked: { stdout, stderr: "" }, stdoutBytes: stdout.length }));
  expect(seededDifference("SessionStart", 0, reference, candidate)).toBeDefined();
});

for (const arm of ["compiled", "jit"] as const) {
  const cached = [...sessionCache, "roots.jsonl"], other = arm === "jit" ? "compiled" : "jit";
  const good: CallResult = { ...sessionCall(arm, false), home: cached }, empty = sessionCall(arm, true);
  const skip: CallResult = { ...good, home: ["hook-project", "roots.jsonl"], projectCacheSkip: "deadline" };
  const output = (stdout: string) => ({ ...good, masked: { stdout, stderr: "" }, stdoutBytes: stdout.length });
  const partial = output(sessionOutput(partialHeader("work")));
  // Take the listed repeats in order. An unlisted repeat fails the test.
  const settle = async (first: CallResult, repeats: CallResult[], warnings: string[] = []) => {
    const left = [...repeats], whole: CallResult = { ...sessionCall(other, false), home: cached };
    const [candidate, reference] = await seededSessionStart(0, arm === "compiled" ? first : whole, arm === "jit" ? first : whole, async taken => {
      expect(taken).toBe(arm);
      const next = left.shift();
      if (!next) throw Error("unexpected SessionStart retake");
      return next;
    }, warnings);
    expect(left).toEqual([]);
    return { kept: arm === "compiled" ? candidate : reference, error: seededDifference("SessionStart", 0, reference, candidate) };
  };

  test("#1146 a seeded SessionStart is repeated up to the limit for " + arm, async () => {
    const logs = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(SEEDED_REPEATS).toBe(3);
      const warnings: string[] = [];
      expect(await settle(empty, [partial, skip, good], warnings)).toEqual({ kept: good, error: undefined });
      // 150 ms is under the 300 ms wall target. Each replaced compiled call still warns.
      expect(warnings).toEqual(arm === "jit" ? [] : ["deadline (empty), repeat 1", "deadline (partial), repeat 2", "project-cache-skip (cache-skip), repeat 3"]
        .map(text => `compiled seeded 0 SessionStart replaced for ${text} of 3: call took 150.00 ms, handler 125.00 ms`));
      const events = logs.mock.calls.map(([line]) => JSON.parse(line)).filter(row => row.kind === "session-start-replacement");
      expect(events.map(row => [row.form, row.counts[arm], row.limit])).toEqual([["empty", 1, 3], ["partial", 2, 3], ["cache-skip", 3, 3]]);
      for (const last of [empty, partial, skip]) expect((await settle(empty, [empty, empty, last])).error).toBeDefined();
      // The last call is compared strictly.
      expect((await settle(empty, [empty, output(sessionOutput("p3-work-marker changed"))])).error).toBeDefined();
    } finally { logs.mockRestore(); }
  });

  test("#1146 a repeat without a clean recorded deadline ends the repeats and fails for " + arm, async () => {
    for (const patch of [{ sessionStartOmission: undefined }, { sessionStartOmission: "error" as const }, { exit: 1 }, { signal: "SIGTERM" },
      { rows: [] }, { rows: [sessionSeed, sessionSeed] }, { metric: '[["captureDrops",1]]' }, { masked: { stdout: "", stderr: "error" } }]) {
      const bad = { ...empty, ...patch }, { kept, error } = await settle(empty, [bad]);
      expect(kept).toBe(bad);
      expect(error).toBeDefined();
    }
  });

  test("#1232 a project cache skip is compared with the last repeat for " + arm, async () => {
    const logs = spyOn(console, "log").mockImplementation(() => {});
    try {
      // An omitted repeat differs from the skip, but it is not the last one.
      expect(await settle(skip, [empty, good])).toEqual({ kept: good, error: undefined });
      const changed = output(sessionOutput("p3-work-marker changed"));
      const late = await settle(skip, [empty, changed]);
      expect(late.kept).toBe(skip);
      expect(late.error).toBeDefined();
      expect(cacheProblems(logs)).toEqual([`${arm} call skipped its project cache and its repeat changed stdout; see the session-start-replacement event for arm ${arm}`]);
      // The log names the skipped call that the repeat disagrees with, not only the call it replaced.
      logs.mockClear();
      await settle(empty, [skip, empty, good]);
      expect(logs.mock.calls.map(([line]) => JSON.parse(line)).filter(row => row.kind === "session-start-replacement")
        .map(row => [row.form, row.changedFrom, row.changed])).toEqual([["empty", undefined, undefined], ["cache-skip", 1, expect.arrayContaining(["stdout"])], ["empty", undefined, undefined]]);
      // A skip that also lost its brief is an omission. Its output and files are not compared.
      for (const cut of [empty, partial]) {
        const both = { ...cut, home: ["extra", "roots.jsonl"], projectCacheSkip: "deadline" as const };
        expect(await settle(both, [good])).toEqual({ kept: good, error: undefined });
        expect(await settle(empty, [both, good])).toEqual({ kept: good, error: undefined });
      }
      expect((await settle({ ...skip, home: ["extra", "roots.jsonl"] }, [good])).error).toBeDefined();
      // A later skip can disagree with the last repeat even when the first one agrees.
      const middle = { ...skip, masked: changed.masked, stdoutBytes: changed.stdoutBytes };
      expect((await settle(skip, [middle, good])).kept).toBe(middle);
      // At the limit, a skip followed only by omissions stands and fails.
      const spent = await settle(skip, [empty, empty, empty]);
      expect(spent.kept).toBe(skip);
      expect(spent.error).toBeDefined();
    } finally { logs.mockRestore(); }
  });
}
