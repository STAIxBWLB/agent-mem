import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJSON, hashJSON } from "../src/memory/generation.ts";
import { createPlacementRecord, type PlacementEvent } from "../src/memory/sync-placement-journal-format.ts";
import { planPlacementBatchIntent, validatePlacementBatchIntent } from "../src/memory/sync-placement-batch-intent.ts";
import { readPlacementJournal, readPlacementWriterJournalAnchors, releasePlacementStorageCaches } from "../src/memory/sync-placement-journal-storage.ts";
import { createPlacementInspectionFixture } from "./fakes/sync-placement-inspection.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const epoch = hash("epoch"), attempt = hash("attempt");
function records(count: number, epochHash = epoch) {
  let head = epochHash;
  return Array.from({ length: count }, (_, index) => {
    const event: PlacementEvent = { kind: "hold", reason: "person-local", requestId: hash(`request ${index}`),
      key: { realm: { scope: "user" }, id: hash(`id ${index}`).slice(0, 32), rowHash: hash(`row ${index}`) },
      sourcePlacement: "synced", effectHash: hash(`effect ${index}`) };
    const record = createPlacementRecord(epochHash, index + 1, head, event); head = record.seal; return record;
  });
}

test("v2 intent binds a bounded multi-chunk record chain and rejects tampering", () => {
  const input = records(300), intent = planPlacementBatchIntent(epoch, attempt, input, []);
  expect(intent.chunks.length).toBeGreaterThan(1);
  expect(intent.chunks.reduce((count, chunk) => count + chunk.count, 0)).toBe(input.length);
  expect(validatePlacementBatchIntent(JSON.parse(canonicalJSON(intent)), epoch)).toEqual(intent);
  const changed = structuredClone(intent); changed.records[1]!.effectHash = hash("other");
  expect(() => validatePlacementBatchIntent(changed, epoch)).toThrow();
  const gap = structuredClone(intent); gap.chunks[1]!.first++;
  const { seal: _seal, ...body } = gap; gap.seal = hashJSON(body);
  expect(() => validatePlacementBatchIntent(gap, epoch)).toThrow();
});

test("v2 intent retains the existing last-chunk prefix and rolls over when full", () => {
  const input = records(2), prior = [{ name: "records-00000.jsonl", size: 65530, hash: hash("existing") }];
  const intent = planPlacementBatchIntent(epoch, attempt, input, prior);
  expect(intent.chunks[0]).toMatchObject({ name: "records-00001.jsonl", prefixBytes: 0, first: 0, count: 2 });
});

test("v2 validation refuses proxy and accessor inputs without executing them", () => {
  let called = 0;
  const intent = planPlacementBatchIntent(epoch, attempt, records(1), []);
  const hostile = new Proxy(intent, { ownKeys() { called++; throw Error("private"); } });
  expect(() => validatePlacementBatchIntent(hostile, epoch)).toThrow();
  const changed = { ...intent };
  Object.defineProperty(changed, "records", { enumerable: true, get() { called++; throw Error("private"); } });
  expect(() => validatePlacementBatchIntent(changed, epoch)).toThrow();
  expect(called).toBe(0);
});

test("#870 pending batch anchors exclude staged suffixes, even across complete chunks", async () => {
  const f = await createPlacementInspectionFixture();
  try {
    const dir = join(f.home, "sync-placement", "epochs", f.epochHash);
    const input = records(150, f.epochHash), first = input[0]!, batch = input.slice(1);
    const prefix = canonicalJSON(first) + "\n", name = "records-00000.jsonl";
    const intent = planPlacementBatchIntent(f.epochHash, attempt, batch, [{ name, size: Buffer.byteLength(prefix), hash: hash(prefix) }]);
    expect(intent.chunks.length).toBeGreaterThan(1);
    writeFileSync(join(dir, name), prefix, { mode: 0o600 });
    writeFileSync(join(dir, "append-intent.json"), canonicalJSON(intent) + "\n", { mode: 0o600 });
    const check = () => {
      const full = readPlacementJournal(f.home, f.epochHash);
      expect(full).toMatchObject({ pendingBatch: { attemptHash: attempt, count: batch.length }, sequence: 1, headHash: first.seal });
      releasePlacementStorageCaches();
      expect(readPlacementWriterJournalAnchors(f.home, f.epochHash)).toEqual({
        epoch: full.epoch, activation: full.activation, sequence: 1, headHash: first.seal, seals: [first.seal],
      });
    };
    check();
    for (const chunk of intent.chunks) {
      const suffix = batch.slice(chunk.first, chunk.first + chunk.count).map(row => canonicalJSON(row) + "\n").join("");
      const file = join(dir, chunk.name);
      appendFileSync(file, suffix.slice(0, 23), { mode: 0o600 });
      check();
      appendFileSync(file, suffix.slice(23));
      check();
    }
    appendFileSync(join(dir, intent.chunks.at(-1)!.name), "x");
    expect(() => readPlacementWriterJournalAnchors(f.home, f.epochHash)).toThrow();
    expect(() => readPlacementJournal(f.home, f.epochHash)).toThrow();
  } finally { releasePlacementStorageCaches(); f.close(); }
}, 20_000);
