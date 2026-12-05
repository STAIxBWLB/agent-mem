import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manifest } from "../src/cli.ts";
import { realPath } from "../src/memory/platform.ts";
import { removeSkills } from "../src/setup.ts";
import { installSkills, SKILL_NAMES } from "../src/skills-install.ts";

// #751: every case runs under a temporary HOME and AGENTHUB_HOME only.
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const base = mkdtempSync(join(realPath(tmpdir()), "amem-skills-remove-")); dirs.push(base);
  const home = join(base, "home"), hub = join(base, "hub"); mkdirSync(home); mkdirSync(hub);
  const env = { HOME: home, AGENTHUB_HOME: hub, PATH: process.env.PATH ?? "" };
  const root = join(home, ".claude", "skills");
  expect(installSkills(root, "apply", undefined, "1", "amem skills remove claude --apply", env).actions.every(a => a.change === "install")).toBe(true);
  return { base, home, hub, env, root };
}
/** Names, sizes, mtimes and bytes of every file under dir. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (path: string, rel: string) => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name), key = rel ? `${rel}/${name}` : name, st = statSync(full);
      if (st.isDirectory()) { out[key] = `dir ${st.mtimeMs}`; visit(full, key); }
      else out[key] = `${st.size} ${st.mtimeMs} ${readFileSync(full).toString("base64")}`;
    }
  };
  if (existsSync(dir)) visit(dir, "");
  return out;
}

test("#751: preview changes nothing and lists the directories it would remove, even with interrupted-swap leftovers", () => {
  const { base, env, root } = fixture();
  expect(removeSkills("claude", false, { env })[0]!.report!.actions.map(a => a.change)).toEqual(SKILL_NAMES.map(() => "remove"));
  // A verified leftover from an interrupted swap: preview reports it like setup preview and touches nothing.
  const leftover = join(root, `.amem-skill-${SKILL_NAMES[0]}-backup-00000000-0000-0000-0000-000000000000`);
  installSkills(join(base, "spare"), "apply", undefined, "1", "x", env);
  require("node:fs").renameSync(join(base, "spare", SKILL_NAMES[0]), leftover);
  const before = snapshot(base);
  const rows = removeSkills("claude", false, { env });
  expect(snapshot(base)).toEqual(before);
  const first = rows[0]!.report!.actions[0]!;
  expect(first.change).toBe("refused");
  expect(first.reason).toContain("amem skills remove claude --apply");
  expect(first.reason).not.toContain("setup");
});

test("#751: --apply removes only verified directories, keeps edited and foreign ones, and leaves host files and receipts byte-identical", () => {
  const { base, home, hub, env, root } = fixture();
  writeFileSync(join(home, ".claude", "settings.json"), '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"amem hook stop"}]}]}}\n');
  writeFileSync(join(home, ".claude.json"), '{"mcpServers":{"amem":{"command":"amem","args":["mcp"]}}}\n');
  const state = join(hub, "memory", "setup"); mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(join(state, "claude.json"), '{"target":"claude","phase":"installed"}\n');
  writeFileSync(join(root, SKILL_NAMES[1], "SKILL.md"), "edited after install");
  rmSync(join(root, SKILL_NAMES[2]), { recursive: true }); mkdirSync(join(root, SKILL_NAMES[2])); writeFileSync(join(root, SKILL_NAMES[2], "SKILL.md"), "someone else's");
  const host = () => ({ settings: readFileSync(join(home, ".claude", "settings.json"), "utf8"), claude: readFileSync(join(home, ".claude.json"), "utf8"), state: snapshot(state) });
  const before = host();
  const actions = removeSkills("claude", true, { env })[0]!.report!.actions;
  expect(Object.fromEntries(actions.map(a => [a.name, a.change]))).toEqual({ [SKILL_NAMES[0]]: "remove", [SKILL_NAMES[1]]: "modified", [SKILL_NAMES[2]]: "foreign", [SKILL_NAMES[3]]: "remove", [SKILL_NAMES[4]]: "remove" });
  for (const a of actions.filter(a => a.change !== "remove")) { expect(a.reason).toContain("amem skills remove claude --apply"); expect(a.reason).not.toContain("setup"); }
  expect(host()).toEqual(before);
  expect(existsSync(join(state, "setup.lock"))).toBe(false);
  expect(readdirSync(root).sort()).toEqual([SKILL_NAMES[1], SKILL_NAMES[2]].sort());
  expect(readFileSync(join(root, SKILL_NAMES[1], "SKILL.md"), "utf8")).toBe("edited after install");
  expect(base).toBeTruthy();
});

test("#751: a host without a skill root refuses before any filesystem access", () => {
  const base = mkdtempSync(join(realPath(tmpdir()), "amem-skills-remove-")); dirs.push(base);
  const env = { HOME: join(base, "absent-home"), AGENTHUB_HOME: join(base, "absent-hub"), PATH: process.env.PATH ?? "" };
  for (const target of ["pi", "jcode", "opencode", "gemini", "agy", "all"]) expect(() => removeSkills(target, true, { env })).toThrow("run amem skills remove claude|codex|kimi|qwen");
  expect(readdirSync(base)).toEqual([]);
});

test("#751: the manifest declares the five packaged skills additively", () => {
  const value = manifest();
  // agent-suite parses `skills` as a list of path strings; an object entry makes `asuite install amem` fail.
  expect(value.skills).toEqual([...SKILL_NAMES].sort().map(name => `skills/${name}`));
  for (const path of value.skills) expect(statSync(join(import.meta.dir, "..", path, "SKILL.md")).isFile()).toBe(true);
  expect(value.instructionBlock).toBe("instructions/amem-agents.md");
  expect(value.mcp.server).toBe("amem");
});
