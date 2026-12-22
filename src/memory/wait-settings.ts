import { hookSettings } from "./hook-settings.ts";
import { MUTATION_BUSY_TIMEOUT_MS } from "./mutation.ts";
import { READ_BUDGET_MS } from "./read-deadline.ts";
import { machineSettings, readSettingValues, type SettingReader } from "./settings-file.ts";

/**
 * #1129 T10: how long a store waits for a lock. A store refuses an invalid settings file when it opens, unless its caller
 * passes a reader under this key: hooks, briefs and MCP (whose tools read their own settings), and the status and
 * projects reports, which must work so the person can find the problem.
 */
export const STORE_SETTINGS = Symbol("store settings");
export type StoreSettings = { [STORE_SETTINGS]?: SettingReader };
export function storeSettings(base: string, options: object = {}): SettingReader { return (options as StoreSettings)[STORE_SETTINGS] ?? machineSettings(base); }
/** Spread into a store's options: an invalid settings file reads as unset for that open. */
export function lenientStore(base: string): StoreSettings { return { [STORE_SETTINGS]: hookSettings(base) }; }

/**
 * The catalog scan is shared: `status` and `projects` read an invalid settings file as unset, but every other command must refuse it.
 * Such a command passes its own strict read under this key, and the scan takes its waits and capture limits from it.
 */
export const SETTING_VALUES = Symbol("setting values");
export type StrictSettings = { [SETTING_VALUES]?: ReadonlyMap<string, number> };
export function strictSettings(base: string): StrictSettings { return { [SETTING_VALUES]: readSettingValues(base) }; }

/** `amem search --all-projects` only: an absent limit takes `search.limit` from the search's own settings read. Hosts keep 50. */
export const CONFIGURED_LIMIT = Symbol("configured limit");

export function sqliteWaitMs(setting: SettingReader): number { return setting("sqlite.busy_timeout_ms", MUTATION_BUSY_TIMEOUT_MS); }
export function readBudgetMs(setting: SettingReader): number { return setting("read.budget_ms", READ_BUDGET_MS); }
/** The deadline of a display read that starts now. An invalid file gives the built-in here; the read's own settings read refuses it. */
export function newReadDeadline(base: string): number { return performance.now() + readBudgetMs(hookSettings(base)); }
