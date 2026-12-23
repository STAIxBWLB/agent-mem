import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { realPath } from "../src/memory/platform.ts";
import * as config from "../src/memory/config.ts";
import type { settingsReport } from "../src/memory/settings.ts";
import { plugin } from "../src/ui/plugin.ts";
import { InboxCache } from "../src/ui/inbox-cache.ts";

async function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-console-settings-")));
  const base = join(root, "memory"), file = join(base, "settings.json");
  mkdirSync(base);
  const prior = process.env.AMEM_HOME;
  process.env.AMEM_HOME = base;
  const restore = () => {
    if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior;
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const provider = await plugin.open({ home: root, log() {} });
    return { root, base, file, provider, snapshot: () => provider.snapshot({ panel: "settings", after: 0 }),
      cli: (cwd: string, ...args: string[]) => runCli(["config", ...args, "--json"], { cwd, env: {}, stdinTTY: false }),
      async close() { try { await provider.close(); } finally { restore(); } } };
  } catch (error) { restore(); throw error; }
}
const change = { action: "config_set", key: "decay.days", value: "60" };

test("Settings matches config show outside repository narrowing, even without projects", async () => {
  const f = await fixture();
  try {
    const repo = join(f.root, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".amem"));
    writeFileSync(join(repo, ".amem", "settings.json"), JSON.stringify({ "capture.max_excerpt": 500 }));
    const show = async (cwd: string) => JSON.parse(await f.cli(cwd, "show")) as ReturnType<typeof settingsReport>;
    const home = await show(f.root), narrowed = await show(repo);
    expect(narrowed.settings.find(row => row.key === "capture.max_excerpt")).toMatchObject({ value: 500, source: "repository" });
    expect(home.settings).not.toEqual(narrowed.settings);
    expect(plugin.manifest.panels.some(p => p.id === "settings")).toBe(true);
    expect(plugin.manifest.capabilities.actions).toContain("config_set");
    expect(await f.provider.snapshot({ panel: "settings", after: 0, repoRoot: repo, project: "absent" }))
      .toMatchObject({ settings: home.settings, fixed: home.fixed });
  } finally { await f.close(); }
});

test("Settings shares CLI fingerprints, refreshes stale previews and discards inbox results on save", async () => {
  const f = await fixture(), invalidate = spyOn(InboxCache.prototype, "invalidate");
  try {
    const expected = JSON.parse(await f.cli(f.root, "set", change.key, change.value));
    const preview = await f.provider.action(change);
    expect(preview).toMatchObject({ needsConfirm: true, fingerprint: expected.fingerprint });
    const confirm = { ...change, confirmed: true as const, fingerprint: expected.fingerprint };
    expect(await f.provider.action({ ...confirm, value: "61" })).toMatchObject({ needsConfirm: true });
    expect(existsSync(f.file)).toBe(false);
    const edited = JSON.stringify({ "list.limit": 5 });
    writeFileSync(f.file, edited);
    const stale = await f.provider.action(confirm);
    expect(stale).toMatchObject({ needsConfirm: true });
    if (stale.ok || !("needsConfirm" in stale)) throw Error("missing preview");
    expect(stale.fingerprint).not.toBe(confirm.fingerprint);
    expect(readFileSync(f.file, "utf8")).toBe(edited);
    expect(invalidate).not.toHaveBeenCalled();
    expect(await f.provider.action({ ...confirm, fingerprint: stale.fingerprint })).toMatchObject({ ok: true });
    expect(invalidate).toHaveBeenCalledWith({ hard: true, capacity: true });
    expect(JSON.parse(readFileSync(f.file, "utf8"))).toEqual({ "list.limit": 5, "decay.days": 60 });
    expect((await f.snapshot()).settings).toContainEqual(expect.objectContaining({ key: change.key, value: 60, source: "home" }));
  } finally { invalidate.mockRestore(); await f.close(); }
});

test("Settings distinguishes the proposed file value from a capture override", async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.base, "capture-config.json"), JSON.stringify({ retention_days: 80 }));
    const result = await f.provider.action({ ...change, key: "capture.retention_days" });
    if (result.ok || !("needsConfirm" in result)) throw Error("missing preview");
    expect(result.preview.join(" ")).toMatch(/settings.json.*60.*effective.*80 \(home\)/i);
    expect(existsSync(f.file)).toBe(false);
  } finally { await f.close(); }
});

test("Settings refuses fixed and unknown keys, invalid values and invalid files", async () => {
  const f = await fixture();
  try {
    for (const key of ["note.ttl_ms", "unknown.setting", "constructor"]) {
      expect(await f.provider.action({ ...change, key })).toMatchObject({ ok: false, error: expect.any(String) });
    }
    expect(await f.provider.action({ ...change, value: "0" })).toMatchObject({ error: expect.stringMatching(/decay.days.*from 1 to 3650/) });
    expect(existsSync(f.file)).toBe(false);
    writeFileSync(f.file, "{");
    expect((await f.snapshot()).error).toContain("settings.json");
    expect(await f.provider.action(change)).toMatchObject({ error: expect.stringContaining("settings.json") });
    expect(readFileSync(f.file, "utf8")).toBe("{");
    writeFileSync(f.file, "{}");
    expect((await f.snapshot()).settings).toBeArray();
  } finally { await f.close(); }
});

test("a policy change before confirmation withholds the report and prevents the write", async () => {
  const f = await fixture();
  try {
    const preview = await f.provider.action(change);
    if (preview.ok || !("needsConfirm" in preview)) throw Error("missing preview");
    writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["decay.days"] }));
    const withheld = await f.snapshot();
    expect(withheld.error).toContain("privacy");
    expect(withheld.error).toContain("amem.config.json");
    expect(withheld.error).toContain("reopen Settings");
    expect(withheld.settings).toBeUndefined();
    expect(withheld.fixed).toBeUndefined();
    expect(JSON.stringify(withheld)).not.toContain("decay.days");
    expect(await f.provider.action({ ...change, confirmed: true, fingerprint: preview.fingerprint }))
      .toMatchObject({ ok: false, error: expect.stringContaining("privacy") });
    expect(existsSync(f.file)).toBe(false);
  } finally { await f.close(); }
});

test("confirmation waits for the async screen and rechecks changes made during it", async () => {
  const f = await fixture();
  const original = config.configuredPolicy(f.base);
  const spy = spyOn(config, "configuredPolicy");
  try {
    const preview = await f.provider.action(change);
    if (preview.ok || !("needsConfirm" in preview)) throw Error("missing preview");
    const confirm = { ...change, confirmed: true as const, fingerprint: preview.fingerprint };
    spy.mockReturnValueOnce({ ...original, async screen() { await Promise.resolve(); return false; } });
    expect(await f.provider.action(confirm)).toMatchObject({ ok: false, error: expect.stringContaining("privacy") });
    expect(existsSync(f.file)).toBe(false);

    const edited = JSON.stringify({ "decay.days": 44 });
    spy.mockReturnValueOnce({ ...original, async screen() {
      await Promise.resolve();
      writeFileSync(f.file, edited);
      return true;
    } });
    const stale = await f.provider.action(confirm);
    if (stale.ok || !("needsConfirm" in stale)) throw Error("missing replacement preview");
    expect(stale.fingerprint).not.toBe(confirm.fingerprint);
    expect(stale.preview.join(" ")).toContain("44 (home)");
    expect(readFileSync(f.file, "utf8")).toBe(edited);
  } finally { spy.mockRestore(); await f.close(); }
});

test.each([false, true])("Settings edits only A and B and closes after save without a snapshot (same value: %s)", async sameValue => {
  const f = await fixture();
  try {
    const data = await f.snapshot(), clicks = new Map<string, () => void>();
    let emit!: (snapshot: unknown) => void, submit!: (values: Record<string, string>) => Promise<void>;
    let request: unknown, content: unknown;
    const root = { replaceChildren(...children: unknown[]) { content = children; }, contains: () => false,
      querySelectorAll: () => [], querySelector: () => null };
    const render = runInNewContext(f.provider.assets.js.replace("export default", ""), { document: { activeElement: null } });
    render({
      mount: { append() {} }, onSnapshot(cb: typeof emit) { emit = cb; },
      action(input: unknown) { request = input; return { ok: true }; },
      ui: {
        h: (tag: string, props: { class?: string }, ...kids: unknown[]) => props.class === "amem" ? root : { tag, props, kids },
        notice: (text: string) => text,
        button: (_label: string, click: () => void) => ({ setAttribute(_name: string, label: string) { clicks.set(label, click); } }),
        form: (fields: { name: string }[], _button: unknown, send: typeof submit) => { submit = send; return fields; },
      },
    }).show("settings");
    emit(data);
    const report = data as unknown as ReturnType<typeof settingsReport>;
    const text = JSON.stringify(content);
    expect(text).toContain("Repository narrowing does not apply");
    expect([...clicks.keys()].sort()).toEqual(report.settings.map(row => `Edit ${row.key}`).sort());
    for (const row of report.fixed) {
      expect(text).toContain(row.name);
      expect(text).toContain(row.reason);
    }
    clicks.get("Edit decay.days")!();
    emit(data);
    const value = sameValue ? String(report.settings.find(row => row.key === change.key)!.value) : change.value;
    const editorVisible = () => JSON.stringify(content).includes("amem-setting-editor");
    expect(editorVisible()).toBe(true);
    await submit({ "setting-decay.days": value });
    expect(request).toEqual({ ...change, value });
    // The console skips onSnapshot when the report is unchanged.
    expect(editorVisible()).toBe(false);
  } finally { await f.close(); }
});

test("D14 console reports a count, warns before a newer key and keeps unknown data", async () => {
  const f = await fixture();
  try {
    writeFileSync(f.file, '{"private-key":"private-value"}');
    const input = { ...change, key: "ui.undo_ms", value: "5000" };
    const preview = await f.provider.action(input);
    if (preview.ok || !("needsConfirm" in preview)) throw Error("missing preview");
    for (const output of [JSON.stringify(await f.snapshot()), preview.preview.join(" ")]) {
      expect(output).toContain("Ignored 1 unknown");
      expect(output).not.toContain("private-key");
      expect(output).not.toContain("private-value");
    }
    expect(preview.preview.join(" ")).toContain("0.66.0");
    expect(await f.provider.action({ ...input, confirmed: true, fingerprint: preview.fingerprint })).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(f.file, "utf8"))).toEqual({ "private-key": "private-value", "ui.undo_ms": 5000 });
  } finally { await f.close(); }
});
