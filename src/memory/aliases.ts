import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleStates } from "./lifecycle-log.ts";
import { canonicalPath } from "./platform.ts";

export const SHARD_SCHEMA = "agent-hub.memory.shard/v1";

export interface AliasOp { schema: typeof SHARD_SCHEMA; op: "alias"; at: string; machine: string; alias: string; key: string; actor: string }
/**
 * #27 option 2: the person's removal of one alias. An append-only op in the same local `aliases.jsonl` (never a shared-v1 segment, so no shared-v1 reader sees a new op
 * kind there: an older reader skips the line and keeps resolving the alias, which is the C1 "local only" placement). The latest op for an alias wins, so after an
 * `unalias` the key resolves to itself again, and a later `alias` op maps it again.
 */
export interface UnaliasOp { schema: typeof SHARD_SCHEMA; op: "unalias"; at: string; machine: string; alias: string; actor: string }
export type AliasLogOp = AliasOp | UnaliasOp;

export function aliasLogPath(base: string): string {
  return join(base, "aliases.jsonl");
}

/**
 * One person-reviewed alias op, appended to `aliases.jsonl`. An alias never chains (its target must not itself be
 * an alias), and a machine that races the append keeps both ops: the latest one wins at read time.
 */
export function appendAlias(base: string, input: { alias: string; key: string; actor: string; machine: string; at?: string }): AliasOp {
  const alias = input.alias.trim(), key = input.key.trim();
  if (!alias || !key) throw new Error("an alias needs both keys");
  if (alias === key) throw new Error("an alias cannot target itself");
  if (resolveAlias(base, key) !== key) throw new Error("an alias cannot target another alias");
  // A forget is terminal: an alias op could otherwise bring a forgotten project's notes back under an active key, or hide an active one behind it.
  const lifecycle = lifecycleStates(base);
  for (const forgotten of [alias, key]) if (lifecycle.get(forgotten) === "forgotten") throw new Error(`project ${forgotten} is forgotten: an alias to or from it would bring it back`);
  // The other direction too, using only the latest op per alias: a target abandoned by a later retarget or a removal is free again.
  const currentTargets = new Set(effectiveAliases(base).values());
  if (currentTargets.has(alias)) throw new Error("an alias target cannot become an alias");
  const op: AliasOp = { schema: SHARD_SCHEMA, op: "alias", at: input.at ?? new Date().toISOString(), machine: input.machine, alias, key, actor: input.actor };
  mkdirSync(base, { recursive: true, mode: 0o700 });
  appendFileSync(aliasLogPath(base), JSON.stringify(op) + "\n", { mode: 0o600 });
  return op;
}

/** The alias log is there but cannot be read (#1314). The text holds no path, key or row, so a marked session and an MCP client see it as is. */
export class AliasLogError extends Error {
  readonly code: string | undefined;
  /** `writing`: met by a call that can have saved something before, so it must not be repeated unchecked. */
  constructor(code: string | undefined, writing = false) {
    // refusal-by-design: world-action make the alias log readable before any project key is resolved.
    super(`aliases.jsonl in the memory home cannot be read (${code ?? "unknown error"}), so renamed projects are unknown. Check that it is a regular file that you can read, then ${writing ? "check the current state before you repeat the call; part of it may have been saved" : "retry"}.`);
    this.code = code;
    this.name = "AliasLogError";
  }
}
interface AliasWatch { base: string; error?: AliasLogError }
/** The watches in use. A caller that is done with one only drops it. */
const watches = new Set<WeakRef<AliasWatch>>();
/** The error for a failed read of the home's log, which every watch on that home keeps. Some callers go on after one, as eviction does, which then keeps every Record. */
export function aliasLogFailure(base: string, error: unknown): AliasLogError {
  const failure = new AliasLogError((error as NodeJS.ErrnoException).code), home = watches.size ? canonicalPath(base) : base;
  for (const ref of watches) { const watch = ref.deref(); if (!watch) watches.delete(ref); else if (watch.base === home) watch.error ??= failure; }
  return failure;
}
/** A check that throws once any read of the home's log has failed since this call, also one whose caller went on. An intake makes it before each row it stores. */
export function aliasWatch(base: string): () => void {
  for (const ref of watches) if (!ref.deref()) watches.delete(ref);
  const watch: AliasWatch = { base: canonicalPath(base) };
  watches.add(new WeakRef(watch));
  return () => { if (watch.error) throw watch.error; };
}
/** Runs `work`, then throws if a read of the home's log failed in it, also one that `work` survived. Its watch ends here, so a long run of calls leaves none to scan. */
export function withAliasWatch(base: string, work: () => void): void {
  const watch: AliasWatch = { base: canonicalPath(base) }, ref = new WeakRef(watch);
  watches.add(ref);
  try { work(); } finally { watches.delete(ref); }
  if (watch.error) throw watch.error;
}
/**
 * Every alias and unalias op in order (the full history); a malformed or unknown line is skipped, never fatal. Only a missing log means no aliases: one that is there
 * but cannot be read is refused (#1314), because an aliased key would otherwise pass for a current one.
 */
export function listAliases(base: string): AliasLogOp[] {
  let text = "";
  try { text = readFileSync(aliasLogPath(base), "utf8"); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A home that is a file has no log. In a home that is a directory the same error comes from a broken link.
    if (code === "ENOENT" || code === "ENOTDIR" && !existsSync(`${base}/`)) return [];
    throw aliasLogFailure(base, error);
  }
  return parseAliases(text);
}

export function parseAliases(text: string): AliasLogOp[] {
  const ops: AliasLogOp[] = [];
  for (const line of text.split("\n").filter(Boolean)) {
    try {
      const op = JSON.parse(line) as AliasLogOp;
      if (op?.schema !== SHARD_SCHEMA || typeof op.alias !== "string") continue;
      if (op.op === "alias" && typeof op.key === "string") ops.push(op);
      else if (op.op === "unalias") ops.push(op);
    } catch { /* a malformed line is skipped */ }
  }
  return ops;
}

/** The aliases in force: for each alias key the latest op decides, and an `unalias` removes it. Map of alias key to canonical key. */
export function effectiveAliases(base: string): Map<string, string> {
  return foldAliases(listAliases(base));
}

export function foldAliases(ops: AliasLogOp[]) {
  const latest = new Map<string, string>();
  for (const op of ops) { if (op.op === "alias") latest.set(op.alias, op.key); else latest.delete(op.alias); }
  return latest;
}

/** The canonical key for a possibly aliased one: the latest op for it, one hop (aliases never chain). An unaliased key is its own canonical key. */
export function resolveAlias(base: string, key: string): string {
  return effectiveAliases(base).get(key) ?? key;
}

/** Every key currently aliased to `canonical`, sorted (the keys whose curated rows the CLI and MCP project filter now covers, #27 option 1). */
export function aliasedKeys(base: string, canonical: string): string[] {
  return [...effectiveAliases(base)].filter(([, key]) => key === canonical).map(([alias]) => alias).sort();
}

/**
 * One person-reviewed removal, appended to `aliases.jsonl`. Nothing is rewritten: the alias line stays in the history and the later op wins. Refused when the key is
 * not aliased now, so a typo never records a removal that means nothing.
 */
export function appendUnalias(base: string, input: { alias: string; actor: string; machine: string; at?: string }): UnaliasOp {
  const alias = input.alias.trim();
  if (!alias) throw new Error("an alias removal needs the alias key");
  if (!effectiveAliases(base).has(alias)) throw new Error(`no alias to remove: ${alias} is not aliased now`);
  const op: UnaliasOp = { schema: SHARD_SCHEMA, op: "unalias", at: input.at ?? new Date().toISOString(), machine: input.machine, alias, actor: input.actor };
  mkdirSync(base, { recursive: true, mode: 0o700 });
  appendFileSync(aliasLogPath(base), JSON.stringify(op) + "\n", { mode: 0o600 });
  return op;
}

