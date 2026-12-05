import type { Database } from "bun:sqlite";

export const MODEL_REVIEW_TABLE = "model_review_candidates";

export function createModelReviewSchema(db: Database): void {
  db.run("CREATE TABLE IF NOT EXISTS model_review_candidates (id TEXT PRIMARY KEY, project TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL, note_id TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS model_review_seen (id TEXT PRIMARY KEY)");
}
