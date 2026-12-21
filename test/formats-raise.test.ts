import * as pair from "../src/compiled-pair.ts";
import * as platform from "../src/memory/platform.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { readFormatFloors } from "../src/memory/formats.ts";
import { runningAmemRoots, versionBelow } from "../src/memory/formats-raise.ts";
import { isAmemCommand } from "../src/commands-table.ts";

const cleanup: (() => void)[] = [], savedHome = process.env.AMEM_HOME;
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); if (savedHome === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = savedHome; });
const own = join(import.meta.dir, ".."), ownVersion = (JSON.parse(readFileSync(join(own, "package.json"), "utf8")) as { version: string }).version;
function rig() {
  const root = mkdtempSync(join(tmpdir(), "amem-formats-raise-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "memory"); mkdirSync(home, { mode: 0o700 }); process.env.AMEM_HOME = home;
  const install = (version: string) => { const dir = join(root, `amem-${version}`); mkdirSync(join(dir, "bin"), { recursive: true }); writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version })); return dir; };
  const context = (table = "", marked = true) => ({ cwd: root, env: { HOME: root, AMEM_HOME: home, ...(marked ? { CLAUDECODE: "1" } : {}) }, stdinTTY: false, stdoutTTY: false,
    processTable: () => table, now: () => Date.parse("2026-11-16T03:00:00Z") });
  return { root, home, install, context };
}
const [major, minor] = ownVersion.split(".").map(Number);
const floor = `${major}.${minor}.0`, above = `${major}.${minor! + 1}.0`;

test("#431 AC6: an agent-marked preview names the record and the writers; --confirm appends exactly that record", async () => {
  const r = rig(), current = r.install(ownVersion);
  const table = `  4242 bun ${join(current, "bin", "amem.js")} mcp\n  4243 /usr/bin/vim notes.txt\n`;
  const preview = JSON.parse(await runCli(["formats", "raise", "curated", floor, "--json"], r.context(table)));
  expect(preview.record).toEqual({ surface: "curated", minReader: floor, since: "2026-11-16" });
  expect(preview.writers.map((w: { source: string }) => w.source).sort()).toEqual(["running", "self"]);
  expect(preview.refusal).toBeNull(); expect(existsSync(join(r.home, "formats.json"))).toBe(false);
  const human = await runCli(["formats", "raise", "curated", floor, "--ascii"], r.context(table));
  expect(human).toContain("~"); expect(human).not.toContain('{"');
  const next = human.split("\n").find(line => line.trimStart().startsWith("-> "));
  expect(next).toBeDefined(); expect(isAmemCommand(next!.replace(/^\s*->\s*/, ""))).toBe(true);
  expect(await runCli(["formats", "raise", "curated", floor, "--confirm"], r.context(table))).toContain(`Appended curated minimum reader ${floor}`);
  expect(readFormatFloors(r.home)).toEqual([{ surface: "curated", minReader: floor, since: "2026-11-16" }]);
  // Append-only: a second surface keeps the first record, and the same or a lower floor is refused as nothing to raise.
  await runCli(["formats", "raise", "capture", floor, "--confirm"], r.context(table));
  expect(readFormatFloors(r.home)!.map(row => row.surface)).toEqual(["curated", "capture"]);
  await expect(runCli(["formats", "raise", "curated", floor, "--confirm"], r.context(table, false))).rejects.toThrow("nothing to raise");
});

test("#431 AC6: a raise refuses while a running writer or this install is below the floor, and names it", async () => {
  const r = rig(), old = realpathSync(r.install("0.20.0"));
  const table = `  777 bun ${join(old, "bin", "amem.js")} hook session-start\n`;
  const preview = await runCli(["formats", "raise", "home", floor], r.context(table, false));
  expect(preview.replace(/\s+/g, " ")).toContain(`writers below ${floor}: running ${old} (pid 777) at 0.20.0`);
  await expect(runCli(["formats", "raise", "home", floor, "--confirm"], r.context(table, false))).rejects.toThrow(`running ${old} (pid 777) at 0.20.0`);
  await expect(runCli(["formats", "raise", "home", above, "--confirm"], r.context("", false))).rejects.toThrow(`self ${realpathSync(own)}`);
  expect(existsSync(join(r.home, "formats.json"))).toBe(false);
});

test("#431 AC6: a running writer whose install cannot be read counts as below; bad input is refused", async () => {
  const r = rig(), table = `  91 bun ${join(r.root, "gone", "bin", "amem.js")} mcp\n`;
  await expect(runCli(["formats", "raise", "sync", floor, "--confirm"], r.context(table, false))).rejects.toThrow("at unknown version");
  await expect(runCli(["formats", "raise", "nope", floor], r.context("", false))).rejects.toThrow();
  await expect(runCli(["formats", "raise", "sync", "latest"], r.context("", false))).rejects.toThrow("plain release version");
  expect(runningAmemRoots(() => " 1 bun /a/b/bin/amem.js mcp\n 2 bun /c/src/cli.ts\n 3 ls -la\n").map(row => row.root)).toEqual(["/a/b", "/c"]);
  expect(versionBelow("0.26.3", "0.27.0")).toBe(true); expect(versionBelow("0.27.0", "0.27.0")).toBe(false);
});

test("#431 B2: a host that embeds agent-mem as a library (ahub, vmem) is a writer, and a below-floor one refuses the raise", async () => {
  const r = rig(), host = join(r.root, "ahub-0.39.0"), lib = join(host, "node_modules", "@staix", "agent-mem");
  mkdirSync(join(host, "src", "cli"), { recursive: true }); mkdirSync(lib, { recursive: true });
  writeFileSync(join(lib, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: "0.20.0" }));
  const script = join(host, "src", "cli", "main.ts"), table = `  5150 /opt/homebrew/bin/bun ${script} --project /x\n  5151 /opt/homebrew/bin/bun /elsewhere/tool.ts\n`;
  const preview = JSON.parse(await runCli(["formats", "raise", "curated", floor, "--json"], r.context(table, false)));
  expect(preview.writers.find((w: { source: string }) => w.source === "library-host")).toMatchObject({ root: realpathSync(lib), version: "0.20.0", pid: 5150, host: script });
  expect(preview.refusal).toContain(`library-host ${realpathSync(lib)} (pid 5150, ${script}) at 0.20.0`);
  await expect(runCli(["formats", "raise", "curated", floor, "--confirm"], r.context(table, false))).rejects.toThrow("library-host");
  expect(existsSync(join(r.home, "formats.json"))).toBe(false);
  // Upgrading the embedded copy clears the refusal.
  writeFileSync(join(lib, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: ownVersion }));
  expect(JSON.parse(await runCli(["formats", "raise", "curated", floor, "--json"], r.context(table, false))).refusal).toBeNull();
});

test("D5 a verified paired writer counts once, using its own version on preview and confirm", async () => {
  const r = rig(), current = r.install(ownVersion), old = r.install("0.20.0");
  const context = { ...r.context("", false), processTable: undefined };
  const table = spyOn(platform, "formatProcessTable").mockImplementation((field, starts) => {
    starts.set(91, "start");
    return field === "args" ? "91 /fabricated/amem mcp\n" : "91 amem\n";
  });
  const probe = spyOn(pair, "pairedWriter").mockReturnValue(undefined);
  const raise = ["formats", "raise", "home", floor];
  try {
    await expect(runCli([...raise, "--confirm"], context)).rejects.toThrow("an amem executable is running");
    probe.mockReturnValue({ kind: "paired", version: "0.20.0", root: old, entry: join(old, "bin/amem.js") });
    await expect(runCli([...raise, "--confirm"], context)).rejects.toThrow("at 0.20.0");
    expect(existsSync(join(r.home, "formats.json"))).toBe(false);
    probe.mockReturnValue({ kind: "paired", version: ownVersion, root: current, entry: join(current, "bin/amem.js") });
    const plan = JSON.parse(await runCli([...raise, "--json"], context));
    expect(plan.ready).toBe(true);
    expect(plan.writers.filter((w: { pid?: number }) => w.pid === 91)).toEqual([
      { source: "running", root: current, pid: 91, version: ownVersion },
    ]);
    await runCli([...raise, "--confirm"], context);
    expect(readFormatFloors(r.home)?.[0]?.minReader).toBe(floor);
  } finally { probe.mockRestore(); table.mockRestore(); }
});
