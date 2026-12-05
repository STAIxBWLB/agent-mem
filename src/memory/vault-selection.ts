import type { VaultSelection } from "./vault.ts";

export function validateVaultSelection(options: VaultSelection): void {
  if (!options || typeof options.project !== "string" || !options.project.trim() || options.project.length > 400
    || !options.policy || typeof options.policy.screen !== "function" || options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 200)) throw new Error(
    /* refusal-by-design: operator-knowledge the caller supplies its bound project, privacy policy and valid limit. */
    "invalid startup-bound vault selection",
  );
}
