import "./home.ts";
import { expect, test } from "bun:test";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordKindShadow, postRecordKindLabel, readRecordKindShadowStatus, type RecordKindShadowFetcher } from "../src/memory/record-kind-shadow.ts";

const settings = { recordKind: "shadow" as const, endpoint: "http://127.0.0.1:8740" };
const candidate = (value: number) => value.toString(16).padStart(64, "0");
const decision = (id: string, choice: string | null = "finding", error?: string) => Response.json({
  answers: { decision: { type: "choice", choice, probabilities: choice ? { [choice]: 1 } : {}, confidence: choice ? 1 : 0 } },
  adec: { id, questionId: "amem.kind.v1", choice, abstain: choice === null, reason: choice ? "ok" : "low_margin", ...(error ? { error } : {}) },
});
function home() { return mkdtempSync(join(tmpdir(), "amem-record-kind-shadow-")); }

test("question has only record text, current kind and the five choices; sidecar stores only decision ids and recorded kinds", async () => {
  const base = home(), calls: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
  const fetcher: RecordKindShadowFetcher = async (input, init) => {
    const url = String(input), body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url, init: init!, body });
    return url.endsWith("/v1/shadow/label") ? Response.json({ id: body.id, label: body.label }) : decision(candidate(99).slice(0, 32));
  };
  try {
    const observer = recordKindShadow(base, settings, fetcher)!;
    await observer.observe(candidate(1), { kind: "fix", text: "Repair the named source" });
    await observer.observe(candidate(2), { kind: "decision", text: "한글 Jamo ㄱ" });
    observer.finish();
    expect(calls).toHaveLength(2);
    expect((JSON.parse(String(calls[1]!.init.body)).adec as Record<string, unknown>).tags).toEqual(["ko"]);
    expect(calls[0]!.url).toBe("http://127.0.0.1:8740/v1/systemone");
    expect(calls[0]!.init).toMatchObject({ method: "POST", redirect: "error", proxy: false });
    const body = calls[0]!.body, adec = body.adec as Record<string, unknown>;
    const question = (body.questions as Record<string, unknown>).decision as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["adec", "questions", "state"]);
    expect(body.state).toBe("Repair the named source");
    expect(adec).toEqual({ questionId: "amem.kind.v1", current: "fix" });
    const english = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect((english.adec as Record<string, unknown>).tags).toBeUndefined();
    expect(question.type).toBe("choice");
    expect(Object.keys(question.criteria as object).sort()).toEqual(["contract", "decision", "fail", "finding", "fix"]);
    expect(JSON.stringify(body)).not.toMatch(/anchor|path|project|peer|session|machine/i);

    const directory = join(base, ".record-kind-shadow"), files = readdirSync(directory);
    expect(files.sort()).toEqual([candidate(1) + ".json", candidate(2) + ".json", "status.json"]);
    const saved = readFileSync(join(directory, candidate(1) + ".json"), "utf8");
    expect(JSON.parse(saved)).toEqual({ decisionId: candidate(99).slice(0, 32), kind: "fix" });
    expect(lstatSync(join(directory, candidate(1) + ".json")).mode & 0o777).toBe(0o600);
    expect(lstatSync(directory).mode & 0o777).toBe(0o700);
    expect(readRecordKindShadowStatus(base, true)).toMatchObject({ lastRun: { sent: 2, abstained: 0, failed: 0, skipped: 0 } });
    expect(await postRecordKindLabel(base, settings, candidate(1), "accepted", fetcher)).toBe(true);
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ id: candidate(99).slice(0, 32), label: "fix" });
    expect(await postRecordKindLabel(base, settings, candidate(1), "accepted", fetcher)).toBeUndefined();
    expect(calls).toHaveLength(3);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("off, malformed endpoints and no associations never call fetch", async () => {
  const base = home(); let calls = 0;
  const fetcher = async () => { calls++; throw new Error("must not call"); };
  try {
    expect(recordKindShadow(base, {}, fetcher)).toBeUndefined();
    expect(recordKindShadow(base, { recordKind: "off" }, fetcher)).toBeUndefined();
    expect(recordKindShadow(base, { ...settings, endpoint: "http://localhost:8740" }, fetcher)).toBeUndefined();
    expect(recordKindShadow(base, { ...settings, endpoint: "http://127.0.0.1:8740/path" }, fetcher)).toBeUndefined();
    expect(readRecordKindShadowStatus(base, false)).toEqual({ mode: "off" });
    expect(await postRecordKindLabel(base, settings, candidate(2), "rejected", fetcher)).toBeUndefined();
    expect(calls).toBe(0);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("request cap and run wall cap count later records as skipped", async () => {
  const base = home(); let calls = 0, clock = 100;
  const fetcher: RecordKindShadowFetcher = async () => { calls++; return decision((calls + 100).toString(16).padStart(32, "0")); };
  try {
    const observer = recordKindShadow(base, settings, fetcher, () => clock)!;
    for (let index = 1; index <= 9; index++) await observer.observe(candidate(index), { kind: "decision", text: "safe" });
    clock += 1501;
    await observer.observe(candidate(10), { kind: "decision", text: "safe" });
    observer.finish();
    expect(calls).toBe(8);
    expect(readRecordKindShadowStatus(base, true)).toMatchObject({ lastRun: { sent: 8, abstained: 0, failed: 0, skipped: 2 } });
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("wall cap stops before the per-run call cap", async () => {
  const base = home(); let calls = 0, clock = 1000;
  const fetcher: RecordKindShadowFetcher = async () => { calls++; clock += 400; return decision((calls + 200).toString(16).padStart(32, "0")); };
  try {
    const observer = recordKindShadow(base, settings, fetcher, () => clock)!;
    for (let index = 1; index <= 6; index++) await observer.observe(candidate(index), { kind: "decision", text: "bounded" });
    observer.finish();
    expect(calls).toBe(4);
    expect(readRecordKindShadowStatus(base, true)).toMatchObject({ lastRun: { sent: 4, skipped: 2, failed: 0 } });
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("each network attempt has one 250ms abort signal and is never retried", async () => {
  const base = home(); let calls = 0;
  const fetcher: RecordKindShadowFetcher = async (_input, init) => {
    calls++;
    await new Promise<never>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timed out")), { once: true }));
    throw new Error("unreachable");
  };
  try {
    const observer = recordKindShadow(base, settings, fetcher)!;
    await observer.observe(candidate(1), { kind: "decision", text: "bounded" });
    observer.finish();
    expect(calls).toBe(1);
    expect(readRecordKindShadowStatus(base, true)).toMatchObject({ lastRun: { failed: 1, sent: 0 } });
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("abstention and network failure are counted and label failure is one-shot", async () => {
  const base = home(); let calls = 0;
  const fetcher: RecordKindShadowFetcher = async (input, init) => {
    calls++;
    if (String(input).endsWith("/v1/shadow/label")) throw new Error("offline label");
    return calls === 1 ? decision(candidate(90).slice(0, 32), null) : decision(candidate(91).slice(0, 32), "finding", "provider error");
  };
  try {
    const observer = recordKindShadow(base, settings, fetcher)!;
    await expect(observer.observe(candidate(1), { kind: "contract", text: "one" })).resolves.toBeUndefined();
    await expect(observer.observe(candidate(2), { kind: "contract", text: "two" })).resolves.toBeUndefined();
    observer.finish();
    expect(readRecordKindShadowStatus(base, true)).toMatchObject({ lastRun: { sent: 0, abstained: 1, failed: 1, skipped: 0 } });
    expect(await postRecordKindLabel(base, settings, candidate(1), "rejected", fetcher)).toBe(false);
    expect(await postRecordKindLabel(base, settings, candidate(1), "rejected", fetcher)).toBeUndefined();
    expect(calls).toBe(3);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("Bun fetch reaches the numeric loopback listener directly with proxy variables set", async () => {
  let received = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    received++;
    const body = await request.json() as Record<string, unknown>;
    expect(body.state).toBe("loopback");
    return decision(candidate(92).slice(0, 32));
  } });
  const base = home(), prior = { http: process.env.HTTP_PROXY, https: process.env.HTTPS_PROXY, no: process.env.NO_PROXY, lower: process.env.no_proxy };
  process.env.HTTP_PROXY = "http://127.0.0.1:1"; process.env.HTTPS_PROXY = "http://127.0.0.1:1";
  process.env.NO_PROXY = ""; process.env.no_proxy = "";
  try {
    const observer = recordKindShadow(base, { recordKind: "shadow", endpoint: "http://127.0.0.1:" + server.port });
    expect(observer).toBeDefined();
    await observer!.observe(candidate(1), { kind: "finding", text: "loopback" });
    observer!.finish();
    expect(received).toBe(1);
    expect(readRecordKindShadowStatus(base, true)).toMatchObject({ lastRun: { sent: 1, failed: 0 } });
  } finally {
    server.stop(true); rmSync(base, { recursive: true, force: true });
    if (prior.http === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = prior.http;
    if (prior.https === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = prior.https;
    if (prior.no === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = prior.no;
    if (prior.lower === undefined) delete process.env.no_proxy; else process.env.no_proxy = prior.lower;
  }
});

test("sidecar rejects a symlink", async () => {
  const base = home();
  try {
    writeFileSync(join(base, "target"), "not a sidecar", { mode: 0o600 });
    symlinkSync(join(base, "target"), join(base, ".record-kind-shadow"));
    let calls = 0;
    const observer = recordKindShadow(base, settings, async () => { calls++; return Response.json({}); });
    expect(observer).toBeDefined();
    await observer!.observe(candidate(1), { kind: "decision", text: "safe" });
    observer!.finish();
    expect(calls).toBe(0);
    expect(readFileSync(join(base, "target"), "utf8")).toBe("not a sidecar");
    expect(readRecordKindShadowStatus(base, true).lastRun).toBeUndefined();
  } finally { rmSync(base, { recursive: true, force: true }); }
});
