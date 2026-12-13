import type { BoundProfile } from "./generation.ts";

type Reconcile = { canonical: string; aliases: readonly string[] };
const reconciliations = new WeakMap<object, Reconcile | undefined>();

/** Register internal project binding state without adding a method to MemoryStore's host-facing API. */
export function bindStoreProjectScope(store: object, reconcile: Reconcile | undefined): void {
  reconciliations.set(store, reconcile ? { canonical: reconcile.canonical, aliases: [...reconcile.aliases] } : undefined);
}

/** The one scope predicate shared by MemoryStore guards and decay review. */
export function projectScopeMatches(store: object, profile: Pick<BoundProfile, "sharded" | "shardUser" | "shardKey">, project: string): boolean {
  if (!profile.sharded || profile.shardUser || profile.shardKey === project) return true;
  const reconcile = reconciliations.get(store);
  return reconcile?.canonical === project && profile.shardKey !== undefined && reconcile.aliases.includes(profile.shardKey);
}
