import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, openShardStore, type NoteInput } from "../src/memory/store.ts";
import { migrate } from "../src/memory/migrate.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { activatePublicPruneView } from "../src/memory/public-prune-activation.ts";
import { canonicalJSON } from "../src/memory/generation.ts";
import { syncMemory, type SyncResult } from "../src/memory/sync.ts";
import { SYNC_STATE_FILE, syncOutcome, syncTransportAttempt } from "../src/memory/sync-cadence.ts";
import { busyOrStopped } from "../src/memory/sync-lock-busy.ts";
import { memoryGitSync, processSignature, realPath } from "../src/memory/platform.ts";

// #911: a legacy pass (shared, generation, shard) that meets a lock held by a proven live owner is a busy skip; every
// other lock problem stays a local failure whose text is not contention text.
const A = "example.test/busy/alpha", G = "9".repeat(32), ROOT = realPath(join(import.meta.dir, ".."));
const privateRemote = { visibility: async () => "private" as const };
const BUSY = { ok: true, pushed: false, entries: 0, skipped: "busy" } as const;
const CONTENTION = /another .*(running|holds)|busy|held by/i;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function temp() { const dir = realPath(mkdtempSync(join(tmpdir(), "amem-911-"))); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; }
function git(dir: string, ...args: string[]) {
  const run = memoryGitSync(["-C", dir, ...args], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`fixture git failed: ${run.stderr}`);
  return run.stdout.trim();
}
function bareRemote() { const dir = temp(); git(dir, "init", "-q", "--bare"); return dir; }
const note = (text: string): NoteInput => ({ op: "note", project: A, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", text, about: [] });

interface Rig { name: string; home: string; store: MemoryStore; remote: string; syncLock: string; mutations: { label: string; dir: string }[] }
type Kind = "shared" | "generation" | "shard";
async function rig(kind: Kind): Promise<Rig> {
  const home = temp(), remote = bareRemote();
  let store: MemoryStore;
  if (kind === "shared") store = new MemoryStore({ home, profile: "shared-v1", deferPromotions: true });
  else if (kind === "generation") {
    const legacy = new MemoryStore({ home, profile: "shared-v1", deferPromotions: true }), memoryDir = legacy.dir; legacy.close();
    await migrate({ memoryDir, generation: G, mode: "apply", authorizedPerson: true, tty: true });
    store = new MemoryStore({ home, profile: { generation: G }, deferPromotions: true });
  } else {
    const legacy = new MemoryStore({ home, profile: "shared-v1", deferPromotions: true }), memory = legacy.dir; legacy.close();
    await migrateShards({ memoryDir: memory, generation: G, mode: "apply", authorizedPerson: true, tty: true });
    await activatePublicPruneView({ memoryDir: memory, mode: "apply", authorizedPerson: true, tty: true });
    store = openShardStore({ home, project: A, deferPromotions: true });
  }
  cleanup.push(() => store.close());
  store.note(note(`${kind} first decision`));
  expect(await syncMemory(store, { remote, ...privateRemote })).toMatchObject({ ok: true });
  store.note(note(`${kind} second decision`));
  const shardRoot = join(store.profile.home, "shard-sync");
  const mutations = kind === "shard"
    ? [{ label: "transport", dir: shardRoot }, { label: "home selection", dir: store.profile.home }, { label: "source", dir: store.dir }]
    : [{ label: "mutation", dir: store.dir }];
  return { name: kind, home: store.profile.home, store, remote, syncLock: join(kind === "shard" ? shardRoot : store.dir, "sync.lock"), mutations };
}
const KINDS: Kind[] = ["shared", "generation", "shard"];
const recordFor = (kind: Kind, pid: number, signature: string | undefined) => kind === "shared" ? `${pid} ${signature ?? ""}\n` : canonicalJSON({ pid, ...(signature ? { signature } : {}), token: "f".repeat(32) });

/** A separate live process that holds a real lock: the sync.lock file in the transport's record format, or BEGIN IMMEDIATE on mutation-lock.db. */
async function holder(mode: "file" | "mutation", kind: Kind, path: string, home: string) {
  const script = `
    const [mode, kind, path, home] = process.argv.slice(-4);
    if (mode === "mutation") {
      const { acquireMutation } = await import(${JSON.stringify(join(ROOT, "src/memory/mutation.ts"))});
      globalThis.heldMutation = acquireMutation(path, home); if (!globalThis.heldMutation) { console.log("refused"); process.exit(1); }
    } else {
      const { processSignature } = await import(${JSON.stringify(join(ROOT, "src/memory/platform.ts"))});
      const { canonicalJSON } = await import(${JSON.stringify(join(ROOT, "src/memory/generation.ts"))});
      const { writeFileSync } = await import("node:fs");
      const signature = processSignature(process.pid);
      writeFileSync(path, kind === "shared" ? process.pid + " " + signature + "\\n" : canonicalJSON({ pid: process.pid, signature, token: "e".repeat(32) }), { flag: "wx", mode: 0o600 });
    }
    console.log("ready");
    setInterval(() => {}, 1000);`;
  const child = Bun.spawn([process.execPath, "-e", script, mode, kind, path, home], { stdout: "pipe", stderr: "inherit", env: { ...process.env, AMEM_HOME: home } });
  const reader = child.stdout.getReader(); let seen = "";
  while (!seen.includes("\n")) { const { value, done } = await reader.read(); if (done) break; seen += new TextDecoder().decode(value); }
  expect(seen.trim()).toBe("ready");
  let stopped = false;
  const stop = async () => { if (stopped) return; stopped = true; child.kill(); await child.exited; };
  cleanup.push(stop);
  return { child, stop };
}
function snapshot(r: Rig) {
  const state = join(r.home, SYNC_STATE_FILE), logs: Record<string, string> = {};
  const visit = (folder: string) => { for (const entry of readdirSync(folder, { withFileTypes: true })) { const file = join(folder, entry.name); if (entry.isDirectory() && entry.name !== "objects.git" && entry.name !== ".git") visit(file); else if (entry.isFile() && entry.name.endsWith(".jsonl")) logs[file] = readFileSync(file, "utf8"); } };
  visit(r.home);
  return { refs: git(r.remote, "for-each-ref", "--format=%(refname) %(objectname)"), state: existsSync(state) ? readFileSync(state, "utf8") : null, logs };
}
function expectBroken(result: SyncResult) {
  expect(result.ok).toBe(false);
  expect("skipped" in result).toBe(false);
  expect(result.error ?? "").not.toMatch(CONTENTION);
  expect(syncOutcome(result.error)).toBe("local");
  expect(result.error ?? "").not.toContain(tmpdir());
}

for (const kind of KINDS) {
  test(`#911 ${kind}: a live process holding sync.lock gives the busy skip, changes nothing, and a retry after it exits succeeds`, async () => {
    const r = await rig(kind), before = snapshot(r);
    const held = await holder("file", kind, r.syncLock, r.home), record = readFileSync(r.syncLock, "utf8");
    expect(await syncMemory(r.store, { remote: r.remote, ...privateRemote })).toEqual(BUSY);
    expect(snapshot(r)).toEqual(before);
    expect(readFileSync(r.syncLock, "utf8")).toBe(record);
    expect(held.child.exitCode).toBeNull();
    await held.stop(); rmSync(r.syncLock, { force: true });
    expect(await syncMemory(r.store, { remote: r.remote, ...privateRemote })).toMatchObject({ ok: true, pushed: true });
  }, 120_000);

  test(`#911 ${kind}: a live process in BEGIN IMMEDIATE on each mutation lock gives the busy skip; no lock leaks`, async () => {
    const r = await rig(kind);
    for (const target of r.mutations) {
      const before = snapshot(r), held = await holder("mutation", kind, target.dir, r.home);
      const result = await syncMemory(r.store, { remote: r.remote, ...privateRemote });
      expect(result, target.label).toEqual(BUSY);
      expect("pruneApplication" in result).toBe(false);
      expect(snapshot(r), target.label).toEqual(before);
      expect(held.child.exitCode, target.label).toBeNull();
      expect(existsSync(r.syncLock), target.label).toBe(false);
      await held.stop();
    }
    expect(await syncMemory(r.store, { remote: r.remote, ...privateRemote })).toMatchObject({ ok: true, pushed: true });
  }, 180_000);

  test(`#911 ${kind}: a broken sync.lock is a local failure, never busy`, async () => {
    const r = await rig(kind), live = processSignature(process.pid)!;
    const cases: [string, () => void][] = [
      ["malformed record", () => writeFileSync(r.syncLock, "not a lock record {", { mode: 0o600 })],
      ["non-regular file", () => mkdirSync(r.syncLock)],
      ["signatureless record with a live pid", () => writeFileSync(r.syncLock, recordFor(kind, process.pid, undefined), { mode: 0o600 })],
      ["unknown liveness", () => writeFileSync(r.syncLock, kind === "shared" ? `x ${live}\n` : canonicalJSON({ pid: "x", signature: live, token: "d".repeat(32) }), { mode: 0o600 })],
    ];
    for (const [label, make] of cases) {
      make();
      const before = snapshot(r), result = await syncMemory(r.store, { remote: r.remote, ...privateRemote });
      expectBroken(result);
      expect(snapshot(r), label).toEqual(before);
      expect(existsSync(r.syncLock), label).toBe(true);
      rmSync(r.syncLock, { recursive: true, force: true });
    }
  }, 120_000);

  test(`#915 ${kind}: a linked or non-regular sync.lock is a local failure; the entry, its target and the home stay unchanged`, async () => {
    const r = await rig(kind), held = await holder("file", kind, join(temp(), "live.lock"), r.home), aside = temp();
    const live = join(aside, "live.lock"), stale = join(aside, "stale.lock"), gone = Bun.spawn([process.execPath, "-e", "0"]); await gone.exited;
    writeFileSync(live, recordFor(kind, held.child.pid, processSignature(held.child.pid)), { mode: 0o600 });
    writeFileSync(stale, recordFor(kind, gone.pid, "gone-process-signature"), { mode: 0o600 });
    const cases: [string, string | undefined][] = [["link to a live signed record", live], ["link to a stale record", stale], ["dangling link", join(aside, "missing.lock")], ["directory", undefined]];
    for (const [label, target] of cases) {
      if (target) symlinkSync(target, r.syncLock); else mkdirSync(r.syncLock);
      const targetBytes = target && existsSync(target) ? readFileSync(target, "utf8") : null;
      let attempts = 0;
      const before = snapshot(r), result = await syncMemory(r.store, { remote: r.remote, ...privateRemote, [syncTransportAttempt]: () => { attempts++; } });
      expectBroken(result);
      expect(result.error ?? "", label).toContain("sync.lock");
      expect(snapshot(r), label).toEqual(before);
      expect(attempts, label).toBe(0);
      if (target) {
        expect(lstatSync(r.syncLock).isSymbolicLink(), label).toBe(true);
        expect(readlinkSync(r.syncLock), label).toBe(target);
        expect(existsSync(target) ? readFileSync(target, "utf8") : null, label).toBe(targetBytes);
      } else expect(lstatSync(r.syncLock).isDirectory(), label).toBe(true);
      rmSync(r.syncLock, { recursive: true, force: true });
    }
    await held.stop();
  }, 120_000);

  test(`#911 ${kind}: a mutation database error that is not SQLITE_BUSY is a local failure without SQLite text`, async () => {
    const r = await rig(kind), target = r.mutations[0]!, file = join(target.dir, "mutation-lock.db");
    rmSync(file, { force: true }); for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(file + suffix, { force: true });
    writeFileSync(file, "this is not a SQLite database, only bytes that are long enough to be read as a header", { mode: 0o600 });
    const result = await syncMemory(r.store, { remote: r.remote, ...privateRemote });
    expectBroken(result);
    expect(result.error ?? "").not.toMatch(/SQLITE|database disk image|file is not a database/i);
    expect(result.error ?? "").toContain("mutation-lock.db");
  }, 120_000);

  test(`#911 ${kind}: a lock left by a gone process is reclaimed`, async () => {
    const r = await rig(kind), gone = Bun.spawn([process.execPath, "-e", "0"]); await gone.exited;
    writeFileSync(r.syncLock, recordFor(kind, gone.pid, "gone-process-signature"), { mode: 0o600 });
    expect(await syncMemory(r.store, { remote: r.remote, ...privateRemote })).toMatchObject({ ok: true, pushed: true });
    expect(existsSync(r.syncLock)).toBe(false);
  }, 120_000);

  // The shared transport takes its locks before any await, so no step can abort between its start check and the lock; its catch shares busyOrStopped (unit below).
  if (kind !== "shared") test(`#911 ${kind}: contention met by an aborted run is stopped, not busy`, async () => {
    const r = await rig(kind), held = await holder("file", kind, r.syncLock, r.home), controller = new AbortController();
    const visibility = async () => { controller.abort(); return "private" as const; };
    const result = await syncMemory(r.store, { remote: r.remote, visibility, signal: controller.signal });
    expect(result).toMatchObject({ ok: false, error: "stopped" });
    expect("skipped" in result).toBe(false);
    await held.stop();
  }, 120_000);
}

for (const env of [{}, { CLAUDECODE: "1" }]) test(`#911 CLI: sync in a busy home exits 0 with the transport-neutral skip (${Object.keys(env).join(",") || "person"})`, async () => {
  const { runCli } = await import("../src/cli.ts");
  const root = temp(), home = join(root, "memory"), remote = bareRemote();
  const store = new MemoryStore({ memoryDir: home, deferPromotions: true });
  try { store.note(note("a decision for the CLI fixture")); } finally { store.close(); }
  const held = await holder("file", "shared", join(home, "sync.lock"), home);
  const base = { HOME: root, AGENTHUB_HOME: root, AMEM_HOME: home, NO_COLOR: "1", ...env };
  const r = { remote, home: root };
  const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = home;
  cleanup.push(() => { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; });
  const json = JSON.parse(await runCli(["sync", "--json", "--remote", r.remote], { cwd: r.home, env: base, stdinTTY: false }));
  expect(json).toMatchObject(BUSY);
  const human = await runCli(["sync", "--remote", r.remote], { cwd: r.home, env: base, stdinTTY: false });
  expect(human).toContain("sync skipped: another sync or memory write holds a lock");
  expect(human).not.toContain("placement");
  await held.stop();
}, 120_000);

for (const output of ["--json", "human"] as const) test(`#915 CLI: a sync.lock link to a live record is a local failure, not the busy skip (${output})`, async () => {
  const { runCli } = await import("../src/cli.ts");
  const root = temp(), home = join(root, "memory"), remote = bareRemote(), aside = temp();
  const store = new MemoryStore({ memoryDir: home, deferPromotions: true });
  try { store.note(note("a decision for the CLI link fixture")); } finally { store.close(); }
  const held = await holder("file", "shared", join(aside, "live.lock"), home);
  symlinkSync(join(aside, "live.lock"), join(home, "sync.lock"));
  const base = { HOME: root, AGENTHUB_HOME: root, AMEM_HOME: home, NO_COLOR: "1" };
  const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = home;
  cleanup.push(() => { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; });
  let text = "", thrown: unknown, exitCode: number | undefined;
  try { text = await runCli(["sync", ...(output === "--json" ? ["--json"] : []), "--remote", remote], { cwd: root, env: base, stdinTTY: false, onExitCode: code => { exitCode = code; } }); } catch (error) { thrown = error; }
  const shown = thrown instanceof Error ? thrown.message : text;
  expect(shown).toContain("sync.lock");
  expect(shown).not.toMatch(/skipped/);
  // Human output throws, so the CLI exits 1. A failed --json sync returns its result and exits 0, as docs/cli.md states for every failed
  // --json sync; the caller reads ok: false (#915 keeps that contract).
  if (output === "--json") { expect(thrown).toBeUndefined(); expect(exitCode).toBeUndefined(); expect(JSON.parse(text)).toMatchObject({ ok: false, pushed: false, entries: 0 }); }
  else expect(thrown).toBeInstanceOf(Error);
  expect(readlinkSync(join(home, "sync.lock"))).toBe(join(aside, "live.lock"));
  await held.stop();
}, 120_000);

test("#911: contention under an aborted signal is stopped, otherwise the busy skip", () => {
  const controller = new AbortController();
  expect(busyOrStopped({ signal: controller.signal })).toEqual(BUSY);
  controller.abort();
  expect(busyOrStopped({ signal: controller.signal })).toEqual({ ok: false, pushed: false, entries: 0, error: "stopped" });
});
