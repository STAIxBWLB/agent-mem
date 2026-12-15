import { afterEach, expect, mock, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJSON } from "../src/memory/generation.ts";
import * as history from "../src/memory/sync-placement-writer-history.ts";
import { SharedWriterRevisionError } from "../src/memory/sync-placement-writer-revision-format.ts";
import { closeInventoryFixtures, inventoryFixture } from "./fakes/sync-placement-inventory.ts";

// #874 (B): a sealed-profile read that straddles a renewal phase change retries a bounded number of times, only on `changed`.
const real = { ...history };
let script: (SharedWriterRevisionError["code"] | undefined)[] = [];
let calls = 0;
mock.module("../src/memory/sync-placement-writer-history.ts", () => ({
  ...real,
  readProfileWriterAnchors: (...args: Parameters<typeof real.readProfileWriterAnchors>) => {
    const code = script[calls++];
    if (code) throw new SharedWriterRevisionError(code);
    return real.readProfileWriterAnchors(...args);
  },
}));
const { applyRealmAdmission } = await import("../src/memory/sync-placement-realm-admission.ts");
const { resolveShardProfile } = await import("../src/memory/shard.ts");
const { PROFILE_CHANGED_ATTEMPTS } = await import("../src/memory/sync-placement-realm-effective.ts");

afterEach(() => { script = []; calls = 0; closeInventoryFixtures(); });

async function admitted() {
  const { home, projects } = await inventoryFixture(1, undefined, true);
  writeFileSync(join(home, "formats.json"), canonicalJSON([{ surface: "home", minReader: "0.22.0", since: "2026-11-06" }]) + "\n", { mode: 0o600 });
  const project = "example.test/placement/later";
  expect(await applyRealmAdmission(home, project, { mode: "apply" })).toMatchObject({ state: "admitted" });
  return { home, project: projects[0]! };
}

test("#874: a profile read retries `changed` up to the bound and then succeeds", async () => {
  const { home, project } = await admitted();
  const before = resolveShardProfile(home, { project });
  script = Array(PROFILE_CHANGED_ATTEMPTS - 1).fill("changed"); calls = 0;
  expect(resolveShardProfile(home, { project })).toEqual(before);
  expect(calls).toBe(PROFILE_CHANGED_ATTEMPTS);
}, 60_000);

test("#874: `changed` past the bound, and every other cause on the first read, fail closed", async () => {
  const { home, project } = await admitted();
  script = Array(PROFILE_CHANGED_ATTEMPTS).fill("changed"); calls = 0;
  expect(() => resolveShardProfile(home, { project })).toThrow(/realm extension metadata is invalid/);
  expect(calls).toBe(PROFILE_CHANGED_ATTEMPTS);
  for (const code of ["invalid", "pending", "bound", "staging"] as const) {
    script = [code]; calls = 0;
    expect(() => resolveShardProfile(home, { project })).toThrow(/realm extension metadata is invalid/);
    expect(calls, code).toBe(1);
  }
}, 60_000);
