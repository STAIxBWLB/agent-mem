import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../src/memory/platform.ts";
import { version } from "../package.json";

test("#1138 release image routes only a verified pair and screens refusal details", () => {
  const store = realPath(mkdtempSync(join(tmpdir(), "amem routing ' ")));
  try {
    const standalone = join(store, "amem"), home = join(store, "absent");
    const build = Bun.spawnSync([process.execPath, "scripts/build-amem-executable.ts", standalone], {
      cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
    });
    expect(build.exitCode, build.stderr.toString()).toBe(0);
    const run = (image: string, ...args: string[]) => Bun.spawnSync([image, ...args], {
      cwd: store, timeout: 8000, stdout: "pipe", stderr: "pipe", stdin: "ignore",
      env: { HOME: store, PATH: process.env.PATH, AMEM_HOME: home, AGENT_SUITE_HOME: home, CODEX_THREAD_ID: "marked" },
    });
    for (const args of [["hook", "secret"], ["--ascii", "ingest", "secret"], ["skills", "status"],
      ["setup", "hook-runtime"], ["setup", "console"], ["setup", "kimi", "--root", "secret"],
      ["formats", "raise", "home", "0.1.0"], ["migrate", "--sync-placement", "--writers"]]) {
      const result = run(standalone, ...args), message = result.stderr.toString();
      expect(result.exitCode).toBe(1);
      expect(message).toContain("@staix/agent-mem@" + version);
      expect(message).not.toMatch(/secret|<root>|read_failed/);
    }
    expect(existsSync(home)).toBeFalse();
    const install = join(store, "pkgs/amem", version), relative = "node_modules/@staix/agent-mem";
    const root = join(install, relative), image = join(install, "compiled/amem"), entry = join(root, "bin/amem.js");
    for (const dir of [join(store, "bin"), join(install, "compiled"), join(root, "bin")]) mkdirSync(dir, { recursive: true });
    renameSync(standalone, image);
    writeFileSync(join(store, "bin/.asuite-launcher"), "", { mode: 0o700 });
    writeFileSync(join(root, "package.json"), JSON.stringify({ version }));
    writeFileSync(entry, `#!/usr/bin/env bun
console.log(JSON.stringify([process.pid, process.cwd(), process.env.CODEX_THREAD_ID, ...process.argv.slice(2)]));
process.exit(37);`, { mode: 0o700 });
    const checkNative = () => {
      for (const flags of [[], ["--ascii"], ["--color=never"], ["--ascii", "--color", "never"]]) {
        expect(run(image, ...flags, "--version").stdout.toString().trim()).toBe("amem " + version);
        const mcp = run(image, ...flags, "mcp", "--help");
        expect(mcp.exitCode, mcp.stderr.toString()).toBe(0);
        expect(mcp.stdout.toString()).toContain("amem mcp");
      }
    };
    checkNative();
    const invalid = run(image, "setup", "secret").stderr.toString();
    expect(invalid).toContain("receipt");
    expect(invalid).toContain("asuite doctor --read-only");
    expect(invalid).toContain("amem doctor");
    expect(run(image, "doctor").stderr.toString()).toContain("asuite doctor --read-only");
    expect(invalid).not.toContain(store);
    expect(invalid).not.toContain("secret");
    writeFileSync(join(install, ".suite.json"), JSON.stringify({ version, source: "npm", tree_sha256: "a".repeat(64),
      compiled_sha256: "b".repeat(64), binaries: { amem: "compiled/amem" }, resolved_versions: { [relative]: version } }));
    for (const args of [["setup", "claude", "--apply"], ["ingest", "kimi"], ["hook", "SessionStart"], ["sync"],
      ["setup", "console"], ["skills", "status"], ["version"], ["--ascii", "setup", "claude"], ["future", "a b", ""]]) {
      const result = run(image, ...args);
      expect(result.exitCode, result.stderr.toString()).toBe(37);
      expect(JSON.parse(result.stdout.toString())).toEqual([result.pid, store, "marked", ...args]);
    }
    checkNative();
    writeFileSync(entry, "#!/missing-interpreter\n");
    const failed = run(image, "version");
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr.toString()).toContain("ENOENT");
    expect(failed.stderr.toString()).toContain("asuite doctor --read-only");
    expect(failed.stderr.toString()).not.toContain(store);
    expect(failed.stdout.length).toBe(0);
  } finally { rmSync(store, { recursive: true, force: true }); }
}, 30000);
