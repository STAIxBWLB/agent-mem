import { expect, test } from "bun:test";
import { createStandalonePolicy, screenDoctorRead, type StandalonePolicyOptions } from "../src/memory/policy.ts";
import { DENY_NAMES, DENY_SEGMENTS } from "../src/memory/platform.ts";
import { looksSecret } from "../src/memory/screen.ts";

test("repeated prose tokens retain full path screening and fresh host decisions", async () => {
  let calls = 0;
  const policy = createStandalonePolicy({ denyPaths: ["hidden.ts"], host: { screen: async () => ++calls === 1 } });
  const prose = "ordinary fixture context ".repeat(70);
  const publicRow = { excerpt: `${prose}public.ts public.ts` };
  expect(await policy.screen(publicRow)).toBe(true);
  expect(await policy.screen(publicRow)).toBe(false);
  expect(calls).toBe(2);
  expect(await policy.screen({ excerpt: `${prose}hidden.ts hidden.ts` })).toBe(false);
  expect(calls).toBe(2); // Standalone refusal still precedes the host, even after many repeated tokens.
});

test("standalone policy allows public JSON scalars, capture and work metadata with explicit false privacy flags", async () => {
  const policy = createStandalonePolicy();
  for (const value of [null, true, false, 0, "public lesson", { private: false, pii: false, privateTurn: false, title: "Public contract", about: ["path:src/main.ts"] },
    { project: "repo-key", agent: "codex", event: "tool", tool: "read", paths: ["src/main.ts"], status: "ok", excerpt: "public detail" },
    { list: "release", fields: { task: "check", status: "doing", attempts: 2, detail: null } }]) expect(await policy.screen(value)).toBe(true);
});

test("standalone policy screens complete nested metadata and key-value pairs for secrets and private flags", async () => {
  const policy = createStandalonePolicy();
  for (const value of [{ nested: { api_key: "sensitivevalue123" } }, { title: "safe", about: ["ghp_" + "a".repeat(35)] },
    { source: { note: "-----BEGIN RSA PRIVATE KEY-----" } }, { private: true }, { metadata: { pii: true } }, { privateTurn: true },
    { private_turn: true }, { private: "unknown" }]) expect(await policy.screen(value)).toBe(false);
});

test("standalone policy default PII applies to titles, paths, keys and deeply nested metadata", async () => {
  const policy = createStandalonePolicy();
  for (const value of [{ title: "contact person@example.invalid" }, { paths: ["notes/person@example.invalid.md"] },
    { metadata: { identity: "900101-1234567" } }, { "123-45-6789": "record" }, { nested: [{ message: "Person <person@example.invalid>" }] }]) expect(await policy.screen(value)).toBe(false);
});

test("standalone policy reuses default deny paths across slash, backslash, case and dot segments", async () => {
  const policy = createStandalonePolicy();
  for (const value of [{ paths: [".env"] }, { about: ["path:.agenthub/state/hub.db"] }, { excerpt: "read .agenthub/archive/old.json" },
    { path: "C:\\project\\.AGENTHUB\\STATE\\hub.db" }, { path: "repo/public/../.env" }, { paths: [".ＧＩＴ/../.env"] },
    { detail: "The file CREDENTIALS.JSON contains a record" }]) expect(await policy.screen(value)).toBe(false);
});

test("standalone custom deny and PII patterns are bounded literals, copied at creation", async () => {
  const denyPaths = ["private folder/records"], piiPatterns = ["sensitive.*literal"];
  const policy = createStandalonePolicy({ denyPaths, piiPatterns });
  denyPaths[0] = "different"; piiPatterns[0] = "different";
  expect(await policy.screen({ about: ["path:PRIVATE FOLDER\\RECORDS\\row.md"] })).toBe(false);
  expect(await policy.screen({ title: "SENSITIVE.*LITERAL" })).toBe(false);
  expect(await policy.screen({ title: "sensitive anything literal" })).toBe(true);
  for (const options of [{ piiPatterns: [" "] }, { denyPaths: [""] }, { piiPatterns: Array.from({ length: 65 }, () => "x") },
    { piiPatterns: ["x".repeat(257)] }, { piiPatterns: [/unsafe/] }, { unknown: true }]) {
    expect(() => createStandalonePolicy(options as never)).toThrow();
  }
});

test("standalone host policy can only narrow default allow and receives a detached complete snapshot", async () => {
  const input = { title: "public", nested: { value: "detail" } }, seen: unknown[] = [];
  const policy = createStandalonePolicy({ host: { screen: async value => { seen.push(value); (value as typeof input).nested.value = "host changed"; return true; } } });
  expect(await policy.screen(input)).toBe(true); expect(input.nested.value).toBe("detail");
  expect(seen).toHaveLength(1); expect(seen[0]).not.toBe(input);
  expect(await policy.screen({ private: true })).toBe(false); expect(seen).toHaveLength(1);
  for (const screen of [async () => false, async () => { throw new Error("host refusal"); }, async () => "true", async () => undefined]) {
    expect(await createStandalonePolicy({ host: { screen } } as never).screen(input)).toBe(false);
  }
});

test("standalone policy refuses malformed objects without invoking accessors or serialization hooks", async () => {
  const policy = createStandalonePolicy(), cyclic: { self?: unknown } = {}; cyclic.self = cyclic;
  let invoked = 0;
  const accessor = Object.defineProperty({}, "text", { enumerable: true, get() { invoked++; return "public"; } });
  const serializer = { toJSON() { invoked++; return { title: "public" }; } };
  for (const value of [undefined, NaN, Infinity, 1n, () => "public", Symbol("value"), new Date(), new Map(), cyclic, accessor, serializer,
    { text: undefined }, Object.assign({ title: "public" }, { [Symbol("hidden")]: "private" }), new Proxy({}, { ownKeys() { throw new Error("unknown shape"); } })]) expect(await policy.screen(value)).toBe(false);
  expect(invoked).toBe(0);
});

test("standalone policy refuses oversized or deeply nested complete values rather than truncating them", async () => {
  const policy = createStandalonePolicy();
  let deep: unknown = "public"; for (let i = 0; i < 18; i++) deep = { nested: deep };
  expect(await policy.screen(deep)).toBe(false);
  expect(await policy.screen({ text: "가".repeat(6000) })).toBe(false);
  expect(await policy.screen(Array.from({ length: 5000 }, () => null))).toBe(false);
  expect(await policy.screen({ chunks: Array.from({ length: 20 }, () => "x".repeat(16_000)) })).toBe(false);
});

test("repeated text checks preserve fresh structure, bounds, split secrets and host decisions", async () => {
  let allow = true, calls = 0;
  const policy = createStandalonePolicy({ host: { async screen() { calls++; return allow; } } });
  const input: Record<string, unknown> = { text: "public detail", private: false };
  expect(await policy.screen(input)).toBe(true);
  expect(await policy.screen(input)).toBe(true);
  allow = false;
  expect(await policy.screen(input)).toBe(false); expect(calls).toBe(3);
  allow = true;
  input.private = true;
  expect(await policy.screen(input)).toBe(false); expect(calls).toBe(3);
  input.private = false; input.text = "person@example.invalid";
  expect(await policy.screen(input)).toBe(false);
  let invoked = 0;
  expect(await policy.screen(Object.defineProperty({}, "text", { enumerable: true, get() { invoked++; return "public detail"; } }))).toBe(false);
  expect(invoked).toBe(0);
  expect(await policy.screen({ chunks: Array.from({ length: 4096 }, () => "public detail") })).toBe(false);
  expect(await policy.screen({ api_key: "sensitivevalue123" })).toBe(false);
  expect(await policy.screen(input)).toBe(false);
});

test("text-check cache eviction and policy instances preserve exact standalone verdicts", async () => {
  const plain = createStandalonePolicy(), restricted = createStandalonePolicy({ piiPatterns: ["public detail"], denyPaths: ["src/private"] });
  const samples = ["public detail", "src/private/row.ts", "person@example.invalid", "repo/public/../.env", "safe note"];
  for (const policy of [plain, restricted]) {
    const expected = samples.map(text => policy.screenStandalone({ text }));
    // Cross entry-count and text-byte ceilings separately.
    for (const detail of ["", "detail ".repeat(100)]) for (let i = 0; i < 700; i++) expect(policy.screenStandalone({ text: `public observation ${i} ${detail}` })).toBe(true);
    expect(samples.map(text => policy.screenStandalone({ text }))).toEqual(expected);
  }
  expect(plain.screenStandalone({ text: "public detail" })).toBe(true);
  expect(restricted.screenStandalone({ text: "public detail" })).toBe(false);
  expect(restricted.screenStandalone({ text: "src/private/row.ts" })).toBe(false);
});

test("cached text observes host changes to the exported default deny lists", async () => {
  const policy = createStandalonePolicy(), input = { paths: ["src/private/row.md"] };
  expect(policy.screenStandalone(input)).toBe(true);
  DENY_NAMES.push("^row[.]md$");
  try { expect(policy.screenStandalone(input)).toBe(false); }
  finally { DENY_NAMES.pop(); }
  expect(policy.screenStandalone(input)).toBe(true);
  DENY_SEGMENTS.push("src/private");
  try { expect(policy.screenStandalone(input)).toBe(false); }
  finally { DENY_SEGMENTS.pop(); }
  expect(policy.screenStandalone(input)).toBe(true);
});

// #1052: the marked doctor's report screen and the policy's own string check must give the same verdict for the same input, so the
// table runs each row through both. `policy` is the policy path's verdict, with a per-string overrun in its own class because the
// snapshot refuses that text for its size and never for its content; `doctor` is the cause the marked doctor reports.
const DOCTOR_TEXT = 16 * 1024, DOCTOR_CAP = 256 * 1024;
const padded = (bytes: number, tail = "") => "a".repeat(Math.max(0, bytes - Buffer.byteLength(tail))) + tail;
const pattern = { piiPatterns: ["synthetic-pattern-1052"] }, denial = { denyPaths: ["synthetic-denied-tree"] };
const CLEAN_PAYLOAD = { schema: "amem.doctor/v1", status: "ok" } as const;
const ROWS: { name: string; text: string; options?: StandalonePolicyOptions; policy: string; doctor: string }[] = [
  { name: "clean short", text: "ordinary local note", policy: "ok", doctor: "ok" },
  { name: "secret", text: `token sk-${"a".repeat(24)}`, policy: "secret", doctor: "secret" },
  { name: "quote-split secret", text: `sk-"${"a".repeat(26)}`, policy: "secret", doctor: "secret" },
  { name: "default pattern", text: "contact person@example.invalid", policy: "personal-data", doctor: "personal-data" },
  { name: "configured pattern", text: "value synthetic-pattern-1052 here", options: pattern, policy: "personal-data", doctor: "personal-data" },
  { name: "default deny path", text: "read .agenthub/state/hub.db", policy: "deny-path", doctor: "deny-path" },
  { name: "configured deny path", text: "read synthetic-denied-tree/x", options: denial, policy: "deny-path", doctor: "deny-path" },
  { name: "clean at the per-string bound", text: padded(DOCTOR_TEXT), policy: "ok", doctor: "ok" },
  { name: "clean past the per-string bound", text: padded(DOCTOR_TEXT + 1), policy: "bound", doctor: "ok" },
  { name: "clean at the cap", text: padded(DOCTOR_CAP), policy: "bound", doctor: "ok" },
  { name: "clean past the cap", text: padded(DOCTOR_CAP + 1), policy: "bound", doctor: "report_too_large" },
  { name: "secret past the per-string bound", text: padded(DOCTOR_TEXT + 1, ` sk-${"b".repeat(24)}`), policy: "bound", doctor: "secret" },
  { name: "configured pattern past the per-string bound", text: padded(DOCTOR_TEXT + 1, " synthetic-pattern-1052"), options: pattern, policy: "bound", doctor: "personal-data" },
  { name: "deny path past the per-string bound", text: padded(DOCTOR_TEXT + 1, " .agenthub/state/hub.db"), policy: "bound", doctor: "deny-path" },
];

test("#1052: the marked doctor's report screen agrees with the policy's own string check", () => {
  for (const row of ROWS) {
    const result = createStandalonePolicy(row.options).inspectStandalone(row.text);
    const policy = result.ok ? "ok" : Buffer.byteLength(row.text) > DOCTOR_TEXT ? "bound" : result.category;
    expect([row.name, policy]).toEqual([row.name, row.policy]);
    // The doctor hands a small clean payload and the exact rendering to one screen, so the row's text is the report, not the payload.
    expect([row.name, screenDoctorRead(CLEAN_PAYLOAD, row.text, row.options ?? {}) ?? "ok"]).toEqual([row.name, row.doctor]);
  }
});

test("#1052: a payload's flag keys, its size and its content are classified without letting a bound hide a flag", () => {
  const overNodes = () => ({ schema: "amem.doctor/v1", groups: [0, 1].map(g => Array.from({ length: 2100 }, (_, i) => `${g}${String(i).padStart(7, "0")}`)) });
  const wrap = (inner: unknown, layers: number) => { let value = inner; for (let i = 0; i < layers; i++) value = { context: value }; return value; };
  const nest = (inner: unknown, layers: number) => { let value = inner; for (let i = 0; i < layers; i++) value = [value]; return value; };
  const payloads: { name: string; payload: unknown; doctor: string }[] = [
    { name: "clean payload", payload: { status: "ok", groups: ["pending"] }, doctor: "ok" },
    { name: "explicit false flag", payload: { private: false, pii: false, status: "ok" }, doctor: "ok" },
    { name: "secret in the payload", payload: { note: `sk-${"a".repeat(24)}` }, doctor: "secret" },
    { name: "flag alone", payload: { private: true }, doctor: "private-or-invalid" },
    // A flag past the depth bound is still a content refusal: that bound is the snapshot's way to give up copying, never a licence to hide a key.
    { name: "flag below the depth bound", payload: wrap({ private: true }, 17), doctor: "private-or-invalid" },
    { name: "flag far below the depth bound", payload: wrap({ private: true }, 40), doctor: "private-or-invalid" },
    { name: "flag inside nested arrays", payload: nest({ private: true }, 17), doctor: "private-or-invalid" },
    { name: "no flag below the depth bound", payload: wrap({ status: "ok" }, 17), doctor: "report_too_large" },
    { name: "no flag far below the depth bound", payload: wrap({ status: "ok" }, 40), doctor: "report_too_large" },
    { name: "no flag inside nested arrays", payload: nest({ status: "ok" }, 17), doctor: "report_too_large" },
    { name: "explicit false flag below the depth bound", payload: wrap({ private: false }, 17), doctor: "report_too_large" },
    // The #1048 CLI case puts the flag after the node overrun, so a first-error-only answer would misclassify it.
    { name: "flag after a node overrun", payload: { ...overNodes(), private: true }, doctor: "private-or-invalid" },
    { name: "false flag with a size-only overrun", payload: { ...overNodes(), private: false, status: "ok" }, doctor: "report_too_large" },
    // The real report overflows one long `examples` array, so a long array is a size refusal and not a shape one.
    { name: "array past the node bound", payload: { schema: "amem.doctor/v1", examples: Array.from({ length: 4100 }, (_, i) => String(i).padStart(8, "0")) }, doctor: "report_too_large" },
    { name: "flag after an array overrun", payload: { schema: "amem.doctor/v1", examples: Array.from({ length: 4100 }, (_, i) => String(i).padStart(8, "0")), private: true }, doctor: "private-or-invalid" },
    { name: "key-only overflow past the node bound", payload: Object.fromEntries(Array.from({ length: 4100 }, (_, i) => [`k${i}`, 0])), doctor: "report_too_large" },
    { name: "a key past the string bound", payload: { ["k".repeat(DOCTOR_TEXT + 1)]: 0 }, doctor: "report_too_large" },
    { name: "keys past the byte bound", payload: Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`k${i}`.padEnd(5000, "k"), 0])), doctor: "report_too_large" },
  ];
  for (const row of payloads) expect([row.name, screenDoctorRead(row.payload, "Doctor report.", {}) ?? "ok"]).toEqual([row.name, row.doctor]);
});

test("#1052: the screen this replaced reached the same content verdict for every row", () => {
  // The #1048 composition in src/cli.ts, kept as the oracle the table was first run against. It classified a large report's content
  // as withheld without naming the class (declinesPersonal answers a boolean), and refused a flag key through the policy snapshot.
  const base = (row: (typeof ROWS)[number]): string => {
    const policy = createStandalonePolicy(row.options), bytes = Buffer.byteLength(row.text, "utf8");
    if (bytes <= DOCTOR_TEXT) { const result = policy.inspectStandalone(row.text); return result.ok ? "ok" : result.category; }
    if (bytes > DOCTOR_CAP) return "report_too_large";
    const unquoted = row.text.replace(/["']/g, "");
    if (looksSecret(row.text) || (unquoted !== row.text && looksSecret(unquoted))) return "secret";
    return policy.declinesPersonal(row.text) ? "withheld" : "ok";
  }, coarse = (verdict: string) => verdict === "ok" || verdict === "report_too_large" ? verdict : "withheld";
  for (const row of ROWS) expect([row.name, coarse(base(row))]).toEqual([row.name, coarse(row.doctor)]);
});
