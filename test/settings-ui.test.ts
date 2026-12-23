import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionContext } from "@staix/mcp-stdio";
import { mcpSessionOptions } from "../src/mcp-session.ts";
import { exportSkills, installSkills, SKILL_NAMES } from "../src/skills-install.ts";
import { runCli } from "../src/cli.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { plugin } from "../src/ui/plugin.ts";
import { InboxCache, runInboxJob } from "../src/ui/inbox-cache.ts";
import { boundedInboxRows, computeInbox, inboxCaptureConfigVersion, inboxLimits, inboxPolicyVersion, inboxSources, validInboxBounds, type InboxItem } from "../src/ui/inbox.ts";
import { realPath } from "../src/memory/platform.ts";

test("skills limits bound package input while undo remains available", () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-skills-settings-")));
  const home = join(root, "memory"), pkg = join(root, "package"), skills = join(pkg, "skills");
  mkdirSync(join(skills, "_shared"), { recursive: true });
  writeFileSync(join(skills, "_shared", "amem-adapter.md"), "adapter");
  for (const name of SKILL_NAMES) {
    mkdirSync(join(skills, name));
    writeFileSync(join(skills, name, "SKILL.md"), "small");
    writeFileSync(join(skills, name, "more.md"), "extra");
  }
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "settings.json"), JSON.stringify({ "skills.max_files": 1 }));
  const target = join(root, "installed");
  try {
    const env = { ...process.env, AMEM_HOME: home };
    const refused = installSkills(target, "preview", pkg, "test", "amem setup --apply", env);
    expect(refused.actions.every(action => action.change === "refused")).toBe(true);
    expect(exportSkills(join(root, "export"), { packageRoot: pkg, packageVersion: "test", env }).actions[0]?.change).toBe("refused");
    expect(refused.actions[0]?.reason).toContain("file count limit 1");
    writeFileSync(join(home, "settings.json"), JSON.stringify({ "skills.max_file_bytes": 1024 }));
    expect(installSkills(target, "apply", pkg, "test", "amem setup --apply", env).actions.every(action => action.change === "install")).toBe(true);
    writeFileSync(join(skills, SKILL_NAMES[0], "SKILL.md"), "x".repeat(1025));
    const denied = installSkills(target, "preview", pkg, "test", "amem setup --apply", env);
    expect(denied.actions[0]?.change).toBe("refused");
    expect(denied.actions[0]?.reason).toContain("file size limit 1024 bytes");
    writeFileSync(join(home, "settings.json"), JSON.stringify({ "skills.max_files": 1 }));
    expect(installSkills(target, "undo", pkg, "test", "amem setup --apply", env).actions.every(action => action.change === "remove")).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mcp.max_sessions is fixed by the listener startup home", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-mcp-limit-"))), home = join(root, "memory");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "settings.json"), JSON.stringify({ "mcp.max_sessions": 1 }));
  const priorHome = process.env.AMEM_HOME;
  process.env.AMEM_HOME = home;
  const env = { ...process.env, AMEM_HOME: join(root, "client-home") };
  const a = { cwd: root, env } as unknown as SessionContext;
  const b = { cwd: root, env } as unknown as SessionContext;
  const options = mcpSessionOptions({ version: "test", skills: false, preload: async () => {} });
  try {
    await options.tools.amem_search!({ query: "first" }, a);
    writeFileSync(join(home, "settings.json"), JSON.stringify({ "mcp.max_sessions": 2 }));
    const capacity = await Promise.resolve(options.tools.amem_search!({ query: "second" }, b)).catch((error: unknown) => error);
    expect(capacity).toBeInstanceOf(Error);
    expect(options.failureText?.(capacity, b)).toContain("at capacity");
    await options.tools.amem_search!({ query: "still active" }, a);
  } finally {
    await options.close?.();
    if (priorHome === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = priorHome;
    rmSync(root, { recursive: true, force: true });
  }
});

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-ui-limits-"))), base = join(root, "memory");
  roots.push(root);
  mkdirSync(base);
  const set = (values: Record<string, number>) => writeFileSync(join(base, "settings.json"), JSON.stringify(values));
  return { root, base, set, project: memoryProjectKey(root) };
}

test("HOME-only skill setup uses the caller's limits and protects its memory home", () => {
  const { root, base, set } = fixture(), env = { HOME: root };
  const memory = join(root, ".agenthub", "memory"), target = join(root, "skills");
  const previous = process.env.AMEM_HOME;
  mkdirSync(memory, { recursive: true });
  set({ "skills.max_files": 256 });
  writeFileSync(join(memory, "settings.json"), JSON.stringify({ "skills.max_files": 1 }));
  try {
    process.env.AMEM_HOME = base;
    const preview = () => installSkills(target, "preview", undefined, "test", "amem setup --apply", env).actions[0]!;
    expect(preview()).toMatchObject({ change: "refused", reason: expect.stringContaining("file count limit 1") });
    symlinkSync(memory, target);
    expect(preview()).toMatchObject({ change: "refused", reason: expect.stringContaining("inside the memory home") });
  } finally {
    if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous;
  }
});

test("minimum inbox bounds preserve the settings alert and account for overflow", async () => {
  const { base, set } = fixture();
  set({ "ui.inbox.max_items": 1, "ui.inbox.max_bytes": 4096, "ui.inbox.work_ms": 1000,
    "ui.inbox.min_start_ms": 45000, "ui.inbox.max_backoff_ms": 60000 });
  const limits = inboxLimits(base);
  expect(limits).toEqual({ maxItems: 1, maxBytes: 4096, workMs: 1000, minStartMs: 45000, maxBackoffMs: 60000 });
  expect(validInboxBounds(limits)).toBe(true);
  for (const bad of [{ maxItems: 0 }, { maxItems: 51 }, { maxBytes: 4095 }, { maxBytes: 65537 }, { maxItems: 1.5 }])
    expect(validInboxBounds({ ...limits, ...bad })).toBe(false);
  set({ "ui.inbox.max_bytes": 4095 });
  expect(inboxLimits(base)).toMatchObject({ maxItems: 50, maxBytes: 65536 });
  const alert = computeInbox(base, undefined, undefined, limits).items[0]!;
  expect(alert.id).toBe("capacity:settings");
  const long = { ...alert, detail: "가".repeat(300) };
  expect(boundedInboxRows([long], 1, limits)).toEqual({ items: [long], more: 0 });
  expect(boundedInboxRows([long], 2, limits)).toEqual({ items: [long], more: 1 });
  const many = boundedInboxRows(Array(10).fill(long), 10, { maxItems: 50, maxBytes: 4096 });
  expect(many.more).toBeGreaterThan(0);
  expect(Buffer.byteLength(JSON.stringify(many))).toBeLessThanOrEqual(4096 - 512);
  const job = runInboxJob(base);
  expect((await job.result).computation.items[0]?.id).toBe("capacity:settings");
}, 40000);

test("invalidation keeps original bounds and a changed limit discards the cache before cooldown ends", async () => {
  const { base, set } = fixture();
  set({ "ui.inbox.max_items": 1, "ui.inbox.min_start_ms": 45000 });
  let now = 0;
  const starts: number[] = [];
  const row: InboxItem = { id: "one", group: "candidate", kind: "memory", title: "one", at: new Date().toISOString(), verbs: [], link: { panel: "review" } };
  const cache = new InboxCache(base, { now: () => now, runner: (_base, _capacity, limits) => {
    starts.push(limits!.maxItems);
    const computation = { ...computeInbox(base), items: [row], more: 0 };
    return { result: Promise.resolve({ sources: inboxSources(base), computation }), async cancel() {} };
  } });
  try {
    await cache.snapshot();
    expect((await cache.snapshot()).items).toEqual([row]);
    cache.invalidate({ added: 1 });
    expect((await cache.snapshot()).items.map(i => i.id)).toEqual(["inbox:more"]);
    set({ "ui.inbox.max_items": 2, "ui.inbox.min_start_ms": 45000 });
    now = 44999;
    expect((await cache.snapshot()).items[0]?.id).toBe("inbox:refreshing");
    expect(starts).toEqual([1]);
    now++;
    await cache.snapshot();
    expect(starts).toEqual([1, 2]);
  } finally { await cache.close(); }
});

test("the worker uses the supplied job bounds even when the home allows more rows", async () => {
  const { base, project } = fixture();
  const candidates = new CandidateStore({ memoryDir: base });
  try {
    for (const text of ["first example", "second example"])
      candidates.put({ project, kind: "memory", text }, "public");
  } finally { candidates.close(); }
  const limits = { ...inboxLimits(base), maxItems: 1, maxBytes: 4096 };
  const memo = { policy: inboxPolicyVersion(base), captureConfig: inboxCaptureConfigVersion(base), until: Date.now() + 60000 };
  const { computation } = await runInboxJob(base, { ...memo, item: null }, limits).result;
  expect(computation.items.map(item => item.id)).toEqual(["inbox:more"]);
  expect(computation.more).toBe(2);

  const proposal: InboxItem = {
    id: "capacity:proposal", group: "alert", kind: "capacity", title: "Capacity needs review",
    at: "2000-01-01T00:00:00.000Z", verbs: [{ id: "capacity_apply", label: "Apply..." }], link: { panel: "capacity" },
  };
  const withProposal = await runInboxJob(base, { ...memo, item: proposal }, limits).result;
  expect(withProposal.computation.items).toEqual([proposal]);
  expect(withProposal.computation.more).toBe(2);
}, 40000);

test("the parent rejects oversized results and caps backoff at the configured limit", async () => {
  const { base, set } = fixture();
  set({ "ui.inbox.max_items": 1, "ui.inbox.max_bytes": 4096, "ui.inbox.work_ms": 1500, "ui.inbox.max_backoff_ms": 30000 });
  const row: InboxItem = { id: "row", group: "candidate", kind: "memory", title: "row", at: new Date().toISOString(), verbs: [], link: { panel: "review" } };
  let now = 0;
  const budgets: number[] = [];
  const cache = new InboxCache(base, { now: () => now, runner: (_base, _capacity, limits) => {
    budgets.push(limits!.workMs);
    const items = budgets.length % 2 ? [row, row] : [{ ...row, detail: "x".repeat(4096) }];
    const computation = { ...computeInbox(base), items, more: 0 };
    return { result: Promise.resolve({ sources: inboxSources(base), computation }), async cancel() {} };
  } });
  try {
    for (let i = 0; i < 8; i++) {
      await cache.snapshot();
      await new Promise(resolve => setImmediate(resolve));
      expect((await cache.snapshot()).items[0]?.id).toBe("inbox:unavailable");
      now += 30000;
    }
    expect(budgets).toEqual(Array(8).fill(1500));
  } finally { await cache.close(); }
});

test.each([
  { before: 900000, after: 30000, delay: 30000 },
  { before: 30000, after: 900000, delay: 32000 },
])("pending inbox backoff follows the new $after ms cap from the failure time", async ({ before, after, delay }) => {
  const { base, set } = fixture();
  set({ "ui.inbox.max_backoff_ms": before });
  let now = 0, starts = 0;
  const cache = new InboxCache(base, { now: () => now, runner: () => {
    starts++;
    now += 5000;
    throw Error("worker failed");
  } });
  try {
    // The sixth failure requests 32 seconds, longer than the minimum start interval.
    for (let i = 0; i < 6; i++) {
      now = i * 30000;
      await cache.snapshot();
    }
    expect(starts).toBe(6);
    const failedAt = now;
    now += 10000;
    set({ "ui.inbox.max_backoff_ms": after });
    await cache.snapshot();
    now = failedAt + delay - 1;
    await cache.snapshot();
    expect(starts).toBe(6);
    now++;
    await cache.snapshot();
    expect(starts).toBe(7);
  } finally { await cache.close(); }
});

test.each([1000, 5000])("undo and prune keep the original %i ms window", async windowMs => {
  const { root, base, project, set } = fixture(), oldHome = process.env.AMEM_HOME;
  const now = Date.now(), store = new MemoryStore({ memoryDir: base, now: () => now - 10000 });
  try {
    store.note({ op: "note", project, scope: "project", tier: "short", kind: "finding", peer: "person", source: "person",
      text: "synthetic expired target", about: [], expires: new Date(now - 9000).toISOString() });
  } finally { store.close(); }
  process.env.AMEM_HOME = base;
  try {
    await runCli(["migrate", "--generation", "a".repeat(32), "--apply", "--json"], { cwd: root, env: {} });
    const candidates = new CandidateStore({ memoryDir: base });
    const id = candidates.put({ project, kind: "memory", text: "Undo window example", noteKind: "decision" }, "public");
    candidates.close();
    set({ "ui.undo_ms": windowMs, "ui.plan_ms": windowMs });
    const provider = await plugin.open({ home: root, log() {} });
    const start = Date.now(), clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      expect(await provider.action({ action: "reject", project, id })).toMatchObject({ ok: true });
      const input = { action: "prune", project, cutoff: new Date(now).toISOString() };
      const preview = await provider.action(input) as { fingerprint: string };
      expect(preview.fingerprint).toBeString();
      const changed = windowMs === 1000 ? 5000 : 1000;
      set({ "ui.undo_ms": changed, "ui.plan_ms": changed });
      clock.mockReturnValue(start + 2000);
      expect(await provider.action({ action: "reject_undo", project, id })).toMatchObject({ ok: windowMs === 5000 });
      expect(await provider.action({ ...input, confirmed: true, fingerprint: preview.fingerprint })).toMatchObject(
        windowMs === 5000 ? { ok: true, message: "Pruned: 1 rows" } : { ok: false, needsConfirm: true });
    } finally { clock.mockRestore(); await provider.close(); }
  } finally { if (oldHome === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = oldHome; }
});
