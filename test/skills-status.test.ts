import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { runCli } from "../src/cli.ts";
import { realPath } from "../src/memory/platform.ts";
import { exportSkills, installSkills, SKILL_NAMES } from "../src/skills-install.ts";
import { skillsStatus } from "../src/skills-status.ts";

// #822: every case runs under a temporary HOME and AGENTHUB_HOME only.
const version = (JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { version: string }).version;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const base = mkdtempSync(join(realPath(tmpdir()), "amem-skills-status-")); dirs.push(base);
  const home = join(base, "home"), hub = join(base, "hub"), work = join(base, "work"); mkdirSync(home); mkdirSync(hub); mkdirSync(work);
  return { base, home, work, env: { HOME: home, AGENTHUB_HOME: hub, AMEM_HOME: join(hub, "memory"), PATH: process.env.PATH ?? "" } };
}
/** Names, modes, mtimes and bytes of every entry under dir, symlinks unfollowed. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (path: string, rel: string) => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name), key = rel ? `${rel}/${name}` : name, st = lstatSync(full);
      if (st.isSymbolicLink()) out[key] = `link ${st.mtimeMs}`;
      else if (st.isDirectory()) { out[key] = `dir ${st.mode} ${st.mtimeMs}`; visit(full, key); }
      else out[key] = `${st.mode} ${st.size} ${st.mtimeMs} ${readFileSync(full).toString("base64")}`;
    }
  };
  if (existsSync(dir)) visit(dir, "");
  return out;
}
const row = (report: ReturnType<typeof skillsStatus>, host: string, scope: string, name: string = SKILL_NAMES[0]) =>
  report.rows.find(r => r.host === host && r.scope === scope && r.name === name)!;

test("#822: setup copies, stale copies, modified, foreign and absent dirs get the owner and repair that fit", () => {
  const f = fixture(), root = join(f.home, ".claude", "skills");
  installSkills(root, "apply", undefined, version, "x", f.env);
  const codex = join(f.home, ".codex", "skills"); installSkills(codex, "apply", undefined, "0.0.1", "x", f.env);
  writeFileSync(join(root, SKILL_NAMES[1], "SKILL.md"), "edited\n");
  rmSync(join(root, SKILL_NAMES[2]), { recursive: true }); mkdirSync(join(root, SKILL_NAMES[2])); writeFileSync(join(root, SKILL_NAMES[2], "SKILL.md"), "mine\n");
  rmSync(join(root, SKILL_NAMES[3]), { recursive: true });
  const report = skillsStatus({ cwd: f.work, env: f.env });
  expect(report).toMatchObject({ schema: "amem.skills-status/v1", packageVersion: version, workspace: null });
  expect(row(report, "claude", "user", SKILL_NAMES[0])).toMatchObject({ owner: "setup-copy", ownerEvidence: "marker", version, versionSource: "marker", repair: null, linkedRoot: null });
  expect(row(report, "claude", "user", SKILL_NAMES[1])).toMatchObject({ owner: "modified", ownerEvidence: "marker", repair: null });
  expect(row(report, "claude", "user", SKILL_NAMES[2])).toMatchObject({ owner: "foreign", ownerEvidence: "none", repair: null });
  expect(row(report, "claude", "user", SKILL_NAMES[3])).toMatchObject({ owner: "absent", repair: "amem setup claude --apply" });
  expect(row(report, "codex", "user")).toMatchObject({ owner: "setup-copy", version: "0.0.1", repair: "amem setup codex --apply" });
  expect(row(report, "kimi", "user")).toMatchObject({ owner: "absent", repair: "amem setup kimi --apply" });
});

test("#822: a link into a suite package is an inferred suite-link; other links are foreign; a linked root is reported", () => {
  const f = fixture(), pkg = join(f.env.AGENTHUB_HOME, "suite", "pkgs", "amem", "1.0.0"), skills = join(pkg, "skills");
  mkdirSync(join(skills, SKILL_NAMES[0]), { recursive: true }); writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: "0.0.9" }));
  const root = join(f.home, ".claude", "skills"); mkdirSync(root, { recursive: true });
  symlinkSync(join(skills, SKILL_NAMES[0]), join(root, SKILL_NAMES[0]));
  symlinkSync(f.work, join(root, SKILL_NAMES[1]));
  const decoy = join(f.base, "elsewhere", "pkgs", "amem", "1.0.0", "skills", SKILL_NAMES[2]); mkdirSync(decoy, { recursive: true });
  writeFileSync(join(f.base, "elsewhere", "pkgs", "amem", "1.0.0", "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: "0.0.9" }));
  symlinkSync(decoy, join(root, SKILL_NAMES[2]));
  const real = join(f.base, "real-codex"); mkdirSync(real); symlinkSync(real, join(f.home, ".codex"));
  const report = skillsStatus({ cwd: f.work, env: f.env });
  expect(row(report, "claude", "user", SKILL_NAMES[0])).toMatchObject({ owner: "suite-link", ownerEvidence: "inferred", version: "0.0.9", versionSource: "package.json", repair: "asuite sync --tools amem --hosts claude --apply" });
  expect(row(report, "claude", "user", SKILL_NAMES[1])).toMatchObject({ owner: "foreign", repair: null });
  expect(row(report, "claude", "user", SKILL_NAMES[2])).toMatchObject({ owner: "foreign", ownerEvidence: "none", repair: null });
  expect(row(report, "codex", "user").linkedRoot).toEqual({ path: join(f.home, ".codex"), target: real });
  expect(row(report, "codex", "user").note).toContain("symlink");
});

test("#822: agy user and project scopes; export copies there name no repair; the project scope needs a workspace", () => {
  const f = fixture();
  exportSkills(join(f.home, ".gemini", "antigravity-cli", "skills"), { env: f.env, packageVersion: "0.0.1" });
  let report = skillsStatus({ cwd: f.work, env: f.env });
  expect(row(report, "agy", "user")).toMatchObject({ owner: "export-copy", ownerEvidence: "marker", version: "0.0.1", repair: null });
  expect(row(report, "agy", "project")).toMatchObject({ root: null, owner: "absent", repair: null, note: expect.stringContaining("--workspace") });
  expect(row(skillsStatus({ cwd: f.work, env: f.env, workspace: "missing-dir" }), "agy", "project").note).toBe("the given --workspace missing-dir does not resolve to a directory");
  mkdirSync(join(f.work, ".agents"));
  report = skillsStatus({ cwd: f.work, env: f.env });
  expect(report.workspace).toBe(f.work);
  expect(row(report, "agy", "project")).toMatchObject({ root: join(f.work, ".agents", "skills"), owner: "absent", repair: null });
  const other = join(f.base, "other"); exportSkills(join(other, ".agents", "skills"), { env: f.env });
  report = skillsStatus({ cwd: f.home, env: f.env, workspace: other });
  expect(row(report, "agy", "project")).toMatchObject({ owner: "export-copy", repair: null });
  const pkg = join(f.env.AGENTHUB_HOME, "suite", "pkgs", "amem", "1.0.0"); mkdirSync(join(pkg, "skills", SKILL_NAMES[1]), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: "0.0.9" }));
  rmSync(join(other, ".agents", "skills", SKILL_NAMES[1]), { recursive: true }); symlinkSync(join(pkg, "skills", SKILL_NAMES[1]), join(other, ".agents", "skills", SKILL_NAMES[1]));
  report = skillsStatus({ cwd: f.home, env: f.env, workspace: other });
  expect(row(report, "agy", "project", SKILL_NAMES[1])).toMatchObject({ owner: "suite-link", repair: `asuite sync --tools amem --hosts agy --workspace ${other} --apply` });
});

test("#822: agy user scope discovers ~/.gemini/config/skills and ~/.gemini/skills fallbacks in precedence order", () => {
  const f = fixture(), pkg = join(f.env.AGENTHUB_HOME, "suite", "pkgs", "amem", "1.0.0"), skills = join(pkg, "skills");
  mkdirSync(join(skills, SKILL_NAMES[0]), { recursive: true });
  mkdirSync(join(skills, SKILL_NAMES[1]), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: "0.0.9" }));

  // Fallback 2: ~/.gemini/skills suite-link uses gemini asuite sync repair on version mismatch
  const geminiSkills = join(f.home, ".gemini", "skills");
  mkdirSync(geminiSkills, { recursive: true });
  symlinkSync(join(skills, SKILL_NAMES[0]), join(geminiSkills, SKILL_NAMES[0]));
  symlinkSync(join(skills, SKILL_NAMES[1]), join(geminiSkills, SKILL_NAMES[1]));
  let report = skillsStatus({ cwd: f.work, env: f.env });
  expect(row(report, "agy", "user", SKILL_NAMES[0])).toMatchObject({
    root: geminiSkills, owner: "suite-link", ownerEvidence: "inferred", version: "0.0.9", versionSource: "package.json",
    repair: "asuite sync --tools amem --hosts gemini --apply", linkedRoot: null,
  });
  const override = (dir: string) => row(skillsStatus({ cwd: f.work, env: { ...f.env, GEMINI_CLI_HOME: dir }, workspace: f.work }), "agy", "user");
  expect(override(f.work)).toMatchObject({ repair: null, note: expect.stringContaining("GEMINI_CLI_HOME") });
  // #965: the suite rejects relative overrides even when this process resolves one to HOME.
  const relativeHome = relative(process.cwd(), f.home);
  expect(realPath(relativeHome)).toBe(f.home);
  expect(override(relativeHome)).toMatchObject({ repair: null, note: expect.stringContaining("GEMINI_CLI_HOME") });
  expect(override("").repair).toBe("asuite sync --tools amem --hosts gemini --apply");
  expect(override(" ").repair).toBeNull();
  // The suite reads the raw value. A leading space makes it relative and a trailing space changes the directory.
  expect([override(` ${f.home}`).repair, override(`${f.home} `).repair]).toEqual([null, null]);
  expect(override(f.home).repair).toBe("asuite sync --tools amem --hosts gemini --apply");
  const alias = join(f.base, "home-link");
  symlinkSync(f.home, alias);
  expect(override(alias).repair).toBe("asuite sync --tools amem --hosts gemini --apply");

  // Fallback 1: ~/.gemini/config/skills overrides ~/.gemini/skills per skill name
  const configSkills = join(f.home, ".gemini", "config", "skills");
  exportSkills(configSkills, { env: f.env, packageVersion: "0.0.1" });
  rmSync(join(configSkills, SKILL_NAMES[0]), { recursive: true });
  report = skillsStatus({ cwd: f.work, env: f.env });
  expect(row(report, "agy", "user", SKILL_NAMES[0])).toMatchObject({ root: geminiSkills, owner: "suite-link" });
  expect(row(report, "agy", "user", SKILL_NAMES[1])).toMatchObject({ root: configSkills, owner: "export-copy", ownerEvidence: "marker", version: "0.0.1", repair: null });
  symlinkSync(join(skills, SKILL_NAMES[0]), join(configSkills, SKILL_NAMES[0]));
  const unmanaged = row(skillsStatus({ cwd: f.work, env: f.env, workspace: f.work }), "agy", "user");
  expect(unmanaged).toMatchObject({ root: configSkills, owner: "suite-link", repair: null });
  expect(unmanaged.note).toContain("unmanaged");
  expect(unmanaged.note).not.toContain("--workspace");

  // Primary: ~/.gemini/antigravity-cli/skills overrides both fallbacks
  exportSkills(join(f.home, ".gemini", "antigravity-cli", "skills"), { env: f.env, packageVersion: version });
  report = skillsStatus({ cwd: f.work, env: f.env });
  expect(row(report, "agy", "user", SKILL_NAMES[0])).toMatchObject({ root: join(f.home, ".gemini", "antigravity-cli", "skills"), owner: "export-copy", version });

  // Symlinked fallback root reports linkedRoot
  const g = fixture(), realGemini = join(g.base, "real-gemini-skills"), gPkg = join(g.env.AGENTHUB_HOME, "suite", "pkgs", "amem", "1.0.0", "skills", SKILL_NAMES[0]);
  mkdirSync(realGemini, { recursive: true });
  mkdirSync(gPkg, { recursive: true });
  writeFileSync(join(g.env.AGENTHUB_HOME, "suite", "pkgs", "amem", "1.0.0", "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: "0.0.9" }));
  symlinkSync(gPkg, join(realGemini, SKILL_NAMES[0]));
  mkdirSync(join(g.home, ".gemini"), { recursive: true });
  symlinkSync(realGemini, join(g.home, ".gemini", "skills"));
  const linkedReport = skillsStatus({ cwd: g.work, env: g.env });
  expect(row(linkedReport, "agy", "user", SKILL_NAMES[0])).toMatchObject({
    root: join(g.home, ".gemini", "skills"), owner: "suite-link", version: "0.0.9", repair: null, note: expect.stringContaining("symlink"),
    linkedRoot: { path: join(g.home, ".gemini", "skills"), target: realGemini },
  });
});

test("#822: amem skills status is read-only and its JSON matches the library", async () => {
  const f = fixture();
  installSkills(join(f.home, ".claude", "skills"), "apply", undefined, version, "x", f.env);
  const before = snapshot(f.base);
  const json = JSON.parse(await runCli(["skills", "status", "--json"], { cwd: f.work, env: f.env, stdinTTY: false }));
  const text = await runCli(["skills", "status"], { cwd: f.work, env: f.env, stdinTTY: false });
  expect(json).toEqual(skillsStatus({ cwd: f.work, env: f.env }));
  expect(text).toContain("setup-copy");
  expect(snapshot(f.base)).toEqual(before);
});
