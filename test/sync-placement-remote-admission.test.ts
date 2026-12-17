import { afterEach, expect, spyOn, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { registerReaderLease } from "../src/memory/reader-lease.ts";
import { runCli } from "../src/cli.ts";
import { SegmentReadBudgetError } from "../src/memory/bridge.ts";
import { inspectionBoundReceipt } from "../src/memory/inspection-bound.ts";
import { openShardStore } from "../src/memory/store.ts";
import { ensureShardDescriptor, shardDir, shardKeyHash } from "../src/memory/shard.ts";
import { WorkListStore } from "../src/memory/work-lists.ts";
import { syncMemory } from "../src/memory/sync.ts";
import { memoryGitSync } from "../src/memory/platform.ts";
import { bareRemote, closeInventoryFixtures, installSyntheticRealm, inventoryFixture } from "./fakes/sync-placement-inventory.ts";
import { PLACEMENT_SOURCE_MAX_BYTES, PLACEMENT_SOURCE_MAX_ROWS } from "../src/memory/sync-placement-bound.ts";
import { readActivePlacementBinding } from "../src/memory/sync-placement-active.ts";
import { readPlacementRuntimeMarkers } from "../src/memory/sync-placement-guard.ts";
import { inspectionFilesystemSnapshot } from "./fakes/sync-placement-inspection.ts";
import { PlacementSourceBoundError } from "../src/memory/sync-placement-capture.ts";
import { PLACEMENT_PROJECT_ENTRY_LIMIT } from "../src/memory/sync-placement-project-directories.ts";

afterEach(closeInventoryFixtures);
const privateVisibility = async () => "private" as const;
async function sync(home: string, opts: Parameters<typeof syncMemory>[1]) {
  const user = openShardStore({ memoryDir: home, user: true, deferPromotions: true });
  try { return await syncMemory(user, opts); } finally { user.close(); }
}

test("remote-only realm is explicitly previewed and admitted without changing existing work", async () => {
  const shared = "example.test/adoption/shared", target = "example.test/adoption/target";
  const a = await inventoryFixture(2, [shared, target], true), b = await inventoryFixture(1, [shared], true), remote = bareRemote();
  expect((await sync(a.home, a.opts(remote))).ok).toBe(true);
  const targetRef = `refs/heads/amem/p/${shardKeyHash(target)}`, head = () => memoryGitSync(["--git-dir", remote, "rev-parse", targetRef], { encoding: "utf8" }).stdout.trim();
  const beforeHead = head(); expect(beforeHead).toMatch(/^[a-f0-9]{40}$/); expect(existsSync(shardDir(b.home, target))).toBe(false);
  expect((await sync(b.home, b.opts(remote))).ok).toBe(true);
  expect(head()).toBe(beforeHead); expect(existsSync(shardDir(b.home, target))).toBe(false);
  const work = new WorkListStore({ base: b.home, project: target, policy: () => true });
  try { await work.write("existing", { task: "preserved local work" }); } finally { work.close(); }
  const project = shardDir(b.home, target), before = readFileSync(join(project, "project.json")), prior = process.env.AMEM_HOME; process.env.AMEM_HOME = b.home;
  try {
    const invoke = (args: string[]) => runCli(args, { cwd: b.root, env: {}, visibility: privateVisibility });
    await expect(invoke(["migrate", "--sync-placement", "--admit", target, "--from-remote", "--dry-run", "--remote", remote])).rejects.toThrow();
    await expect(invoke(["migrate", "--sync-placement", "--from-remote", "--dry-run"])).rejects.toThrow();
    const listing = JSON.parse(await invoke(["migrate", "--sync-placement", "--list-remote", "--json"]));
    expect(listing.realms).toContainEqual({ scope: "project", keyHash: shardKeyHash(target) });
    expect(listing.nextStep).toBe("amem migrate --sync-placement --admit <project> --from-remote --dry-run");
    expect(await invoke(["migrate", "--sync-placement", "--list-remote"])).toContain(listing.nextStep);
    const dry = await invoke(["migrate", "--sync-placement", "--admit", target, "--from-remote", "--dry-run", "--json"]);
    const preview = JSON.parse(dry); expect(preview.state).toBe("preview"); expect(preview.omitted).toBe(0); expect(preview.remoteHead).toMatch(/^[a-f0-9]{40}$/);
    expect(preview.nextStep).toBe("amem migrate --sync-placement --admit <project> --from-remote --apply");
    expect(preview.admissionNote).toBe("New store opens are refused while realm admission runs. A running hub using this memory home may need a restart after admission completes.");
    expect(await invoke(["migrate", "--sync-placement", "--admit", target, "--from-remote", "--dry-run"])).toContain(preview.admissionNote);
    expect(dry).not.toContain(target); expect(dry).not.toContain(remote); expect(existsSync(join(project, "generation.json"))).toBe(false);
    const mcp = createMemoryMcp({ cwd: b.root, base: b.home, project: shared });
    const reader = openShardStore({ memoryDir: b.home, project: shared, deferPromotions: true });
    const apply = () => invoke(["migrate", "--sync-placement", "--admit", target, "--from-remote", "--apply", "--json"]);
    try {
      const targetLease = registerReaderLease(project);
      try { await expect(apply()).rejects.toThrow(); } finally { targetLease(); }
      expect(existsSync(join(project, "generation.json"))).toBe(false);
      expect(JSON.parse(await apply())).toMatchObject({ state: "admitted", omitted: 0, nextStep: "amem sync" });
      expect(reader.list({ project: shared }).map(row => row.text)).toContain(`inventory note for ${shared}`);
      expect(await mcp.tools.amem_search({ query: "inventory" })).toHaveProperty("hits");
    } finally { reader.close(); mcp.close(); }
    expect(readFileSync(join(project, "project.json"))).toEqual(before);
    const workAgain = new WorkListStore({ base: b.home, project: target, policy: () => true });
    try { expect((await workAgain.read())[0]?.items[0]?.task).toBe("preserved local work"); } finally { workAgain.close(); }
    const targetStore = openShardStore({ memoryDir: b.home, project: target, deferPromotions: true });
    try { expect(targetStore.list({ project: target }).map(row => row.text)).toContain(`inventory note for ${target}`); } finally { targetStore.close(); }
    expect(readdirSync(b.home).filter(name => name.startsWith("placement-remote-adoption-")).length).toBe(0);
    expect((await sync(b.home, b.opts(remote))).ok).toBe(true); expect((await sync(a.home, a.opts(remote))).ok).toBe(true);
  } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
}, 240_000);

test("a retained remote staging operation fences another remote admission", async () => {
  const { remoteRealmAdmission } = await import("../src/memory/sync-placement-remote-admission.ts");
  const shared = "example.test/adoption-serial/shared", first = "example.test/adoption-serial/first", second = "example.test/adoption-serial/second";
  const a = await inventoryFixture(3, [shared, first, second], true), b = await inventoryFixture(1, [shared], true), remote = bareRemote();
  expect((await sync(a.home, a.opts(remote))).ok).toBe(true); expect((await sync(b.home, b.opts(remote))).ok).toBe(true);
  await expect(remoteRealmAdmission(b.home, first, { mode: "apply", visibility: privateVisibility, checkpoint: stage => {
    if (stage === "after-companion") throw Error("fixture interruption");
  } })).rejects.toThrow();
  await expect(remoteRealmAdmission(b.home, second, { mode: "apply", visibility: privateVisibility })).rejects.toThrow("resume or abandon");
  expect(existsSync(join(shardDir(b.home, second), "generation.json"))).toBe(false);
  expect(await remoteRealmAdmission(b.home, first, { mode: "abandon", confirm: true, visibility: privateVisibility })).toMatchObject({ state: "abandoned" });
  expect(await remoteRealmAdmission(b.home, second, { mode: "apply", visibility: privateVisibility })).toMatchObject({ state: "admitted" });
}, 240_000);

test("a torn remote companion previews and confirms cleanup without changing other data", async () => {
  const { createHash } = await import("node:crypto");
  const { writeFileSync } = await import("node:fs");
  const { remoteRealmAdmission } = await import("../src/memory/sync-placement-remote-admission.ts");
  const shared = "example.test/adoption-pending/shared", target = "example.test/adoption-pending/target";
  const b = await inventoryFixture(1, [shared], true), hash = createHash("sha256").update(target).digest("hex");
  const file = join(b.home, `placement-remote-adoption-${hash}.json.${"a".repeat(64)}.pending`), bytes = Buffer.from("partial");
  writeFileSync(file, bytes, { mode: 0o600 });
  expect(await remoteRealmAdmission(b.home, target, { mode: "abandon" })).toMatchObject({ state: "retained", staged: 1 });
  expect(readFileSync(file)).toEqual(bytes);
  expect(await remoteRealmAdmission(b.home, target, { mode: "abandon", confirm: true })).toMatchObject({ state: "abandoned", staged: 1 });
  expect(existsSync(file)).toBe(false); expect(existsSync(join(shardDir(b.home, target), "generation.json"))).toBe(false);
}, 120_000);

test("the standard admission commands recognize a retained remote operation", async () => {
  const { remoteRealmAdmission } = await import("../src/memory/sync-placement-remote-admission.ts");
  const shared = "example.test/adoption-cli/shared", target = "example.test/adoption-cli/target";
  const a = await inventoryFixture(2, [shared, target], true), remote = bareRemote(); expect((await sync(a.home, a.opts(remote))).ok).toBe(true);
  for (const action of ["resume", "abandon"] as const) {
    const b = await inventoryFixture(1, [shared], true); expect((await sync(b.home, b.opts(remote))).ok).toBe(true);
    await expect(remoteRealmAdmission(b.home, target, { mode: "apply", visibility: privateVisibility, checkpoint: stage => {
      if (stage === "after-stage") throw Error("fixture interruption");
    } })).rejects.toThrow();
    const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = b.home;
    try {
      const args = ["migrate", "--sync-placement", "--admit", target, `--${action}`, ...(action === "abandon" ? ["--confirm"] : []), "--json"];
      const output = await runCli(args, { cwd: b.root, env: {}, visibility: privateVisibility }), result = JSON.parse(output);
      expect(result.state).toBe(action === "resume" ? "admitted" : "abandoned"); expect(output).not.toContain(target); expect(output).not.toContain(remote);
    } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
  }
}, 120_000);

test("a concurrent admission after remote preview returns already-admitted without creating a companion", async () => {
  const { remoteRealmAdmission } = await import("../src/memory/sync-placement-remote-admission.ts");
  const { applyRealmAdmission } = await import("../src/memory/sync-placement-realm-admission.ts");
  const shared = "example.test/adoption-preview-race/shared", target = "example.test/adoption-preview-race/target";
  const a = await inventoryFixture(2, [shared, target], true), b = await inventoryFixture(1, [shared], true), remote = bareRemote();
  expect((await sync(a.home, a.opts(remote))).ok).toBe(true); expect((await sync(b.home, b.opts(remote))).ok).toBe(true);
  const result = await remoteRealmAdmission(b.home, target, { mode: "apply", visibility: privateVisibility, checkpoint: async stage => {
    if (stage === "after-preview") expect(await applyRealmAdmission(b.home, target, { mode: "apply" })).toMatchObject({ state: "admitted" });
  } });
  expect(result).toMatchObject({ state: "already-admitted", nextStep: "amem sync" });
  expect(readdirSync(b.home).filter(name => name.includes("placement-remote-adoption-")).length).toBe(0);
  expect(readFileSync(join(b.home, "placement-realm-extensions.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
}, 120_000);

test("confirmed abandon uses cached proof when the remote ref disappears", async () => {
  const { remoteRealmAdmission } = await import("../src/memory/sync-placement-remote-admission.ts");
  const shared = "example.test/adoption-offline/shared", target = "example.test/adoption-offline/target";
  const a = await inventoryFixture(2, [shared, target], true), b = await inventoryFixture(1, [shared], true), remote = bareRemote();
  expect((await sync(a.home, a.opts(remote))).ok).toBe(true); expect((await sync(b.home, b.opts(remote))).ok).toBe(true);
  await expect(remoteRealmAdmission(b.home, target, { mode: "apply", visibility: privateVisibility, checkpoint: stage => {
    if (stage === "after-stage") throw Error("fixture interruption");
  } })).rejects.toThrow();
  const removed = memoryGitSync(["--git-dir", remote, "update-ref", "-d", `refs/heads/amem/p/${shardKeyHash(target)}`], { encoding: "utf8" });
  expect(removed.status).toBe(0);
  expect(await remoteRealmAdmission(b.home, target, { mode: "abandon", confirm: true })).toMatchObject({ state: "abandoned" });
  expect(existsSync(join(shardDir(b.home, target), "generation.json"))).toBe(false);
  expect(readdirSync(b.home).filter(name => name.includes("placement-remote-adoption-")).length).toBe(0);
}, 120_000);

test("remote staging refuses a changed journal frontier before admission", async () => {
  const { remoteRealmAdmission } = await import("../src/memory/sync-placement-remote-admission.ts");
  const { captureSyncPlacementContext } = await import("../src/memory/sync-placement-capture.ts");
  const { holdPlacementRow, readPlacementProjection } = await import("../src/memory/sync-placement-journal.ts");
  const shared = "example.test/adoption-drift/shared", target = "example.test/adoption-drift/target";
  const a = await inventoryFixture(2, [shared, target], true), b = await inventoryFixture(1, [shared], true), remote = bareRemote();
  expect((await sync(a.home, a.opts(remote))).ok).toBe(true); expect((await sync(b.home, b.opts(remote))).ok).toBe(true);
  await expect(remoteRealmAdmission(b.home, target, { mode: "apply", visibility: privateVisibility, checkpoint: stage => {
    if (stage === "after-stage") throw Error("fixture interruption");
  } })).rejects.toThrow();
  const opts = b.opts(remote), port = { attest: opts.placementAttestation!, policyVersion: opts.policyVersion!, authorize: () => true };
  const capture = captureSyncPlacementContext(b.home, port), source = [...capture.rows.values()].find(row => row.key.realm.scope === "project")!;
  const prior = readPlacementProjection(b.home, b.epochHash);
  holdPlacementRow(b.home, { epochHash: b.epochHash, expectedHead: prior.headHash, requestId: "a".repeat(64), key: source.key }, port, "person");
  await expect(remoteRealmAdmission(b.home, target, { mode: "resume", visibility: privateVisibility })).rejects.toThrow();
  expect(existsSync(join(shardDir(b.home, target), "generation.json"))).toBe(false);
  expect(await remoteRealmAdmission(b.home, target, { mode: "abandon", confirm: true })).toMatchObject({ state: "abandoned" });
}, 120_000);

test("remote staging refuses a changed writer install before admission", async () => {
  const { remoteRealmAdmission } = await import("../src/memory/sync-placement-remote-admission.ts");
  const shared = "example.test/adoption-writer/shared", target = "example.test/adoption-writer/target";
  const a = await inventoryFixture(2, [shared, target], true), b = await inventoryFixture(1, [shared], true), remote = bareRemote();
  expect((await sync(a.home, a.opts(remote))).ok).toBe(true); expect((await sync(b.home, b.opts(remote))).ok).toBe(true);
  await expect(remoteRealmAdmission(b.home, target, { mode: "apply", visibility: privateVisibility, checkpoint: stage => {
    if (stage === "after-stage") throw Error("fixture interruption");
  } })).rejects.toThrow();
  appendFileSync(join(b.extraWriterRoot!, "src", "index.ts"), "// writer changed after staging\n");
  await expect(remoteRealmAdmission(b.home, target, { mode: "resume", visibility: privateVisibility })).rejects.toThrow();
  expect(existsSync(join(shardDir(b.home, target), "generation.json"))).toBe(false);
  expect(await remoteRealmAdmission(b.home, target, { mode: "abandon", confirm: true })).toMatchObject({ state: "abandoned" });
}, 120_000);

test("remote staging refuses source or policy drift and remains abandonable", async () => {
  const { remoteRealmAdmission } = await import("../src/memory/sync-placement-remote-admission.ts");
  const { writeFileSync } = await import("node:fs");
  const shared = "example.test/adoption-policy/shared", target = "example.test/adoption-policy/target";
  const a = await inventoryFixture(2, [shared, target], true), remote = bareRemote(); expect((await sync(a.home, a.opts(remote))).ok).toBe(true);
  for (const drift of ["source", "policy"] as const) {
    const b = await inventoryFixture(1, [shared], true); expect((await sync(b.home, b.opts(remote))).ok).toBe(true);
    await expect(remoteRealmAdmission(b.home, target, { mode: "apply", visibility: privateVisibility, checkpoint: stage => {
      if (stage === "after-stage") throw Error("fixture interruption");
    } })).rejects.toThrow();
    if (drift === "policy") writeFileSync(join(b.home, "amem.config.json"), JSON.stringify({ piiPatterns: ["NEW_PRIVATE_PATTERN"] }) + "\n", { mode: 0o600 });
    else {
      const writer = openShardStore({ memoryDir: b.home, project: shared, deferPromotions: true });
      try { writer.note({ op: "note", project: shared, scope: "project", tier: "long", kind: "finding", peer: "person", source: "person", text: "changed after preview", about: [] }); }
      finally { writer.close(); }
    }
    await expect(remoteRealmAdmission(b.home, target, { mode: "resume", visibility: privateVisibility })).rejects.toThrow("Local sources, policy, aliases, writers or journal changed");
    expect(existsSync(join(shardDir(b.home, target), "generation.json"))).toBe(false);
    expect(await remoteRealmAdmission(b.home, target, { mode: "abandon", confirm: true })).toMatchObject({ state: "abandoned" });
  }
}, 120_000);

test("#896: a segment read budget keeps recovery guidance outside the placement bound", () => {
  for (const kind of ["rows", "bytes"] as const) {
    const bound = { kind, limit: 1, observed: 2 };
    const receipt = inspectionBoundReceipt(new SegmentReadBudgetError(bound));
    expect(receipt).toHaveProperty("nextStep");
    const error = new PlacementSourceBoundError(receipt);
    expect(error.bound).toEqual(bound);
    expect(error.bound).not.toHaveProperty("nextStep");
    expect(error.nextStep).toContain("reviewed chunked placement capture");
    expect(error.message).toContain(error.nextStep);
  }
});

test("#896 AC1: remote admission names a local source bound in text and JSON without changing files", async () => {
  const shared = "example.test/adoption-bound/shared", target = "example.test/adoption-bound/target";
  const a = await inventoryFixture(2, [shared, target], true), b = await inventoryFixture(1, [shared], true), remote = bareRemote();
  expect((await sync(a.home, a.opts(remote))).ok).toBe(true);
  expect((await sync(b.home, b.opts(remote))).ok).toBe(true);
  const projects = join(b.home, "projects"), names = new Set(readdirSync(projects));
  for (let i = 0; names.size <= PLACEMENT_PROJECT_ENTRY_LIMIT; i++) {
    const name = i.toString(16).padStart(16, "0");
    if (names.has(name)) continue;
    mkdirSync(join(projects, name), { mode: 0o700 }); names.add(name);
  }
  const before = inspectionFilesystemSnapshot(b.home), prior = process.env.AMEM_HOME; process.env.AMEM_HOME = b.home;
  try {
    const blockers: Record<"--dry-run" | "--apply", unknown[]> = { "--dry-run": [], "--apply": [] };
    for (const env of [{}, { CLAUDECODE: "1" }]) for (const mode of ["--dry-run", "--apply"] as const) for (const jsonMode of [false, true]) {
      const args = ["migrate", "--sync-placement", "--admit", target, "--from-remote", mode, ...(jsonMode ? ["--json"] : [])];
      if (jsonMode) {
        let exitCode = 0;
        const output = await runCli(args, { cwd: b.root, env, visibility: privateVisibility, onExitCode: code => { exitCode = code; } });
        expect(exitCode).toBe(1);
        const receipt = JSON.parse(output);
        expect(receipt.state).toBe("unavailable");
        blockers[mode].push(receipt.sourceBlocker);
        expect(output).not.toContain(target); expect(output).not.toContain(b.root);
      } else {
        const error = await runCli(args, { cwd: b.root, env, visibility: privateVisibility }).then(() => undefined, caught => caught as Error);
        expect(error?.message).toContain(`source-files source bound (observed ${PLACEMENT_PROJECT_ENTRY_LIMIT + 1}, limit ${PLACEMENT_PROJECT_ENTRY_LIMIT})`);
        expect(error?.message).toContain("amem gc --empty-shards");
        expect(error?.message).not.toContain(target); expect(error?.message).not.toContain(b.root);
      }
    }
    expect(blockers["--dry-run"]).toHaveLength(2);
    for (const blocker of blockers["--dry-run"]) {
      expect(blocker).toEqual({ kind: "bound",
        bound: { kind: "source-files", observed: PLACEMENT_PROJECT_ENTRY_LIMIT + 1, limit: PLACEMENT_PROJECT_ENTRY_LIMIT },
        nextStep: expect.stringContaining("amem gc --empty-shards") });
    }
    expect(blockers["--apply"]).toEqual(blockers["--dry-run"]);
    expect(inspectionFilesystemSnapshot(b.home)).toEqual(before);
  } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
}, 120_000);

test("#988: remote apply refuses before staging when another project takes the last slot after preview", async () => {
  const shared = "example.test/capacity/shared", target = "example.test/capacity/target", other = "example.test/capacity/other";
  const a = await inventoryFixture(3, [shared, target, other], true), b = await inventoryFixture(1, [shared], true), remote = bareRemote();
  expect((await sync(a.home, a.opts(remote))).ok).toBe(true);
  expect((await sync(b.home, b.opts(remote))).ok).toBe(true);
  const projects = join(b.home, "projects"), limit = PLACEMENT_PROJECT_ENTRY_LIMIT;
  for (let i = readdirSync(projects).length; i < limit - 1; i++) ensureShardDescriptor(b.home, `example.test/capacity/filler-${i}`);
  expect(readdirSync(projects)).toHaveLength(limit - 1);
  const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = b.home;
  try {
    const invoke = async (key: string, ...flags: string[]) => {
      let exitCode = 0;
      const output = await runCli(["migrate", "--sync-placement", "--admit", key, "--from-remote", ...flags, "--json"],
        { cwd: b.root, env: {}, visibility: privateVisibility, onExitCode: code => { exitCode = code; } });
      return { exitCode, receipt: JSON.parse(output) };
    };
    expect(await invoke(target, "--dry-run")).toMatchObject({ exitCode: 0, receipt: { state: "preview" } });
    const admission = await import("../src/memory/sync-placement-realm-admission.ts");
    const changed = spyOn(admission, "assertAdmissionCapacity").mockImplementationOnce(() => { throw Error("project directory inventory changed"); });
    try {
      await expect(invoke(target, "--apply")).rejects.toMatchObject({
        causeClass: "drift", message: expect.stringContaining("--from-remote --dry-run"),
      });
    } finally { changed.mockRestore(); }
    const before = readdirSync(b.home).sort(), dir = shardDir(b.home, target);
    const expectFull = async () => {
      const { exitCode, receipt } = await invoke(target, "--apply");
      expect(exitCode).toBe(1);
      expect(receipt.state).toBe("unavailable");
      expect(receipt.sourceBlocker).toEqual({ kind: "bound", bound: { kind: "source-files", limit, observed: limit + 1 },
        nextStep: expect.stringContaining("amem gc --empty-shards") });
      expect(existsSync(join(dir, "log"))).toBe(false);
      expect(existsSync(dir)).toBe(false);
      expect(readdirSync(b.home).sort()).toEqual(before);
    };
    // Take the last slot just after the post-network source snapshot passes.
    const capture = await import("../src/memory/sync-placement-capture.ts"), preview = capture.previewOwnedSyncPlacementSources;
    const recheck = spyOn(await import("../src/memory/sync-placement-transport.ts"), "assertRemoteAdoptionCurrent");
    const race = spyOn(capture, "previewOwnedSyncPlacementSources").mockImplementationOnce((...args) => {
      const source = preview(...args);
      return { ...source, assertSourcesUnchanged() {
        source.assertSourcesUnchanged();
        if (recheck.mock.calls.length) ensureShardDescriptor(b.home, other);
      } };
    });
    try {
      await expectFull();
      expect(readdirSync(projects)).toHaveLength(limit);
      // A second attempt starts full and must refuse before another remote recheck.
      await expectFull();
      expect(recheck).toHaveBeenCalledTimes(1);
    } finally { race.mockRestore(); recheck.mockRestore(); }
    expect(await invoke(target, "--abandon", "--confirm")).toMatchObject({ exitCode: 0, receipt: { state: "abandoned" } });
    // Completing a project whose directory already exists needs no additional slot.
    expect(await invoke(other, "--apply")).toMatchObject({ exitCode: 0, receipt: { state: "admitted" } });
    expect(readdirSync(projects)).toHaveLength(limit);
  } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
}, 180_000);

test("#896 AC3: a remote metadata fault is not relabeled or exposed as a bound", async () => {
  const shared = "example.test/adoption-metadata/shared", target = "example.test/adoption-metadata/target";
  const b = await inventoryFixture(1, [shared], true), remote = bareRemote();
  expect((await sync(b.home, b.opts(remote))).ok).toBe(true);
  const descriptor = join(b.home, "projects", shardKeyHash(shared), "project.json"), privateText = `PRIVATE_METADATA_FAULT_${b.root}`;
  writeFileSync(descriptor, `${privateText}\n`, { mode: 0o600 });
  const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = b.home;
  try {
    for (const mode of ["--dry-run", "--apply"] as const) {
      const error = await runCli(["migrate", "--sync-placement", "--admit", target, "--from-remote", mode], { cwd: b.root, env: { CLAUDECODE: "1" }, visibility: privateVisibility })
        .then(() => undefined, caught => caught as Error);
      expect(error?.message).not.toContain("source bound");
      expect(error?.message).not.toContain(privateText);
      expect(error?.message).not.toContain(b.root);
    }
  } finally {
    if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior;
  }
}, 120_000);

test("an orphan remote stage is retained and never reported as abandoned", async () => {
  const { createHash } = await import("node:crypto");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const shared = "example.test/adoption-orphan/shared", target = "example.test/adoption-orphan/target", b = await inventoryFixture(1, [shared], true);
  const hash = createHash("sha256").update(target).digest("hex"), stage = join(b.home, `.placement-remote-adoption-${hash}-${"a".repeat(64)}.stage`);
  mkdirSync(stage, { mode: 0o700 }); writeFileSync(join(stage, "unattributed"), "retain", { mode: 0o600 });
  const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = b.home;
  try {
    const invoke = (mode: string[]) => runCli(["migrate", "--sync-placement", "--admit", target, ...mode, "--json"], { cwd: b.root, env: {} });
    await expect(invoke(["--resume"])).rejects.toThrow("docs/purge.md");
    await expect(invoke(["--abandon", "--confirm"])).rejects.toThrow("docs/purge.md");
    expect(readFileSync(join(stage, "unattributed"), "utf8")).toBe("retain");
  } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
}, 120_000);

/** #989: inflate one read user segment past a capture read budget; returns a restore callback. */
function exceedReadBudget(home: string, kind: "rows" | "bytes"): () => void {
  const dir = join(home, "user", "legacy", "log"), file = join(dir, readdirSync(dir).find(name => name.endsWith(".jsonl"))!), original = readFileSync(file);
  // A sparse file reaches the byte budget from its size alone; the reader refuses before reading it.
  if (kind === "bytes") truncateSync(file, PLACEMENT_SOURCE_MAX_BYTES + 1); else appendFileSync(file, "{}\n".repeat(PLACEMENT_SOURCE_MAX_ROWS + 1));
  return () => writeFileSync(file, original);
}

test("#989: rows and bytes read budgets emit only kind, limit and observed inside sourceBlocker.bound", async () => {
  const shared = "example.test/adoption-budget/shared", target = "example.test/adoption-budget/target", local = "example.test/adoption-budget/local";
  const a = await inventoryFixture(2, [shared, target], true), b = await inventoryFixture(1, [shared], true), remote = bareRemote();
  expect((await sync(a.home, a.opts(remote))).ok).toBe(true);
  expect((await sync(b.home, b.opts(remote))).ok).toBe(true);
  const markers = readPlacementRuntimeMarkers(b.home);
  installSyntheticRealm(b.home, readActivePlacementBinding(b.home, markers.profile, markers.shards)!.epoch.generation, local);
  const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = b.home;
  try {
    for (const kind of ["rows", "bytes"] as const) {
      const limit = kind === "rows" ? PLACEMENT_SOURCE_MAX_ROWS : PLACEMENT_SOURCE_MAX_BYTES, restore = exceedReadBudget(b.home, kind);
      try {
        const before = inspectionFilesystemSnapshot(b.home);
        for (const source of [[local], [target, "--from-remote"]]) for (const mode of ["--dry-run", "--apply"] as const) {
          let exitCode = 0;
          const output = await runCli(["migrate", "--sync-placement", "--admit", ...source, mode, "--json"],
            { cwd: b.root, env: {}, visibility: privateVisibility, onExitCode: code => { exitCode = code; } });
          expect(exitCode).toBe(1);
          const { sourceBlocker } = JSON.parse(output);
          expect(Object.keys(sourceBlocker).sort()).toEqual(["bound", "kind", "nextStep"]);
          expect(sourceBlocker.kind).toBe("bound");
          expect(sourceBlocker.bound).toEqual({ kind, limit, observed: expect.any(Number) });
          expect(sourceBlocker.bound.observed).toBeGreaterThan(limit);
          expect(sourceBlocker.nextStep).toContain("reviewed chunked placement capture");
        }
        expect(inspectionFilesystemSnapshot(b.home)).toEqual(before);
      } finally { restore(); }
    }
  } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
}, 120_000);
