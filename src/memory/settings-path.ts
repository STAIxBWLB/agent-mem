import { join } from "node:path";

export const SETTINGS_FILE = "settings.json";

export function settingsPath(base: string): string { return join(base, SETTINGS_FILE); }
