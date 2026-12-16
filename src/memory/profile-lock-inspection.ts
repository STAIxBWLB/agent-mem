/** Read bounded, stable metadata only on an existing profile-lock refusal. */
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { canonicalJSON } from "./generation.ts";
import { homeIdentityMatches } from "./home-identity.ts";
import { processLiveness, realPath } from "./platform.ts";
import { isPlacementMutation, ProfileLockError, type Family } from "./profile-lock-diagnostic.ts";
import { validatePlacementProfile, validatePlacementShards } from "./sync-placement-format.ts";
import { readRealmIntent } from "./sync-placement-realm-intent-storage.ts";
import { REALM_INTENT_PREFIX } from "./sync-placement-realm-pending.ts";
import { readRemoteAdoption } from "./sync-placement-remote-stage.ts";

// This signal never escapes inspectLock. Unverified evidence cannot select a recovery command.
const invalid = new Error("unverified profile lock evidence");
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const hex = (v: unknown, width: number): v is string => typeof v === "string" && v.length === width && !/[^a-f0-9]/.test(v);
function owned(s: BigIntStats, limit: number, privateFile = true): void {
  if (!s.isFile() || s.isSymbolicLink() || s.uid !== BigInt(process.getuid?.() ?? -1) || s.nlink !== 1n
    || (s.mode & (privateFile ? 0o077n : 0o022n)) !== 0n || s.size > BigInt(limit)) throw invalid;
}

function evidence(home: string, observed?: BigIntStats) {
  const checks: (() => void)[] = [];
  const pin = (file: string, stat: BigIntStats) => {
    checks.push(() => { if (!same(stat, lstatSync(file, { bigint: true }))) throw invalid; });
  };
  const read = (name: string, limit: number, privateFile = true): Record<string, unknown> | undefined => {
    const file = join(home, name), before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!before) {
      checks.push(() => { if (lstatSync(file, { throwIfNoEntry: false })) throw invalid; });
      return;
    }
    if (name === "profile.lock" && observed && !same(before, observed)) throw invalid;
    owned(before, limit, privateFile);
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!same(before, stat)) throw invalid;
      const bytes = Buffer.alloc(Number(stat.size) + 1);
      let count = 0;
      while (count < bytes.length) {
        const n = readSync(fd, bytes, count, bytes.length - count, count);
        if (!n) break;
        count += n;
      }
      if (count !== Number(stat.size) || !same(stat, fstatSync(fd, { bigint: true })) || !same(stat, lstatSync(file, { bigint: true }))) throw invalid;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count));
      const value: unknown = JSON.parse(text);
      if (!object(value)) throw invalid;
      if (name === "profile.lock" && Object.hasOwn(value, "operation") && canonicalJSON(value) !== text) throw invalid;
      pin(file, stat);
      return value;
    } finally { closeSync(fd); }
  };
  // Recheck the original lock last, including after the process identity probe.
  return { read, pin, verify() { for (const check of checks.reverse()) check(); } };
}

/** ponytail: 20,000 home names / 8 MiB of names, 256 renewal stages and one admission key.
 * A larger home needs a reviewed bounded descriptor inventory before it can get these hints. */
function retained(home: string, files: ReturnType<typeof evidence>, profile: Record<string, unknown>, admit: boolean) {
  const root = lstatSync(home, { bigint: true });
  if (admit) files.pin(home, root);
  const reader = opendirSync(home), prefix = "sync-placement-writer-renewal.json.pending-";
  let names = 0, staging = 0, nameBytes = 0, admission: string | undefined;
  let remoteStage: string | undefined, expectedStage: string | undefined;
  try {
    for (;;) {
      const entry = reader.readSync();
      if (!entry) break;
      const name = entry.name;
      if (++names > 20_000 || (nameBytes += Buffer.byteLength(name)) > 8 * 1024 * 1024) throw invalid;
      if (name.startsWith(prefix) && hex(name.slice(prefix.length), 64)) {
        if (++staging > 256) throw invalid;
        const file = join(home, name), stat = lstatSync(file, { bigint: true });
        owned(stat, 1048576);
        files.pin(file, stat);
      }
      if (!admit) continue;
      if (name.startsWith(".placement-remote-adoption-")) {
        if (remoteStage || !entry.isDirectory()) throw invalid;
        remoteStage = name;
        continue;
      }
      const local = name.startsWith(REALM_INTENT_PREFIX);
      if (!local && !name.startsWith("placement-remote-adoption-")) continue;
      const key = /^placement-(?:realm-intent|remote-adoption)-([a-f0-9]{64})\.json$/.exec(name)?.[1];
      if (!key || admission && admission !== key) throw invalid;
      // Use the recovery readers' exact byte, ownership and seal checks. Pin the file through the final lock check.
      const file = join(home, name);
      files.pin(file, lstatSync(file, { bigint: true }));
      const intent = local ? readRealmIntent(home, key) : readRemoteAdoption(home, key);
      if (!intent || intent.generation !== profile.generation || intent.epochHash !== profile.placementHead
        || ("home" in intent && intent.home !== home) || !homeIdentityMatches(intent.homeHash, home, root)) throw invalid;
      if (!local) expectedStage = `.placement-remote-adoption-${key}-${intent.seal}.stage`;
      admission = key;
    }
  } finally { reader.closeSync(); }
  if (remoteStage && remoteStage !== expectedStage) throw invalid;
  return { staging: staging > 0, admission: admission !== undefined };
}

export function inspectLock(home: string, observed?: BigIntStats): Family | ProfileLockError | undefined {
  try {
    const files = evidence(home, observed), owner = files.read("profile.lock", 4096);
    if (!owner) return;
    const operation = owner.operation;
    if (operation !== undefined && !isPlacementMutation(operation)) return;
    if (Object.keys(owner).sort().join() !== (operation ? "operation,pid,signature,token" : "pid,signature,token")
      || !Number.isSafeInteger(owner.pid) || Number(owner.pid) <= 0 || !hex(owner.signature, 64) || !hex(owner.token, 32)) return;
    const canonical = realPath(home), profile = files.read("profile.json", 262144, false), shards = files.read("shards.json", 262144, false);
    const prune = files.read("public-prune-view.intent.json", 1048576), activation = files.read("sync-placement-activation.json", 1048576);
    if (operation) {
      if (prune || activation) return;
      validatePlacementShards(shards, validatePlacementProfile(profile));
      const state = processLiveness(owner.pid, owner.signature);
      // A live writer can be between link and unlink, or outside its intent's lifetime.
      if (state !== "gone" || operation === "checkpoint") {
        files.verify();
        return new ProfileLockError(operation, state);
      }
    }
    // Preserve the existing #290 recovery evidence for old locks and terminated renewals.
    const renewal = files.read("sync-placement-writer-renewal.json", 1048576);
    const families = new Set<Family>();
    if (prune) {
      if (prune.schema !== "agent-mem.public-prune-activation/v1" && prune.schema !== "agent-mem.public-prune-advance/v1"
        || prune.home !== canonical || !hex(prune.generation, 32)) return;
      families.add("prune");
    }
    if (activation) {
      if (activation.schema !== "agent-mem.sync-placement-activation/v1" || activation.home !== canonical
        || !object(activation.epoch) || !hex(activation.epoch.generation, 32)) return;
      families.add("activation");
    }
    if (renewal) {
      if (renewal.schema !== "agent-mem.sync-placement-writer-renewal/v1" || renewal.home !== canonical || !object(renewal.revision)
        || renewal.revision.schema !== "agent-mem.sync-placement-writer-revision/v1"
        || !hex(renewal.revision.generation, 32) || !hex(renewal.revision.epochHash, 64)) return;
      families.add("renewal");
    }
    if (shards?.schema === "agent-mem.shards/v1" && shards.phase === "captured" && hex(shards.generation, 32)) families.add("shards");
    let admission = false;
    if (!families.size && profile?.schema === "agent-mem.profile/v3" && shards?.schema === "agent-mem.shards/v3"
      && shards.phase === "active" && hex(profile.generation, 32) && shards.generation === profile.generation
      && hex(profile.placementHead, 64) && profile.placementHead === shards.placementHead) {
      const pending = retained(canonical, files, profile, operation === "admit");
      if (pending.staging) families.add("staging");
      admission = pending.admission;
    }
    files.verify();
    if (operation === "admit") return families.size ? undefined : new ProfileLockError(operation, "gone", admission ? "admission" : undefined);
    if (operation === "renewal") return new ProfileLockError(operation, "gone", families.has("staging") ? "staging" : families.has("renewal") ? "renewal" : undefined);
    return families.size === 1 ? [...families][0] : undefined;
  } catch { return undefined; }
}
