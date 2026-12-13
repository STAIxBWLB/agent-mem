export type PurgeWriterRefusalKind = "removed" | "changed" | "setup receipt root not listed";
export type PurgeWriterRefusalPhase = "before-intent" | "staging" | "install";

const markedText = new WeakMap<Error, string>();

/** Keep the detailed person-facing refusal separate from the path-free marked-session projection. */
export function localPurgeWriterRefusal(kind: PurgeWriterRefusalKind, phase: PurgeWriterRefusalPhase, message: string): Error {
  const error = new Error(message);
  const cause = kind === "setup receipt root not listed" ? "unlisted receipt root" : kind;
  const text = phase === "before-intent"
    ? `Local purge refused before continuing: sync placement writer set is ${cause}; run amem migrate --sync-placement --writers to inspect the exact renewal commands, then make a fresh amem purge preview.`
    : phase === "staging"
      ? `Local purge refused during staging: sync placement writer set is ${cause}. The purge intent is retained; restore the writer state and run amem purge --resume, which will discard this incomplete stage.`
      : `Local purge refused during install: sync placement writer set is ${cause}. The cut is retained; restore the exact writer state and run amem purge --resume.`;
  markedText.set(error, text);
  return error;
}

/** Only a refusal minted above can leave the marked administrative-error mask. */
export function markedLocalPurgeWriterRefusal(error: unknown): Error | undefined {
  if (error === null || typeof error !== "object") return;
  const message = markedText.get(error as Error);
  return message === undefined ? undefined : new Error(message);
}
