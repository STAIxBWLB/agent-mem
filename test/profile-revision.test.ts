import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { profileRevision, resolveShardProfile, shardDir, aliasLogPath, userShardDir } from "../src/index.ts";
import { createPlacementInspectionFixture } from "./fakes/sync-placement-inspection.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

test("#1220 revision covers the split binding, user overlay, alias, activation and journal", async () => {
  const f = await createPlacementInspectionFixture();
  try {
    const opts = { project: f.project }, dir = shardDir(f.home, f.project);
    const epoch = join(f.home, "sync-placement", "epochs", f.epochHash);
    const token = () => profileRevision(f.home, opts);
    const original = token();
    expect(token()).toBe(original);
    expect(profileRevision(f.home, { user: true })).not.toBe(original);
    for (const file of [join(f.home, "profile.json"), join(f.home, "shards.json"), join(dir, "generation.json"),
      join(dir, "generation-seal.json"), join(dir, "migration-sources.json"), join(dir, "project.json"),
      join(userShardDir(f.home), "machine.json"), join(epoch, "activation.json"), join(epoch, "epoch.json")]) {
      const before = token(), data = readFileSync(file);
      writeFileSync(file, "{}", { mode: 0o600 });
      if (["profile.json", "shards.json", "activation.json", "epoch.json"].some(name => file.endsWith("/" + name))) expect(token).toThrow();
      else expect(token(), file).not.toBe(before);
      if (!file.startsWith(userShardDir(f.home))) expect(() => resolveShardProfile(f.home, opts)).toThrow();
      writeFileSync(file, data);
      expect(resolveShardProfile(f.home, opts).placementHead).toBe(f.epochHash);
    }
    for (const file of [aliasLogPath(f.home), join(epoch, "records-00000.jsonl")]) {
      const before = token();
      appendFileSync(file, "a", { mode: 0o600 });
      const created = token();
      expect(created).not.toBe(before);
      appendFileSync(file, "b");
      expect(token()).not.toBe(created);
    }
    renameSync(dir, dir + ".saved");
    symlinkSync(dir + ".saved", dir);
    expect(token).toThrow();
  } finally { f.close(); }
});

test("#1220 revision is scoped to a canonical home and rejects a linked selector", () => {
  const f = hookFixture();
  try {
    mkdirSync(f.base);
    const link = join(f.root, "linked");
    const file = join(f.base, "profile.json");
    writeFileSync(file, JSON.stringify({ schema: "agent-mem.profile/v1", kind: "shared-v1" }));
    symlinkSync(f.base, link);
    expect(profileRevision(link)).toBe(profileRevision(f.base));
    rmSync(file);
    symlinkSync("missing", file);
    expect(() => profileRevision(f.base)).toThrow();
  } finally { f.close(); }
});
