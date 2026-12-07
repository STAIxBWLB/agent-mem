import { expect, test } from "bun:test";
import { lstatSync, readFileSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { manifest } from "../src/cli.ts";

const root = join(import.meta.dir, "..");

// #719 AC1/AC2: asuite reads this package-relative file as the amem instruction block and adds its own markers.
test("#719: manifest names an in-package UTF-8 instruction block of at most 1 MiB without installer markers", () => {
  const path = manifest().instructionBlock;
  expect(path).toBe("instructions/amem-agents.md");
  expect(normalize(path).split(sep)).not.toContain("..");
  const file = join(root, path), stat = lstatSync(file);
  expect(stat.isFile() && !stat.isSymbolicLink()).toBe(true);
  expect(stat.size).toBeGreaterThan(0); expect(stat.size).toBeLessThanOrEqual(1024 * 1024);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
  expect(text).not.toMatch(/<!--\s*dotfiles:/);
  expect(text.startsWith("## Memory\n")).toBe(true);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { files: string[] };
  expect(pkg.files).toContain("instructions/");
});
