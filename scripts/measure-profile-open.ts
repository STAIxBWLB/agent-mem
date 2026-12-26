// Synthetic only. Run in its own Bun process so these timing probes never reach a host.
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { strict as assert } from "node:assert";

const zero = () => ({ windows: 0, placementMs: 0, indexMs: 0, proofMs: 0 });
let counters = zero();
Object.assign(globalThis, { profileProbe: () => counters });
Bun.plugin({ name: "profile-open", setup(builder) {
  builder.onLoad({ filter: /[/]memory[/](sync-placement-checkpoint-storage|store)[.]ts$/ }, ({ path }) => {
    let text = readFileSync(path, "utf8");
    const insert = (anchor: string, code: string) => {
      assert.equal(text.split(anchor).length, 2, anchor);
      text = text.replace(anchor, code);
    };
    if (path.endsWith("/store.ts")) {
      const begin = "const indexFile = join(this.dir, indexFileName(!!this.profile.foreignPruneFormat));";
      const end = "else withReadDeadline(() => this.refresh(), deadline);";
      insert(begin, "const t = performance.now(), start = profileProbe().placementMs;" + begin);
      insert(end, end + "profileProbe().indexMs += performance.now() - t - (profileProbe().placementMs - start);");
    } else {
      const check = "current(): boolean {";
      if (text.includes(check)) insert(check, check + `
        const start = performance.now();
        try { return this.measuredCurrent(); }
        finally { profileProbe().proofMs += performance.now() - start; }
      }
      measuredCurrent() {`);
      const anchor = "export function resolvePlacementWindow(homeInput: string, epochHash: string): ResolvedPlacementWindow {";
      insert(anchor, anchor + `
        const t = performance.now();
        try { return measured(homeInput, epochHash); }
        finally { profileProbe().windows++; profileProbe().placementMs += performance.now() - t; }
      }
      function measured(homeInput: string, epochHash: string) {`);
    }
    return { contents: text, loader: "ts" };
  });
} });

async function measureProfileOpen() {
  const { placementActivationFixture, activationOwnRoot } = await import("../test/fakes/sync-placement-activation.ts");
  const { activateSyncPlacement } = await import("../src/memory/sync-placement-activation.ts");
  const { readPlacementRuntimeMarkers } = await import("../src/memory/sync-placement-guard.ts");
  const { readActivePlacementBinding } = await import("../src/memory/sync-placement-active.ts");
  const { readInitialSyncPlacementWriterLocator } = await import("../src/memory/sync-placement-writer-roots.ts");
  const { measureSyncPlacementWriters } = await import("../src/memory/sync-placement-writers.ts");
  const { acquireMutation } = await import("../src/memory/mutation.ts");
  const { planPlacementCheckpoint, applyPlacementCheckpoint } = await import("../src/memory/sync-placement-checkpoint.ts");
  const { resolvePlacementWindow } = await import("../src/memory/sync-placement-checkpoint-storage.ts");
  const { releasePlacementStorageCaches } = await import("../src/memory/sync-placement-journal-storage.ts");
  const { applyRealmAdmission } = await import("../src/memory/sync-placement-realm-admission.ts");
  const { REALM_EXTENSION_LOG } = await import("../src/memory/sync-placement-realm-extension-storage.ts");
  const { openShardStore } = await import("../src/memory/store.ts");
  const { resolveShardProfile } = await import("../src/memory/shard.ts");
  const { createInspectionRemote } = await import("../test/fakes/sync-placement-inspection.ts");
  const { activePlacementWriterContext } = await import("../src/sync-placement-writer-context.ts");
  const { syncMemory } = await import("../src/memory/sync.ts");
  const f = await placementActivationFixture();
  try {
    await activateSyncPlacement(f.options("apply"));
    writeFileSync(join(f.base, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.22.0", since: "2026-11-19" }]) + "\n", { mode: 0o600 });
    const markers = readPlacementRuntimeMarkers(f.base), active = readActivePlacementBinding(f.base, markers.profile, markers.shards)!;
    const epochHash = active.profile.placementHead, activationHash = active.activation.seal;
    const common = { epochHash, activationHash, homeHash: active.epoch.homeHash, generation: active.epoch.generation };
    const binding = { ...common, initialLocatorHash: readInitialSyncPlacementWriterLocator(f.base).seal };
    const roots = measureSyncPlacementWriters([activationOwnRoot]).roots;
    const store = openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true });
    try {
      const result = await syncMemory(store, { remote: createInspectionRemote(f.root), visibility: async () => "private",
        placementAttestation: () => activePlacementWriterContext(f.base, activationOwnRoot).attest() });
      assert(result.ok);
    } finally { store.close(); }
    for (let i = 0; i < 24; i++) {
      const input = { binding, roots, requestId: createHash("sha256").update("checkpoint " + i).digest("hex") };
      const mutation = acquireMutation(f.base, f.base); assert(mutation);
      try { applyPlacementCheckpoint(f.base, planPlacementCheckpoint(f.base, epochHash, input), input, { mutation, assertCurrent() {} }); }
      finally { mutation(); }
    }
    // An extension forces the historical anchors path on reads of the original realm.
    const admission = await applyRealmAdmission(f.base, "example.test/placement/later", { mode: "apply" });
    assert.equal(admission.state, "admitted");
    const window = resolvePlacementWindow(f.base, epochHash);
    const members = window.archived.flatMap(w => w.members);
    const journalBytes = members.filter(m => m.name.startsWith("records-")).reduce((sum,m) => sum + m.size, 0);
    console.log({ journalBytes, checkpoints: window.window, members: members.length, archiveBytes: members.reduce((s,m) => s + m.size, 0),
      commitBytes: window.logBytes, extensionBytes: statSync(join(f.base, REALM_EXTENSION_LOG)).size });
    const opts = { project: f.project };
    for (const op of ["resolve", "open"]) {
      for (const cold of [true, false]) {
        const rows = Array.from({ length: 9 }, () => {
          if (cold) releasePlacementStorageCaches();
          counters = zero();
          const start = performance.now();
          const store = op === "open" ? openShardStore({ ...opts, memoryDir: f.base, deferPromotions: true }) : undefined;
          if (!store) resolveShardProfile(f.base, opts);
          const ms = performance.now() - start;
          store?.close();
          assert(counters.windows > 0);
          return { ...counters, ms, otherMs: ms - counters.placementMs - counters.indexMs };
        });
        console.log(JSON.stringify({ op, cold, median: rows.sort((a,b) => a.ms - b.ms)[4] }));
      }
    }
    const { profileRevision } = await import("../src/memory/profile-revision.ts");
    const token = profileRevision(f.base, opts);
    const samples = Array.from({ length: 9 }, () => {
      const start = performance.now();
      assert.equal(profileRevision(f.base, opts), token);
      return performance.now() - start;
    });
    console.log({ revisionMedianMs: samples.sort((a,b) => a-b)[4] });
  } finally { f.close(); }
}
await measureProfileOpen();
