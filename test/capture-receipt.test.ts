import { legacySummaryReceipt } from "../src/memory/capture-input.ts";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CaptureStore, type CaptureInput } from "../src/memory/capture.ts";

const at = "2026-10-23T01:00:00.000Z";
const input: CaptureInput = { at, project: "receipt-project", agent: "codex", event: "message", excerpt: "public deterministic ingest record" };
type ReceiptStore = { append(input: CaptureInput, options?: { receipt?: string }): { id?: number; already?: true; spooled?: true } };

test("stable ingest receipts dedupe direct and contended spool replays while native appends remain distinct", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-capture-receipt-"));
  const store = new CaptureStore({ home, project: input.project, now: () => Date.parse(at) });
  let queued: CaptureStore | undefined;
  const holder = new Database(join(store.dir, "capture.db"));
  let locked = false;
  try {
    const receipt = "a".repeat(64), first = (store as ReceiptStore).append(input, { receipt });
    expect(first.id).toBeNumber();
    expect((store as ReceiptStore).append(input, { receipt })).toEqual({ id: first.id, already: true });
    holder.run("BEGIN IMMEDIATE"); locked = true;
    queued = new CaptureStore({ home, project: input.project, busyTimeoutMs: 0, now: () => Date.parse(at) });
    const next = { ...input, excerpt: "second public ingest record" }, nextReceipt = "b".repeat(64);
    expect((queued as ReceiptStore).append(next, { receipt: nextReceipt })).toEqual({ spooled: true });
    expect((queued as ReceiptStore).append(next, { receipt: nextReceipt })).toEqual({ spooled: true });
    holder.run("COMMIT"); locked = false;
    expect((store as ReceiptStore).append(next, { receipt: nextReceipt }).already).toBe(true);
    expect(store.rows()).toHaveLength(2);
    store.append(input); store.append(input);
    expect(store.rows()).toHaveLength(4);
  } finally { if (locked) holder.run("ROLLBACK"); queued?.close(); holder.close(); store.close(); rmSync(home, { recursive: true, force: true }); }
});

test("receipt capture requires a stable timestamp and a bounded opaque digest before storing anything", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-capture-receipt-invalid-"));
  const store = new CaptureStore({ home, project: input.project });
  try {
    const { at: _at, ...untimed } = input;
    expect(() => (store as ReceiptStore).append(untimed, { receipt: "a".repeat(64) })).toThrow();
    for (const receipt of ["", "not-a-digest", "a".repeat(65)]) expect(() => (store as ReceiptStore).append(input, { receipt })).toThrow();
    expect(store.rows()).toEqual([]);
  } finally { store.close(); rmSync(home, { recursive: true, force: true }); }
});

test("#1162 changed limits on a contended retry preserve the committed row and distinct publications", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-retry-"));
  const options = { home, project: input.project, now: () => Date.parse(at), busyTimeoutMs: 0 };
  const first = new CaptureStore(options);
  const holder = new Database(join(first.dir, "capture.db"));
  const stop = { ...input, event: "Stop", paths: ["a.ts", "b.ts"] };
  const receipt = "a".repeat(64);
  try {
    first.append(stop, { receipt });
    const original = first.rows();
    holder.run("BEGIN IMMEDIATE");
    const queued = new CaptureStore({ ...options, excerptBytes: 3, capturePaths: 1 });
    try {
      expect(queued.append(stop, { receipt })).toEqual({ spooled: true });
      expect(queued.append(stop, { receipt: "b".repeat(64) })).toEqual({ spooled: true });
    } finally { queued.close(); holder.run("ROLLBACK"); }
    expect(first.drain()).toEqual({ drained: 1, skipped: 0 });
    expect(first.rows()).toEqual([...original, expect.objectContaining({ excerpt: "pub", paths: ["a.ts"] })]);
  } finally { holder.close(); first.close(); rmSync(home, { recursive: true, force: true }); }
});

test("#1162 bounded fallback inserts on overflow and leaves exact matches indexed", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-window-"));
  const options = { home, project: input.project, now: () => Date.parse(at) };
  const store = new CaptureStore(options);
  const stop = { ...input, event: "Stop" };
  const receipt = "a".repeat(64);
  try {
    const first = store.append(stop, { receipt });
    for (let i = 0; i < 32; i++) store.append(stop);
    expect(store.append(stop, { receipt })).toEqual({ ...first, already: true });
    const tight = new CaptureStore({ ...options, excerptBytes: 3 });
    try {
      expect(tight.append(stop, { receipt })).toEqual({ id: 34 });
      expect(tight.rows()).toHaveLength(34);
    } finally { tight.close(); }
  } finally { store.close(); rmSync(home, { recursive: true, force: true }); }
});

test("#1162 a direct summary retry can reconstruct either generation of key after a cap change", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-summary-"));
  const options = { home, project: input.project, now: () => Date.parse(at) };
  const store = new CaptureStore(options);
  const tight = new CaptureStore({ ...options, excerptBytes: 3 });
  try {
    const recap = { ...input, event: "Recap", session: "a".repeat(16) };
    for (const [receipt, legacy, key] of [["a", "b", "a"], ["c", "d", "d"]] as const) {
      const first = store.append(recap, { receipt: key.repeat(64) });
      const pair = { receipt: receipt.repeat(64), [legacySummaryReceipt]: legacy.repeat(64) };
      expect(tight.append(recap, pair)).toEqual({ ...first, already: true });
    }
    expect(store.rows()).toHaveLength(2);
  } finally { tight.close(); store.close(); rmSync(home, { recursive: true, force: true }); }
});
