import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "bun:test";
import { screeningFixtureDir } from "../scripts/screening-fixtures.ts";
import { isDenied } from "../src/memory/platform.ts";
import { createStandalonePolicy } from "../src/memory/policy.ts";
import { looksSecret } from "../src/memory/screen.ts";

const fixture = <T>(name: string): T => JSON.parse(readFileSync(join(screeningFixtureDir, name), "utf8")) as T;

test("screening v1 cases match the live secret, deny and configured PII rules", () => {
  for (const row of fixture<Array<{ text: string; secret: boolean; rule: string | null }>>("secrets.json")) {
    expect(looksSecret(row.text)).toBe(row.secret);
    expect(row.rule !== null).toBe(row.secret);
  }
  for (const row of fixture<Array<{ path: string; extra: string[]; denied: boolean }>>("deny-paths.json")) {
    expect(isDenied(row.path, row.extra)).toBe(row.denied);
  }
  const unconfigured = createStandalonePolicy();
  for (const row of fixture<Array<{ text: string; patterns: string[]; match: boolean }>>("pii.json")) {
    expect(unconfigured.declinesPersonal(row.text)).toBe(false);
    expect(createStandalonePolicy({ piiPatterns: row.patterns }).declinesPersonal(row.text)).toBe(row.match);
  }
});

test("screening v1 manifest hashes match the committed case files", () => {
  const manifest = fixture<{ version: number; rulesSha256: string; files: Array<{ path: string; sha256: string }> }>("manifest.json");
  expect(manifest.version).toBe(1);
  expect(manifest.rulesSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(manifest.files.map(file => file.path).sort()).toEqual(["deny-paths.json", "pii.json", "secrets.json"]);
  for (const file of manifest.files) {
    const bytes = readFileSync(join(screeningFixtureDir, file.path));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(file.sha256);
  }
});

test("the screening fixture generator reports a clean checkout", () => {
  const script = resolve(import.meta.dir, "../scripts/screening-fixtures.ts");
  const result = Bun.spawnSync([process.execPath, script, "--check"], { stderr: "pipe" });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});
