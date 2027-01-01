import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { appendFileSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { CandidateStore } from "../src/memory/candidates.ts";
import { runCli } from "../src/cli.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { realPath } from "../src/memory/platform.ts";
import { amemReaderVersion } from "../src/memory/formats.ts";
import { canonicalJSON, hashJSON, LOCAL_METADATA_MAX_BYTES, validateVaultLinkRow, vaultLinkId } from "../src/memory/generation.ts";
import { ensureShardDescriptor, shardDir } from "../src/memory/shard.ts";
import * as generationIndex from "../src/memory/generation-index.ts";
import { searchFileName } from "../src/memory/search-fts.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { acquireMutation, assertMutationHandle } from "../src/memory/mutation.ts";
import { readActivePlacementBinding } from "../src/memory/sync-placement-active.ts";
import { applyPurge, captureStage, resumePurge, readPurgeReplacement, readPurgeState, stagePurgeReplay, withPurgeRecovery, type PurgeRecovery } from "../src/memory/purge-generation.ts";
import { pruneId, validatePruneRow, type PruneRow } from "../src/memory/prune.ts";
import { purgeSurvivorSegments, remintPurgeWitnesses } from "../src/memory/purge-replay.ts";
import { openPurgeMatcher, previewPurgeMatches } from "../src/memory/purge-matcher.ts";
import { decodePurgePlan, planPeerLocalPurge, planPurge, purgeEvidence, revalidatePurgePlan, type PurgePreview, type PurgeRow } from "../src/memory/purge-plan.ts";
import { withPlacementActivationFences } from "../src/memory/sync-placement-activation-locks.ts";
import { entryId, MEMORY_SCHEMA, openShardStore, type GoalEntry, type NoteEntry } from "../src/memory/store.ts";
import { syncMemory } from "../src/memory/sync.ts";
import { appendPlacementEvent, readPlacementJournal } from "../src/memory/sync-placement-journal-storage.ts";
import { SYNC_PLACEMENT_WRITER_ROOTS_FILE } from "../src/memory/sync-placement-writer-roots.ts";
import { SyncPlacementWriterError } from "../src/memory/sync-placement-writers.ts";
import { readPlacementProjection } from "../src/memory/sync-placement-journal.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { previewPurgeSources, previewSyncPlacementSources } from "../src/memory/sync-placement-capture.ts";
import { placementActivationFixture } from "./fakes/sync-placement-activation.ts";
import { createPlacementInspectionFixture, inspectionFilesystemSnapshot, inspectionNote } from "./fakes/sync-placement-inspection.ts";

test("purge preview seals the exact target and promotion closure without modifying the home", async () => {
  const f = await createPlacementInspectionFixture({ seed(store, project) {
    const target = store.note(inspectionNote("synthetic purge target", project));
    const promoted = store.note({ ...inspectionNote("synthetic promotion", project), promotedFrom: target });
    const successor = store.note({ ...inspectionNote("independent successor", project), supersedes: target });
    return { target, promoted, successor };
  } });
  try {
    const before = f.snapshot(), plan = planPurge(f.home, { entryId: f.ids.target! });
    expect(plan.remove.map(row => row.id)).toEqual([f.ids.target!, f.ids.promoted!].sort());
    expect(plan.source.epoch).toBe(f.epochHash);
    expect(plan.source.generation).toBe(f.generation);
    const { seal, ...body } = plan;
    expect(seal).toBe(hashJSON(body));
    expect(decodePurgePlan(JSON.stringify(plan))).toEqual(plan);
    const changed = { ...body, source: { ...body.source, marker: "untrusted" } };
    expect(() => decodePurgePlan(JSON.stringify({ ...changed, seal: hashJSON(changed) }))).toThrow("saved purge plan is invalid");
    expect(() => decodePurgePlan(JSON.stringify({ ...body, seal: "0".repeat(64) }))).toThrow("saved purge plan is invalid");
    expect(JSON.stringify(plan)).not.toContain("synthetic purge target");
    expect(plan.next).toContain("Rotate or revoke");
    expect(f.snapshot()).toEqual(before);
  } finally { f.close(); }
}, 30_000);

test("compact closure links earlier and later projects across more than 20,000 entries", () => {
  // Exercise only the graph. The home-wide source walk must still refuse at physical row 20,001.
  const evidence = purgeEvidence();
  const note = (project: string, text: string, promotedFrom?: string) => {
    const body: Omit<NoteEntry, "id"> = { ...inspectionNote(text, project), schema: MEMORY_SCHEMA,
      at: "2026-01-01T00:00:00.000Z", machine: "a".repeat(16), promotedFrom };
    return { ...body, id: entryId(body) };
  };
  const target = note("last", "target"), earlier = note("first", "copy", target.id);
  const later = note("last", "copy", earlier.id);
  const add = (row: NoteEntry) => evidence.add(row, hashJSON(row));
  add(earlier);
  for (const project of ["first", "last"]) {
    for (let i = 0; i < 10_000; i++) add(note(project, "unrelated " + i));
  }
  add(target);
  add(later);
  expect(evidence.closure(target.id)).toEqual([target, earlier, later].map(row => ({ id: row.id, rowHash: hashJSON(row) }))
    .sort((a, b) => a.id.localeCompare(b.id)));
}, 120_000);

test("ordinary dependents precede a vault witness collected first, even for an absent peer parent", () => {
  const evidence = purgeEvidence(), at = "2026-01-01T00:00:00.000Z", machine = "a".repeat(16);
  const parent = { id: "1".repeat(32), rowHash: "2".repeat(64) };
  const link = { schema: "agent-mem.vault-link/v1", op: "vault_link", generation: "b".repeat(32), at, machine,
    actor: "person", placement: "local", target: parent.id, rowHash: parent.rowHash, project: "first", path: "notes/first.md" } as const;
  const witness = { ...link, id: vaultLinkId(link) };
  evidence.add(witness, hashJSON(witness));
  const goal: Omit<GoalEntry, "id"> = { schema: MEMORY_SCHEMA, op: "goal", project: "second", scope: "project", title: "second",
    milestones: [], dependsOn: [parent.id], actor: "person", at, machine };
  const child = { ...goal, id: entryId(goal) };
  evidence.add(child, hashJSON(child));
  expect(() => evidence.closure(parent.id, [parent])).toThrow("amem purge " + child.id);
  expect(() => evidence.closure(parent.id, [parent, { id: child.id, rowHash: hashJSON(child) }])).toThrow("amem purge " + witness.id);
});

test("a purge proof rechecks an earlier file after walking the last realm", async () => {
  const f = await createPlacementInspectionFixture();
  try {
    f.store.close();
    const full = previewSyncPlacementSources(f.home);
    const evidence = purgeEvidence();
    const proof = previewPurgeSources(f.home, evidence.add);
    expect(proof.base).toEqual(full.base);
    expect(proof.markerHash).toBe(full.markerHash);
    proof.assertSourcesUnchanged();
    const user = [...full.rows.values()].find(item => item.key.realm.scope === "user")!;
    const log = join(f.home, "user", "legacy", "log", user.row.machine + ".jsonl");
    expect(readFileSync(log, "utf8")).toContain(user.row.id);
    appendFileSync(log, "\n");
    expect(() => proof.assertSourcesUnchanged()).toThrow("source bindings changed");
  } finally { f.close(); }
}, 30_000);

async function expectPeerRefusal(home: string, approved: PurgePreview, announced: PurgeRow[], message: string) {
  const { directories } = previewSyncPlacementSources(home);
  expect(() => planPeerLocalPurge(home, announced)).toThrow(message);
  await withPlacementActivationFences(home, directories, async (_mutation, owner) => {
    expect(() => revalidatePurgePlan(home, approved, owner, announced)).toThrow(message);
  });
}

test("passive and locked purge agree on the sealed cross-realm plan and peer refusal order", async () => {
  const f = await createPlacementInspectionFixture({ seed(store, project) {
    const target = store.note(inspectionNote("first project", project));
    const shared = store.note({ ...inspectionNote("promotion", project, "shared"), promotedFrom: target });
    const child = store.note({ ...inspectionNote("second project", project + "-other"), promotedFrom: shared });
    return { target, shared, child };
  } });
  try {
    f.store.close();
    const { base, markerHash, rows, directories } = previewSyncPlacementSources(f.home);
    const remove = [...rows.values()].map(({ key: { id, rowHash } }) => ({ id, rowHash }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const local = planPurge(f.home, { entryId: f.ids.target! });
    expect(local.remove).toEqual(remove);
    expect(local.source.binding).toBe(hashJSON([markerHash, base.sourceHash, base.aliasesHash, base.homeHash, base.policyHash]));
    const peer = planPeerLocalPurge(f.home, remove);
    await withPlacementActivationFences(f.home, directories, async (_mutation, owner) => {
      for (const [plan, announced] of [[local, undefined], [peer, remove]] as const) {
        const locked = revalidatePurgePlan(f.home, plan, owner, announced);
        expect(locked.plan).toEqual(plan);
        expect(locked.survivors.every(segment => !segment.bytes.length)).toBe(true);
      }
    });
    const target = remove.find(row => row.id === f.ids.target)!;
    await expectPeerRefusal(f.home, peer, [target], "amem purge " + f.ids.shared);
    await expectPeerRefusal(f.home, peer, [{ ...target, rowHash: "0".repeat(64) }], "local row hash differs");
  } finally { f.close(); }
}, 30_000);

test("journal and writer checks precede ambiguous IDs, which precede a missing purge target", async () => {
  const f = await createPlacementInspectionFixture();
  try {
    f.store.close();
    const { directories, rows } = previewSyncPlacementSources(f.home);
    const key = [...rows.values()].find(item => item.row.id === f.ids.project)!.key;
    const plan = planPurge(f.home, { entryId: key.id });
    const missing = "f".repeat(32);
    expect(() => planPurge(f.home, { entryId: missing })).toThrow("full purge ID was not found");
    // Inject conflicting provenance after validation. A hand-edited ID on disk fails earlier in checkedEntry.
    const coalesce = generationIndex.coalesceGenerationSource;
    const conflict = spyOn(generationIndex, "coalesceGenerationSource").mockImplementation((prior, row, segment) => {
      const source = coalesce(prior, row, segment);
      return row.id === f.ids.user ? { ...source, row: { ...row, id: key.id } } : source;
    });
    const check = async (expected: string | typeof SyncPlacementWriterError) => {
      expect(() => planPurge(f.home, { entryId: missing })).toThrow(expected);
      await withPlacementActivationFences(f.home, directories, async (_mutation, owner) => {
        expect(() => revalidatePurgePlan(f.home, { ...plan, entryId: missing }, owner)).toThrow(expected);
      });
    };
    try {
      await check("ambiguous row provenance");
      const locator = join(f.home, SYNC_PLACEMENT_WRITER_ROOTS_FILE);
      writeFileSync(locator, "{}", { flag: "wx", mode: 0o600 });
      await check(SyncPlacementWriterError);
      rmSync(locator);
      const mutation = acquireMutation(f.home, f.home)!;
      try {
        expect(() => appendPlacementEvent(f.home, f.epochHash, {
          kind: "hold", requestId: "a".repeat(64), effectHash: "b".repeat(64), key, sourcePlacement: "synced", reason: "person-local",
        }, f.epochHash, { mutation, assertCurrent() {}, phase(step) {
          if (step === "intent-fsync") throw Error("interrupt append");
        } })).toThrow();
      } finally { mutation(); }
      expect(readPlacementJournal(f.home, f.epochHash).pending).toBe(true);
      await check("cannot verify the active split placement sources");
    } finally { conflict.mockRestore(); }
  } finally { f.close(); }
}, 30_000);

test("private matcher refuses links, shared permissions and oversize without echoing paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "amem-private-matcher-")), file = join(dir, "private-name"), link = join(dir, "link");
  try {
    writeFileSync(file, "match\nwithout decoding JSON escapes", { mode: 0o600 });
    expect(openPurgeMatcher(file)).toBe("match\nwithout decoding JSON escapes");
    symlinkSync(file, link);
    expect(() => openPurgeMatcher(link)).toThrow("Purge matcher input is unavailable");
    chmodSync(file, 0o644);
    expect(() => openPurgeMatcher(file)).toThrow("Purge matcher input is unavailable");
    chmodSync(file, 0o600);
    writeFileSync(file, "a".repeat(4097));
    expect(() => openPurgeMatcher(file)).toThrow("Purge matcher input is unavailable");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI previews exact capture and candidate matches without publishing the matcher or changing files", async () => {
  const f = await createPlacementInspectionFixture();
  const text = "private synthetic matcher value", file = join(f.root, "matcher");
  const previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.home;
  try {
    const capture = new CaptureStore({ memoryDir: f.home, project: f.project });
    try {
      expect(capture.append({ project: f.project, agent: "test", event: "Record", excerpt: text, paths: [] })).toMatchObject({ id: 1 });
    } finally { capture.close(); }
    const candidates = new CandidateStore({ memoryDir: f.home });
    let candidate: string;
    try { candidate = candidates.put({ project: f.project, kind: "memory", text }, "public"); }
    finally { candidates.close(); }
    writeFileSync(file, text, { mode: 0o600 });
    const before = f.snapshot();
    const plan = JSON.parse(await runCli(["purge", f.ids.project!, "--match-file", "matcher"], { cwd: f.root, env: {} }));
    expect(plan.sidecars?.matches).toEqual([
      { store: "capture", location: expect.stringMatching(/^[a-f0-9]{16}$/), id: "1", rowHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
      { store: "candidate", location: "home", id: candidate, rowHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ]);
    expect(JSON.stringify(plan)).not.toContain(text);
    expect(JSON.stringify(plan)).not.toContain(file);
    expect(f.snapshot()).toEqual(before);
    const args = ["purge", f.ids.project!, "--match-file", "matcher", "--out", "purge-plan.json"];
    if (process.platform !== "darwin" && process.platform !== "linux") {
      await expect(runCli(args, { cwd: f.root, env: {} })).rejects.toThrow("open-handle proof unavailable on this platform");
      expect(f.snapshot()).toEqual(before);
      return;
    }
    if (process.platform === "linux") args.push("--accept-unproven-handles");
    await runCli(args, { cwd: f.root, env: {} });
    const saved = join(f.root, "purge-plan.json");
    const savedText = readFileSync(saved, "utf8");
    expect(lstatSync(saved).mode & 0o777).toBe(0o600);
    const approved = decodePurgePlan(savedText);
    if (process.platform === "linux") {
      expect(approved.handleProof?.phase).toBe("preview");
      expect(approved.sidecars).toEqual(plan.sidecars);
    } else expect(approved).toEqual(plan);
    await expect(runCli(args, { cwd: f.root, env: {} })).rejects.toThrow("the --out path already exists");
    expect(readFileSync(saved, "utf8")).toBe(savedText);
  } finally {
    if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous;
    f.close();
  }
}, 30_000);

test("matcher streams a capture database above 64 MiB and finds path-only and tool-only matches", () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "amem-large-matcher-")));
  const shard = "1".repeat(16), machine = "2".repeat(16);
  const dir = join(home, "projects", shard, "machine", machine), file = join(dir, "capture.db");
  try {
    mkdirSync(dir, { recursive: true });
    const db = new Database(file, { create: true });
    try {
      db.run("CREATE TABLE rows (id INTEGER PRIMARY KEY, excerpt TEXT, paths TEXT, tool TEXT)");
      db.query("INSERT INTO rows VALUES (?, ?, ?, ?)").run(1, "", JSON.stringify(["/tmp/needle/file"]), "Read");
      db.query("INSERT INTO rows VALUES (?, ?, ?, ?)").run(2, "", "[]", "tool-needle");
      db.query("INSERT INTO rows VALUES (?, ?, ?, ?)").run(3, "other", "[]", null);
      db.run("CREATE TABLE padding (data BLOB)");
      db.query("INSERT INTO padding VALUES (zeroblob(?))").run(65 * 1024 * 1024);
    } finally { db.close(); }
    chmodSync(file, 0o600);
    const metadata = lstatSync(file);
    expect({ mode: metadata.mode & 0o777, links: metadata.nlink, uid: metadata.uid })
      .toEqual({ mode: 0o600, links: 1, uid: process.getuid!() });
    const stamp = () => {
      const stat = lstatSync(file, { bigint: true });
      return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
    };
    const before = stamp();
    expect(before[1]!).toBeGreaterThan(64n * 1024n * 1024n);
    expect(previewPurgeMatches(home, machine, "needle").matches.map(match => match.id)).toEqual(["1", "2"]);
    expect(stamp()).toEqual(before);
    expect(readdirSync(dir)).toEqual(["capture.db"]);
    writeFileSync(file + "-wal", "uncheckpointed", { mode: 0o600 });
    expect(() => previewPurgeMatches(home, machine, "needle")).toThrow("Purge matcher input is unavailable");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("purge replay removes every verified occurrence and preserves survivor bytes", () => {
  const target = { id: "target", text: "redact this" };
  const remove = [{ id: target.id, rowHash: hashJSON(target) }];
  const first = ' { "id": "a", "text": "한글" }\n';
  const second = '{"text":"keep","id":"b"}\r\n';
  const segment = { realm: { scope: "user" as const }, source: "generation" as const, path: "log/peer.jsonl" };
  const input = [
    { ...segment, bytes: Buffer.from(first + JSON.stringify(target) + "\n" + second) },
    { ...segment, source: "legacy-main" as const, bytes: Buffer.from(JSON.stringify(target) + "\n" + second) },
  ];
  const result = purgeSurvivorSegments(input, remove);
  expect(result).toEqual([
    { ...input[0]!, bytes: Buffer.from(first + second) },
    { ...input[1]!, bytes: Buffer.from(second) },
  ]);
  expect(() => purgeSurvivorSegments(input, [{ ...remove[0]!, rowHash: "0".repeat(64) }])).toThrow("could not verify");
  expect(() => purgeSurvivorSegments([], remove)).toThrow("could not verify");
});

test("a saved purge plan revalidates under placement fences and refuses a new authored row", async () => {
  const f = await createPlacementInspectionFixture();
  try {
    const directories = f.capture().directories;
    f.store.close();
    const plan = decodePurgePlan(JSON.stringify(planPurge(f.home, { entryId: f.ids.project! })));
    const check = () => withPlacementActivationFences(f.home, directories, async (_mutation, owner) =>
      revalidatePurgePlan(f.home, plan, owner));
    const verified = await check();
    expect(verified.plan.remove).toEqual(plan.remove);
    const survivorBytes = Buffer.concat(verified.survivors.map(segment => segment.bytes));
    expect(survivorBytes.includes(f.ids.project!)).toBe(false);
    expect(survivorBytes.includes(f.ids.declined!)).toBe(true);
    const opened = openShardStore({ memoryDir: f.home, project: f.project, deferPromotions: true });
    try { opened.note(inspectionNote("new authored source", f.project)); }
    finally { opened.close(); }
    await expect(check()).rejects.toThrow("changed after preview");
  } finally { f.close(); }
}, 30_000);

test("a surviving vault_link is allowed in a new preview and invalidates an older preview", async () => {
  const f = await createPlacementInspectionFixture();
  try {
    const entryId = f.ids.project!, survivorId = f.ids.declined!;
    const approved = planPurge(f.home, { entryId });
    const survivor = f.store.vaultEntries(f.project).find(entry => entry.view.id === survivorId)!;
    f.store.recordVaultLink(survivorId, "notes/survivor.md", f.project, survivor.rowHash);
    const directories = f.capture().directories;
    f.store.close();
    const before = f.snapshot();
    expect(planPurge(f.home, { entryId }).remove.map(row => row.id)).toEqual([entryId]);
    expect(f.snapshot()).toEqual(before);
    await expect(withPlacementActivationFences(f.home, directories, async (_mutation, owner) =>
      revalidatePurgePlan(f.home, approved, owner))).rejects.toThrow("changed after preview");
    // Existing fences chmod their SQLite lock files and create temporary lock names.
    // Compare all bytes, modes, inode identities and path sets, ignoring only those fence timestamps.
    const fencedDirs = new Set(directories.map(dir => relative(f.root, dir)));
    const withoutFenceTimes = (snapshot: Record<string, unknown>) => Object.fromEntries(Object.entries(snapshot).map(([path, value]) => {
      const metadata = value as { mtimeNs?: string; ctimeNs?: string };
      if (fencedDirs.has(path)) {
        const { mtimeNs: _mtime, ctimeNs: _ctime, ...rest } = metadata;
        return [path, rest];
      }
      if (fencedDirs.has(dirname(path)) && /(?:mutation-lock|reader-admission)\.db$/.test(path)) {
        const { ctimeNs: _ctime, ...rest } = metadata;
        return [path, rest];
      }
      return [path, metadata];
    }));
    expect(withoutFenceTimes(f.snapshot())).toEqual(withoutFenceTimes(before));
  } finally { f.close(); }
}, 30_000);

test("purge replay stages verified survivors under the pending barrier and preserves the source", async () => {
  const fixture = await placementActivationFixture();
  const f = { ...fixture, home: fixture.base, ids: { project: fixture.allowed, declined: fixture.declined },
    snapshot: () => inspectionFilesystemSnapshot(fixture.root) };
  try {
    const activated = await activateSyncPlacement(f.options("apply"));
    expect(activated.active).toBe(true);
    const captured = previewSyncPlacementSources(f.home), directories = captured.directories;
    const held = [...captured.rows.values()].find(({ row }) => row.id === f.ids.declined)!;
    await withPlacementActivationFences(f.home, directories, async (mutation) => {
      appendPlacementEvent(f.home, captured.activeHead!, {
        kind: "hold", reason: "person-local", requestId: "2".repeat(64), effectHash: "3".repeat(64), key: held.key, sourcePlacement: held.sourcePlacement,
      }, captured.activeHead!, { mutation, assertCurrent: () => assertMutationHandle(mutation, f.home) });
    });
    const plan = planPurge(f.home, { entryId: f.ids.project! });
    const successor = { generation: "e".repeat(32) };
    let stages = 0;
    const stage = () => withPlacementActivationFences(f.home, directories, async (_mutation, owner) =>
      stagePurgeReplay(f.home, plan, successor, owner, root => {
        const marker = join(root, "replay.json");
        if (++stages === 1) writeFileSync(marker, readFileSync(marker));
      }));
    await expect(stage()).rejects.toThrow("amem formats raise curated");
    expect(readPurgeState(f.home)).toBeUndefined();
    const floor = ["curated", "sync"].map(surface => ({ surface, minReader: amemReaderVersion(), since: "2026-12-03" }));
    writeFileSync(join(f.home, "formats.json"), JSON.stringify(floor), { mode: 0o600 });
    const before = f.snapshot();
    const staged = await stage();
    expect(stages).toBe(2);
    expect(readPurgeState(f.home)).toEqual(staged.state);
    expect(staged.state.planSeal).toBe(plan.seal);
    expect(() => openShardStore({ memoryDir: f.home, project: f.project })).toThrow("local purge is pending");
    expect(() => acquireMutation(f.home, f.home)).toThrow("local purge is pending");
    expect(() => acquireMutation(f.home, f.home, {} as PurgeRecovery)).toThrow("local purge is pending");
    expect(() => readActivePlacementBinding(f.home, {}, {})).toThrow("local purge is pending");
    expect(() => readActivePlacementBinding(f.home, {}, {}, {} as PurgeRecovery)).toThrow("local purge is pending");
    const escaped = await withPurgeRecovery(f.home, directories, async (state, mutation, _owner, readBinding) => {
      expect(state).toEqual(staged.state);
      assertMutationHandle(mutation, f.home);
      expect(readBinding()?.epoch.generation).toBe(plan.source.generation);
      return readBinding;
    });
    expect(escaped).toThrow("local purge is pending");
    expect(() => acquireMutation(f.home, f.home)).toThrow("local purge is pending");
    const root = join(f.home, `purge-stage-${successor.generation}`);
    // captureStage measures the tree before the replacement receipt itself is added.
    expect(staged.price.stageEntries).toBe(readdirSync(root, { recursive: true }).length);
    expect(staged.price.manifestBytes).toBe(lstatSync(join(root, "replay.json")).size);
    const actual = lstatSync(join(root, "replacement.json")).size;
    expect(staged.price.minimumReplacementBytes).toBeLessThanOrEqual(actual);
    // Compare the whole price after normalizing just the two runtime-dependent widths in this fixture.
    const artifacts = staged.replacement.artifacts.map(file => {
      if (file.path.endsWith(".db")) return { ...file, bytes: 0 };
      if (!file.path.endsWith("/migration-sources.json")) return file;
      const inventory = JSON.parse(readFileSync(join(root, file.path), "utf8"));
      for (const source of inventory.sources) {
        const [dev, , size] = JSON.parse(source.stamp);
        source.stamp = JSON.stringify([dev, "0", size, "0", "0"]);
      }
      return { ...file, bytes: Buffer.byteLength(canonicalJSON(inventory)) + 1 };
    });
    expect(staged.price.minimumReplacementBytes).toBe(Buffer.byteLength(canonicalJSON({ ...staged.replacement, artifacts })) + 1);
    const projectShard = join(root, "projects", createHash("sha256").update(f.project).digest("hex").slice(0, 16));
    const db = new Database(join(projectShard, indexFileName(true)), { readonly: true });
    try {
      const has = db.query("SELECT id FROM generation_rows WHERE id = ?");
      expect(has.get(f.ids.project!)).toBeNull();
      expect(has.get(f.ids.declined!)).toEqual({ id: f.ids.declined! });
    } finally { db.close(); }
    expect(lstatSync(root).mode & 0o777).toBe(0o700);
    const stagedBytes = [];
    for (const file of staged.files) {
      const path = join(root, file.path), bytes = readFileSync(path);
      expect(lstatSync(path).mode & 0o777).toBe(0o600);
      expect(bytes.length).toBe(file.bytes);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(file.hash);
      stagedBytes.push(bytes);
    }
    const content = Buffer.concat(stagedBytes);
    expect(content.includes(f.ids.project!)).toBe(false);
    expect(content.includes(f.ids.declined!)).toBe(true);
    const manifest = readFileSync(join(root, "replay.json"), "utf8");
    expect(manifest).not.toContain("synthetic allowed project original");
    expect(hashJSON(JSON.parse(manifest))).toBe(staged.state.replaySeal);
    expect(staged.replacement).toMatchObject({ intentSeal: staged.state.seal, nonce: staged.state.successor.nonce,
      remove: plan.remove, next: "Rotate or revoke the leaked credential." });
    expect(staged.replacement.epochHash).not.toBe(plan.source.epoch);
    expect(readPlacementProjection(join(root, "install"), staged.replacement.epochHash).states).toEqual([
      expect.objectContaining({ key: held.key, held: true, reasons: ["person-local"], attempts: [] }),
    ]);
    const receipt = join(root, "replacement.json");
    expect(lstatSync(receipt).mode & 0o777).toBe(0o600);
    const sealed = readFileSync(receipt, "utf8");
    expect(sealed).not.toContain("initial activation permitted original");
    expect(readPurgeReplacement(f.home)).toEqual(staged.replacement);
    const { seal: _seal, ...contents } = staged.replacement;
    for (const change of [{ intentSeal: "1".repeat(64) }, { nonce: "2".repeat(64) }, { epochHash: plan.source.epoch }]) {
      const invalid = { ...contents, ...change };
      writeFileSync(receipt, canonicalJSON({ ...invalid, seal: hashJSON(invalid) }) + "\n");
      expect(() => readPurgeReplacement(f.home)).toThrow("Local purge intent");
      await expect(withPurgeRecovery(f.home, directories, async () => {
        throw new Error("mismatched receipt unexpectedly admitted");
      })).rejects.toThrow("Local purge intent");
    }
    writeFileSync(receipt, sealed);
    const after = f.snapshot();
    for (const [path, old] of Object.entries(before)) {
      if (!/\.jsonl$|\/(profile|shards)\.json$/.test(path)) continue;
      expect(after[path]).toEqual(old);
    }
  } finally { f.close(); }
}, 30_000);


// A real layout this large already exceeds the replacement receipt limit. Isolate the stage walk.
test("#1277 stage size counts the root and all directories", () => {
  const root = mkdtempSync(join(tmpdir(), "amem-stage-count-"));
  try {
    const dir = join(root, "user");
    mkdirSync(dir, { mode: 0o700 });
    for (let i = 0; i < 4094; i++) writeFileSync(join(dir, String(i)), "", { mode: 0o600 });
    const stage = captureStage(root);
    expect(stage.entries).toBe(4096);
    expect(stage.artifacts).toHaveLength(4094);
    stage.assertCurrent();
    writeFileSync(join(dir, "overflow"), "", { mode: 0o600 });
    expect(() => captureStage(root)).toThrow("Local purge intent");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 120_000);

async function sizeFixture() {
  const f = await placementActivationFixture();
  try {
    await activateSyncPlacement(f.options("apply"));
    writeFileSync(join(f.base, "formats.json"), JSON.stringify(["curated", "sync"].map(surface => ({
      surface, minReader: amemReaderVersion(), since: "2026-12-03",
    }))), { mode: 0o600 });
    return f;
  } catch (error) { f.close(); throw error; }
}

function fileBytes(home: string) {
  const bytes = new Map<string, string>();
  for (const [path, node] of Object.entries(inspectionFilesystemSnapshot(home))) {
    if (node && typeof node === "object" && "bytes" in node) bytes.set(path, String(node.bytes));
  }
  return bytes;
}

function assertNoStage(home: string, before: ReturnType<typeof fileBytes>) {
  expect(readPurgeState(home)).toBeUndefined();
  expect(readdirSync(home).some(name => name.startsWith("purge-stage-"))).toBe(false);
  expect(fileBytes(home)).toEqual(before);
}

test("#1277 refuses 4,097 stage entries before intent", async () => {
  const f = await sizeFixture();
  try {
    const user = join(f.base, "user");
    for (let i = 0; i < 254; i++) {
      const key = "empty-" + i;
      ensureShardDescriptor(f.base, key);
      const dir = shardDir(f.base, key);
      for (const folder of ["log", "local", "legacy", "legacy-main"])
        mkdirSync(join(dir, folder), { mode: 0o700 });
      for (const name of ["generation.json", "generation-seal.json", "migration-sources.json", "machine.json", "legacy/machine.json", "legacy-main/machine.json"])
        writeFileSync(join(dir, name), readFileSync(join(user, name)), { mode: 0o600 });
    }
    // The two original and 254 empty realms with their indexes and install tree consume 3,860 stamps.
    for (let i = 0; i < 4097 - 3860; i++) writeFileSync(join(user, "log", i + ".jsonl"), "", { mode: 0o600 });
    // The new empty projects have never acquired their mutation locks.
    await withPlacementActivationFences(f.base, previewSyncPlacementSources(f.base).directories, async () => {});
    const approved = planPurge(f.base, { entryId: f.allowed });
    const before = fileBytes(f.base), points: string[] = [];
    await expect(applyPurge(f.base, approved, { checkpoint(at) { points.push(at); } })).rejects.toThrow("exceeds a size limit");
    expect(points).toEqual([]);
    assertNoStage(f.base, before);
  } finally { f.close(); }
}, 120_000);

test("#1277 reserves the intent, stage and publication block in the installation inventory", async () => {
  const f = await sizeFixture();
  try {
    const approved = planPurge(f.base, { entryId: f.allowed });
    await withPlacementActivationFences(f.base, previewSyncPlacementSources(f.base).directories, async (_mutation, owner) => {
      for (let i = readdirSync(f.base).length; i < 19_998; i++)
        writeFileSync(join(f.base, "item-" + i), "", { flag: "wx", mode: 0o600 });
      expect(() => stagePurgeReplay(f.base, approved, { generation: "d".repeat(32) }, owner)).toThrow("exceeds a size limit");
      expect(readPurgeState(f.base)).toBeUndefined();
      expect(readdirSync(f.base)).toHaveLength(19_998);
    });
  } finally { f.close(); }
}, 120_000);

test("#1277 replacement receipt byte boundary", async () => {
  let base = 0;
  for (const target of [0, LOCAL_METADATA_MAX_BYTES, LOCAL_METADATA_MAX_BYTES + 1, LOCAL_METADATA_MAX_BYTES + 256]) {
    const f = await sizeFixture();
    try {
      // Retired index names grow only the predecessor list. The last name tunes one byte at a time.
      if (target) {
        let left = target - base;
        for (let i = 0; left; i++) {
          const stem = "user/index-v" + String(10000 + i);
          const minimal = Buffer.byteLength(canonicalJSON({ path: stem + ".db", bytes: 0, hash: "0".repeat(64) })) + 1;
          const width = left >= minimal * 2 ? minimal : left;
          const name = stem + "0".repeat(width - minimal) + ".db";
          writeFileSync(join(f.base, name), "", { flag: "wx", mode: 0o600 });
          left -= width;
        }
      }
      const approved = planPurge(f.base, { entryId: f.allowed });
      const points: string[] = [];
      const before = fileBytes(f.base);
      let actual = 0;
      const run = applyPurge(f.base, approved, { checkpoint(at) {
        points.push(at);
        if (at === "after-seal") actual = Buffer.byteLength(canonicalJSON(readPurgeReplacement(f.base))) + 1;
      } });
      if (target === LOCAL_METADATA_MAX_BYTES + 256) {
        await expect(run).rejects.toThrow("exceeds a size limit");
        expect(points).toEqual([]);
        assertNoStage(f.base, before);
      } else if (target > LOCAL_METADATA_MAX_BYTES) {
        // A one-byte overrun is undecidable until SQLite has produced the actual files.
        await expect(run).rejects.toThrow("memory profile metadata unavailable");
        expect(points).toEqual(["intent", "before-seal"]);
        expect(await resumePurge(f.base)).toMatchObject({ discarded: true });
        assertNoStage(f.base, before);
      } else {
        expect(await run).toMatchObject({ removed: approved.remove });
        if (!target) base = actual;
        else expect(actual).toBe(target);
      }
    } finally { f.close(); }
  }
}, 120_000);

test("a surviving hold without a matching staged row blocks the seal", async () => {
  const f = await sizeFixture();
  try {
    const source = previewSyncPlacementSources(f.base);
    const held = [...source.rows.values()].find(({ row }) => row.id === f.declined)!;
    await withPlacementActivationFences(f.base, source.directories, async mutation => {
      appendPlacementEvent(f.base, source.activeHead!, {
        kind: "hold", reason: "person-local", requestId: "2".repeat(64), effectHash: "3".repeat(64),
        key: { ...held.key, rowHash: "0".repeat(64) }, sourcePlacement: held.sourcePlacement,
      }, source.activeHead!, { mutation, assertCurrent: () => assertMutationHandle(mutation, f.base) });
    });
    const plan = planPurge(f.base, { entryId: f.allowed });
    await expect(applyPurge(f.base, plan)).rejects.toThrow("cannot map a surviving hold");
    expect(readPurgeState(f.base)).toBeDefined();
    expect(await resumePurge(f.base)).toMatchObject({ discarded: true });
    expect(planPurge(f.base, { entryId: f.allowed })).toEqual(plan);
  } finally { f.close(); }
}, 30_000);

test("local purge resumes through the commit steps and retires the predecessor artifacts", async () => {
  const f = await placementActivationFixture();
  try {
    await activateSyncPlacement(f.options("apply"));
    const home = f.base;
    writeFileSync(join(home, "formats.json"), JSON.stringify(["curated", "sync"].map(surface => ({
      surface, minReader: amemReaderVersion(), since: "2026-12-03",
    }))), { mode: 0o600 });
    const approved = planPurge(home, { entryId: f.allowed });
    const crash = (point: string) => ({ checkpoint(at: string) { if (point === at) throw Error(`crash at ${point}`); } });

    for (const point of ["intent", "before-seal"] as const) {
      await expect(applyPurge(home, approved, crash(point))).rejects.toThrow(`crash at ${point}`);
      expect(() => openShardStore({ memoryDir: home, project: f.project })).toThrow("local purge is pending");
      expect(await resumePurge(home)).toMatchObject({ discarded: true });
      expect(readPurgeState(home)).toBeUndefined();
    }

    await expect(applyPurge(home, approved, crash("after-seal"))).rejects.toThrow("crash at after-seal");
    const replacement = readPurgeReplacement(home);
    for (const point of ["epoch", "data", "locator", "active", "shards", "selector", "retire", "cleanup"] as const) {
      if (point === "selector") {
        const module = new URL("../src/memory/purge-generation.ts", import.meta.url).href;
        const code = `const { resumePurge } = await import(${JSON.stringify(module)});
await resumePurge(${JSON.stringify(home)}, { checkpoint(point) {
  if (point === "selector") { console.log(point); process.kill(process.pid, "SIGKILL"); }
} });`;
        const child = Bun.spawnSync([process.execPath, "-e", code], { cwd: f.cwd, env: f.env, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
        expect(child.exitCode).not.toBe(0);
        expect(child.stdout.toString(), child.stderr.toString()).toContain("selector");
      } else await expect(resumePurge(home, crash(point))).rejects.toThrow(`crash at ${point}`);
      expect(() => openShardStore({ memoryDir: home, project: f.project })).toThrow("local purge is pending");
      expect(readPurgeReplacement(home)).toEqual(replacement);
    }
    await expect(resumePurge(home, crash("stage-cleaned"))).rejects.toThrow("crash at stage-cleaned");
    expect(() => openShardStore({ memoryDir: home, project: f.project })).toThrow("local purge is pending");
    const completed = await resumePurge(home);
    expect(completed).toMatchObject({ epochHash: replacement.epochHash, removed: approved.remove,
      next: "Rotate or revoke the leaked credential." });
    expect(readPurgeState(home)).toBeUndefined();
    expect(await resumePurge(home)).toEqual(completed);
    expect(approved.source.epoch).not.toBe(replacement.epochHash);
    const current = openShardStore({ memoryDir: home, project: f.project });
    try {
      expect(current.get(f.allowed)).toBeUndefined();
      expect(current.get(f.declined)?.id).toBe(f.declined);
    } finally { current.close(); }
    expect(lstatSync(join(home, "purge-publication-block.json")).isFile()).toBe(true);
    expect(() => lstatSync(join(home, `purge-stage-${current.profile.generation}`))).toThrow();
  } finally { f.close(); }
}, 30_000);

test("purge resumes a sealed stage with a re-minted multi-target prune and vault link", async () => {
  const f = await placementActivationFixture();
  try {
    await activateSyncPlacement(f.options("apply"));
    const home = f.base;
    writeFileSync(join(home, "formats.json"), JSON.stringify(["curated", "sync"].map(surface => ({
      surface, minReader: amemReaderVersion(), since: "2026-12-03",
    }))), { mode: 0o600 });
    const expires = "2025-01-02T00:00:00.000Z";
    const store = openShardStore({ memoryDir: home, project: f.project, now: () => Date.parse("2025-01-01T00:00:00Z") });
    const generation = store.profile.generation!, dir = store.dir;
    const machine = JSON.parse(readFileSync(join(home, "machine.json"), "utf8")).id as string;
    let ids: string[], vaultId: string;
    try {
      ids = ["one", "two"].map(label => store.note({ ...inspectionNote(`retained prune target ${label}`, f.project), expires }));
      const link = store.vaultEntries(f.project).find(entry => entry.view.id === f.declined)!;
      vaultId = store.recordVaultLink(f.declined, "notes/retained.md", f.project, link.rowHash);
    } finally { store.close(); }
    const sources = previewSyncPlacementSources(home);
    const targets = ids.sort().map(id => {
      const rowHash = [...sources.rows.values()].find(row => row.key.id === id)!.key.rowHash;
      return { id, rowHash, expiredAt: expires, basis: { kind: "note" as const, id, rowHash } };
    });
    const body: Omit<PruneRow, "id"> = { schema: "agent-mem.prune/v1", op: "prune", generation, placement: "synced",
      at: expires, cutoff: expires, actor: "person", machine, targets };
    const prune = { ...body, id: pruneId(body) };
    const log = join(dir, "log", `${machine}.jsonl`), before = readFileSync(log, "utf8");
    appendFileSync(log, canonicalJSON(prune) + "\n");
    const verified = previewSyncPlacementSources(home);
    const witness = [...verified.specialRows.values()].find(row => row.key.id === prune.id)!;
    await withPlacementActivationFences(home, verified.directories, async mutation => {
      appendPlacementEvent(home, verified.activeHead!, {
        kind: "hold", reason: "person-local", requestId: "2".repeat(64), effectHash: "3".repeat(64),
        key: witness.key, sourcePlacement: witness.sourcePlacement,
      }, verified.activeHead!, { mutation, assertCurrent: () => assertMutationHandle(mutation, home) });
    });
    const approved = planPurge(home, { entryId: f.allowed });
    const invalidBody = { ...body, targets: [{ ...targets[0]!, id: vaultId }] };
    const invalid = { ...invalidBody, id: pruneId(invalidBody) };
    const invalidKey = { ...witness.key, id: invalid.id, rowHash: hashJSON(invalid) };
    const realmRows = new Map(verified.sourceRowsByRealm.get(canonicalJSON(witness.key.realm))!.map(item => [item.row.id, item]));
    const removed = new Map(approved.remove.map(row => [row.id, row.rowHash]));
    expect(() => remintPurgeWitnesses(realmRows, [{ ...witness, row: invalid, key: invalidKey }],
      removed, generation, "e".repeat(32))).toThrow("Purge replay could not verify");
    // Model an occupied successor ID at the lookup boundary.
    const nextGeneration = "e".repeat(32);
    const occupied = new Map(realmRows);
    occupied.set(pruneId({ ...body, generation: nextGeneration }), realmRows.get(ids[0]!)!);
    expect(() => remintPurgeWitnesses(occupied, [witness], removed, generation, nextGeneration)).toThrow("Purge replay could not verify");
    expect(() => planPurge(home, { entryId: ids[0]! })).toThrow("lose an unrelated prune proof");
    const partial = [{ id: targets[0]!.id, rowHash: targets[0]!.rowHash }, { id: prune.id, rowHash: witness.key.rowHash }];
    await expectPeerRefusal(home, approved, partial, "lose an unrelated prune proof");
    await expectPeerRefusal(home, approved, [partial[0]!, { ...partial[1]!, rowHash: "0".repeat(64) }], "local row hash differs");
    expect(planPurge(home, { entryId: f.declined }).remove.map(row => row.id)).toContain(vaultId);
    await expect(applyPurge(home, approved, { checkpoint(at) {
      if (at === "after-seal") throw Error("witness stage sealed");
    } })).rejects.toThrow("witness stage sealed");
    const successor = readPurgeState(home)!.successor.generation;
    const stage = join(home, `purge-stage-${successor}`, join("projects", createHash("sha256").update(f.project).digest("hex").slice(0, 16), "log", `${machine}.jsonl`));
    const replacement = readPurgeReplacement(home);
    const stageLog = readFileSync(stage, "utf8");
    const successorPrune = validatePruneRow(JSON.parse(stageLog.trimEnd().split("\n").at(-1)!), successor, "synced");
    expect(successorPrune.id).not.toBe(prune.id);
    expect(successorPrune).toEqual({ ...prune, generation: successor, id: successorPrune.id });
    expect(readPlacementProjection(join(home, "purge-stage-" + successor, "install"), replacement.epochHash).states).toEqual([
      expect.objectContaining({ held: true, reasons: ["person-local"], key: { ...witness.key, id: successorPrune.id, rowHash: hashJSON(successorPrune) } }),
    ]);
    expect(() => validatePruneRow(prune, successor, "synced")).toThrow();
    expect(stageLog.slice(0, stageLog.lastIndexOf(canonicalJSON(successorPrune)))).toBe(before.split("\n").filter(line => !line || JSON.parse(line).id !== f.allowed).join("\n"));
    expect(await resumePurge(home)).toMatchObject({ epochHash: replacement.epochHash });
    const current = openShardStore({ memoryDir: home, project: f.project });
    try {
      expect(readFileSync(join(current.dir, "log", `${machine}.jsonl`), "utf8")).toBe(stageLog);
      expect(current.get(f.allowed)).toBeUndefined();
      const legacyLink = [...verified.specialRows.values()].find(row => row.key.id === vaultId)!.row;
      const link = current.vaultLinks(f.project).find(row => row.target === f.declined)!;
      expect(link.id).not.toBe(vaultId);
      expect(link).toMatchObject({ target: f.declined, path: "notes/retained.md" });
      expect(() => validateVaultLinkRow(legacyLink, successor, "local")).toThrow();
      const db = new Database(join(current.dir, indexFileName(true)), { readonly: true });
      try { expect(db.query("SELECT id FROM generation_targets ORDER BY id").all()).toEqual(ids.map(id => ({ id }))); }
      finally { db.close(); }
    } finally { current.close(); }
    const previousRoot = process.env.AMEM_PURGE_PREVIOUS_ROOT;
    if (previousRoot) {
      const previousVersion = JSON.parse(readFileSync(join(previousRoot, "package.json"), "utf8")).version;
      expect(previousVersion).toBe("0.56.0");
      const input = { memoryDir: home, project: f.project };
      const query = "NEVER_PUBLIC_ACTIVATION_BODY";
      const expected = openShardStore(input);
      let baseline;
      try {
        baseline = {
          links: expected.vaultLinks(f.project), recall: expected.search(query, { project: f.project }).hits.map(row => row.view?.id),
          pruned: ids.map(id => expected.get(id)?.id ?? null),
          sync: await syncMemory(expected, { remote: "file:///nonexistent-purge-fixture" }),
        };
        expect(baseline.recall).toContain(f.declined);
        expect(baseline.pruned).toEqual([null, null]);
        expect(baseline.sync.error).toContain("Publication is blocked after a local purge");
      } finally { expected.close(); }
      const child = Bun.spawnSync([process.execPath, "-e", `
const { openShardStore } = await import(${JSON.stringify(join(previousRoot, "src/memory/store.ts"))});
const { syncMemory } = await import(${JSON.stringify(join(previousRoot, "src/memory/sync.ts"))});
const store = openShardStore(${JSON.stringify(input)});
try {
  console.log(JSON.stringify({
    links: store.vaultLinks(${JSON.stringify(f.project)}),
    recall: store.search(${JSON.stringify(query)}, { project: ${JSON.stringify(f.project)} }).hits.map(row => row.view?.id),
    pruned: ${JSON.stringify(ids)}.map(id => store.get(id)?.id ?? null),
    sync: await syncMemory(store, { remote: "file:///nonexistent-purge-fixture" }),
  }));
} finally { store.close(); }
`], { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      expect(JSON.parse(child.stdout.toString())).toEqual(baseline);
    }
  } finally { f.close(); }
}, 60_000);

test("purge CLI confirms only the saved plan and publishes a local receipt", async () => {
  const f = await placementActivationFixture(), previous = process.env.AMEM_HOME;
  try {
    process.env.AMEM_HOME = f.base;
    await activateSyncPlacement(f.options("apply"));
    writeFileSync(join(f.base, "formats.json"), JSON.stringify(["curated", "sync"].map(surface => ({
      surface, minReader: amemReaderVersion(), since: "2026-12-03",
    }))), { mode: 0o600 });
    const plan = join(f.root, "purge-fixture.json");
    const cli = (args: string[], env: Record<string, string> = {}) => runCli(["purge", ...args], { cwd: f.cwd, env, stdinTTY: false });
    await expect(cli(["--confirm", "--plan", plan])).rejects.toThrow("The saved purge plan is unreadable");
    await cli([f.allowed, "--out", plan]);
    const marked = { CODEX_THREAD_ID: "fixture" };
    const result = JSON.parse(await cli(["--confirm", "--plan", plan], marked));
    expect(readPurgeState(f.base)).toBeUndefined();
    expect(JSON.parse(await cli(["--resume"], marked))).toEqual(result);
    expect(result).toMatchObject({ schema: "agent-mem.purge-local-receipt/v1",
      removed: [expect.objectContaining({ id: f.allowed })], next: "Rotate or revoke the leaked credential." });
    expect(result.unreached).toContain("old remote and retained history");
    expect(result.predecessorGeneration).toMatch(/^[a-f0-9]{32}$/);
    expect(result.predecessorEpochHash).toMatch(/^[a-f0-9]{64}$/);
    await expect(cli(["remote", "--out", join(f.root, "remote-plan.json")], marked)).rejects.toThrow("token absent");
    const prior = process.env.AMEM_PURGE_PRIOR_ROOT;
    if (prior) {
      const before = inspectionFilesystemSnapshot(f.base);
      const cliUrl = new URL("src/cli.ts", `file://${prior}/`).href;
      const child = Bun.spawnSync([process.execPath, "-e", `
const { runCli } = await import(${JSON.stringify(cliUrl)});
try { await runCli(["purge", "--resume"], { env: {} }); process.exit(2); }
catch (error) { console.log(error.message); }`], {
        cwd: f.cwd, env: { ...f.env, AMEM_HOME: f.base }, stdout: "pipe", stderr: "pipe", timeout: 15_000,
      });
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      expect(child.stdout.toString()).toContain("Local purge intent is unavailable or invalid");
      expect(inspectionFilesystemSnapshot(f.base)).toEqual(before);
    }
    const receipt = join(f.base, "purge-last-receipt.json");
    const { seal: _seal, predecessorGeneration, predecessorEpochHash, ...legacy } = JSON.parse(readFileSync(receipt, "utf8"));
    const write = (body: Record<string, unknown>) => {
      const receiptBody = { ...body, seal: hashJSON(body) };
      writeFileSync(receipt, canonicalJSON(receiptBody) + "\n", { mode: 0o600 });
      return receiptBody;
    };
    const old = write(legacy);
    expect(JSON.parse(await cli(["--resume"]))).toEqual(old);
    await expect(cli(["remote", "--out", join(f.root, "remote-plan.json")], marked)).rejects.toThrow("use the manual remote move in docs/purge.md");
    for (const partial of [{ predecessorGeneration }, { predecessorEpochHash }]) {
      write({ ...legacy, ...partial });
      await expect(cli(["--resume"])).rejects.toThrow("Local purge intent is unavailable or invalid");
    }
  } finally {
    if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous;
    f.close();
  }
}, 30_000);
