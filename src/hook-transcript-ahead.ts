import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { captureSessionKey } from "./memory/capture-input.ts";
import { realPath } from "./memory/platform.ts";
import { stripPrivateSpans } from "./memory/private-spans.ts";
import type { StandalonePolicyOptions } from "./memory/policy.ts";
import { hookCaptureScope, HookSpoolFull, stageTranscriptCapture } from "./hook-spool.ts";
import { HOOK_TRANSCRIPT_BYTES, SIBLING_RECAP_SCAN_BYTES, SIBLING_RECAP_LINE_BYTES, mainSessionRow, transcriptSummary } from "./hook-transcript.ts";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const recap = Buffer.from('"away_summary"'), compact = Buffer.from('"isCompactSummary"');
const live = (stat: Stats, original: Stats) => stat.isFile() && stat.nlink === 1 && stat.dev === original.dev
  && stat.ino === original.ino && stat.size >= original.size;
interface TailOptions {
  path: string; sessionId: string; cwd: string; base: string; policy?: StandalonePolicyOptions;
  screen: (value: unknown) => Promise<boolean>; due: () => boolean;
}
interface ForwardRead { fd: number; stat: Stats; offset: number; bytes: Buffer }

function binding(scope: string, session: string, bytes: Buffer) {
  return createHash("sha256").update(scope).update(session).update(bytes).digest("hex");
}

// Only the current file. A recorded cwd must resolve to this very hook cwd, so the same
// policy and physical scope apply to both reads and to eventual forward publication.
async function* currentSummaries(options: TailOptions, forward?: ForwardRead) {
  const { path, sessionId, cwd, screen, due } = options;
  const session = captureSessionKey(sessionId);
  if (!session || !isAbsolute(path) || basename(path) !== sessionId + ".jsonl" || due()) return;
  const canonical = realPath(path);
  if (basename(canonical) !== basename(path) || !await screen({ transcript_path: path })
    || due() || !await screen({ transcript_path: canonical, cwd }) || due()) return;
  const fd = forward?.fd ?? openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = forward?.stat ?? fstatSync(fd);
    const stable = () => live(fstatSync(fd), stat) && live(lstatSync(path), stat) && realPath(path) === canonical;
    if (!stable()) return;
    const bytes = forward?.bytes ?? Buffer.alloc(HOOK_TRANSCRIPT_BYTES);
    const floor = Math.max(0, stat.size - SIBLING_RECAP_SCAN_BYTES, (forward?.offset ?? 0) - 1);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const seen = new Set<string>();
    // Newline ownership moves back by one chunk minus the maximum line and its separator.
    // Reuse the consumed forward buffer even for overlaps and verification reads.
    for (let end = stat.size; end > floor && !due();) {
      const start = Math.max(floor, end - bytes.length), length = end - start;
      if (readSync(fd, bytes, 0, length, start) !== length) return;
      const next = start === floor ? floor : start + SIBLING_RECAP_LINE_BYTES + 1;
      for (let i = bytes.lastIndexOf(10, length - 1); i >= 0 && start + i >= next; i = i ? bytes.lastIndexOf(10, i - 1) : -1) {
        if (due()) return;
        const previous = i ? bytes.lastIndexOf(10, i - 1) : -1, from = previous + 1;
        if (i - from > SIBLING_RECAP_LINE_BYTES || previous < 0 && start !== 0 || start + from < (forward?.offset ?? 0)) continue;
        const line = bytes.subarray(from, i);
        if (!line.includes(recap) && !(forward && line.includes(compact))) continue;
        let summary: ReturnType<typeof transcriptSummary>, raw: Record<string, unknown>;
        try {
          const text = decoder.decode(line);
          summary = transcriptSummary(text);
          if (!summary || summary.subagent || !summary.at || !summary.cwd || summary.event === "Title"
            || !forward && summary.event !== "Recap" || seen.has(summary.event)) continue;
          raw = JSON.parse(text);
          if (!mainSessionRow(raw, sessionId) || realPath(summary.cwd) !== cwd) continue;
        } catch { continue; }
        if (due() || !await screen(raw) || due() || !stripPrivateSpans(summary.text).trim()) continue;
        const first = Math.max(0, previous), count = i + 1 - first;
        const original = digest(bytes.subarray(first, i + 1));
        const verify = () => !due() && stable() && readSync(fd, bytes, first, count, start + first) === count
          && digest(bytes.subarray(first, i + 1)) === original && stable() && !due();
        seen.add(summary.event);
        yield { event: summary.event, at: summary.at, excerpt: summary.text, session, verify,
          start: start + from, bytes: bytes.subarray(from, i + 1) };
        if (!forward || seen.size === 2) return;
      }
      end = next;
    }
  } finally { if (!forward) closeSync(fd); }
}

/** Compact is display only. No cursor, spool or cache access. */
export async function readCurrentTranscriptTail(options: TailOptions) {
  for await (const row of currentSummaries(options)) {
    if (row.verify()) return { event: "Recap" as const, at: row.at, excerpt: stripPrivateSpans(row.excerpt), session: row.session, cwd: options.cwd };
  }
}

// ponytail: at most 512 outstanding summaries per session. Defer additional work
// until the prefix catches up. Use a separate bounded index before raising this cap.
const MAX_MARKS = 512;
export class AheadLedger {
  constructor(private db: Database, reset: boolean) {
    // -1 guards the exact last committed cursor, including readStart/readAt. A legacy
    // writer only changes cursor. Never reuse its leftover marks after a downgrade.
    const guard = db.query("SELECT digest FROM ahead WHERE start=-1").get() as { digest: string } | null;
    if (reset || guard?.digest !== this.guard()) db.run("DELETE FROM ahead");
  }
  private guard() { return digest(JSON.stringify(this.db.query("SELECT * FROM cursor WHERE id=1").get())); }
  save(offset: number) {
    this.db.query("DELETE FROM ahead WHERE start>=0 AND start<?").run(offset);
    this.db.query("INSERT OR REPLACE INTO ahead VALUES (-1,?,?)").run(offset, this.guard());
  }
  matches(start: number, bytes: Buffer, session: string, scope: string | undefined) {
    if (!scope) return false;
    const mark = this.db.query("SELECT digest FROM ahead WHERE start=? AND end=?").get(start, start + bytes.length) as { digest: string } | null;
    return mark !== null && mark.digest === binding(scope, session, bytes);
  }
  full() {
    return (this.db.query("SELECT count(*) AS n FROM ahead WHERE start>=0").get() as { n: number }).n >= MAX_MARKS;
  }
  mark(start: number, bytes: Buffer, session: string, scope: string) {
    this.db.query("INSERT OR REPLACE INTO ahead VALUES (?,?,?)").run(start, start + bytes.length, binding(scope, session, bytes));
  }
}

// Abort only the optional publication. The worker reports the numeric deferral below.
class ChangedTranscript extends Error {}

// Each deferred run contributes one numeric reason, even if one kind already staged.
export async function stageAhead(options: TailOptions & {
  db: Database; ledger?: AheadLedger; read: ForwardRead; allow: () => boolean;
}): Promise<{ ledger?: AheadLedger; deferred?: number }> {
  const { db, read, due, cwd, base, allow } = options;
  let ledger = options.ledger;
  try {
    const scope = hookCaptureScope(cwd, base);
    if (!scope) return { ledger, deferred: 4 };
    for await (const row of currentSummaries(options, read)) {
      if (ledger?.matches(row.start, row.bytes, row.session, scope)) continue;
      if (due()) return { ledger, deferred: 1 };
      if (!allow()) return { ledger, deferred: 2 };
      // Leave room for the table, a split and the cursor commit within the existing 1 MiB opener bound.
      if (ledger?.full() || !db.query("SELECT 1 FROM pragma_page_count,pragma_page_size WHERE (page_count+4)*page_size<=1048576").get())
        return { ledger, deferred: 3 };
      const staged = await stageTranscriptCapture({ agent: "claude", event: row.event, excerpt: row.excerpt, at: row.at, session: row.session },
        { cwd, base, policy: options.policy, deferAtCapacity: true }, undefined, undefined, () => {
          if (hookCaptureScope(cwd, base) !== scope || !row.verify()) throw new ChangedTranscript();
        });
      if (!staged) continue;
      if (!ledger) {
        db.run("CREATE TABLE ahead (start INTEGER PRIMARY KEY, end INTEGER NOT NULL, digest TEXT NOT NULL)");
        ledger = new AheadLedger(db, true);
      }
      ledger.mark(row.start, row.bytes, row.session, scope);
    }
    return { ledger, deferred: due() ? 1 : undefined };
  } catch (error) {
    return { ledger, deferred: due() ? 1 : error instanceof HookSpoolFull ? 2 : 4 };
  }
}
