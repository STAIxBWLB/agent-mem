import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { hookFixture } from "../test/fakes/hooks-fixture.ts";
import { CaptureStore, type CaptureRow } from "../src/memory/capture.ts";
import { drainHookCaptures, hookCaptureScope } from "../src/hook-spool.ts";

/** Readers of the transcript budget harness, shared with their test (#1091). */
type Fixture = ReturnType<typeof hookFixture>;
const PAGE = 1000;

export const summaryKey = (row: { event: string; excerpt: string }) => JSON.stringify([row.event, row.excerpt]);
export const isSummary = (row: { event: string }) => ["Title", "Recap", "Compact"].includes(row.event);

/** Every row of a project, paged by id. CaptureStore.rows is a bounded oldest-first window, so one call misses later rows (#1091). */
export function projectRows(read: (sinceId: number | undefined, limit: number) => CaptureRow[]): CaptureRow[] {
  const all: CaptureRow[] = [];
  for (let sinceId: number | undefined; ;) {
    const page = read(sinceId, PAGE);
    all.push(...page);
    if (page.length < PAGE) return all;
    sinceId = page.at(-1)!.id;
  }
}

export function durable(f: Fixture, digest: string) {
  const stored = f.rows().filter(row => row.session === digest && isSummary(row));
  if (new Set(stored.map(summaryKey)).size !== stored.length) throw Error("duplicate stored transcript summary");
  const pending = [join(f.base, "hook-spool"), join(f.base, "hook-spool", ".capacity")].flatMap(dir => existsSync(dir) ? readdirSync(dir)
    .filter(name => /^hook-(?:v[23]-)?[a-f0-9]{64}-[a-f0-9]{64}-[a-f0-9]{32}\.json(?:\.draining-[a-f0-9]{24})?$/.test(name))
    .flatMap(name => {
      const value = JSON.parse(readFileSync(join(dir, name), "utf8"));
      return value.capture?.session === digest && isSummary(value.capture) ? [value.capture as { event: string; excerpt: string }] : [];
    }) : []);
  return new Set([...stored, ...pending].map(summaryKey));
}

export async function verifyReplay(f: Fixture, digest: string, expected: ReadonlySet<string>) {
  const previousHome = process.env.HOME;
  // Replay under the same HOME binding that admitted this fixture's real CLI records.
  let closeStore: (() => void) | undefined;
  try {
    process.env.HOME = f.env.HOME;
    const store = new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.cwd });
    closeStore = () => store.close();
    // No additional hook calls: replay only already-durable receipts to verify idempotence.
    for (let pass = 0; pass < Math.ceil(expected.size / 32) + 1; pass++) await drainHookCaptures({
      cwd: f.cwd, base: f.base, project: f.project, expectedScope: hookCaptureScope(f.cwd, f.base), timeRemaining: () => 2000,
    }, (row, receipt) => store.append(row, { receipt }));
    const rows = projectRows((sinceId, limit) => store.rows({ project: f.project, sinceId, limit })).filter(row => row.session === digest && isSummary(row));
    if (rows.length !== expected.size || new Set(rows.map(summaryKey)).size !== expected.size || rows.some(row => !expected.has(summaryKey(row)))) {
      const counts = new Map<string, number>(); for (const row of rows) counts.set(summaryKey(row), (counts.get(summaryKey(row)) ?? 0) + 1);
      throw Error("transcript summary replay lost or duplicated a row: " + JSON.stringify({ stored: rows.length, unique: counts.size, expected: expected.size,
        duplicateCounts: [...counts].filter(([, count]) => count > 1).map(([value, count]) => ({ key: createHash("sha256").update(value).digest("hex"), count })),
        missingCount: [...expected].filter(value => !counts.has(value)).length, durable: durable(f, digest).size }));
    }
  } finally {
    try { closeStore?.(); }
    finally { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; }
  }
}
