import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stageHookCapture } from "../src/hook-spool.ts";
import { toolCaptureExcerpt, toolInputFields, toolInputLine } from "../src/memory/tool-excerpt.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

const fixtures: ReturnType<typeof hookFixture>[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.close(); });
function fixture() { const value = hookFixture(); fixtures.push(value); return value; }
function pending(f: ReturnType<typeof hookFixture>) {
  const root = join(f.base, "hook-spool");
  return [root, join(root, ".capacity")].flatMap(dir => existsSync(dir) ? readdirSync(dir)
    .filter(name => /^hook-.*\.json$/.test(name)).map(name => ({ name, value: JSON.parse(readFileSync(join(dir, name), "utf8")) as { capture: { excerpt: string } } })) : []);
}

test("tool input line has fixed known-key order, sorted remaining values and excludes bulk fields", () => {
  expect(toolInputLine({ subject: "subject", unknown_z: "z", query: "query", pattern: "pattern", url: "url", description: "description",
    prompt: "prompt", skill: "skill", command: "command", unknown_a: "a", content: "bulk content", old_string: "old", new_string: "new", edits: "bulk edits" }))
    .toBe("command | pattern | query | url | description | prompt | skill | subject | a | z");
});

test("tool input values and full line clip on UTF-8 boundaries", () => {
  const line = toolInputLine({ command: "é".repeat(400), query: "tail" });
  expect(line).toBe("é".repeat(256)); expect(Buffer.byteLength(line)).toBe(512);
  expect(() => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(line))).not.toThrow();
});

test("tool events prepend input before old content while other events keep their old excerpt", async () => {
  const f = fixture(), options = { cwd: f.cwd, base: f.base };
  const bash = await stageHookCapture("PostToolUse", { cwd: f.cwd, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "echo hello" }, tool_response: "hello" }, options);
  expect(bash).toBeDefined(); expect(pending(f).find(row => row.name === bash!.name)!.value.capture.excerpt).toBe("echo hello\nhello");
  const pre = await stageHookCapture("PreToolUse", { cwd: f.cwd, hook_event_name: "PreToolUse", tool_input: { command: "git status" } }, options);
  expect(pre).toBeDefined(); expect(pending(f).find(row => row.name === pre!.name)!.value.capture.excerpt).toBe("git status");
  const failure = await stageHookCapture("PostToolUseFailure", { cwd: f.cwd, hook_event_name: "PostToolUseFailure", tool_input: { command: "make check" }, error: { message: "failed" }, tool_response: "ignored" }, options);
  expect(failure).toBeDefined(); expect(pending(f).find(row => row.name === failure!.name)!.value.capture.excerpt).toBe("make check\n{\"message\":\"failed\"}");
  const edit = await stageHookCapture("PostToolUse", { cwd: f.cwd, tool_name: "Edit", tool_input: { file_path: "src/edit.ts", old_string: "old-body-marker", new_string: "new-body-marker" }, tool_response: "edit done" }, options);
  expect(edit).toBeDefined(); expect(pending(f).find(row => row.name === edit!.name)!.value.capture.excerpt).toBe("src/edit.ts\nedit done");
  const prompt = await stageHookCapture("UserPromptSubmit", { cwd: f.cwd, hook_event_name: "UserPromptSubmit", prompt: "ordinary prompt", tool_input: { command: "not included" } }, options);
  expect(prompt).toBeDefined(); expect(pending(f).find(row => row.name === prompt!.name)!.value.capture.excerpt).toBe("ordinary prompt");
});

test("tool excerpt obeys the 2,000-byte and configured lower UTF-8 bounds", async () => {
  const f = fixture(), options = { cwd: f.cwd, base: f.base };
  const full = await stageHookCapture("PostToolUse", { cwd: f.cwd, tool_input: { command: "run" }, tool_response: "x".repeat(3000) }, options);
  expect(full).toBeDefined();
  const defaultExcerpt = pending(f).find(row => row.name === full!.name)!.value.capture.excerpt;
  expect(Buffer.byteLength(defaultExcerpt)).toBe(2000);
  expect(() => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(defaultExcerpt))).not.toThrow();

  mkdirSync(f.base, { recursive: true });
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ excerptBytes: 31 }));
  const capped = await stageHookCapture("PostToolUse", { cwd: f.cwd, tool_input: { command: "run" }, tool_response: "界".repeat(1000) }, options);
  expect(capped).toBeDefined();
  const excerpt = pending(f).find(row => row.name === capped!.name)!.value.capture.excerpt;
  expect(Buffer.byteLength(excerpt)).toBe(31);
  expect(() => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(excerpt))).not.toThrow();
});

test("raw and combined tool text screens drop the whole row instead of storing a redaction sentinel", async () => {
  const f = fixture(); mkdirSync(f.base, { recursive: true });
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["private-codename"] }));
  const options = { cwd: f.cwd, base: f.base };
  expect(await stageHookCapture("PostToolUse", { cwd: f.cwd, tool_input: { command: `curl ${"sk-" + "synthetic".repeat(8)}` } }, options)).toBeUndefined();
  expect(await stageHookCapture("PostToolUse", { cwd: f.cwd, tool_input: { query: "private-codename lookup" } }, options)).toBeUndefined();
  // The configured literal is only present after the deterministic value join.
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["alpha | omega"] }));
  expect(await stageHookCapture("PostToolUse", { cwd: f.cwd, tool_input: { command: "alpha", query: "omega" } }, options)).toBeUndefined();
  // Neither raw field is secret by itself; the joined final excerpt is.
  expect(await stageHookCapture("PostToolUse", { cwd: f.cwd, tool_input: { command: "password:" }, tool_response: "abcdefghijk" }, options)).toBeUndefined();
  expect(pending(f)).toEqual([]);
});

test("private spans are stripped from each value before clipping and from old content", async () => {
  const f = fixture(), hidden = "private-plan-".repeat(100);
  const staged = await stageHookCapture("PostToolUse", { cwd: f.cwd, tool_input: { command: `prefix <private>${hidden}</private> suffix` },
    tool_response: `response <private/>${hidden}</private> tail` }, { cwd: f.cwd, base: f.base });
  expect(staged).toBeDefined();
  const excerpt = pending(f).find(row => row.name === staged!.name)!.value.capture.excerpt;
  expect(excerpt).toContain("prefix  suffix\nresponse "); expect(excerpt).toContain(" tail");
  expect(excerpt).not.toContain("private-plan-"); expect(excerpt).not.toContain("<private");
});

test("the normalizer retains its configured screen if policy tightens after the envelope screen", async () => {
  const f = fixture(); mkdirSync(f.base, { recursive: true });
  const clone = globalThis.structuredClone;
  const change = spyOn(globalThis, "structuredClone").mockImplementation(((...args: Parameters<typeof clone>) => {
    writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["late-codename"] }));
    return clone(...args);
  }) as typeof clone);
  try {
    expect(await stageHookCapture("PostToolUse", { cwd: f.cwd, tool_input: { command: "late-codename lookup" } }, { cwd: f.cwd, base: f.base })).toBeUndefined();
    expect(pending(f)).toEqual([]);
  } finally { change.mockRestore(); }
});

test("#399: Claude capture withholds instructed/other values before durable spool publication", async () => {
  const f = fixture();
  const command = 'cd /x && ahub answer qs-1 q=a --instructed "person-quote-canary" --other q="free-text-canary"';
  const staged = await stageHookCapture("PostToolUse", { cwd: f.cwd, tool_name: "Bash", tool_input: { command }, tool_response: "ok" }, { cwd: f.cwd, base: f.base });
  expect(staged).toBeDefined();
  const row = pending(f).find(row => row.name === staged!.name)!;
  expect(row.value.capture.excerpt).toBe('cd /x && ahub answer qs-1 q=a --instructed [withheld] --other [withheld]\nok');
  expect(JSON.stringify(row.value)).not.toContain("person-quote-canary");
  expect(JSON.stringify(row.value)).not.toContain("free-text-canary");
});

test("#1100: an exact input echo at a line boundary is stored once with the distinct result", () => {
  expect(toolCaptureExcerpt(["check parser"], "check parser\nfailed at line 8")).toBe("check parser\nfailed at line 8");
  expect(toolCaptureExcerpt(["check parser"], "check parser")).toBe("check parser");
  // One field of a multi-field input echoed: the other field stays, the echo is the searchable copy.
  expect(toolCaptureExcerpt(["bun test a.ts", "run the suite"], "bun test a.ts\n3 pass")).toBe("run the suite\nbun test a.ts\n3 pass");
});

test("#1100: near matches, changed arguments and echoes elsewhere keep both copies", () => {
  expect(toolCaptureExcerpt(["check parser"], "check parser2\nok")).toBe("check parser\ncheck parser2\nok");
  expect(toolCaptureExcerpt(["check parser --fast"], "check parser\nok")).toBe("check parser --fast\ncheck parser\nok");
  expect(toolCaptureExcerpt(["check parser"], "Check parser\nok")).toBe("check parser\nCheck parser\nok");
  expect(toolCaptureExcerpt(["check parser"], "ok\ncheck parser")).toBe("check parser\nok\ncheck parser");
  expect(toolCaptureExcerpt(["check parser"], "check parser exited 1")).toBe("check parser\ncheck parser exited 1");
  // Authored repetition inside the result is never stripped.
  expect(toolCaptureExcerpt(["cat log"], "a\na\na")).toBe("cat log\na\na\na");
});

test("#1100: only restating display roles drop an exact copy; other roles keep equal values", () => {
  expect([...toolInputFields({ command: "make", description: "make" })]).toEqual(["make"]);
  expect([...toolInputFields({ command: "make", description: "make it" })]).toEqual(["make", "make it"]);
  expect([...toolInputFields({ pattern: "foo", query: "foo" })]).toEqual(["foo", "foo"]);
  expect([...toolInputFields({ pattern: "foo", path: "foo" })]).toEqual(["foo", "foo"]);
});

test("#1100: the outcome keeps its budget before a long input and clipping is stable for Korean and emoji", () => {
  const input = "명령".repeat(80), failure = "실패 🚨 ".repeat(40);
  const excerpt = toolCaptureExcerpt([input], failure, 300);
  expect(Buffer.byteLength(excerpt)).toBeLessThanOrEqual(300);
  expect(excerpt.slice(excerpt.indexOf("\n") + 1).startsWith("실패 🚨")).toBe(true);
  expect(Buffer.byteLength(excerpt.slice(excerpt.indexOf("\n") + 1))).toBeGreaterThanOrEqual(225 - 4);
  expect(() => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(excerpt))).not.toThrow();
  // Re-shaping the stored text with no input is a fixed point.
  expect(toolCaptureExcerpt([], excerpt, 300)).toBe(excerpt);
  const echoed = toolCaptureExcerpt(["🙂 검사"], "🙂 검사\n" + "끝".repeat(200), 100);
  expect(echoed.startsWith("🙂 검사\n끝")).toBe(true);
  expect(toolCaptureExcerpt([], echoed, 100)).toBe(echoed);
});

test("#1100: staged excerpts shrink on echoed input; failure, success and Pre stay distinct and the secret screen still applies", async () => {
  const f = fixture(), options = { cwd: f.cwd, base: f.base };
  const excerptOf = async (event: string, value: Record<string, unknown>) => {
    const staged = await stageHookCapture(event, { cwd: f.cwd, hook_event_name: event, tool_name: "Bash", ...value }, options);
    return staged ? pending(f).find(row => row.name === staged.name)!.value.capture.excerpt : undefined;
  };
  const command = "bun test test/parser.test.ts --bail", output = `${command}\n` + "(pass) parser case\n".repeat(30) + "1 fail at line 8";
  const before = Buffer.byteLength(`${command}\n${output}`);
  const ok = await excerptOf("PostToolUse", { tool_input: { command, description: command }, tool_response: output });
  expect(ok).toBe(output);
  expect(Buffer.byteLength(ok!)).toBeLessThan(before);
  const pre = await excerptOf("PreToolUse", { tool_input: { command } });
  expect(pre).toBe(command);
  const failed = await excerptOf("PostToolUseFailure", { tool_input: { command }, error: `${command}\nexit 1` });
  expect(failed).toBe(`${command}\nexit 1`);
  // Interleaved calls never borrow another call's input.
  const other = await excerptOf("PostToolUse", { tool_input: { command: "git status" }, tool_response: `${command}\nunrelated` });
  expect(other).toBe(`git status\n${command}\nunrelated`);
  const secret = await excerptOf("PostToolUse", { tool_input: { command: "echo AKIAABCDEFGHIJKLMNOP" }, tool_response: "echo AKIAABCDEFGHIJKLMNOP\nAKIAABCDEFGHIJKLMNOP" });
  expect(secret === undefined || !secret.includes("AKIA")).toBe(true);
});

test("#1100 review: an outcome that fits the cap stays whole and the input takes only the rest", () => {
  const input = "i".repeat(200), outcome = "o".repeat(249) + "!";
  const excerpt = toolCaptureExcerpt([input], outcome, 300);
  expect(excerpt.endsWith("\n" + outcome)).toBe(true);
  expect(Buffer.byteLength(excerpt)).toBe(300);
});

test("#1100 review: a clipped, withheld or flattened field never proves an echo", () => {
  const long = "x".repeat(600), fields = toolInputFields({ command: long });
  expect(fields.whole).toEqual([false]);
  expect(toolCaptureExcerpt(fields, `${"x".repeat(512)}\nok`)).toBe(`${"x".repeat(512)}\n${"x".repeat(512)}\nok`);
  expect(toolCaptureExcerpt(toolInputFields({ command: "a\tb" }), "a b\nok")).toBe("a b\na b\nok");
});

test("#1100 review: an echo removes one field only; an equal value in another role stays", () => {
  expect(toolCaptureExcerpt(toolInputFields({ pattern: "foo", path: "foo" }), "foo\nbar")).toBe("foo\nfoo\nbar");
});

test("#1100 review: compaction never admits text the uncompacted join refuses", async () => {
  const f = fixture(); mkdirSync(f.base, { recursive: true });
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["alpha | omega"] }));
  const options = { cwd: f.cwd, base: f.base };
  expect(await stageHookCapture("PostToolUse", { cwd: f.cwd, tool_input: { command: "alpha", query: "omega" }, tool_response: "alpha\nresult" }, options)).toBeUndefined();
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["make | make"] }));
  expect(await stageHookCapture("PostToolUse", { cwd: f.cwd, tool_input: { command: "make", description: "make" }, tool_response: "ok" }, options)).toBeUndefined();
  expect(pending(f)).toEqual([]);
});

test("#1100 review 2: an outcome at or one byte below the cap is kept whole, and an echoed long input never crowds out the failure", () => {
  for (const size of [100, 99]) expect(toolCaptureExcerpt(["run"], "r".repeat(size - 1) + "!", 100)).toBe("r".repeat(size - 1) + "!");
  const command = "c".repeat(90), excerpt = toolCaptureExcerpt(toolInputFields({ command }), `${command}\nfailed: exit 2`, 90);
  expect(excerpt.endsWith("\nfailed: exit 2")).toBe(true);
  expect(Buffer.byteLength(excerpt)).toBeLessThanOrEqual(90);
});

test("#1100 keeps a proven echoed command ahead of a description's byte budget", () => {
  const command = "make check", description = "a long description ".repeat(20);
  const fields = toolInputFields({ command, description });
  const outcome = "failed: " + "x".repeat(80);
  const cap = Buffer.byteLength(outcome) + Buffer.byteLength(command) + 1;
  expect(toolCaptureExcerpt(fields, `${command}\n${outcome}`, cap)).toBe(`${command}\n${outcome}`);
  expect(toolCaptureExcerpt(fields, `${command}\n${outcome}`, Buffer.byteLength(outcome))).toBe(outcome);

  const result = { stdout: outcome, stderr: "", interrupted: false };
  const serialized = JSON.stringify(result);
  const structuredCap = Buffer.byteLength(serialized) + Buffer.byteLength(command) + 1;
  expect(toolCaptureExcerpt(fields, { ...result, stdout: `${command}\n${outcome}` }, structuredCap))
    .toBe(`${command}\n${serialized}`);
});

test("#1100 review 2: a structured Bash result is checked on stdout and keeps its other fields", () => {
  const fields = toolInputFields({ command: "make check" });
  const excerpt = toolCaptureExcerpt(fields, { stdout: "make check\nall passed", stderr: "", interrupted: false, isImage: false });
  expect(excerpt).toBe(`make check\n${JSON.stringify({ stdout: "all passed", stderr: "", interrupted: false, isImage: false })}`);
  expect(excerpt.match(/make check/g)).toHaveLength(1);
  // A structured result that does not echo keeps its serialized form unchanged.
  expect(toolCaptureExcerpt(fields, { stdout: "make checks\nok" })).toBe(`make check\n${JSON.stringify({ stdout: "make checks\nok" })}`);
});

test("#1100 review 2: the whole joined line is an exact echo only when every field is unchanged", () => {
  expect(toolCaptureExcerpt(toolInputFields({ command: "grep x", path: "src" }), "grep x | src\n3 hits")).toBe("grep x | src\n3 hits");
  const withTrailingSpace = toolInputFields({ command: "make check", description: "run the suite " });
  expect(toolCaptureExcerpt(withTrailingSpace, "make check | run the suite\n3 pass")).toBe("make check | run the suite\n3 pass");
  const clipped = toolInputFields({ command: "y".repeat(600), path: "src" });
  expect(toolCaptureExcerpt(clipped, `${clipped.join(" | ")}\nok`)).toBe(`${"y".repeat(512)}\n${clipped.join(" | ")}\nok`);
});

test("#1100 review 2: a staged structured Bash result stores the command once and still faces the legacy screen", async () => {
  const f = fixture(), options = { cwd: f.cwd, base: f.base };
  const response = { stdout: "make check\nall passed", stderr: "", interrupted: false, isImage: false };
  const staged = await stageHookCapture("PostToolUse", { cwd: f.cwd, tool_name: "Bash", tool_input: { command: "make check" }, tool_response: response }, options);
  expect(pending(f).find(row => row.name === staged!.name)!.value.capture.excerpt.match(/make check/g)).toHaveLength(1);
  mkdirSync(f.base, { recursive: true });
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["make check\n{\"stdout\":\"make check"] }));
  expect(await stageHookCapture("PostToolUse", { cwd: f.cwd, tool_name: "Bash", tool_input: { command: "make check" }, tool_response: response }, options)).toBeUndefined();
});
