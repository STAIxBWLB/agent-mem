import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY_SCHEMA, MemoryStore, entryId, projectedPromotedNote, type NoteEntry, type NoteInput } from "../src/memory/store.ts";
import { realPath } from "../src/memory/platform.ts";

for (const session of [undefined, "0123456789abcdef"]) {
  test(`promotion line stays byte-identical when session is ${session === undefined ? "absent" : "present"}`, () => {
    const root = realPath(mkdtempSync(join(tmpdir(), "amem-promoted-note-body-")));
    const home = join(root, "memory"), project = "example.test/promotion-fixture";
    const now = Date.parse("2026-12-05T10:00:00.000Z");
    const store = new MemoryStore({ home, now: () => now, deferPromotions: true });
    try {
      const input: NoteInput = { op: "note", project, scope: "project", tier: "short", kind: "contract",
        peer: "codex", title: "A reviewed title", text: "A reviewed promotion source", task: "task-761",
        about: ["issue:761"], source: "hub", ...(session === undefined ? {} : { session }) };
      const { session: inputSession, ...noteInput } = input;
      const sourceId = store.note(noteInput, { session: inputSession });
      const authored = store.portableNotes(project).find(row => row.id === sourceId)!;
      const view = store.get(sourceId, project)!;
      const expectedBody: NoteInput = {
        op: "note", project, scope: "project", tier: "long", kind: "contract", peer: "codex",
        title: "A reviewed title", text: "A reviewed promotion source", task: "task-761",
        ...(session === undefined ? {} : { session }), about: ["issue:761"], promotedFrom: sourceId, source: "hub",
      };
      const expected: NoteEntry = { schema: MEMORY_SCHEMA, at: authored.at, machine: authored.machine,
        ...expectedBody, id: entryId({ schema: MEMORY_SCHEMA, at: authored.at, machine: authored.machine, ...expectedBody }) };
      expect(projectedPromotedNote(authored, view, project)).toEqual(expected);
      expect(store.promote(sourceId, "person", project)).toBe(expected.id);

      const lines = readFileSync(join(store.dir, "log", `${store.machine.id}.jsonl`), "utf8").split("\n");
      const promoted = lines.find(line => line && JSON.parse(line).id === expected.id);
      expect(promoted).toBe(JSON.stringify(expected));
      expect(promoted + "\n").toBe(JSON.stringify(expected) + "\n");
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
