export type PurgeWriterRefusalKind = "removed" | "changed" | "setup receipt root not listed";
export type PurgeWriterRefusalPhase = "before-intent" | "staging" | "install";

const markedText = new WeakMap<Error, string>();

/** Keep the detailed person-facing refusal separate from the path-free marked-session projection. */
export function localPurgeWriterRefusal(kind: PurgeWriterRefusalKind, phase: PurgeWriterRefusalPhase, message: string): Error {
  const error = new Error(message);
  if (phase === "before-intent") {
    const cause = kind === "setup receipt root not listed" ? "unlisted receipt root" : kind;
    markedText.set(error, `Local purge refused before continuing: sync placement writer set is ${cause}; run amem migrate --sync-placement --writers to inspect the exact renewal commands, then make a fresh amem purge preview.`);
  }
  return error;
}

/** Only a refusal minted above can leave the marked administrative-error mask. */
export function markedLocalPurgeWriterRefusal(error: unknown): Error | undefined {
  if (error === null || typeof error !== "object") return;
  const message = markedText.get(error as Error);
  return message === undefined ? undefined : new Error(message);
}
