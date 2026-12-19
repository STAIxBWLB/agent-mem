import { afterEach, expect, mock, test } from "bun:test";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJSON } from "../src/memory/generation.ts";
import { REALM_EXTENSION_LOG } from "../src/memory/sync-placement-realm-extension-storage.ts";
import * as history from "../src/memory/sync-placement-writer-history.ts";
import { closeInventoryFixtures, inventoryFixture } from "./fakes/sync-placement-inventory.ts";

// #874 (B): a sealed-profile read that straddles a renewal phase change retries a bounded number of times, only on `changed`.
const real = { ...history };
let script: (InstanceType<typeof SharedWriterRevisionError>["code"] | (() => void) | undefined)[] = [];
let calls = 0;
mock.module("../src/memory/sync-placement-writer-history.ts", () => ({
  ...real,
  readProfileWriterAnchors: (...args: Parameters<typeof real.readProfileWriterAnchors>) => {
    const step = script[calls++];
    if (typeof step === "string") throw new SharedWriterRevisionError(step);
    const anchors = real.readProfileWriterAnchors(...args);
    step?.();
    return anchors;
  },
}));
// Bun 1.5 evaluates modules again per test file once a file mocks one. Take the error class from the same
// module instance the source under test loads, so its instanceof check sees the scripted `changed` (#1065).
const { SharedWriterRevisionError } = await import("../src/memory/sync-placement-writer-revision-format.ts");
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

test("#874: a moved extension at the final recheck retries once after a complete anchor read", async () => {
  const { home, project } = await admitted();
  const before = resolveShardProfile(home, { project });
  // Change the captured stamp once without changing the valid chain or relying on clock resolution.
  script = [() => utimesSync(join(home, REALM_EXTENSION_LOG), 1, 1)]; calls = 0;
  expect(resolveShardProfile(home, { project })).toEqual(before);
  expect(calls).toBe(2);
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
