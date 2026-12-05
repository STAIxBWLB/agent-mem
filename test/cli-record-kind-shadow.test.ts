import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { runCli } from "../src/cli.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { loadAmemConfig } from "../src/memory/config.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

test("machine config accepts only numeric loopback origins and repositories cannot enable the shadow", () => {
  const f = hookFixture();
  const config = (settings: unknown) => JSON.stringify({ decide: settings });
  const file = join(f.base, "amem.config.json");
  try {
    mkdirSync(f.base);
    expect(loadAmemConfig(f.base).config.decide).toBeUndefined();
    for (const endpoint of [
      "http://localhost:8740", "http://127.0.0.1", "http://127.0.0.1:8740/",
      "http://127.0.0.1:8740?unsafe", "http://127.0.0.1:8740\n", "http://127.0.0.1:65536",
    ]) {
      writeFileSync(file, config({ recordKind: "shadow", endpoint }));
      expect(() => loadAmemConfig(f.base)).toThrow("decide.endpoint");
    }
    writeFileSync(file, config({ recordKind: "shadow", endpoint: "http://[::1]:8740" }));
    expect(loadAmemConfig(f.base).config.decide).toEqual({ recordKind: "shadow", endpoint: "http://[::1]:8740" });
    mkdirSync(join(f.cwd, ".amem"));
    writeFileSync(join(f.cwd, ".amem", "config"), config({ recordKind: "off" }));
    expect(() => loadAmemConfig(f.base, f.cwd)).toThrow('unknown key "decide"');
  } finally { f.close(); }
});

test("review commits every Record label locally first and counts a failed label", async () => {
  const f = hookFixture(), savedHome = process.env.AMEM_HOME;
  const env = { ...f.env, CLAUDECODE: undefined };
  const decisions = new Map<string, string>(), candidatesByDecision = new Map<string, string>();
  const labels: { id: string; label: string; status?: string }[] = [];
  let failId: string | undefined;
  const service = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const route = new URL(request.url).pathname;
    if (route === "/v1/systemone") {
      const ask = await request.json() as { state: string };
      const id = (decisions.size + 1).toString(16).padStart(32, "0");
      decisions.set(ask.state, id);
      return Response.json({ adec: { id, questionId: "amem.kind.v1", abstain: false, choice: "contract" } });
    }
    if (route !== "/v1/shadow/label") return new Response(null, { status: 404 });
    const { id, label } = await request.json() as { id: string; label: string };
    const db = new Database(join(f.base, "candidates.db"), { readonly: true });
    let status: string | undefined;
    try { status = (db.query("SELECT status FROM candidates WHERE id=?").get(candidatesByDecision.get(id)!) as { status: string } | null)?.status; }
    finally { db.close(); }
    labels.push({ id, label, status });
    return Response.json({ id, label }, { status: id === failId ? 503 : 200 });
  } });
  const records = [
    { kind: "fix", text: "Direct acceptance symptom -> Direct acceptance remedy", file: "accept" },
    { kind: "finding", text: "Direct rejection candidate", file: "reject" },
    { kind: "decision", text: "Confirmed rejection candidate", file: "decide-r" },
    { kind: "contract", text: "Confirmed acceptance candidate", file: "decide-a" },
    { kind: "finding", text: "Edit this candidate's text", file: "edit" },
    { kind: "decision", text: "Walk rejection candidate", file: "walk-r" },
    { kind: "contract", text: "Walk acceptance candidate", file: "walk-a" },
    { kind: "fix", text: "Walk edit fixture symptom -> Walk edit remedy", file: "walk-fix" },
  ] as const;
  try {
    process.env.AMEM_HOME = f.base;
    new MemoryStore({ memoryDir: f.base }).close();
    const capture = new CaptureStore({ memoryDir: f.base, project: f.project });
    try {
      for (const [index, record] of records.entries()) {
        const path = `src/${record.file}.ts`;
        capture.append({ project: f.project, agent: "claude", event: "Record", paths: [path],
          excerpt: `amem: ${record.kind} | ${path} | ${record.text}`, session: captureSessionKey(`record-${index}`), at: new Date(Date.now() + index).toISOString() });
      }
      capture.append({ project: f.project, agent: "claude", event: "Record", paths: ["src/private-fixture.ts"],
        excerpt: "amem: decision | src/private-fixture.ts | fixture-only screened phrase",
        session: captureSessionKey("record-withheld"), at: new Date().toISOString() });
    } finally { capture.close(); }
    writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({
      piiPatterns: ["fixture-only screened phrase"], decide: { recordKind: "shadow", endpoint: `http://127.0.0.1:${service.port}` },
    }));
    const cli = (args: string[]) => runCli(args, { cwd: f.cwd, env });
    await cli(["consolidate", "--json"]);
    expect(decisions.size).toBe(records.length);
    expect(decisions.has("fixture-only screened phrase")).toBe(false);
    const store = new CandidateStore({ memoryDir: f.base });
    const queue = new Map<string, string>();
    try {
      for (const candidate of store.list({ project: f.project })) {
        if (candidate.input.kind !== "memory") continue;
        const text = candidate.input.text;
        queue.set(text, candidate.id);
        candidatesByDecision.set(decisions.get(text)!, candidate.id);
      }
    } finally { store.close(); }
    expect(queue.size).toBe(records.length);
    const id = (i: number) => queue.get(records[i]!.text)!;
    const received = (i: number) => labels.find(label => label.id === decisions.get(records[i]!.text));
    failId = decisions.get(records[0].text);
    expect(JSON.parse(await cli(["review", "accept", id(0), "--json"]))).toMatchObject({ candidateId: id(0), shadowLabelFailed: 1 });
    expect(received(0)).toMatchObject({ label: "fix", status: "accepted" });
    expect(JSON.parse(await cli(["review", "accept", id(0), "--json"]))).toMatchObject({ alreadyAccepted: true });
    expect(labels).toHaveLength(1);
    await cli(["review", "reject", id(1)]);
    expect(received(1)).toMatchObject({ label: "rejected", status: "rejected" });
    await cli(["review", "decide", id(2), "reject"]);
    expect(received(2)).toBeUndefined();
    await cli(["review", "decide", id(2), "reject", "--confirm"]);
    expect(received(2)).toMatchObject({ label: "rejected", status: "rejected" });
    await cli(["review", "decide", id(3), "accept", "--confirm"]);
    expect(received(3)).toMatchObject({ label: "contract", status: "accepted" });

    const remaining = new CandidateStore({ memoryDir: f.base });
    let answers: string[];
    try {
      answers = remaining.list({ project: f.project, status: "pending" }).reverse().map(row => row.id === id(4) || row.id === id(7) ? "e" : row.id === id(5) ? "r" : "a");
    } finally { remaining.close(); }
    expect(answers).toHaveLength(4);
    const walked = await runCli(["review", "walk"], { cwd: f.cwd, env, stdinTTY: true, write() {},
      prompt: () => answers.shift() ?? "q", edit: () => "Independent reviewed note" });
    expect(walked).toContain("accepted 1, edited 2, rejected 1");
    expect(received(4)).toMatchObject({ label: "finding", status: "rejected" });
    expect(received(5)).toMatchObject({ label: "rejected", status: "rejected" });
    expect(received(6)).toMatchObject({ label: "contract", status: "accepted" });
    expect(received(7)).toMatchObject({ label: "fix", status: "rejected" });
    expect(labels).toHaveLength(records.length);
    const status = JSON.parse(await cli(["status", "--json"]));
    expect(status.recordKindShadow).toEqual({ mode: "shadow", lastRun: { sent: records.length, abstained: 0, failed: 0, skipped: 0 } });
    expect(labels).toHaveLength(records.length);
  } finally {
    service.stop(true);
    if (savedHome === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = savedHome;
    f.close();
  }
}, 20_000);
