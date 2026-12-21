import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveCompiledPair } from "../src/compiled-pair.ts";
import { realPath } from "../src/memory/platform.ts";
import { suiteWriterReceipt } from "../src/setup-suite-wiring.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const store = realPath(mkdtempSync(join(tmpdir(), "pair with ' quote ")));
  roots.push(store);
  const version = "1.2.3", install = join(store, "pkgs/amem", version);
  const relative = "node_modules/@staix/agent-mem", root = join(install, relative);
  const binary = "compiled/nested/amem", image = join(install, binary), entry = join(root, "bin/amem.js");
  const receipt = { version, source: "npm", tree_sha256: "a".repeat(64), compiled_sha256: "b".repeat(64),
    resolved_versions: { [relative]: version }, binaries: { amem: binary } };
  const put = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { mode: 0o700 });
  };
  const update = (changes: object) => put(join(install, ".suite.json"), JSON.stringify({ ...receipt, ...changes }));
  put(join(store, "bin/.asuite-launcher"), "");
  put(image, "");
  put(entry, "");
  put(join(root, "package.json"), JSON.stringify({ version }));
  update({});
  return { store, version, image, entry, root, update, inspect: () => resolveCompiledPair(image, version) };
}

test("pair follows the running image across a current switch and preserves npm writer checks", () => {
  const f = fixture(), alias = join(f.store, "amem");
  symlinkSync(f.image, alias);
  symlinkSync("9.9.9", join(f.store, "pkgs/amem/current"));
  expect(resolveCompiledPair(alias, f.version)).toEqual({ kind: "paired", entry: f.entry, root: f.root, version: f.version });
  expect(resolveCompiledPair(f.entry, f.version)).toEqual({ kind: "standalone" });
  expect(resolveCompiledPair(alias, "1.2.4")).toEqual({ kind: "invalid", check: "executable version" });
  f.update({ binaries: {}, compiled_sha256: undefined });
  expect(suiteWriterReceipt(f.root, f.version, { AGENT_SUITE_HOME: f.store })).toBeString();
  expect(f.inspect()).toEqual({ kind: "invalid", check: "compiled_sha256" });
});

test("pair refuses each inconsistent receipt field and an unsafe store", () => {
  const f = fixture();
  for (const [key, value, check] of [
    ["version", "0.1.0", "receipt version"], ["tree_sha256", "short", "tree_sha256"],
    ["compiled_sha256", null, "compiled_sha256"], ["resolved_versions", {}, "resolved_versions"],
    ["binaries", { amem: "node_modules/@staix/agent-mem/bin/amem.js" }, "binaries.amem"],
    ["binaries", { amem: f.image }, "binaries.amem"],
  ] as const) {
    f.update({ [key]: value });
    expect(f.inspect()).toEqual({ kind: "invalid", check });
  }
  f.update({});
  chmodSync(f.store, 0o755);
  expect(f.inspect()).toEqual({ kind: "invalid", check: "store ownership and mode" });
  chmodSync(f.store, 0o700);
  chmodSync(f.entry, 0o600);
  expect(f.inspect()).toEqual({ kind: "invalid", check: "npm entry" });
  writeFileSync(join(f.root, "package.json"), '{"version":"0.0.1"}');
  expect(f.inspect()).toEqual({ kind: "invalid", check: "package.json version" });
  rmSync(join(f.store, "bin/.asuite-launcher"));
  expect(f.inspect()).toEqual({ kind: "invalid", check: "launcher" });
});
