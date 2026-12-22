import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { copyFileSync, statSync, unlinkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { formatProcessTable, processImageIdentity, realPath } from "../src/memory/platform.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

for (const name of ["ordinary", "back\\slash"]) {
  for (const target of ["absolute", "relative"]) {
    test(`realPath resolves '..' after a ${target} symlink target under ${name}`, () => {
      const temp = mkdtempSync(join(tmpdir(), "amem-realpath-"));
      roots.push(temp);
      const root = join(realPath(temp), name);
      mkdirSync(join(root, "d", "e"), { recursive: true });
      symlinkSync(target === "absolute" ? join(root, "d", "e") : join("d", "e"), join(root, "dl"));
      expect(realPath(`${root}/dl/..`)).toBe(join(root, "d"));
      const input = `${relative(process.cwd(), root)}/dl/..`;
      expect(realPath(input)).toBe(join(root, "d"));
      expect(realPath(relative(process.cwd(), join(root, "d", "e")))).toBe(join(root, "d", "e"));
    });
  }

  test(`realPath refuses missing and dangling paths before '..' under ${name}`, () => {
    const temp = mkdtempSync(join(tmpdir(), "amem-realpath-"));
    roots.push(temp);
    const root = join(realPath(temp), name);
    mkdirSync(root);
    symlinkSync(join(root, "missing"), join(root, "dangling"));
    expect(() => realPath(`${root}/missing/..`)).toThrow();
    expect(() => realPath(`${root}/dangling/..`)).toThrow();
  });
}

test("D5 the image comes from the kernel even for a fabricated argv[0] and a deleted file", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "writer-")));
  roots.push(root);
  // macOS kills relocated platform binaries. Exercise unlink on Linux and the real txt record on macOS.
  const copy = join(root, "amem");
  // Ubuntu's multicall sleep dispatches on the copied image name and exits as "amem".
  // The shell builtin waits on our pipe without replacing the image or starting another process.
  if (process.platform === "linux") copyFileSync("/bin/sh", copy);
  const exe = process.platform === "linux" ? copy : "/bin/sleep";
  const child = process.platform === "linux"
    ? spawn(exe, ["-c", "read -r hold"], { argv0: "/fabricated/amem", stdio: ["pipe", "ignore", "ignore"] })
    : spawn(exe, ["15"], { argv0: "/fabricated/amem", stdio: "ignore" });
  const exit = new Promise(resolve => child.once("close", resolve));
  try {
    const pid = child.pid!, starts = new Map<number, string>();
    formatProcessTable("args", starts);
    formatProcessTable("comm", starts);
    const { dev, ino } = statSync(exe, { bigint: true });
    const trace: string[] = [];
    const identity = () => processImageIdentity(pid, performance.now() + 3000, trace);
    expect(starts.get(pid)).toBeTruthy();
    const live = identity();
    expect(live, "image probe stopped at " + trace.at(-1)).toEqual({ path: exe, start: starts.get(pid)!, dev, ino });
    if (process.platform !== "linux") return;
    unlinkSync(copy);
    expect(identity()).toBeUndefined();
    copyFileSync("/bin/sh", copy);
    expect(identity()?.ino).not.toBe(statSync(exe, { bigint: true }).ino);
  } finally { child.kill(); await exit; }
});
