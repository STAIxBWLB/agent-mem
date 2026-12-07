import { Database } from "bun:sqlite";
import { join } from "node:path";
import { hashJSON } from "../../src/memory/generation.ts";
import { createModelReviewSchema } from "../../src/memory/model-review-schema.ts";

/** Seed a database independently of the CLI's candidate floor, to exercise readers and the matcher. */
export function seedPrivateModelReviewRow(home: string, project: string, text: string): string {
  const proposalId = "host-fixture", id = hashJSON(["agent-mem.model-review/v1", project, proposalId]);
  const input = { proposalId, kind: "note", text, origin: "model-derived", privacyTier: "private",
    producer: { provider: "fixture", model: "fixture", version: "1", createdAt: "2026-01-01T00:00:00.000Z", promptSha256: "a".repeat(64) },
    targets: [], sourceRefs: [] };
  const db = new Database(join(home, "candidates.db"), { create: false });
  try {
    createModelReviewSchema(db);
    db.run("INSERT INTO model_review_seen VALUES (?)", [id]);
    db.run("INSERT INTO model_review_candidates VALUES (?, ?, ?, ?, 'pending', NULL)", [id, project, JSON.stringify(input), Date.now()]);
  } finally { db.close(); }
  return id;
}
