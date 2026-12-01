import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../src/memory/platform.ts";
import { installSkills, SKILL_NAMES } from "../src/skills-install.ts";

const repo = join(import.meta.dir, ".."), skills = join(repo, "skills"), shared = readFileSync(join(skills, "_shared", "amem-adapter.md"));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function packageCopy() {
  const base = mkdtempSync(join(realPath(tmpdir()), "amem-adapter-")); dirs.push(base);
  cpSync(skills, join(base, "package", "skills"), { recursive: true });
  return { pkg: join(base, "package"), root: join(base, "home", "skills") };
}

// #709: a skill linked straight from the installed package must reach the adapter without a `..` path.
test("#709: every packaged skill carries a byte-identical references/amem-adapter.md", () => {
  const packaged = readdirSync(skills).filter(name => name.startsWith("amem-")).sort();
  expect(packaged).toEqual([...SKILL_NAMES].sort());
  for (const name of packaged) {
    const copy = join(skills, name, "references", "amem-adapter.md");
    expect(existsSync(copy), `${copy} is missing; copy skills/_shared/amem-adapter.md into it`).toBe(true);
    expect(readFileSync(copy).equals(shared), `${copy} drifted from skills/_shared/amem-adapter.md; copy it again`).toBe(true);
  }
});

test("#709: the installer result is the same with or without packaged copies", () => {
  const withCopies = packageCopy(), without = packageCopy();
  for (const name of SKILL_NAMES) rmSync(join(without.pkg, "skills", name, "references"), { recursive: true });
  installSkills(withCopies.root, "apply", withCopies.pkg, "1"); installSkills(without.root, "apply", without.pkg, "1");
  for (const name of SKILL_NAMES) for (const file of ["SKILL.md", "references/amem-adapter.md", ".amem-skill.json"])
    expect(readFileSync(join(withCopies.root, name, file)).equals(readFileSync(join(without.root, name, file)))).toBe(true);
});

test("#709: a packaged adapter that differs from _shared is refused", () => {
  const { pkg, root } = packageCopy();
  writeFileSync(join(pkg, "skills", SKILL_NAMES[0], "references", "amem-adapter.md"), "drifted");
  const report = installSkills(root, "apply", pkg, "1");
  const refused = report.actions.find(action => action.name === SKILL_NAMES[0]);
  expect(refused?.change).toBe("refused"); expect(refused?.reason).toContain("reinstall the amem package");
});
