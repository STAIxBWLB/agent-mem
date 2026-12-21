import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { SettingReader } from "./settings-file.ts";

/**
 * #729: a synchronous, memoized module loader that keeps a dependency out of the hook's eager import closure.
 * The package is Bun-only, so `require()` of an ESM `.ts` module without top-level await loads synchronously and
 * callers keep their signatures. A failed load throws to the caller and is not cached; the next call retries.
 * scripts/check-boundary.ts still counts each `require()` edge for source and write-path reachability.
 */
export function lazyModule<T>(load: () => T): () => T {
  let loaded: { value: T } | undefined;
  return () => (loaded ??= { value: load() }).value;
}

const settingsFile = lazyModule(() => require("./settings-file.ts") as typeof import("./settings-file.ts"));
/** #1129: the settings reader for hook-path modules. No file costs one lstat; an invalid file reads as unset, so a hook never fails on it. */
export function hookSettings(base: string): SettingReader {
  let values: ReadonlyMap<string, number> | undefined;
  try { if (lstatSync(join(base, "settings.json"), { throwIfNoEntry: false })) values = settingsFile().readSettingValues(base); } catch { /* built-ins */ }
  return (key, builtIn) => values?.get(key) ?? builtIn;
}
