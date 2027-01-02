import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { formatFloorAtLeast } from "../src/memory/formats.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
// One home per record: the floor cache does not see a same-size rewrite within one stat tick (#1304).
function home(floor?: { surface: string; minReader: string }): string {
  const root = mkdtempSync(join(tmpdir(), "amem-curated-floor-")); roots.push(root);
  if (floor) writeFileSync(join(root, "formats.json"), JSON.stringify([{ ...floor, since: "fixture" }]));
  return root;
}
for (const surface of ["home", "curated"]) test(`${surface} admission needs a person floor at the supporting release`, () => {
  expect(formatFloorAtLeast(home(), "curated", "2.3.0")).toBe(false);
  for (const [minReader, expected] of [["2.2.9", false], ["2.3.0", true], ["2.3.1", true]] as const)
    expect(formatFloorAtLeast(home({ surface, minReader }), "curated", "2.3.0")).toBe(expected);
  expect(formatFloorAtLeast(home({ surface: "capture", minReader: "9.0.0" }), "curated", "2.3.0")).toBe(false);
});
