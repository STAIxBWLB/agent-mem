// #893 item 6 (review round 2): on a placement (v3) home, a selector pair read torn by a publication that already finished
// is read again at both entry points (readSelector and readShardedSelection); stable invalid metadata still refuses.
import { afterEach, expect, spyOn, test } from "bun:test";
import * as raceFs from "node:fs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readSelector, writeProfileJSON } from "../src/memory/generation.ts";
import { readShardedSelection } from "../src/memory/shard.ts";
import { closeInventoryFixtures, inventoryFixture } from "./fakes/sync-placement-inventory.ts";

const saved = process.env.AMEM_HOME;
afterEach(() => { closeInventoryFixtures(); if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; });

/** After the reader stamps the pair, a writer leaves shards.json invalid for exactly one read, then publishes a valid pair. */
function tornOnce(home: string) {
  const file = join(home, "shards.json"), valid = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const lstat = raceFs.lstatSync, open = raceFs.openSync, close = raceFs.closeSync;
  let stage: "armed" | "torn" | "reading" | "done" = "armed", fd: number | undefined;
  const spies = [
    spyOn(raceFs, "lstatSync").mockImplementation(((...args: Parameters<typeof lstat>) => {
      const result = Reflect.apply(lstat, raceFs, args);
      if (stage === "armed" && args[0] === file) { stage = "torn"; writeProfileJSON(file, { ...valid, selectorRevision: "0".repeat(64) }); }
      return result;
    }) as typeof lstat),
    spyOn(raceFs, "openSync").mockImplementation(((...args: Parameters<typeof open>) => {
      const opened = Reflect.apply(open, raceFs, args) as number;
      if (stage === "torn" && args[0] === file) { stage = "reading"; fd = opened; }
      return opened;
    }) as typeof open),
    spyOn(raceFs, "closeSync").mockImplementation(((...args: Parameters<typeof close>) => {
      const result = Reflect.apply(close, raceFs, args);
      if (stage === "reading" && args[0] === fd) { stage = "done"; writeProfileJSON(file, valid); }
      return result;
    }) as typeof close),
  ];
  return { restore: () => { for (const spy of spies) spy.mockRestore(); }, fired: () => stage === "done", valid };
}

async function v3Home() {
  const f = await inventoryFixture(1); process.env.AMEM_HOME = f.home;
  expect(JSON.parse(readFileSync(join(f.home, "profile.json"), "utf8")).schema).toBe("agent-mem.profile/v3");
  return f.home;
}

test("#893 v3: readSelector reads a torn pair again after the publication finished", async () => {
  const home = await v3Home(), want = readSelector(home).revision, torn = tornOnce(home);
  let got: string;
  try { got = readSelector(home).revision; } finally { torn.restore(); }
  expect(torn.fired()).toBe(true); expect(got).toBe(want);
});

test("#893 v3: readShardedSelection reads a torn pair again after the publication finished", async () => {
  const home = await v3Home(), want = readShardedSelection(home), torn = tornOnce(home);
  let got: ReturnType<typeof readShardedSelection>;
  try { got = readShardedSelection(home); } finally { torn.restore(); }
  expect(torn.fired()).toBe(true); expect(got).toEqual(want);
});

test("#893 v3 control: stable invalid placement metadata still refuses at both entry points", async () => {
  const home = await v3Home(), file = join(home, "shards.json");
  writeProfileJSON(file, { ...JSON.parse(readFileSync(file, "utf8")), selectorRevision: "0".repeat(64) });
  expect(() => readSelector(home)).toThrow();
  expect(() => readShardedSelection(home)).toThrow();
});
