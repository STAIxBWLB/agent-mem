import { dirname, join } from "node:path";
import { canonicalPath } from "./platform.ts";
import { installSettingsScope, SETTINGS_FILE } from "./settings-path.ts";

/**
 * #1129 R3: a command a person runs takes every setting from one strict read. `runCli` and each console request open a scope; the
 * first read of a settings file inside it keeps its outcome (the values, a missing file or the refusal) and every later read in that
 * scope gets the same one, so a file edited, repaired or created midway never mixes two versions. Nothing is read when it opens.
 *
 * Outside a scope every call reads the file itself, as before: hooks and ingest, the MCP server (its open stores keep their waits,
 * D11), library callers (one read per call), and D8's `status`, `projects` and `sync --status`. A scope lives as long as its command; this is not a process cache.
 */
type Outcome = { value: ReadonlyMap<string, number> } | { error: unknown };
type Scope = Map<string, Outcome>;
let storage: import("node:async_hooks").AsyncLocalStorage<Scope | undefined> | undefined;

const keyOf = (path: string) => join(canonicalPath(dirname(path)), SETTINGS_FILE);
const open = () => {
  if (storage) return storage;
  storage = new (require("node:async_hooks") as typeof import("node:async_hooks")).AsyncLocalStorage<Scope | undefined>();
  installSettingsScope({
    active: () => storage!.getStore() !== undefined,
    read(path, read) {
      const scope = storage!.getStore();
      if (!scope) return read();
      const key = keyOf(path);
      let outcome = scope.get(key);
      if (!outcome) {
        try { outcome = { value: read() }; } catch (error) { outcome = { error }; }
        scope.set(key, outcome);
      }
      if ("error" in outcome) throw outcome.error;
      return outcome.value;
    },
  });
  return storage;
};

/** Run one command. A nested command reuses the open scope; `fresh` starts a new one (each console request). */
export function withSettingsScope<T>(run: () => T, fresh = false): T {
  const scopes = open();
  return !fresh && scopes.getStore() ? run() : scopes.run(new Map(), run);
}

/** Read the files as they are now: `amem config set --confirm` must see another writer's edit under the lock before it writes. */
export function withoutSettingsScope<T>(run: () => T): T {
  return storage?.getStore() ? storage.run(undefined, run) : run();
}

/** After this command wrote `path`, its later reads see the new file. */
export function forgetScopedSettings(path: string): void { storage?.getStore()?.delete(keyOf(path)); }
