import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fingerprint, hash, imageStamp, protocol, readRuntime, resolveHookRuntime, runtimeDirectory, supportedRuntime } from "../src/hook-runtime.ts";
import { realPath } from "../src/memory/platform.ts";
import { readHookSpoolStatus } from "../src/hook-spool.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { runArm } from "../scripts/measure-hook-aot.ts";

const homes: string[] = [];
afterEach(() => { for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const native = test.skipIf(!supportedRuntime());

// This is deliberately not an executable format. A real failed exec must still leave
// stdin unread for exactly one source call. Never build or register on the user's HOME.
function fixture(install?: string) {
  const home = realPath(mkdtempSync(join(tmpdir(), "amem-runtime-")));
  homes.push(home);
  const root = install ?? join(home, "install"), dir = runtimeDirectory(home, root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const inputs = ["src", "src/hook-entry.ts", "src/session-brief-worker.ts", "bin", "bin/amem.js", "package.json"];
  if (!install) {
    mkdirSync(root);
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

test("#1076 the runtime is optional and native only on the two qualified OS/arch pairs", () => {
  expect(supportedRuntime("darwin", "arm64")).toBeTrue();
  expect(supportedRuntime("linux", "x64")).toBeTrue();
  expect(supportedRuntime("linux", "arm64")).toBeFalse();
  expect(supportedRuntime("darwin", "x64")).toBeFalse();
  expect(supportedRuntime("win32", "x64")).toBeFalse();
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

native.each(["ENOEXEC", "EACCES"])("#1076 %s before intake preserves stdin, uses JIT once and emits no warning or host decision", async code => {
  const install = realPath(join(import.meta.dir, "..")), runtime = fixture(install), f = hookFixture();
  try {
    expect(runtime.eligible()).toBe(runtime.file);
    await f.seed();
    const preload = join(runtime.home, "attempt.ts"), observed = join(runtime.home, "exec-error");
    // Revoke execute permission *after* validation to exercise the real failed exec,
    // not just the launcher's much earlier eligibility check.
    writeFileSync(preload, `import { appendFileSync, chmodSync } from "node:fs";
const exec = process.execve;
process.execve = (image, args, env) => {
  if (${code === "EACCES"}) chmodSync(image, 0o600);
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
    // A source deadline may defer its one receipt. Either way, exactly one was published.
    const spool = readHookSpoolStatus(f.base);
    expect(spool.complete).toBeTrue();
    expect(call.rows.length + spool.active.files + spool.reserve.files).toBe(2);
    if (!call.spoolAfter) expect(call.ownRow).toBe("exactly-one");
  } finally { f.close(); }
});
