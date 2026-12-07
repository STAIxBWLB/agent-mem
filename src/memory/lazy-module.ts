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
