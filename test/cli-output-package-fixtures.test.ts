import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT, Report, cellWidth, errorLine, errorSpans, lineSpans, markerCell, paint, resolveColor, terminalText, wrap, wrapSpans, type MarkerName } from "@staix/cli-output";
import { formatCliError } from "../src/cli.ts";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.resolve("@staix/cli-output"))));
const fixtures = join(packageRoot, "fixtures/v1");
const read = (name: string): any => JSON.parse(readFileSync(join(fixtures, name), "utf8"));

for (const c of read("color.json")) test(`installed color fixture: ${c.id}`, () => {
  const result = resolveColor(c.flag, c.env, "tool");
  if (c.expectedError !== undefined) expect(result).toEqual(new Error(c.expectedError));
  else expect(result).toBe(c.expected);
});
for (const c of read("markers.json")) test(`installed marker fixture: ${c.id}`, () => {
  expect(markerCell(c.name as MarkerName, false)).toBe(c.utf8);
  expect(markerCell(c.name as MarkerName, true)).toBe(c.ascii);
});
for (const c of read("error-line.json")) test(`installed error fixture: ${c.id}`, () => {
  expect(errorLine(c.tool, c.what, c.why, c.options, c.columns)).toEqual(c.expected);
  const spans = errorSpans(c.tool, c.what, c.why, c.options, c.columns);
  expect(spans).toEqual(c.spans);
  expect(spans.map(line => paint(line, true))).toEqual(c.colored);
});
for (const c of read("text.json")) test(`installed terminal-text fixture: ${c.id}`, () => {
  expect(terminalText(c.input, c.options)).toBe(c.expected);
  if (c.options === undefined) expect(formatCliError(new Error(c.input))).toBe(`amem: ${c.expected}`);
});
for (const c of read("width.json")) test(`installed cell width fixture: ${c.id}`, () => {
  expect(cellWidth(c.text)).toBe(c.cells);
});
for (const c of read("wrap.json")) test(`installed wrap fixture: ${c.id}`, () => {
  expect(wrap(c.input, c.columns, c.hang, undefined, false, c.split ?? "grapheme")).toEqual(c.expected);
});
for (const c of read("span-wrap.json")) test(`installed span-wrap fixture: ${c.id}`, () => {
  const lines = wrapSpans(c.input, c.columns, c.hang);
  expect(lines).toEqual(c.expected);
  expect(lines.map(line => paint(line, true, c.styles))).toEqual(c.colored);
});
for (const file of readdirSync(join(fixtures, "report")).filter(name => name.endsWith(".json"))) {
  const c = read(join("report", file));
  test(`installed report fixture: ${c.id}`, () => {
    const sanitize = c.input.sanitizer === "quote-headers" ? (text: string) => text.replace(/^(?=\s*(\[agent-hub\b|--- from ))/gim, "> ")
      : c.input.sanitizer === "drop-cr" ? (text: string) => text.replace(/\r/g, "") : undefined;
    const report = new Report(c.input.columns ?? undefined, c.input.ascii, { sanitize, styles: c.input.styles, ...c.input.reportOptions });
    for (const op of c.input.operations) {
      switch (op.op) {
        case "header": report.header(op.tool, op.name, op.context); break;
        case "section": report.section(op.name, op.count); break;
        case "note": report.note(op.text, op.role); break;
        case "line": report.line(op.text); if (op.lines) expect(lineSpans(op.text, c.input.columns ?? undefined).map(line => paint(line, false))).toEqual(op.lines); break;
        case "append": report.append(op.lines); break;
        case "kv": report.kv(op.rows, op.indent, op.options); break;
        case "bullet": report.bullet(op.marker, op.text, op.nested); break;
        case "next": report.next(op.command); break;
        case "table": report.table(op.head, op.rows, op.flexible, op.options); break;
        case "summary": report.summary(op.counts); break;
        default: throw new Error(`Unknown fixture operation: ${op.op}`);
      }
    }
    expect(report.render(false)).toEqual(c.plain);
    expect(report.render(true)).toEqual(c.colored);
  });
}
test("installed standard exit codes", () => expect(EXIT).toEqual({ ok: 0, fail: 1, usage: 2, tempfail: 75 }));
