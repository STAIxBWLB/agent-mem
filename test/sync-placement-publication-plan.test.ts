import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { canonicalJSON, hashJSON } from "../src/memory/generation.ts";
import { formatVersionBelow } from "../src/memory/formats.ts";
import { acquireMutation } from "../src/memory/mutation.ts";
import { PLACEMENT_FORMAT, validatePlacementProfile } from "../src/memory/sync-placement-format.ts";
import { planSyncPlacementActivation, type SyncPlacementActivationContext } from "../src/memory/sync-placement-plan.ts";
import { PLACEMENT_EPOCH_SCHEMA, placementEpochHash, placementKeyId, createPlacementRecord, SyncPlacementJournalError, type PlacementEpoch, type PlacementEvent } from "../src/memory/sync-placement-journal-format.ts";
import { placementReservedJournalNames, placementStorageDecodes, releasePlacementStorageCaches, preparePlacementEpoch, ensurePlacementFence, ensurePlacementPublicationDurability, readPlacementJournal, appendPlacementEvent, latestDecisionOwners, placementDecisionOwners, type PlacementDecisionCandidate, type PlacementStorageOptions, type PlacementStoragePhase } from "../src/memory/sync-placement-journal-storage.ts";
import { validatePlacementPublicationChunk, PLACEMENT_PUBLICATION_CHUNK_SCHEMA, planPlacementPublication, planPlacementPublicationV2, planPlacementPublicationV2Async, partitionPlacementDecisions, validatePlacementPublicationBundle, publicationBytes, publicationFileNames, type PlacementPublicationSource, type PlacementPublicationDecision } from "../src/memory/sync-placement-publication-plan.ts";
import { preparePlacementPublication, readPlacementPublication, recordPlacementPublicationPhase, type PlacementPublicationFactInput } from "../src/memory/sync-placement-publication-storage.ts";
import { installRuntimeFixtures } from "./fakes/runtime-dependencies.ts";

const h = (x: string) => hashJSON(x), key = { realm: { scope: "user" as const }, id: "d".repeat(32), rowHash: h("row") };
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const json = (x: unknown) => canonicalJSON(x) + "\n";
const event = (n: number): PlacementEvent => ({ requestId: h("request" + n), effectHash: h("effect" + n), key, sourcePlacement: "synced", kind: "hold", reason: "person-local" });
function fixture(reserved = 1) {
  const home = mkdtempSync(join(tmpdir(), "amem-publication-")); cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const generation = "a".repeat(32), profile = { schema: "agent-mem.profile/v2", kind: "generation", generation, foreignPruneFormat: "agent-mem.public-prune-witness/v1", pruneInputSetHash: h("prunes") };
  const shards = { schema: "agent-mem.shards/v2", generation, phase: "active", selectorRevision: hashJSON(profile), sources: [], machine: { id: "b".repeat(16), label: "publication fixture" } };
  const context: SyncPlacementActivationContext = { profile, shards, homeHash: h(home), sourceHash: h("source"), aliasesHash: h("aliases"), policyHash: h("policy"), realms: [],
    writers: [{ writerId: h("writer"), pin: h("pin"), version: "1.0.0", publicationFormat: PLACEMENT_FORMAT, compatible: true }], legacySyncQuiesced: true };
  const epoch: PlacementEpoch = { schema: PLACEMENT_EPOCH_SCHEMA, publicationFormat: PLACEMENT_FORMAT, generation, homeHash: context.homeHash, contextHash: hashJSON(context), nonce: "e".repeat(32) };
  const epochHash = placementEpochHash(epoch), activation = planSyncPlacementActivation(context, epochHash), mutation = acquireMutation(home, home);
  if (!mutation) throw Error("fixture lock unavailable"); cleanup.push(mutation);
  const opts: PlacementStorageOptions = { mutation, assertCurrent() {} };
  writeFileSync(join(home, "profile.json"), json(profile), { mode: 0o600 }); writeFileSync(join(home, "shards.json"), json(shards), { mode: 0o600 });
  preparePlacementEpoch(home, epoch, activation, opts);
  const active = validatePlacementProfile(activation.targetProfile);
  writeFileSync(join(home, "profile.json"), json(active), { mode: 0o600 });
  writeFileSync(join(home, "shards.json"), json({ ...shards, schema: "agent-mem.shards/v3", selectorRevision: hashJSON(active), publicationFormat: PLACEMENT_FORMAT, placementHead: epochHash }), { mode: 0o600 });
  ensurePlacementFence(home, epochHash, opts);
  const recordSizes: number[] = []; let head = epochHash;
  for (let i = 0; i < reserved; i++) { const record = createPlacementRecord(epochHash, i + 1, head, event(i + 1)); recordSizes.push(publicationBytes(record).length); head = record.seal; }
  const input = { epochHash, generation, homeHash: context.homeHash, contextHash: hashJSON(context), markerHash: h("markers"), sourceHash: context.sourceHash, aliasesHash: context.aliasesHash,
    policyHash: context.policyHash, remoteHash: h("remote"), journal: { sequence: 0, headHash: epochHash }, reservedRecords: reserved, reservedRecordBytes: recordSizes, createdUnixSeconds: 123456, policySnapshotUnixMs: 123456000,
    targets: [{ realm: key.realm, publish: true, refHash: h("ref"), expectedRemoteHead: null, expectedCacheHead: null, descriptorHash: h("descriptor"), exportSetHash: h("export"), tree: "1".repeat(40), commit: "2".repeat(40) }] };
  const items = { sources: [{ realm: key.realm, source: "generation" as const, pathHash: h("path"), dev: "1", ino: "2", byteLength: 4, hash: h("prefix"), mtimeNs: "3", ctimeNs: "4" }],
    decisions: [{ key, eligible: false, hold: true, sourcePlacement: "synced" as const, reason: "person-local" as const, dependencies: [] }],
    objects: [{ targetIndex: 0, type: "blob" as const, path: "shard.json", oid: "3".repeat(40), sha256: h("descriptor"), size: 100 }] };
  const bundle = planPlacementPublication(input, items), dir = join(home, "sync-placement", "epochs", epochHash);
  return { home, epochHash, bundle, opts, dir, input, items };
}
function code(work: () => unknown): string {
  try { work(); } catch (error) { expect(error).toBeInstanceOf(SyncPlacementJournalError); return (error as SyncPlacementJournalError).code; }
  throw Error("expected refusal");
}
function state(dir: string): Record<string, string> { return Object.fromEntries(readdirSync(dir).sort().map(name => [name, h(readFileSync(join(dir, name)).toString("base64"))])); }
function artifact(f: ReturnType<typeof fixture>) {
  recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, "artifact-built", { exportHash: h("artifacts") }, f.opts);
  return readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal).facts[0]!;
}
function intent(f: ReturnType<typeof fixture>) {
  const built = artifact(f);
  recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, "publication-intent", { artifactFactHash: built.seal, policyHash: f.bundle.root.policyHash, policyCheckUnixMs: 123456000 }, f.opts);
  return readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal).facts[1]!;
}

test("publication plan is deterministic, detached, body-free and closes source/object/chunk hashes", () => {
  const f = fixture(); expect(planPlacementPublication(f.input, f.items)).toEqual(f.bundle);
  f.items.sources[0]!.ino = "999"; expect(f.bundle.chunks[0]!.items[0]).toMatchObject({ ino: "2" });
  const changed = structuredClone(f.bundle); changed.chunks[0]!.items[0] = { ...changed.chunks[0]!.items[0], ino: "3" } as PlacementPublicationSource;
  expect(() => validatePlacementPublicationBundle(changed)).toThrow();
  expect(() => planPlacementPublication(f.input, { ...f.items, objects: [{ ...f.items.objects[0]!, path: "/private/source.jsonl" }] })).toThrow();
  expect(() => planPlacementPublication({ ...f.input, reservedRecordBytes: [2049] }, f.items)).toThrow();
  expect(() => planPlacementPublication({ ...f.input, reservedRecordBytes: [] }, f.items)).toThrow();
});

test("chunking supports more than snapshot's 4096 nodes without increasing 64KiB/20k limits", () => {
  const f = fixture(0), decisions: PlacementPublicationDecision[] = Array.from({ length: 1200 }, (_, n) => ({ ...f.items.decisions[0]!, key: { ...key, id: n.toString(16).padStart(32, "0") } }));
  const bundle = planPlacementPublication(f.input, { ...f.items, decisions });
  expect(bundle.chunks.filter(c => c.kind === "decisions").length).toBeGreaterThan(1);
  expect(bundle.chunks.every(c => publicationBytes(c).length <= 65536)).toBe(true);
  expect(validatePlacementPublicationBundle(bundle)).toEqual(bundle);
  expect(() => planPlacementPublication(f.input, { ...f.items, decisions: [...decisions, decisions[0]!] })).toThrow();
});

test("a middle insertion changes only its stable decision leaf", () => {
  const rows: PlacementPublicationDecision[] = Array.from({ length: 500 }, (_, n) => ({ key: { ...key, id: n.toString(16).padStart(32, "0") }, sourcePlacement: "synced", eligible: true, hold: false, reason: null, dependencies: [] }));
  const sorted = rows.map(row => placementKeyId(row.key)).sort();
  const extra = Array.from({ length: 1000 }, (_, n) => ({ ...rows[0]!, key: { ...key, id: (n + 500).toString(16).padStart(32, "0") } }))
    .find(row => { const id = placementKeyId(row.key); return id > sorted[200]! && id < sorted[300]!; })!;
  expect(extra).toBeDefined();
  const before = new Map(partitionPlacementDecisions(rows).map(leaf => [leaf.bucket, hashJSON(leaf.items)]));
  const after = new Map(partitionPlacementDecisions([...rows, extra]).map(leaf => [leaf.bucket, hashJSON(leaf.items)]));
  expect([...after].filter(([bucket, hash]) => before.get(bucket) !== hash)).toHaveLength(1);
  expect([...before.keys()].every(bucket => after.has(bucket))).toBe(true);
});

test("a decision state flip changes only its stable leaf", () => {
  const rows: PlacementPublicationDecision[] = Array.from({ length: 500 }, (_, n) => ({ key: { ...key, id: n.toString(16).padStart(32, "0") }, sourcePlacement: "synced", eligible: true, hold: false, reason: null, dependencies: [] }));
  const changed = rows.map((row, n) => n === 250 ? { ...row, eligible: false, hold: true, reason: "secret" as const } : row);
  const before = new Map(partitionPlacementDecisions(rows).map(leaf => [leaf.bucket, hashJSON(leaf.items)]));
  const after = partitionPlacementDecisions(changed);
  expect(after.filter(leaf => before.get(leaf.bucket) !== hashJSON(leaf.items))).toHaveLength(1);
});

test("decision partitions ignore insertion order and do not repartition at 200 rows", () => {
  const rows: PlacementPublicationDecision[] = Array.from({ length: 201 }, (_, n) => ({ key: { ...key, id: n.toString(16).padStart(32, "0") }, sourcePlacement: "synced", eligible: true, hold: false, reason: null, dependencies: [] }));
  const hashes = (values: PlacementPublicationDecision[]) => partitionPlacementDecisions(values).map(leaf => [leaf.bucket, hashJSON(leaf.items)]);
  expect(hashes(rows)).toEqual(hashes([...rows].reverse()));
  const before = hashes(rows.slice(0, 200)), after = hashes(rows);
  expect(before).toHaveLength(1); expect(after).toHaveLength(1); expect(before[0]![0]).toBe(after[0]![0]);
});

test("a decision leaf splits only when its exact encoded bytes exceed 64 KiB", () => {
  const f = fixture(0), rows: PlacementPublicationDecision[] = Array.from({ length: 273 }, (_, n) => ({ key: { ...key, id: n.toString(16).padStart(32, "0") }, sourcePlacement: "synced", eligible: true, hold: false, reason: null, dependencies: [] }));
  const before = planPlacementPublicationV2(f.input, { ...f.items, decisions: rows.slice(0, 272) }, []);
  const leaf = before.root.chunks.find(chunk => chunk.kind === "decisions")!;
  expect(leaf.bucket).toBe(""); expect(leaf.bytes).toBeGreaterThan(65536 - 256); expect(leaf.bytes).toBeLessThanOrEqual(65536);
  expect(partitionPlacementDecisions(rows).length).toBeGreaterThan(1);
});

test("a decision state shrink merges only its affected subtree", () => {
  const groups: PlacementPublicationDecision[][] = [[], []];
  for (let n = 0; groups[0]!.length < 26 || groups[1]!.length < 70; n++) {
    const rowKey = { ...key, id: n.toString(16).padStart(32, "0") }, side = parseInt(placementKeyId(rowKey)[0]!, 16) < 8 ? 0 : 1;
    if (groups[side]!.length >= (side ? 70 : 26)) continue;
    groups[side]!.push({ key: rowKey, sourcePlacement: "synced", eligible: true, hold: false, reason: null,
      dependencies: Array.from({ length: 5 }, (_, i) => ({ ...key, id: (100000 + i).toString(16).padStart(32, "0") })) });
  }
  groups[0]![0] = { ...groups[0]![0]!, dependencies: Array.from({ length: 300 }, (_, i) => ({ ...key, id: (200000 + i).toString(16).padStart(32, "0") })) };
  const rows = [...groups[0]!, ...groups[1]!], before = partitionPlacementDecisions(rows);
  const after = partitionPlacementDecisions(rows.map(row => row === groups[0]![0] ? { ...row, dependencies: [] } : row));
  expect(before.filter(leaf => leaf.bucket.startsWith("0")).length).toBeGreaterThan(1);
  expect(after.filter(leaf => leaf.bucket.startsWith("0")).map(leaf => leaf.bucket)).toEqual(["0"]);
  expect(after.filter(leaf => leaf.bucket.startsWith("1")).map(leaf => [leaf.bucket, hashJSON(leaf.items)])).toEqual(before.filter(leaf => leaf.bucket.startsWith("1")).map(leaf => [leaf.bucket, hashJSON(leaf.items)]));
});

test("v2 refers to byte-identical decision leaves without reserving their file names", () => {
  const f = fixture(0), decisions: PlacementPublicationDecision[] = Array.from({ length: 500 }, (_, n) => ({ ...f.items.decisions[0]!, key: { ...key, id: n.toString(16).padStart(32, "0") } }));
  const first = planPlacementPublicationV2(f.input, { ...f.items, decisions }, []);
  const owners = first.root.chunks.filter(chunk => chunk.kind === "decisions").map(chunk => ({ bucket: chunk.bucket!, hash: chunk.hash, count: chunk.count, bytes: chunk.bytes, ownerAttemptHash: first.root.seal }));
  const extra = { ...decisions[0]!, key: { ...key, id: (500).toString(16).padStart(32, "0") } };
  const second = planPlacementPublicationV2({ ...f.input, createdUnixSeconds: f.input.createdUnixSeconds + 1 }, { ...f.items, decisions: [...decisions, extra] }, owners);
  expect(second.root.chunks.filter(chunk => chunk.ownerAttemptHash)).toHaveLength(owners.length - 1);
  expect(publicationFileNames(second.root).length).toBe(second.root.chunks.length + 4 - (owners.length - 1));
  expect(validatePlacementPublicationBundle(second)).toEqual(second);
});

test("v2 bounds new files for six insertions into a large unchanged decision set", () => {
  const f = fixture(0), decisions: PlacementPublicationDecision[] = Array.from({ length: 5600 }, (_, n) => ({ ...f.items.decisions[0]!, key: { ...key, id: n.toString(16).padStart(32, "0") } }));
  const first = planPlacementPublicationV2(f.input, { ...f.items, decisions }, []);
  const owners = first.root.chunks.filter(chunk => chunk.kind === "decisions").map(chunk => ({ bucket: chunk.bucket!, hash: chunk.hash, count: chunk.count, bytes: chunk.bytes, ownerAttemptHash: first.root.seal }));
  const extra = Array.from({ length: 6 }, (_, n) => ({ ...decisions[0]!, key: { ...key, id: (5600 + n).toString(16).padStart(32, "0") } }));
  const second = planPlacementPublicationV2({ ...f.input, createdUnixSeconds: f.input.createdUnixSeconds + 1 }, { ...f.items, decisions: [...decisions, ...extra] }, owners);
  expect(publicationFileNames(second.root).length).toBeLessThanOrEqual(12);
  expect(second.root.chunks.filter(chunk => chunk.ownerAttemptHash).length).toBeGreaterThanOrEqual(26);
});

test("cooperative v2 planning yields and produces the synchronous plan", async () => {
  const f = fixture(0), decisions: PlacementPublicationDecision[] = Array.from({ length: 500 }, (_, n) => ({ ...f.items.decisions[0]!, key: { ...key, id: n.toString(16).padStart(32, "0") } }));
  const items = { ...f.items, decisions }; let yields = 0;
  expect(await planPlacementPublicationV2Async(f.input, items, [], async () => { yields++; })).toEqual(planPlacementPublicationV2(f.input, items, []));
  expect(yields).toBeGreaterThan(1);
});

test("owner discovery selects the latest matching publication across more than 256 archived attempts without chunk reads", async () => {
  const f = fixture(0), plan = planPlacementPublicationV2(f.input, f.items, []), metadata = new Map<string, PlacementDecisionCandidate>();
  const windows: string[][] = [[], []], accesses: string[] = [];
  for (let n = 1; n <= 300; n++) {
    const attempt = n === 300 ? "0".repeat(64) : h(`archived-attempt-${n}`);
    const root = { ...plan.root, seal: attempt, journal: { ...plan.root.journal, sequence: n - 1 } };
    const fact = { schema: "agent-mem.sync-placement-publication-fact/v1" as const, attemptHash: attempt, previousHash: h("intent"), seal: h(`receipt-${n}`), phase: "completed" as const, intentFactHash: h("intent"), journal: { sequence: n, headHash: h(`head-${n}`) }, outcomeHash: h("outcome"), outcome: "committed" as const };
    metadata.set(attempt, { root, phase: "completed", pending: false, facts: [fact] }); windows[n > 150 ? 0 : 1]!.push(attempt);
  }
  const load = (attempt: string) => { accesses.push(`${attempt}-root`, `${attempt}-receipt`); return metadata.get(attempt)!; };
  let yields = 0;
  const owners = await latestDecisionOwners(windows, 301, [key.realm], load, async () => { yields++; });
  expect(owners).toHaveLength(1); expect(owners[0]!.ownerAttemptHash).toBe("0".repeat(64));
  const next = planPlacementPublicationV2({ ...f.input, journal: { sequence: 301, headHash: h("frontier") } }, f.items, owners);
  expect(next.root.chunks.some(chunk => chunk.ownerAttemptHash === "0".repeat(64))).toBe(true);
  expect(accesses).toHaveLength(300); expect(accesses.every(name => name.endsWith("-root") || name.endsWith("-receipt"))).toBe(true);
  expect(yields).toBe(150);
  const wrong = metadata.get("0".repeat(64))!, wrongId = h("wrong-realm");
  metadata.set(wrongId, { ...wrong, root: { ...wrong.root, seal: wrongId, targets: [{ ...wrong.root.targets[0]!, realm: { scope: "project", keyHash: h("other") } }] } });
  expect((await latestDecisionOwners([[wrongId, "0".repeat(64)]], 301, [key.realm], load))[0]!.ownerAttemptHash).toBe("0".repeat(64));
  const tieId = h("same-sequence"); metadata.set(tieId, { ...wrong, root: { ...wrong.root, seal: tieId } });
  expect(await latestDecisionOwners([[tieId, "0".repeat(64)]], 301, [key.realm], load)).toEqual([]);
});

test("v2 persists and reads a completed owner's decision leaf and refuses changed owner bytes", async () => {
  const version = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8")).version as string;
  if (formatVersionBelow(version, "0.36.0")) {
    const isolated = mkdtempSync(join(tmpdir(), "amem-v2-reader-")); cleanup.push(() => rmSync(isolated, { recursive: true, force: true }));
    cpSync(join(import.meta.dir, "../src"), join(isolated, "src"), { recursive: true });
    installRuntimeFixtures(isolated);
    mkdirSync(join(isolated, "test/fakes"), { recursive: true }); mkdirSync(join(isolated, "home")); copyFileSync(import.meta.path, join(isolated, "test/publication.test.ts"));
    copyFileSync(join(import.meta.dir, "fakes/runtime-dependencies.ts"), join(isolated, "test/fakes/runtime-dependencies.ts"));
    writeFileSync(join(isolated, "package.json"), json({ name: "amem-v2-test", version: "0.36.0", type: "module" }));
    const child = Bun.spawnSync([process.execPath, "test", "test/publication.test.ts", "--test-name-pattern", "v2 persists"], { cwd: isolated, env: { ...process.env, HOME: join(isolated, "home"), AGENTHUB_HOME: join(isolated, "home/agenthub"), XDG_CONFIG_HOME: join(isolated, "home/config") }, stdout: "pipe", stderr: "pipe", timeout: 30000 });
    expect(child.stderr.toString()).toContain("1 pass"); expect(child.exitCode).toBe(0); return;
  }
  for (const crash of ["publication-slot-written", "publication-slot-fsync", "publication-chunk-written", "publication-chunk-fsync", "publication-root-written", "publication-root-fsync"] as const) {
  const f = fixture();
  writeFileSync(join(f.home, "formats.json"), json([{ surface: "home", minReader: "0.36.0", since: "2026-11-22" }]), { mode: 0o600 });
  const first = planPlacementPublicationV2(f.input, f.items, []), firstHash = first.root.seal;
  preparePlacementPublication(f.home, first, f.opts);
  recordPlacementPublicationPhase(f.home, f.epochHash, firstHash, "artifact-built", { exportHash: h("artifact") }, f.opts);
  const built = readPlacementPublication(f.home, f.epochHash, firstHash).facts[0]!;
  recordPlacementPublicationPhase(f.home, f.epochHash, firstHash, "publication-intent", { artifactFactHash: built.seal, policyHash: f.input.policyHash, policyCheckUnixMs: f.input.policySnapshotUnixMs }, f.opts);
  const sent = readPlacementPublication(f.home, f.epochHash, firstHash).facts[1]!;
  const record = appendPlacementEvent(f.home, f.epochHash, event(1), f.epochHash, { ...f.opts, publicationAttemptHash: firstHash }).record;
  recordPlacementPublicationPhase(f.home, f.epochHash, firstHash, "completed", { intentFactHash: sent.seal, journal: { sequence: 1, headHash: record.seal }, outcomeHash: h("done"), outcome: "committed" }, f.opts);
  const owner = first.root.chunks.find(chunk => chunk.kind === "decisions")!;
  let chunkReads = 0, rootReads = 0; const nativeOpen = fs.openSync;
  const spy = spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (String(file).includes("-chunk-")) chunkReads++;
    if (String(file).includes("-root.json")) rootReads++;
    return nativeOpen(file, flags, mode);
  }) as typeof fs.openSync);
  try {
    const discovered = await placementDecisionOwners(f.home, f.epochHash, 1, [key.realm]);
    expect(discovered.map(value => value.ownerAttemptHash)).toEqual([firstHash]); expect(rootReads).toBeGreaterThan(0); expect(chunkReads).toBe(0);
  } finally { spy.mockRestore(); }
  const next = { ...f.input, journal: { sequence: 1, headHash: record.seal }, reservedRecords: 0, reservedRecordBytes: [], createdUnixSeconds: 123457 };
  const foreign = planPlacementPublicationV2(next, f.items, [{ bucket: owner.bucket!, hash: owner.hash, count: owner.count, bytes: owner.bytes, ownerAttemptHash: h("missing owner") }]);
  const before = state(f.dir); expect(() => preparePlacementPublication(f.home, foreign, f.opts)).toThrow(); expect(state(f.dir)).toEqual(before);
  const second = planPlacementPublicationV2(next, f.items,
    [{ bucket: owner.bucket!, hash: owner.hash, count: owner.count, bytes: owner.bytes, ownerAttemptHash: firstHash }]);
  let interrupted = false;
  expect(() => preparePlacementPublication(f.home, second, { ...f.opts, phase: phase => { if (!interrupted && phase === crash) { interrupted = true; throw Error("interrupted staging"); } } })).toThrow();
  expect(interrupted).toBe(true);
  preparePlacementPublication(f.home, second, f.opts);
  expect(readPlacementPublication(f.home, f.epochHash, second.root.seal).bundle).toEqual(second);
  expect(second.root.chunks.some(chunk => chunk.ownerAttemptHash === firstHash)).toBe(true);
  const file = join(f.dir, `publication-${firstHash}-chunk-${String(owner.index).padStart(5, "0")}.json`);
  writeFileSync(file, "corrupt\n", { mode: 0o600 });
  expect(() => readPlacementPublication(f.home, f.epochHash, second.root.seal)).toThrow();
  }
});

test("the 0.35.0 reader refuses a home opted into the v2 floor before reading it", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-v2-old-home-")); cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const old = join(home, "old"); mkdirSync(join(old, "src/memory"), { recursive: true });
  copyFileSync(join(import.meta.dir, "../src/memory/formats.ts"), join(old, "src/memory/formats.ts"));
  copyFileSync(join(import.meta.dir, "../src/memory/purge-intent.ts"), join(old, "src/memory/purge-intent.ts"));
  writeFileSync(join(old, "package.json"), json({ name: "amem-old-reader", version: "0.35.0", type: "module" }));
  writeFileSync(join(home, "formats.json"), json([{ surface: "home", minReader: "0.36.0", since: "2026-11-22" }]), { mode: 0o600 });
  const code = `import { assertFormatFloor } from "./src/memory/formats.ts"; try { assertFormatFloor(process.argv[1], "sync"); process.exit(1); } catch (e) { if (e.code !== "format_floor" || e.floor.reader !== "0.35.0") process.exit(2); }`;
  const child = Bun.spawnSync([process.execPath, "-e", code, home], { cwd: old, env: { ...process.env, HOME: home, AGENTHUB_HOME: join(home, "agenthub"), XDG_CONFIG_HOME: join(home, "config") }, stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode).toBe(0);
});

test("hostile getters/proxies are refused without invocation or payload disclosure", () => {
  const f = fixture(); let calls = 0;
  const hostile = { ...f.input, journal: Object.defineProperty({}, "sequence", { enumerable: true, get() { calls++; throw Error("private payload"); } }) };
  expect(() => planPlacementPublication(hostile as typeof f.input, f.items)).toThrow(); expect(calls).toBe(0);
  expect(() => planPlacementPublication(new Proxy(f.input, { getPrototypeOf() { calls++; throw Error("private payload"); } }), f.items)).toThrow(); expect(calls).toBe(0);
});

test("plan reserves phase objects, blocks unrelated/release appends and permits exact tagged records", () => {
  const f = fixture(); preparePlacementPublication(f.home, f.bundle, f.opts);
  expect(readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal)).toMatchObject({ phase: "prepared", pending: false, reservedRecords: 1, consumedRecords: 0 });
  expect(readPlacementJournal(f.home, f.epochHash).publicationReservation).toMatchObject({ attemptHash: f.bundle.root.seal, reservedRecords: 1, consumedRecords: 0 });
  const before = state(f.dir);
  expect(code(() => appendPlacementEvent(f.home, f.epochHash, event(1), f.epochHash, f.opts))).toBe("busy");
  expect(code(() => appendPlacementEvent(f.home, f.epochHash, { requestId: h("release"), effectHash: h("release-effect"), key, sourcePlacement: "synced", kind: "release" }, f.epochHash,
    { ...f.opts, publicationAttemptHash: f.bundle.root.seal }))).toBe("busy");
  expect(state(f.dir)).toEqual(before);
  const result = appendPlacementEvent(f.home, f.epochHash, event(1), f.epochHash, { ...f.opts, publicationAttemptHash: f.bundle.root.seal });
  expect(result.already).toBe(false);
  expect(readPlacementJournal(f.home, f.epochHash).publicationReservation?.consumedRecords).toBe(1);
  expect(code(() => appendPlacementEvent(f.home, f.epochHash, event(2), result.record.seal, { ...f.opts, publicationAttemptHash: f.bundle.root.seal }))).toBe("bound");
});

test("exact reserved record bytes are checked before any fence/intent effect", () => {
  const f = fixture(), bundle = planPlacementPublication({ ...f.input, reservedRecordBytes: [f.input.reservedRecordBytes[0]! - 1] }, f.items);
  preparePlacementPublication(f.home, bundle, f.opts); const before = state(f.dir);
  expect(code(() => appendPlacementEvent(f.home, f.epochHash, event(1), f.epochHash, { ...f.opts, publicationAttemptHash: bundle.root.seal }))).toBe("conflict");
  expect(state(f.dir)).toEqual(before); expect(existsSync(join(f.home, "sync-placement", "active.json"))).toBe(true);
});

test("phase chain is exact, monotone and unknown completion releases the pending fence", () => {
  const f = fixture(0); preparePlacementPublication(f.home, f.bundle, f.opts);
  expect(code(() => recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, "publication-intent", { artifactFactHash: h("wrong"), policyHash: f.input.policyHash, policyCheckUnixMs: 1 }, f.opts))).toBe("pending");
  const sent = intent(f), before = state(f.dir);
  recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, "publication-intent", { artifactFactHash: readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal).facts[0]!.seal, policyHash: f.input.policyHash, policyCheckUnixMs: 123456000 }, f.opts);
  expect(state(f.dir)).toEqual(before);
  recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, "completed", { intentFactHash: sent.seal, journal: f.input.journal, outcomeHash: h("unknown"), outcome: "unknown" }, f.opts);
  expect(readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal)).toMatchObject({ phase: "completed", pending: false });
  expect(readPlacementJournal(f.home, f.epochHash).publicationReservation).toBeUndefined();
  expect(appendPlacementEvent(f.home, f.epochHash, event(1), f.epochHash, f.opts).already).toBe(false);
});

const preparationPhases: PlacementStoragePhase[] = ["publication-slot-written", "publication-slot-fsync", "publication-chunk-written", "publication-chunk-fsync", "publication-root-written", "publication-root-fsync"];
for (const at of preparationPhases) test("exact retained preparation recovers after " + at, () => {
  const f = fixture(); let fired = false;
  expect(() => preparePlacementPublication(f.home, f.bundle, { ...f.opts, phase(phase) { if (!fired && phase === at) { fired = true; throw Error("crash"); } } })).toThrow();
  expect(fired).toBe(true); preparePlacementPublication(f.home, f.bundle, f.opts);
  expect(readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal).phase).toBe("prepared");
});
for (const part of ["root", "chunk-00000"] as const) test("torn " + part + " blocks readers and resumes only its exact prefix", () => {
  const f = fixture(); preparePlacementPublication(f.home, f.bundle, f.opts);
  const file = join(f.dir, `publication-${f.bundle.root.seal}-${part}.json`), bytes = readFileSync(file);
  writeFileSync(file, bytes.subarray(0, Math.floor(bytes.length / 2)), { mode: 0o600 });
  expect(() => readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal)).toThrow();
  // Root is the final prepare acknowledgement. Simulate a crash before it was fully written as well.
  if (part !== "root") writeFileSync(join(f.dir, `publication-${f.bundle.root.seal}-root.json`), Buffer.alloc(0), { mode: 0o600 });
  preparePlacementPublication(f.home, f.bundle, f.opts);
  expect(readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal).pending).toBe(false);
});

test("torn phase retains pending status and only the same sealed fact can complete", () => {
  const f = fixture(); preparePlacementPublication(f.home, f.bundle, f.opts); artifact(f);
  const file = join(f.dir, `publication-${f.bundle.root.seal}-artifact.json`), bytes = readFileSync(file);
  writeFileSync(file, bytes.subarray(0, bytes.length - 10), { mode: 0o600 });
  expect(readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal).pending).toBe(true);
  expect(() => recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, "artifact-built", { exportHash: h("different") }, f.opts)).toThrow();
  artifact(f); expect(readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal).pending).toBe(false);
});

test("another unfinished attempt and the joint 256-object bound refuse before any write", () => {
  const f = fixture(); preparePlacementPublication(f.home, f.bundle, f.opts);
  const another = planPlacementPublication({ ...f.input, createdUnixSeconds: 123457 }, f.items), before = state(f.dir);
  expect(() => preparePlacementPublication(f.home, another, f.opts)).toThrow(); expect(state(f.dir)).toEqual(before);
  const g = fixture(0), huge = planPlacementPublication({ ...g.input, reservedRecords: 20000, reservedRecordBytes: Array(20000).fill(2048) }, g.items), stable = state(g.dir); let phases = 0;
  expect(code(() => preparePlacementPublication(g.home, huge, { ...g.opts, phase() { phases++; } }))).toBe("bound");
  expect(phases).toBe(0); expect(state(g.dir)).toEqual(stable);
  expect(publicationFileNames(huge.root).every(name => !existsSync(join(g.dir, name)))).toBe(true);
});


test("publication preparation requires an existing matching durable fence without creating it", () => {
  const f = fixture(); unlinkSync(join(f.home, "sync-placement", "active.json")); const before = state(f.dir); let phases = 0;
  expect(() => preparePlacementPublication(f.home, f.bundle, { ...f.opts, phase() { phases++; } })).toThrow();
  expect(phases).toBe(0); expect(state(f.dir)).toEqual(before); expect(existsSync(join(f.home, "sync-placement", "active.json"))).toBe(false);
});


test("publication decisions preserve exact safe compiler refusal reasons", () => {
  const f = fixture(0);
  for (const reason of ["journal-hold", "source-local", "unsupported-reference", "unverified-prune", "related-local"] as const) {
    const bundle = planPlacementPublication(f.input, { ...f.items, decisions: [{ ...f.items.decisions[0]!, reason }] });
    expect(bundle.chunks.find(c => c.kind === "decisions")!.items[0]).toMatchObject({ reason });
  }
});


test("withheld targets bind absent/audited heads without candidate objects or new commits", () => {
  const f = fixture(0), absent = { ...f.input.targets[0]!, publish: false, tree: null, commit: null };
  const bundle = planPlacementPublication({ ...f.input, targets: [absent] }, { ...f.items, objects: [] });
  expect(validatePlacementPublicationBundle(bundle).root.targets[0]).toMatchObject({ publish: false, tree: null, commit: null, expectedRemoteHead: null, expectedCacheHead: null });
  expect(bundle.chunks.some(c => c.kind === "objects")).toBe(false);
  expect(() => planPlacementPublication({ ...f.input, targets: [{ ...absent, commit: "4".repeat(40) }] }, { ...f.items, objects: [] })).toThrow();
  expect(() => planPlacementPublication({ ...f.input, targets: [absent] }, f.items)).toThrow();
  const prior = { ...absent, expectedRemoteHead: "5".repeat(40), tree: "6".repeat(40), commit: "5".repeat(40) };
  expect(planPlacementPublication({ ...f.input, targets: [prior] }, { ...f.items, objects: [] }).root.targets[0]).toEqual(prior);
  expect(() => planPlacementPublication({ ...f.input, targets: [{ ...prior, commit: "7".repeat(40) }] }, { ...f.items, objects: [] })).toThrow();
});


test("prepared plan can terminate unknown without inventing artifact/intent/publication evidence", () => {
  const f = fixture(0); preparePlacementPublication(f.home, f.bundle, f.opts);
  expect(() => recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, "completed", { intentFactHash: null, journal: f.input.journal, outcomeHash: h("unattempted"), outcome: "committed" }, f.opts)).toThrow();
  recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, "completed", { intentFactHash: null, journal: f.input.journal, outcomeHash: h("unattempted"), outcome: "unknown" }, f.opts);
  const read = readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal);
  expect(read.phase).toBe("completed"); expect(read.facts).toHaveLength(1);
  expect(read.facts[0]).toMatchObject({ phase: "completed", previousHash: f.bundle.root.seal, intentFactHash: null, outcome: "unknown" });
  for (const suffix of ["artifact", "intent"]) expect(readFileSync(join(f.dir, `publication-${f.bundle.root.seal}-${suffix}.json`)).length).toBe(0);
  expect(readPlacementJournal(f.home, f.epochHash)).toMatchObject({ sequence: 0, records: [] });
});

test("artifact-built plan can terminate unknown only against its exact durable artifact parent", () => {
  const f = fixture(0); preparePlacementPublication(f.home, f.bundle, f.opts); const built = artifact(f);
  recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, "completed", { intentFactHash: null, journal: f.input.journal, outcomeHash: h("stale-policy"), outcome: "unknown" }, f.opts);
  const read = readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal);
  expect(read.facts).toHaveLength(2); expect(read.facts[1]).toMatchObject({ phase: "completed", previousHash: built.seal, intentFactHash: null, outcome: "unknown" });
  expect(readFileSync(join(f.dir, `publication-${f.bundle.root.seal}-intent.json`)).length).toBe(0);
  expect(() => recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, "publication-intent", { artifactFactHash: built.seal, policyHash: f.input.policyHash, policyCheckUnixMs: 1 }, f.opts)).toThrow();
});


test("object metadata keeps exact pack/tree and wire/commit bounds before any payload allocation", () => {
  const base={targetIndex:0,oid:"a".repeat(40),sha256:h("metadata-bound")};
  const check=(type:"blob"|"tree"|"commit",path:string|null,size:number)=>validatePlacementPublicationChunk({schema:PLACEMENT_PUBLICATION_CHUNK_SCHEMA,kind:"objects",index:0,items:[{...base,type,path,size}]});
  for(const path of ["shard.json",`prune-witnesses/${h("manifest")}.json`]) {
    expect(check("blob",path,65536).items).toHaveLength(1); expect(()=>check("blob",path,65537)).toThrow();
  }
  const pack=`rows/${h("machine")}/${h("rows")}.jsonl`;
  expect(check("blob",pack,1048576).items).toHaveLength(1);expect(()=>check("blob",pack,1048577)).toThrow();
  expect(check("tree",null,1048576).items).toHaveLength(1);expect(()=>check("tree",null,1048577)).toThrow();
  expect(check("commit",null,65536).items).toHaveLength(1);expect(()=>check("commit",null,65537)).toThrow();
  expect(()=>check("blob","rows",100)).toThrow();expect(()=>check("tree","shard.json",100)).toThrow();
});


function freshOwner(f: ReturnType<typeof fixture>, phase?: PlacementStorageOptions["phase"]): PlacementStorageOptions {
  f.opts.mutation(); const mutation = acquireMutation(f.home, f.home); if (!mutation) throw Error("replacement fixture owner unavailable"); cleanup.push(mutation);
  return { mutation, assertCurrent: f.opts.assertCurrent, ...(phase ? { phase } : {}) };
}

test("hold schedule and frozen policy timestamp are exact sealed fields", () => {
  const f = fixture(0), noHold = planPlacementPublication(f.input, { ...f.items, decisions: [{ ...f.items.decisions[0]!, hold: false }] });
  expect(noHold.root.seal).not.toBe(f.bundle.root.seal);
  expect(() => planPlacementPublication(f.input, { ...f.items, decisions: [{ ...f.items.decisions[0]!, eligible: true, reason: null, hold: true }] })).toThrow();
  expect(planPlacementPublication({ ...f.input, policySnapshotUnixMs: f.input.policySnapshotUnixMs + 1 }, f.items).root.seal).not.toBe(f.bundle.root.seal);
  preparePlacementPublication(f.home, f.bundle, f.opts); const built = artifact(f), before = state(f.dir);
  expect(() => recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, "publication-intent", { artifactFactHash: built.seal, policyHash: f.input.policyHash, policyCheckUnixMs: f.input.policySnapshotUnixMs + 1 }, f.opts)).toThrow();
  expect(state(f.dir)).toEqual(before);
});

for (const mode of ["intent-only", "partial", "full"] as const) test("validated pending second journal record identifies the exact admitted request: " + mode, () => {
  const f = fixture(2); preparePlacementPublication(f.home, f.bundle, f.opts);
  const opts = { ...f.opts, publicationAttemptHash: f.bundle.root.seal }, first = appendPlacementEvent(f.home, f.epochHash, event(1), f.epochHash, opts);
  let fired = false;
  expect(() => appendPlacementEvent(f.home, f.epochHash, event(2), first.record.seal, { ...opts, phase(at) {
    if (!fired && at === (mode === "intent-only" ? "intent-fsync" : "chunk-written")) { fired = true; throw Error("interrupted second admitted record"); }
  } })).toThrow(); expect(fired).toBe(true);
  const intent = JSON.parse(readFileSync(join(f.dir, "append-intent.json"), "utf8")) as { chunk: string; prefixBytes: number };
  if (mode === "partial") {
    const file = join(f.dir, intent.chunk), bytes = readFileSync(file); writeFileSync(file, bytes.subarray(0, intent.prefixBytes + 23), { mode: 0o600 });
  }
  const pending = readPlacementJournal(f.home, f.epochHash), expected = createPlacementRecord(f.epochHash, 2, first.record.seal, event(2));
  expect(pending).toMatchObject({ pending: true, sequence: mode === "full" ? 2 : 1, pendingRecordSequence: 2, pendingRecord: expected });
  pending.pendingRecord!.requestId = h("detached mutation"); expect(readPlacementJournal(f.home, f.epochHash).pendingRecord).toEqual(expected);
  appendPlacementEvent(f.home, f.epochHash, event(2), first.record.seal, opts);
  const completed = readPlacementJournal(f.home, f.epochHash); expect(completed).toMatchObject({ pending: false, sequence: 2 });
  expect(completed.pendingRecord).toBeUndefined(); expect(completed.pendingRecordSequence).toBeUndefined();
  expect(completed.records.filter(record => record.requestId === event(2).requestId)).toEqual([expected]);
});

test("fresh owner re-fsyncs complete plan bytes left before root fsync and caches only its live handle", () => {
  const f = fixture(0); let crashed = false;
  expect(() => preparePlacementPublication(f.home, f.bundle, { ...f.opts, phase(at) { if (at === "publication-root-written") { crashed = true; throw Error("root full bytes before fsync"); } } })).toThrow();
  expect(crashed).toBe(true); expect(readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal).pending).toBe(false);
  const phases: PlacementStoragePhase[] = [], opts = freshOwner(f, phase => phases.push(phase)), before = state(f.dir);
  ensurePlacementPublicationDurability(f.home, f.epochHash, opts);
  expect(phases.filter(phase => phase === "publication-durability-file-fsync")).toHaveLength(publicationFileNames(f.bundle.root).length);
  expect(phases.filter(phase => phase === "publication-durability-dir-fsync")).toHaveLength(1); expect(state(f.dir)).toEqual(before);
  phases.length = 0; ensurePlacementPublicationDurability(f.home, f.epochHash, opts); expect(phases).toEqual([]);
  opts.mutation(); const newer = acquireMutation(f.home, f.home); if (!newer) throw Error("new fixture owner unavailable"); cleanup.push(newer);
  ensurePlacementPublicationDurability(f.home, f.epochHash, { ...opts, mutation: newer }); expect(phases).toContain("publication-durability-file-fsync");
});

test("ordinary journal writer durably confirms a complete-looking terminal receipt before releasing its reservation", () => {
  const f = fixture(0); preparePlacementPublication(f.home, f.bundle, f.opts); const sent = intent(f);
  expect(() => recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, "completed", { intentFactHash: sent.seal, journal: f.input.journal, outcomeHash: h("terminal before fsync"), outcome: "unknown" },
    { ...f.opts, phase(at) { if (at === "publication-fact-written") throw Error("full receipt bytes before fsync"); } })).toThrow();
  expect(readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal).phase).toBe("completed");
  const phases: PlacementStoragePhase[] = [], opts = freshOwner(f, phase => phases.push(phase));
  appendPlacementEvent(f.home, f.epochHash, event(1), f.epochHash, opts);
  const durableAt = phases.indexOf("publication-durability-dir-fsync"), appendAt = phases.indexOf("intent-written");
  expect(durableAt).toBeGreaterThanOrEqual(0); expect(appendAt).toBeGreaterThan(durableAt);
  expect(readPlacementJournal(f.home, f.epochHash)).toMatchObject({ pending: false, sequence: 1 });
});

for (const phase of ["artifact-built", "publication-intent", "completed"] as const) test("known partial phase is labeled, preserved by durability barrier and completed exactly: " + phase, () => {
  const f = fixture(0); preparePlacementPublication(f.home, f.bundle, f.opts);
  let fact: PlacementPublicationFactInput, suffix: string;
  if (phase === "artifact-built") { artifact(f); fact = { exportHash: h("artifacts") }; suffix = "artifact"; }
  else if (phase === "publication-intent") {
    const sent = intent(f); fact = { artifactFactHash: sent.previousHash, policyHash: f.input.policyHash, policyCheckUnixMs: f.input.policySnapshotUnixMs }; suffix = "intent";
  } else {
    const sent = intent(f); fact = { intentFactHash: sent.seal, journal: f.input.journal, outcomeHash: h("exact terminal"), outcome: "unknown" }; suffix = "receipt";
    recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, phase, fact, f.opts);
  }
  const file = join(f.dir, `publication-${f.bundle.root.seal}-${suffix}.json`), bytes = readFileSync(file), prefix = bytes.subarray(0, Math.floor(bytes.length / 2));
  writeFileSync(file, prefix, { mode: 0o600 });
  const read = readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal); expect(read).toMatchObject({ pending: true, pendingPhase: phase });
  const phases: PlacementStoragePhase[] = [], opts = freshOwner(f, at => phases.push(at));
  ensurePlacementPublicationDurability(f.home, f.epochHash, opts); expect(readFileSync(file)).toEqual(prefix);
  recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, phase, fact, opts);
  expect(readFileSync(file)).toEqual(bytes); expect(phases).toContain("publication-fact-fsync");
  const done = readPlacementPublication(f.home, f.epochHash, f.bundle.root.seal); expect(done.pending).toBe(false); expect(done.pendingPhase).toBeUndefined();
});


test("known future journal reservation refuses before durability fsync even with older completed plans", () => {
  const f = fixture(0); preparePlacementPublication(f.home, f.bundle, f.opts);
  recordPlacementPublicationPhase(f.home, f.epochHash, f.bundle.root.seal, "completed", { intentFactHash: null, journal: f.input.journal, outcomeHash: h("prior terminal"), outcome: "unknown" }, f.opts);
  const huge = planPlacementPublication({ ...f.input, createdUnixSeconds: f.input.createdUnixSeconds + 1, reservedRecords: 20000, reservedRecordBytes: Array(20000).fill(2048) }, f.items);
  const phases: PlacementStoragePhase[] = [], opts = freshOwner(f, phase => phases.push(phase)), before = state(f.dir);
  expect(code(() => preparePlacementPublication(f.home, huge, opts))).toBe("bound"); expect(phases).toEqual([]); expect(state(f.dir)).toEqual(before);
});

// #511 (task 510 nit): reservationFrontier may take its sizes from a journalSnapshot hit. The names it reserves must
// equal an uncached read, including when an append intent substitutes its prefixBytes for the last chunk's size.
for (const mode of ["none", "intent-only", "partial", "full"] as const) test("reserved names from a journalSnapshot hit equal the uncached result: " + mode, () => {
  const f = fixture(2); preparePlacementPublication(f.home, f.bundle, f.opts);
  const opts = { ...f.opts, publicationAttemptHash: f.bundle.root.seal }, first = appendPlacementEvent(f.home, f.epochHash, event(1), f.epochHash, opts);
  if (mode !== "none") {
    let fired = false;
    expect(() => appendPlacementEvent(f.home, f.epochHash, event(2), first.record.seal, { ...opts, phase(at) {
      if (!fired && at === (mode === "intent-only" ? "intent-fsync" : "chunk-written")) { fired = true; throw Error("interrupted second admitted record"); }
    } })).toThrow(); expect(fired).toBe(true);
    if (mode === "partial") {
      const intent = JSON.parse(readFileSync(join(f.dir, "append-intent.json"), "utf8")) as { chunk: string; prefixBytes: number };
      const file = join(f.dir, intent.chunk), bytes = readFileSync(file); writeFileSync(file, bytes.subarray(0, intent.prefixBytes + 23), { mode: 0o600 });
    }
  }
  releasePlacementStorageCaches(); readPlacementJournal(f.home, f.epochHash);
  const decodes = placementStorageDecodes.snapshot, hit = placementReservedJournalNames(f.home, f.epochHash);
  expect(placementStorageDecodes.snapshot).toBe(decodes); // served from the journalSnapshot memo
  releasePlacementStorageCaches();
  const miss = placementReservedJournalNames(f.home, f.epochHash);
  expect(placementStorageDecodes.snapshot).toBe(decodes + 1);
  if (mode !== "full") expect(hit.length).toBeGreaterThan(0); expect(hit).toEqual(miss); // full: both reserved records consumed, nothing reserved
});
