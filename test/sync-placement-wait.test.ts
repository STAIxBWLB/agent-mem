import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireMutation, assertMutationHandle, type MutationHandle } from "../src/memory/mutation.ts";
import * as locks from "../src/memory/sync-placement-locks.ts";
import { acquirePlacementLocks } from "../src/memory/sync-placement-locks.ts";
import { realPath } from "../src/memory/platform.ts";
import { PURGE_INTENT_FILE, PURGE_PENDING } from "../src/memory/purge-intent.ts";
import { SYNC_STATE_FILE } from "../src/memory/sync-cadence.ts";
import { readSyncStatus, SyncProgress } from "../src/memory/sync-progress.ts";
import { syncMemory } from "../src/memory/sync.ts";
import { createPlacementInspectionFixture } from "./fakes/sync-placement-inspection.ts";
import { observePlacement } from "./fakes/sync-progress-host.ts";

// A second Bun process exchanges one line per rendezvous. The parent asks for a release
// only after seeing actual contention, independent of process startup and machine speed.
function peer(home: string, dirs: string[]) {
  const worker = `
    import { createInterface } from "node:readline";
    import { acquirePlacementLocks } from ${JSON.stringify(join(import.meta.dir, "../src/memory/sync-placement-locks.ts"))};
    let held;
    for await (const command of createInterface({ input: process.stdin })) {
      if (command === "release") {
        for (const release of held.reverse()) release();
        held = undefined;
      } else {
        held = await acquirePlacementLocks(${JSON.stringify(dirs)}, ${JSON.stringify(home)}, 3000, undefined, () => console.log("waiting"));
        if (!held) throw Error("peer timed out");
        console.log("held");
      }
    }
    if (held) for (const release of held.reverse()) release();`;
  const child = Bun.spawn([process.execPath, "-e", worker], {
    env: { ...process.env, AMEM_HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  const reader = child.stdout.getReader();
  const send = (command: string) => { child.stdin.write(command + "\n"); child.stdin.flush(); };
  const watchdog = setTimeout(() => child.kill(), 30_000);
  return {
    lock: () => send("lock"), release: () => send("release"),
    async see(message: "waiting" | "held") {
      const { value } = await reader.read();
      expect(new TextDecoder().decode(value).trim()).toBe(message);
    },
    async close() {
      try { child.stdin.end(); expect(await child.exited).toBe(0); }
      finally { clearTimeout(watchdog); reader.releaseLock(); }
    },
  };
}

function available(dir: string, home: string): boolean {
  const acquired = acquireMutation(dir, home, undefined, 0);
  acquired?.();
  return !!acquired;
}

for (const mode of ["release", "busy", "abort"] as const) {
  test(`#1256: a package-root host can time a placement wait through ${mode}`, async () => {
    const f = await createPlacementInspectionFixture();
    try {
      const holder = peer(f.home, [f.store.dir]), controller = new AbortController();
      try {
        holder.lock(); await holder.see("held");
        const observed = await observePlacement(f.store, {
          ...f.opts(), placementLockWaitMs: mode === "busy" ? 150 : 2000, signal: controller.signal,
        }, () => {
          if (mode === "release") holder.release();
          if (mode === "abort") controller.abort();
        });
        expect(observed.pending).toBeUndefined();
        expect(observed.waits).toHaveLength(1);
        const { start, end, ms } = observed.waits[0]!;
        expect(start).toMatchObject({ state: "running", lockWait: true });
        expect(end.operationId).toBe(start.operationId);
        expect(ms).toBeGreaterThanOrEqual(0);
        if (mode === "release") {
          expect(ms).toBeGreaterThan(0);
          expect(end.state).toBe("running");
          expect(end.lockWait).toBeUndefined();
          expect(observed.last.state).toBe("succeeded");
          expect(observed.result).toMatchObject({ ok: true, pushed: true });
          expect(f.reachableIds()).toContain(f.ids.project!);
        } else {
          expect(end).toMatchObject({ state: "cancelled", lockWait: true });
          expect(f.publications()).toHaveLength(0);
          if (mode === "busy") {
            expect(ms).toBeGreaterThan(0);
            expect(end.skipped).toBe("busy");
            expect(observed.result).toMatchObject({ ok: true, skipped: "busy", pushed: false });
          } else {
            expect(end.cause).toBe("cancelled");
            expect(observed.result).toMatchObject({ ok: false, pushed: false, failure: { cause: "stopped" } });
            expect(observed.result.skipped).toBeUndefined();
          }
        }
      } finally { await holder.close(); }
    } finally { f.close(); }
  }, 60_000);
}

test("#1256: an uncontended package-root sync has no wait interval", async () => {
  const f = await createPlacementInspectionFixture();
  try {
    const observed = await observePlacement(f.store, f.opts());
    expect(observed.result).toMatchObject({ ok: true, pushed: true });
    expect(observed.last.state).toBe("succeeded");
    expect(observed.waits).toEqual([]);
    expect(observed.pending).toBeUndefined();
  } finally { f.close(); }
}, 60_000);

test("#1256: a sink throwing on contention leaves the same busy outcome as no observer", async () => {
  const f = await createPlacementInspectionFixture();
  try {
    const holder = peer(f.home, [f.store.dir]);
    try {
      holder.lock(); await holder.see("held");
      const options = { ...f.opts(), placementLockWaitMs: 50 };
      const plain = await syncMemory(f.store, options);
      expect(plain).toMatchObject({ ok: true, skipped: "busy", pushed: false });
      let calls = 0;
      const observed = await observePlacement(f.store, options, () => { calls++; throw Error("observer failed"); });
      expect(calls).toBe(1);
      expect(observed.result).toEqual(plain);
      expect(f.publications()).toHaveLength(0);
    } finally { await holder.close(); }
  } finally { f.close(); }
}, 60_000);

test("#1222 AC1/2: placement root, home and target contention keep 50 ms host timers live and return busy before publication", async () => {
  const f = await createPlacementInspectionFixture();
  try {
    const root = join(f.home, "shard-sync-placement");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const dirs = [root, f.home, f.store.dir];
    for (const dir of dirs) {
      const holder = peer(f.home, [dir]);
      let timer: ReturnType<typeof setInterval> | undefined, start = 0, ticks = 0;
      try {
        holder.lock(); await holder.see("held");
        // Exclude fixture, Git, attestation and child startup from the measured lock wait.
        const progress = new SyncProgress({ sink: snapshot => {
          if (!snapshot.lockWait || timer) return;
          start = performance.now();
          timer = setInterval(() => ticks++, 50);
        } });
        const result = await syncMemory(f.store, { ...f.opts(), placementLockWaitMs: 500, progress });
        const elapsed = performance.now() - start;
        expect(result, dir).toMatchObject({ ok: true, skipped: "busy", pushed: false, entries: 0 });
        expect(ticks, dir).toBeGreaterThanOrEqual(3);
        expect(elapsed, dir).toBeGreaterThanOrEqual(400);
        expect(elapsed, dir).toBeLessThan(2000);
        expect(existsSync(join(root, "sync.lock"))).toBeFalse();
        expect(existsSync(join(f.home, SYNC_STATE_FILE))).toBeFalse();
        expect(f.publications()).toHaveLength(0);
      } finally { clearInterval(timer); await holder.close(); }
      for (const checked of dirs) expect(available(checked, f.home)).toBeTrue();
    }

    const holder = peer(f.home, [f.store.dir]);
    try {
      holder.lock(); await holder.see("held");
      let released = false;
      const progress = new SyncProgress({ sink: snapshot => {
        if (snapshot.lockWait && !released) { released = true; holder.release(); }
      } });
      const result = await syncMemory(f.store, { ...f.opts(), placementLockWaitMs: 2000, progress });
      expect(released).toBeTrue();
      expect(result).toMatchObject({ ok: true, pushed: true });
      expect(f.reachableIds()).toContain(f.ids.project!);
    } finally { await holder.close(); }
  } finally { f.close(); }
}, 120_000);

test("#1222 the host can see a root wait without a callback and the local locks get the remaining budget", async () => {
  const f = await createPlacementInspectionFixture(), root = join(f.home, "shard-sync-placement");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const held = acquireMutation(root, f.home, undefined, 0)!;
  const probe = spyOn(locks, "acquirePlacementLocks");
  let observed = false;
  const timer = setInterval(() => {
    const op = readSyncStatus(f.home).operations[0];
    if (op?.state === "running" && op.phase === "writer-verification" && op.lockWait) {
      observed = true; held(); clearInterval(timer);
    }
  }, 25);
  try {
    const result = await syncMemory(f.store, f.opts());
    expect(observed).toBeTrue();
    expect(result).toMatchObject({ ok: true, pushed: true });
    const budgets = probe.mock.calls.map(args => args[2]);
    expect(budgets[0]).toBe(3000);
    expect(budgets[1]).toBeLessThan(3000);
    expect(budgets.at(-1)).toBe(0);
    expect(readSyncStatus(f.home).operations[0]).not.toHaveProperty("lockWait");
  } finally { clearInterval(timer); probe.mockRestore(); held(); f.close(); }
}, 60_000);

test("#1222 AC2/4: an abort or a new purge intent during transport admission cannot publish or report a busy skip", async () => {
  const f = await createPlacementInspectionFixture(), purge = join(f.home, PURGE_INTENT_FILE);
  try {
    for (const mode of ["abort", "purge"] as const) {
      const hold = acquireMutation(f.store.dir, f.home, undefined, 0)!;
      const controller = new AbortController();
      let waiting = false;
      const progress = new SyncProgress({ sink: snapshot => {
        if (!snapshot.lockWait || waiting) return;
        waiting = true;
        if (mode === "abort") controller.abort();
        else writeFileSync(purge, "{}");
      } });
      try {
        const result = await syncMemory(f.store, { ...f.opts(), progress, signal: controller.signal, placementLockWaitMs: 1000 });
        expect(waiting).toBeTrue();
        expect(result).toMatchObject({ ok: false, pushed: false });
        expect(result.skipped).toBeUndefined();
        if (mode === "abort") expect(result.failure?.cause).toBe("stopped");
        else expect(existsSync(purge)).toBeTrue();
      } finally { hold(); rmSync(purge, { force: true }); }
      const root = join(f.home, "shard-sync-placement");
      expect(existsSync(join(root, "sync.lock"))).toBeFalse();
      for (const dir of [root, f.home, f.store.dir]) expect(available(dir, f.home)).toBeTrue();
      expect(f.publications()).toHaveLength(0);
      expect(f.reachableIds()).toEqual([]);
    }
  } finally { f.close(); }
}, 120_000);

function pair() {
  const home = realPath(mkdtempSync(join(tmpdir(), "amem-placement-wait-")));
  const first = join(home, "first"), last = join(home, "last");
  mkdirSync(first); mkdirSync(last);
  return { home, first, last, dirs: [first, last], close: () => rmSync(home, { recursive: true, force: true }) };
}

test("#1222 zero probes once and invalid wait bounds cannot reach the locks", async () => {
  const f = pair(), held = acquireMutation(f.last, f.home, undefined, 0)!;
  try {
    let waits = 0;
    for (const ms of [-1, 0.5, 3001, NaN]) {
      await expect(acquirePlacementLocks(f.dirs, f.home, ms)).rejects.toThrow("invalid mutation busy timeout");
    }
    expect(existsSync(join(f.first, "mutation-lock.db"))).toBeFalse();
    expect(await acquirePlacementLocks(f.dirs, f.home, 0, undefined, () => { waits++; })).toBeUndefined();
    expect(waits).toBe(1);
    expect(available(f.first, f.home)).toBeTrue();
    held();
    const acquired = await acquirePlacementLocks(f.dirs, f.home, 0);
    try { expect(acquired).toHaveLength(2); }
    finally { for (const release of acquired?.reverse() ?? []) release(); }
  } finally { held(); f.close(); }
});

for (const mode of ["abort", "purge", "replaced directory"] as const) {
  test(`#1222 AC2/4: partial locks are released before the wait and admission is repeated on ${mode}`, async () => {
    const f = pair(), held = acquireMutation(f.last, f.home, undefined, 0)!;
    const controller = new AbortController(), purge = join(f.home, PURGE_INTENT_FILE), prior = join(f.home, "prior");
    let waits = 0, free = false, timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const start = performance.now();
      const pending = acquirePlacementLocks(f.dirs, f.home, 3000, controller.signal, () => {
        waits++; free = available(f.first, f.home);
        if (mode === "abort") timer = setTimeout(() => controller.abort(), 50);
        else if (mode === "purge") writeFileSync(purge, "{}");
        else { renameSync(f.first, prior); writeFileSync(f.first, "not a directory"); }
      });
      if (mode === "abort") {
        expect(await pending).toBeUndefined();
        expect(controller.signal.aborted).toBeTrue();
      } else await expect(pending).rejects.toThrow(mode === "purge" ? PURGE_PENDING : "mutation directory unavailable");
      expect(performance.now() - start).toBeLessThan(1500);
      expect(waits).toBe(1);
      expect(free).toBeTrue();
      if (mode === "purge") rmSync(purge);
      expect(available(mode === "replaced directory" ? prior : f.first, f.home)).toBeTrue();
    } finally { clearTimeout(timer); held(); f.close(); }
  });
}

test("#1222 AC4: a purge visible on the last busy probe takes precedence over timeout", async () => {
  const f = pair(), held = acquireMutation(f.last, f.home, undefined, 0)!;
  try {
    const purge = () => writeFileSync(join(f.home, PURGE_INTENT_FILE), "{}");
    await expect(acquirePlacementLocks(f.dirs, f.home, 0, undefined, purge)).rejects.toThrow(PURGE_PENDING);
  } finally { held(); f.close(); }
});

test("#1222 AC2: a broken second SQLite lock is an error and releases the first lock", async () => {
  const f = pair();
  try {
    // An existing malformed database reaches SQLite's header check rather than a failed mkdir/open.
    writeFileSync(join(f.last, "mutation-lock.db"), "not a database\n".repeat(64));
    let waits = 0;
    await expect(acquirePlacementLocks(f.dirs, f.home, 500, undefined, () => { waits++; })).rejects.toThrow();
    expect(waits).toBe(0);
    expect(available(f.first, f.home)).toBeTrue();
  } finally { f.close(); }
});

test("#1222 AC3: two processes repeatedly acquire both locks after real contention in each direction", async () => {
  const f = pair(), other = peer(f.home, f.dirs);
  let held: MutationHandle[] | undefined;
  try {
    held = await acquirePlacementLocks(f.dirs, f.home, 3000);
    for (let round = 0; round < 4; round++) {
      expect(held).toHaveLength(2);
      other.lock(); await other.see("waiting");
      for (const release of held!.reverse()) release();
      await other.see("held");
      let waits = 0;
      held = await acquirePlacementLocks(f.dirs, f.home, 3000, undefined, () => { waits++; other.release(); });
      expect(waits).toBe(1);
      expect(held).toHaveLength(2);
      for (const [i, dir] of f.dirs.entries()) assertMutationHandle(held![i]!, dir);
    }
  } finally {
    for (const release of held?.reverse() ?? []) release();
    try { await other.close(); } finally { f.close(); }
  }
}, 45_000);
