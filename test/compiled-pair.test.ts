import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, readFileSync, readlinkSync, renameSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pairedWriter, resolveCompiledPair } from "../src/compiled-pair.ts";
import { realPath } from "../src/memory/platform.ts";
import { inspectSuiteReceipt, suiteWriterReceipt } from "../src/setup-suite-wiring.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const contract = join(import.meta.dir, "fixtures/store-layout-v1");

test("store-layout-v1 matches the release manifest, executable bits and link targets", () => {
  const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  const manifest = join(contract, "SHA256SUMS");
  expect(sha(manifest)).toBe("3f65f9ff0cb274ed50036e14b4873457ea85d5f5d5fc9520e63f02034b2ef55c");
  for (const line of readFileSync(manifest, "utf8").trimEnd().split("\n")) {
    const name = line.slice(66), file = join(contract, name);
    const link = name.endsWith("/bin/asuite") ? ".asuite-launcher"
      : name.includes("/.bin/") ? "../asuite-fixture/bin.js" : undefined;
    const stat = lstatSync(file);
    if (link) expect(readlinkSync(file)).toBe(link);
    else {
      expect(stat.isFile()).toBe(true);
      expect(stat.mode & 0o111).toBe(/\/(\.asuite-launcher|bin\.js|fixture)$/.test(name) ? 0o111 : 0);
    }
    expect(sha(file)).toBe(line.slice(0, 64));
  }
});

test.each(["npm", "compiled"] as const)("store-layout-v1 %s selects the installed amem entry", kind => {
  const store = realPath(mkdtempSync(join(tmpdir(), "amem-layout-")));
  roots.push(store);
  cpSync(join(contract, "fixtures", kind), store, { recursive: true, verbatimSymlinks: true });
  chmodSync(store, 0o700);
  const version = "1.0.0", install = join(store, "pkgs/amem", version);
  renameSync(join(store, "pkgs/fixture"), dirname(install));
  const receipt = join(install, ".suite.json"), data = JSON.parse(readFileSync(receipt, "utf8"));
  const source = "@staix/agent-mem", suffix = "node_modules/" + source, root = join(install, suffix);
  mkdirSync(dirname(root));
  renameSync(join(install, "node_modules", data.source), root);
  const entry = join(root, "bin/amem.js");
  mkdirSync(dirname(entry));
  renameSync(join(root, "bin.js"), entry);
  const pkg = join(root, "package.json");
  writeFileSync(pkg, JSON.stringify({ ...JSON.parse(readFileSync(pkg, "utf8")), name: source, bin: { amem: "bin/amem.js" } }));
  const selected = data.binaries.fixture as string, binary = join(dirname(selected), "amem");
  const image = join(install, binary);
  if (kind === "compiled") renameSync(join(install, selected), image);
  else symlinkSync("../@staix/agent-mem/bin/amem.js", image);
  const versions = data.resolved_versions;
  versions[suffix] = versions["node_modules/" + data.source];
  delete versions["node_modules/" + data.source];
  writeFileSync(receipt, JSON.stringify({ ...data, source, binaries: { amem: binary } }));
  expect(inspectSuiteReceipt(root, version, store)).toHaveProperty("receipt");
  expect(resolveCompiledPair(image, version)).toEqual(kind === "compiled"
    ? { kind: "paired", root, entry, version } : { kind: "standalone" });
});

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

test("D5 checks the live inode and D2 before running the bounded version probe", () => {
  const f = fixture();
  writeFileSync(f.image, '#!/bin/sh\n: > "${0%/*}/ran"\necho amem 1.2.3\n');
  const { dev, ino } = lstatSync(f.image, { bigint: true });
  const live = { dev, ino, path: f.image, start: "start" };
  const probe = (identity = () => live) => pairedWriter(42, live.start, performance.now() + 3000, identity);
  expect(probe(() => ({ ...live, ino: ino + 1n }))).toBeUndefined();
  expect(probe(() => ({ ...live, start: "reused" }))).toBeUndefined();
  f.update({ compiled_sha256: undefined });
  expect(probe()).toBeUndefined();
  expect(lstatSync(join(f.image, "../ran"), { throwIfNoEntry: false })).toBeUndefined();
  f.update({});
  expect(probe()?.root).toBe(f.root);
  expect(lstatSync(join(dirname(f.image), "ran")).isFile()).toBe(true);
  let calls = 0;
  expect(probe(() => ++calls === 1 ? live : { ...live, ino: ino + 1n })).toBeUndefined();
  expect(pairedWriter(42, live.start, performance.now() - 1, () => live)).toBeUndefined();
  expect(pairedWriter(42, live.start, performance.now() + 1000, () => undefined)).toBeUndefined();
  for (const body of ["echo amem 1.2.4", "exec sleep 5", "yes amem | head -c 4096",
    'echo changed >> "$0"', 'cp "$0" "$0.new" && mv "$0.new" "$0"']) {
    writeFileSync(f.image, '#!/bin/sh\n' + body + '\necho amem 1.2.3\n');
    expect(probe()).toBeUndefined();
  }
});
