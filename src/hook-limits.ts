import { HOOK_CONTEXT_BYTES } from "./hook-contract.ts";
import { CAPTURE_MAX_EXCERPT, CAPTURE_MAX_PATHS } from "./memory/capture-input.ts";
import { type AmemConfig, loadAmemConfig, repoConfigRoot } from "./memory/config.ts";
import { hookSettings, repositoryHookSettings } from "./memory/hook-settings.ts";
import type { SettingReader } from "./memory/settings-file.ts";

/** #1129 T10: the limits a hook reads from settings. The hook loads this module lazily, outside its eager import closure. */
export { hookSettings };
const builtInSettings: SettingReader = (_key, builtIn) => builtIn;

/** `hook.context_bytes` alone, for the SessionStart recap a person sees. */
export function hookContextSetting(base?: string, cwd?: string): number {
  const setting = base === undefined || cwd === undefined ? builtInSettings : repositoryHookSettings(base, repoConfigRoot(cwd));
  return setting("hook.context_bytes", HOOK_CONTEXT_BYTES);
}

/** The byte limit of one hook's context: the lowest of the setting, the person's `briefBytes` and the caller's `maxTokens`. */
export function hookContextBytes(base: string, cwd: string, maxTokens?: number): number {
  const root = repoConfigRoot(cwd), setting = repositoryHookSettings(base, root), limit = setting("hook.context_bytes", HOOK_CONTEXT_BYTES);
  return Math.min(limit, loadAmemConfig(base, root).config.briefBytes ?? limit, Math.max(1, Number.isFinite(maxTokens) ? Math.floor(maxTokens!) : limit));
}

/** The policy configuration a hook stages capture under, with its excerpt and path caps already lowered by the settings. */
export function hookCaptureConfig(base: string, cwd: string): AmemConfig & { excerptBytes: number; capturePaths: number } {
  const root = repoConfigRoot(cwd), { config } = loadAmemConfig(base, root), setting = repositoryHookSettings(base, root);
  const excerpt = setting("capture.max_excerpt", CAPTURE_MAX_EXCERPT), paths = setting("capture.max_paths", CAPTURE_MAX_PATHS);
  return { ...config, excerptBytes: Math.min(excerpt, config.excerptBytes ?? excerpt), capturePaths: Math.min(paths, config.capturePaths ?? paths) };
}
