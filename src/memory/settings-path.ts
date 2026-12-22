import { join } from "node:path";

export const SETTINGS_FILE = "settings.json";

export function settingsPath(base: string): string { return join(base, SETTINGS_FILE); }
export function repositorySettingsPath(root: string): string { return join(root, ".amem", SETTINGS_FILE); }

/** Set by settings-scope.ts when a command first opens a scope. Hooks and ingest never load that module, so they pay one check. */
interface SettingsScope { active(): boolean; read(path: string, read: () => ReadonlyMap<string, number>): ReadonlyMap<string, number> }
let scope: SettingsScope | undefined;
export function installSettingsScope(installed: SettingsScope): void { scope = installed; }
/** Whether a person's command is running, which never takes a value from the lenient capture-path readers (#1129 R3). */
export function inSettingsScope(): boolean { return scope?.active() === true; }
/** One settings file, read once per command scope; read directly outside one. */
export function scopedRead(path: string, read: () => ReadonlyMap<string, number>): ReadonlyMap<string, number> { return scope ? scope.read(path, read) : read(); }
