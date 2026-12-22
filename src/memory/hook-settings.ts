import { lstatSync } from "node:fs";
import { lazyModule } from "./lazy-module.ts";
import type { SettingReader } from "./settings-file.ts";
import { settingsPath } from "./settings-path.ts";

const settingsFile = lazyModule(() => require("./settings-file.ts") as typeof import("./settings-file.ts"));
/** #1129: the settings reader for hook-path modules. No file costs one lstat; an invalid file reads as unset, so a hook never fails on it. */
export function hookSettings(base: string): SettingReader {
  let values: ReadonlyMap<string, number> | undefined;
  try { if (lstatSync(settingsPath(base), { throwIfNoEntry: false })) values = settingsFile().readSettingValues(base); } catch { /* built-ins */ }
  return (key, builtIn) => values?.get(key) ?? builtIn;
}
