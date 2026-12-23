import { lstatSync } from "node:fs";
import { lazyModule } from "./lazy-module.ts";
import type { SettingReader } from "./settings-file.ts";
import { inSettingsScope, repositorySettingsPath, settingsPath } from "./settings-path.ts";

const settingsFile = lazyModule(() => require("./settings-file.ts") as typeof import("./settings-file.ts"));
// One hook asks several times, so the parsed values are kept while every file's identity is unchanged.
const kept = new Map<string, { stamp: string; values: ReadonlyMap<string, number> | undefined }>();
function reader(paths: readonly string[], read: () => ReadonlyMap<string, number>): SettingReader {
  let values: ReadonlyMap<string, number> | undefined;
  // A person's command has its own snapshot and refuses an invalid file; the process-wide cache below could hold another version.
  if (inSettingsScope()) values = read();
  else try {
    // Same-size rewrites can share a timestamp tick. Only cache files older than 50 ms at stat time.
    const cutoff = Date.now() - 50;
    const stats = paths.map(path => { try { return lstatSync(path, { bigint: true, throwIfNoEntry: false }); } catch { return null; } });
    if (stats.some(s => s === null || (s && s.ctimeMs >= cutoff))) {
      kept.delete(paths.join("\0"));
      values = read();
    } else if (stats.some(Boolean)) {
      const id = paths.join("\0"), stamp = stats.map(s => s ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : "").join("|");
      let entry = kept.get(id);
      if (entry?.stamp !== stamp) {
        let fresh: ReadonlyMap<string, number> | undefined;
        try { fresh = read(); } catch { /* an invalid file reads as unset */ }
        // ponytail: a long-lived host with many repositories drops the whole cache at 16; evict one entry if that ever shows up.
        if (kept.size >= 16) kept.clear();
        kept.set(id, entry = { stamp, values: fresh });
      }
      values = entry.values;
    }
  } catch { /* built-ins */ }
  return (key, builtIn) => values?.get(key) ?? builtIn;
}

/** #1129: the settings reader for hook-path modules. No file costs one lstat; an invalid file reads as unset, so a hook never fails on it. */
export function hookSettings(base: string): SettingReader { return reader([settingsPath(base)], () => settingsFile().readSettingValues(base)); }

/** The same reader narrowed by the repository's own settings file (repository-narrow keys only). Two lstats when neither file exists. */
export function repositoryHookSettings(base: string, repoRoot: string | undefined): SettingReader {
  return reader([settingsPath(base), ...(repoRoot === undefined ? [] : [repositorySettingsPath(repoRoot)])], () => settingsFile().readHookValues(base, repoRoot));
}
