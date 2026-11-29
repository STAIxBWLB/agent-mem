import type { Kind } from "./store.ts";

// Only a type import from store.ts: the store passes its promoted kinds and unsettled horizon in, so this module adds no runtime cycle.
/** The lifecycle fold every curated read shares (#680): forgotten, demoted, settled, superseded (with cycle breaking), promoted copies and expiry, from index metadata alone. Pure: it reads nothing. */
export interface LiveStateInput {
  now: number; ttl: number; unsettledMs: number; promotedKinds: readonly Kind[]; rows: Record<string, string | null>[];
  ops: { id: string; op: string; at: string; target: string; by: string | null }[];
  realms?: Map<string, { id: string; own: number; legacy: number }> | undefined; pruned?: Set<string> | undefined; forgotten?: Iterable<string>;
}
export interface LiveState {
  forgotten: Set<string>; demoted: Map<string, string>; promoted: Set<string>; superseded: Map<string, string>; supersedes: Map<string, string[]>;
  expiry: (r: Record<string, string | null>) => string | null;
}
export function foldLiveState(input: LiveStateInput): LiveState {
  const { now, rows, ops, realms, pruned } = input;
  const born = realms ? new Set([...realms.values()].filter(row => row.own).map(row => row.id)) : undefined;
  const forgotten = new Set([...ops.filter((o) => o.op === "forget").map((o) => o.target), ...(input.forgotten ?? [])]);
  // Deadlines were fixed when the entries were written, so every process (whatever its own TTL) prunes the same rows.
  const deadline = (o: { at: string; by: string | null }) => o.by && !Number.isNaN(Date.parse(o.by)) ? o.by : new Date(Date.parse(o.at) + input.ttl).toISOString();
  const demoted = new Map(ops.filter((o) => o.op === "demote").map((o) => [o.target, deadline(o)]));
  const settled = new Map<string, string>();
  const settlementKey = (id: string, task: string) => born ? `${born.has(id)}:${task}` : task;
  for (const o of ops) if (o.op === "settle") {
    const source = realms?.get(o.id);
    const keys = !realms ? [o.target] : [
      ...(source?.own ? [`true:${o.target}`] : []),
      ...(source?.legacy || !source?.own ? [`false:${o.target}`] : []),
    ];
    for (const key of keys) if (!settled.has(key)) settled.set(key, deadline(o));
  }
  const superseded = new Map<string, string>(), supersededAt = new Map<string, string>();
  // Relations from ops and from notes' own `supersedes` fold together by write time (then id): the latest intent wins.
  const relate = (old: string, newer: string, when: string) => { if (!(when < (supersededAt.get(old) ?? ""))) { superseded.set(old, newer); supersededAt.set(old, when); } };
  for (const o of ops) if (o.op === "supersede" && o.by) relate(o.target, o.by, `${o.at} ${o.by}`);
  const promoted = new Set<string>();
  for (const r of rows) { if (r.supersedes) relate(r.supersedes, r.id!, `${r.at} ${r.id}`); if (r.promoted_from) promoted.add(r.promoted_from); }
  const expiry = (r: Record<string, string | null>): string | null => {
    const id = r.id!;
    if ((demoted.has(id) ? "short" : r.tier) !== "short") return null;
    // A decision, contract or fail of a settled task not yet copied to long-term waits for its promotion, never expires
    // first; a note saved short-term after the settlement carries its own deadline and stays short-term.
    // A superseded one is held too: if its replacement goes, it shows again, and a rebuild must find it the same way.
    const taskDeadline = r.task ? settled.get(settlementKey(id, r.task)) : undefined;
    if (r.tier === "short" && !demoted.has(id) && !r.expires && taskDeadline && input.promotedKinds.includes(r.kind as Kind)) return null;
    // A deadline written into the note (no task, a late note, an explicit short horizon) is its own, whatever the task does.
    return demoted.get(id) ?? r.expires ?? (r.task ? taskDeadline ?? new Date(Date.parse(r.at!) + input.unsettledMs).toISOString() : new Date(Date.parse(r.at!) + input.ttl).toISOString());
  };
  // A newer entry that was forgotten, expired or pruned no longer replaces anything: the older one shows again. A
  // promoted source lives on as its copy.
  const byId = new Map(rows.map((r) => [r.id!, r]));
  const copyOf = new Map(rows.filter((r) => r.promoted_from).map((r) => [r.promoted_from!, r.id!]));
  const gone = (id: string): boolean => {
    if (pruned?.has(id)) return true;
    const r = byId.get(id);
    if (!r || forgotten.has(id) || (r.promoted_from && forgotten.has(r.promoted_from))) return true;
    const copy = copyOf.get(id);
    if (copy) return gone(copy);
    const e = expiry(r);
    return e !== null && Date.parse(e) <= now;
  };
  // A promoted entry lives on as its copy, on either side of a relation: a promoted replacement still replaces, and a
  // promoted entry that was replaced stays replaced.
  const last = (id: string) => { let to = id; for (let c = copyOf.get(to); c; c = copyOf.get(to)) to = c; return to; };
  for (const [old, newer] of [...superseded]) {
    superseded.set(old, last(newer));
    const copy = last(old);
    if (copy !== old && !superseded.has(copy)) { superseded.set(copy, last(newer)); supersededAt.set(copy, supersededAt.get(old)!); }
  }
  for (const [old, newer] of superseded) if (gone(newer)) superseded.delete(old);
  // Supersessions made apart (two processes, two machines) can close a cycle that would hide every entry in it: the
  // earliest relation in the cycle gives way, so the latest intent stands, the same in every process. Each entry has
  // one replacement, so a chain holds at most one cycle.
  const when = (id: string) => `${supersededAt.get(id) ?? ""} ${id}`; // write time, then ids: the same in every process
  for (const start of [...superseded.keys()]) {
    const seen: string[] = [];
    for (let at: string | undefined = start; at !== undefined && superseded.has(at); at = superseded.get(at)) {
      const i = seen.indexOf(at);
      if (i >= 0) { superseded.delete(seen.slice(i).reduce((x, y) => (when(y) < when(x) ? y : x))); break; }
      seen.push(at);
    }
  }
  const supersedes = new Map<string, string[]>(); // the reverse: what each newer entry replaced
  for (const [old, newer] of superseded) supersedes.set(newer, [...(supersedes.get(newer) ?? []), old]);
  return { forgotten, demoted, promoted, superseded, supersedes, expiry };
}
