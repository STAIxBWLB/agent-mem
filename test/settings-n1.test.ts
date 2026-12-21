import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadAmemConfig } from "../src/memory/config.ts";
import { readCaptureConfig } from "../src/memory/capture.ts";
import { shardWindowDays } from "../src/memory/capture-windows.ts";
import { SETTINGS_FILE, settingsPath } from "../src/memory/settings.ts";

// #1129 D1 / R7: a home holding the new settings file stays readable by the existing reader paths for amem.config.json and the
// capture configs, without refusal, and none of them parse it. The released-amem check against the pinned host is T13.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("the existing readers ignore settings.json, even one they could not parse", () => {
  const base = mkdtempSync(join(tmpdir(), "amem-settings-n1-")), shard = join(base, "shard");
  roots.push(base);
  mkdirSync(shard);
  writeFileSync(join(base, "amem.config.json"), JSON.stringify({ capture: { capMb: 64, retentionDays: 50 } }));
  writeFileSync(join(base, "capture-config.json"), JSON.stringify({ tool_retention_days: 10, retention_days: 40 }));
  const before = { machine: loadAmemConfig(base).config, capture: readCaptureConfig(shard, base), windows: shardWindowDays(shard, base) };
  // Keys an older amem.config.json reader refuses, plus a key unknown even to this release: no current reader may look.
  writeFileSync(settingsPath(base), JSON.stringify({ "capture.retention_days": 90, "decay.days": 5, "from.a.later.release": 1 }));
  expect(loadAmemConfig(base).config).toEqual(before.machine);
  expect(readCaptureConfig(shard, base)).toEqual(before.capture);
  expect(shardWindowDays(shard, base)).toEqual(before.windows);
});

test("only the resolver names the settings file in the memory code", () => {
  const root = resolve(import.meta.dir, "../src/memory"), users: string[] = [];
  const walk = (dir: string) => { for (const name of readdirSync(dir)) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else if (path.endsWith(".ts") && readFileSync(path, "utf8").includes(`"${SETTINGS_FILE}"`)) users.push(path.slice(root.length + 1)); } };
  walk(root);
  expect(users.sort()).toEqual(["lazy-module.ts", "settings-file.ts", "settings.ts"]); // host setup files (setup-*.ts) name their agents' own settings.json, not the memory home
});
