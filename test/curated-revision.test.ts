import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { curatedRevisionHelper, MAX_REVISION_FILES, withContentRevisions } from "../src/memory/curated-revision.ts";
import { buildRevisionHelper } from "./fakes/curated-revision.ts";

test("#921: missing or linked helpers never opt in, even on a supported platform", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-helper-"));
  try {
    expect(curatedRevisionHelper(home)).toBeUndefined();
    const file = join(home, "amem-curated-revision-v1");
    writeFileSync(file + ".real", "fixture", { mode: 0o500 });
    symlinkSync(file + ".real", file);
    expect(curatedRevisionHelper(home)).toBeUndefined();
    if (process.platform !== "darwin") {
      rmSync(file);
      renameSync(file + ".real", file);
      expect(curatedRevisionHelper(home)).toBeUndefined();
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

const onApfs = test.skipIf(process.platform !== "darwin");

onApfs("#921: inherited descriptors detect pwrite before close, restored mtime, replacement and writable mmap", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-apfs-")), file = join(home, "input");
  const token = () => withContentRevisions(home, [file], performance.now() + 1000, rows => rows[0]!.token);
  try {
    buildRevisionHelper(home);
    writeFileSync(file, Buffer.alloc(8192, "A"), { mode: 0o600 });
    utimesSync(file, 1700000000, 1700000000);
    const initial = token();
    expect(initial).toMatch(/^[0-9a-f]{64}$/);
    expect(token()).toBe(initial);
    const writer = openSync(file, "r+"), reader = openSync(file, "r");
    try {
      writeSync(writer, "C", 4096);
      utimesSync(file, 1700000000, 1700000000);
      const edited = token();
      expect(edited).toBeDefined();
      expect(edited).not.toBe(initial);
      const mapped = join(home, "mapped");
      const built = spawnSync("/usr/bin/clang", ["-std=c11", "-D_DARWIN_C_SOURCE", "-O2", "-Wall", "-Wextra", "-Werror",
        join(import.meta.dir, "fakes/curated-revision-darwin.c"), "-o", mapped]);
      expect(built.status, built.stderr.toString()).toBe(0);
      const result = spawnSync(mapped, ["1"], { stdio: ["ignore", "pipe", "pipe", reader, writer] });
      expect(result.status).toBe(0);
      expect(result.stdout.length).toBe(0);
      expect(readFileSync(file)[0]).toBe("B".charCodeAt(0));
    } finally { closeSync(writer); closeSync(reader); }
    const after = token();
    expect(after).toBeDefined();
    writeFileSync(file + ".new", readFileSync(file), { mode: 0o600 });
    renameSync(file + ".new", file);
    expect(token()).toBeDefined();
    expect(token()).not.toBe(after);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 20000);

onApfs("#921: reject a zero generation, lost boot or mount, oversized batch, short reply and timeout", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-revision-")), file = join(home, "input");
  try {
    const helper = buildRevisionHelper(home);
    writeFileSync(file, "fixture", { mode: 0o600 });
    const sample = (files = [file], deadline = performance.now() + 1000) =>
      withContentRevisions(home, files, deadline, rows => rows[0]!.token);
    const current = sample();
    expect(current).toBeDefined();
    expect(sample([file], performance.now() - 1)).toBeUndefined();
    expect(sample(Array(MAX_REVISION_FILES + 1).fill(file))).toBeUndefined();
    const fd = openSync(file, "r");
    let bytes: Buffer;
    try {
      const result = spawnSync(helper, ["1"], { stdio: ["ignore", "pipe", "pipe", fd] });
      expect(result.status).toBe(0);
      bytes = result.stdout;
    } finally { closeSync(fd); }
    expect(bytes.length).toBe(64);
    // Return altered metadata for the same file. No restart or remount needed.
    renameSync(helper, helper + ".real");
    writeFileSync(helper, '#!/bin/sh\nexec /bin/cat "$0.reply"\n', { mode: 0o500 });
    for (const [start, end] of [[8, 24], [24, 40], [40, 48], [48, 56], [56, 60], [60, 64]] as const) {
      writeFileSync(helper + ".reply", Buffer.from(bytes).fill(0, start, end));
      expect(sample()).toBeUndefined();
    }
    for (const position of [8, 24, 40]) {
      const changed = Buffer.from(bytes);
      changed[position] = changed[position]! ^ 1;
      writeFileSync(helper + ".reply", changed);
      const token = sample();
      expect(token).toBeDefined();
      expect(token).not.toBe(current);
    }
    writeFileSync(helper + ".reply", bytes.subarray(0, 63));
    expect(sample()).toBeUndefined();
    rmSync(helper);
    writeFileSync(helper, "#!/bin/sh\nexec /bin/sleep 3\n", { mode: 0o500 });
    const start = performance.now();
    expect(sample()).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(2000);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 20000);
