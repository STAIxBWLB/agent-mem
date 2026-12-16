// #921 stage 1 observation only, run in a disposable APFS worktree. Never install a helper.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

test.skipIf(process.platform !== "darwin")("local APFS: observe generation counts for synthetic writes and inherited file descriptors", () => {
  expect(process.platform).toBe("darwin");
  const dir = mkdtempSync(join(import.meta.dir, "../.apfs-921-"));
  const probe = join(dir, "probe"), file = join(dir, "input");
  const run = (bin: string, args: string[], fd?: number) => {
    const result = spawnSync(bin, args, { cwd: dir, encoding: "utf8", timeout: 10000,
      stdio: fd === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", fd] });
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  try {
    run("/usr/bin/clang", ["-std=c11", "-D_DARWIN_C_SOURCE", "-O2", "-Wall", "-Wextra", "-Werror",
      join(import.meta.dir, "fakes/curated-revision-darwin.c"), "-o", probe]);
    console.log(run(probe, ["--synthetic"]));

    writeFileSync(file, Buffer.alloc(256 * 1024, "A"), { flag: "wx", mode: 0o600 });
    const observe = (expected: string) => {
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const start = performance.now();
        const [count, byte, ino, ...attributes] = run(probe, ["--fd"], fd).split(" ");
        const elapsed = performance.now() - start;
        expect(byte).toBe(expected);
        expect(ino).toBe(String(fstatSync(fd, { bigint: true }).ino));
        expect(count).toMatch(/^[0-9]+$/);
        expect(attributes).toHaveLength(8);
        console.log("fresh process", { count: Number(count), byte, ms: +elapsed.toFixed(3) });
        return [count, ino, ...attributes].join(" ");
      } finally { closeSync(fd); }
    };
    const initial = observe("A");
    expect(observe("A") === initial).toBe(true);
    const writer = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW);
    let written: string;
    try {
      expect(writeSync(writer, "B", 4096)).toBe(1);
      written = observe("B");
      expect(written === initial).toBe(false);
    } finally { closeSync(writer); }
    expect(observe("B") === written).toBe(true);
    expect(observe("B") === written).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 20000);
