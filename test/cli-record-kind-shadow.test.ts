import { expect, spyOn, test } from "bun:test";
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

test("review commits every Record label locally before sending it", () => exerciseShadow("success"), 20_000);

const failures = ["direct503", "label503", "labelTimeout", "decisionTimeout"] as const;
test.each(failures)("Record shadow counts the transport failure at the right step: %s",
  mode => exerciseShadow(mode), 20_000);

async function exerciseShadow(mode: "success" | typeof failures[number]) {
  const f = hookFixture(), savedHome = process.env.AMEM_HOME;
  const env = { ...f.env, CLAUDECODE: undefined };
  const decisions = new Map<string, string>(), candidatesByDecision = new Map<string, string>();
  const labels: { id: string; label: string; status?: string }[] = [];
  const originalFetch = globalThis.fetch;
  const transport: (number | "timeout")[] = [];
  const collect = async (request: Request) => {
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
    return Response.json({ id, label });
  };
  // Real loopback and the abort deadline are covered in record-kind-shadow.test.ts.
  const endpoint = "http://127.0.0.1:8740";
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
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(init).toMatchObject({ redirect: "error", proxy: false });
      const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
      const url = new URL(request.url);
      expect(url.origin).toBe(endpoint);
      const body = JSON.parse(String(init?.body));
      const target = mode === "direct503" ? records[0] : records[7];
      const fail = mode === "decisionTimeout"
        ? url.pathname === "/v1/systemone" && body.state === target.text
        : url.pathname === "/v1/shadow/label" && body.id === decisions.get(target.text);
      const reply = await collect(request);
      if (mode === "success" || !fail) return reply;
      if (mode === "direct503" || mode === "label503") {
        transport.push(503);
        return new Response(null, { status: 503 });
      }
      const signal = init!.signal!;
      return new Promise<never>((_resolve, reject) => {
        const abort = () => {
          transport.push("timeout");
          reject(signal.reason);
        };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    }, { preconnect: originalFetch.preconnect });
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
      piiPatterns: ["fixture-only screened phrase"], decide: { recordKind: "shadow", endpoint },
    }));
    const cli = (args: string[]) => runCli(args, { cwd: f.cwd, env });
    // The shadow stops asking after 1500 ms by performance.now, so on a slow machine the counts would depend on its speed (#1191).
    // Lock retries wait on the same clock: no other store of this home may be open here. The 250 ms call timeout stays real.
    const clock = spyOn(performance, "now").mockReturnValue(performance.now());
    try {
      await cli(["consolidate", "--json"]);
      expect(clock.mock.calls.length).toBeGreaterThanOrEqual(records.length);
    } finally { clock.mockRestore(); }
    const failed = mode === "decisionTimeout" ? 1 : 0;
    const expectedStatus = { mode: "shadow", lastRun: { sent: records.length - failed, abstained: 0, failed, skipped: 0 } };
    const status = async () => JSON.parse(await cli(["status", "--json"])).recordKindShadow;
    expect(await status()).toEqual(expectedStatus);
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
    const accepted = JSON.parse(await cli(["review", "accept", id(0), "--json"]));
    expect(accepted.candidateId).toBe(id(0));
    expect(accepted.shadowLabelFailed).toBe(mode === "direct503" ? 1 : undefined);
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
    const warning = mode === "label503" || mode === "labelTimeout"
      ? "\n1 record-kind shadow label failed. Check that adec is running at decide.endpoint. Run amem status for the last run." : "";
    expect(walked).toBe("accepted 1, edited 2, rejected 1, skipped 0, failed 0" + warning);
    expect(received(4)).toMatchObject({ label: "finding", status: "rejected" });
    expect(received(5)).toMatchObject({ label: "rejected", status: "rejected" });
    expect(received(6)).toMatchObject({ label: "contract", status: "accepted" });
    if (mode === "decisionTimeout") {
      expect(received(7)).toBeUndefined();
      const local = new CandidateStore({ memoryDir: f.base });
      try { expect(local.get(id(7), f.project)?.status).toBe("rejected"); }
      finally { local.close(); }
    } else expect(received(7)).toMatchObject({ label: "fix", status: "rejected" });
    expect(transport).toEqual(mode === "success" ? [] : [mode.endsWith("503") ? 503 : "timeout"]);
    expect(labels).toHaveLength(records.length - failed);
    expect(await status()).toEqual(expectedStatus);
    expect(labels).toHaveLength(records.length - failed);
  } finally {
    globalThis.fetch = originalFetch;
    if (savedHome === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = savedHome;
    f.close();
  }
}
