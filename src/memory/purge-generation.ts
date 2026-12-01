import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { types } from "node:util";
import { hashJSON, writeProfileJSON } from "./generation.ts";
import { PURGE_INTENT_FILE, purgePending } from "./purge-intent.ts";
import { withNoLiveReaderAdmission } from "./reader-lease.ts";
import { assertPlacementActivationOwner, type PlacementActivationOwner } from "./sync-placement-activation-proof.ts";

const SCHEMA = "agent-mem.purge-intent/v1";
const LIMIT = 4096;
const ID = /^[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
const unavailable = (): never => { throw new Error("Local purge intent is unavailable or invalid; keep the home closed and use amem doctor to check the barrier."); };

interface PurgeBinding {
  generation: string;
  epoch: string;
}

export interface PurgePreparation {
  source: PurgeBinding & { binding: string; writerRevision: string; journal: string };
  successor: PurgeBinding;
  planSeal: string;
}

export interface PurgeState extends PurgePreparation {
  schema: typeof SCHEMA;
  phase: "prepared";
  seal: string;
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || types.isProxy(value) || Array.isArray(value)) return unavailable();
  const fields = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(fields).length !== keys.length || !keys.every(key => fields[key]?.enumerable && "value" in fields[key]!)) return unavailable();
  return Object.fromEntries(keys.map(key => [key, fields[key]!.value]));
}

function hex(value: unknown, pattern: RegExp): string {
  return typeof value === "string" && pattern.test(value) ? value : unavailable();
}

function preparation(value: unknown): PurgePreparation {
  const input = record(value, ["source", "successor", "planSeal"]);
  const source = record(input.source, ["generation", "epoch", "binding", "writerRevision", "journal"]);
  const successor = record(input.successor, ["generation", "epoch"]);
  const state: PurgePreparation = {
    source: {
      generation: hex(source.generation, ID), epoch: hex(source.epoch, HASH), binding: hex(source.binding, HASH),
      writerRevision: hex(source.writerRevision, HASH), journal: hex(source.journal, HASH),
    },
    successor: { generation: hex(successor.generation, ID), epoch: hex(successor.epoch, HASH) },
    planSeal: hex(input.planSeal, HASH),
  };
  if (state.source.generation === state.successor.generation || state.source.epoch === state.successor.epoch) return unavailable();
  return state;
}

/** A structured receipt is diagnostic evidence. Every other file shape still blocks normal admission. */
export function readPurgeState(home: string): PurgeState | undefined {
  if (!purgePending(home)) return undefined;
  const file = join(home, PURGE_INTENT_FILE);
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return unavailable(); }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid?.() ?? -1)
      || (stat.mode & 0o777n) !== 0o600n || stat.size > BigInt(LIMIT)) return unavailable();
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (count === 0) break;
      length += count;
    }
    const after = fstatSync(fd, { bigint: true }), named = lstatSync(file, { bigint: true });
    if (length !== Number(stat.size) || [after, named].some(value =>
      value.dev !== stat.dev || value.ino !== stat.ino || value.size !== stat.size || value.ctimeNs !== stat.ctimeNs)) return unavailable();
    const input = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))),
      ["schema", "phase", "source", "successor", "planSeal", "seal"]);
    const body: Omit<PurgeState, "seal"> = { schema: SCHEMA, phase: "prepared",
      ...preparation({ source: input.source, successor: input.successor, planSeal: input.planSeal }) };
    if (input.schema !== SCHEMA || input.phase !== body.phase || input.seal !== hashJSON(body)) return unavailable();
    return { ...body, seal: input.seal };
  } catch { return unavailable(); }
  finally { closeSync(fd); }
}

/** Install the first local barrier while the profile lock and mutation fences are held. */
export function writePurgeState(home: string, input: PurgePreparation, owner: PlacementActivationOwner): PurgeState {
  assertPlacementActivationOwner(owner, home);
  const body: Omit<PurgeState, "seal"> = { schema: SCHEMA, phase: "prepared", ...preparation(input) };
  const state = { ...body, seal: hashJSON(body) };
  return withNoLiveReaderAdmission(home, () => {
    assertPlacementActivationOwner(owner, home);
    if (purgePending(home)) return unavailable();
    writeProfileJSON(join(home, PURGE_INTENT_FILE), state);
    assertPlacementActivationOwner(owner, home);
    return state;
  }, { includeShards: true });
}
