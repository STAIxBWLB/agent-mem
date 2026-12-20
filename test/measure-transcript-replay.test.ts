import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { CaptureStore } from "../src/memory/capture.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

// #1091: the transcript budget harness read the project's first 1,000 rows in id order, so a summary stored
// after the 1,000th row looked lost. One fixture serves Stop and SessionEnd, and a deadline-heavy job crossed it.
const fixtures: ReturnType<typeof hookFixture>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });

function crowded() {
  const f = hookFixture(); fixtures.push(f);
  const store = new CaptureStore({ home: f.root, project: f.project });
  const digest = createHash("sha256").update("amem-session\0SessionEnd-40").digest("hex").slice(0, 16), marker = "summary SessionEnd-40";
  try {
    for (let index = 0; index < 1000; index++) store.append({ project: f.project, agent: "fixture", event: "SessionEnd", excerpt: "filler " + index });
    for (const event of ["Title", "Recap", "Compact"]) store.append({ project: f.project, agent: "fixture", event, excerpt: marker, session: digest });
  } finally { store.close(); }
  return { f, digest, marker };
}

test("#1091 the fixture's rows() returns rows stored after the first 1,000", () => {
  const { f, digest } = crowded();
  const rows = f.rows();
  expect(rows).toHaveLength(1003);
  expect(rows.filter(row => row.session === digest).map(row => row.event)).toEqual(["Title", "Recap", "Compact"]);
});

test("#1091 durable() and verifyReplay see all three summaries past the 1,000th row", async () => {
  const { durable, verifyReplay, summaryKey } = await import("../scripts/transcript-replay-read.ts");
  const { f, digest, marker } = crowded();
  const expected = new Set(["Title", "Recap", "Compact"].map(event => summaryKey({ event, excerpt: marker })));
  expect(durable(f, digest)).toEqual(expected);
  await verifyReplay(f, digest, expected);
});
