import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import ts from "typescript";
import { GROUP_C, SETTINGS } from "../src/memory/settings-registry.ts";

// #1129 AC1: check each use, including uses in the defining file. No file is exempt.
const ALLOWED = [] as const;
const root = resolve(import.meta.dir, "../src");
function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out); else if (path.endsWith(".ts")) out.push(path);
  }
  return out;
}
const constants = new Map(SETTINGS.flatMap(def => def.constants.map(entry => {
  const [module, name] = entry.split(":") as [string, string];
  return [name, module] as const;
})));
const candidate = new RegExp(`\\b(?:${[...constants.keys()].join("|")})\\b`);

function isBuiltIn(id: ts.Identifier, file: string): boolean {
  const p = id.parent, name = id.text;
  if (ts.isImportSpecifier(p)) return !p.propertyName;
  if (ts.isExportSpecifier(p)) return true; // A re-export, including an alias, does not consume the value.
  if (ts.isVariableDeclaration(p) && p.name === id) return constants.get(name) === basename(file);
  const declaration = ts.findAncestor(id, n => ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n));
  const owner = declaration && "name" in declaration ? declaration.name?.getText() : undefined;
  if (file === "memory/settings-registry.ts" && (owner === "SETTINGS" || owner === "CLI_DEFAULTS")) return true;
  if (file === "memory/settings-file.ts" && owner && ["CAPTURE_DEFAULT_RETENTION_DAYS", "BUILT_IN", "RELATION_BUILT_INS", "candidateLifecycle", "reviewSettings", "decidedReviewDays", "decayDays", "authoredFloorDays"].includes(owner)) return true;

  // A setting reader takes the built-in as its fallback. Check the key/constant pair too.
  if (ts.isCallExpression(p) && p.arguments[1] === id && ["setting", "hookSettings(base)"].includes(p.expression.getText())) {
    const key = p.arguments[0];
    return !!key && ts.isStringLiteral(key) && SETTINGS.some(def => def.key === key.text && def.constants.includes(`${constants.get(name)}:${name}`));
  }
  const use = p.getText();
  const fn = ts.findAncestor(id, n => ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n));
  const scope = fn && "name" in fn ? fn.name?.getText() : undefined;
  const clamp = ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ? p.parent.getText() : use;
  switch (name) {
    case "HANDLER_MS":
      return owner === "handlerMs" && use === "value = HANDLER_MS" && !!ts.findAncestor(id, ts.isCatchClause);
    case "CANDIDATE_DB_BUSY_TIMEOUT_MS":
      return file === "memory/candidates.ts" && use === 'values.get("candidates.busy_timeout_ms") ?? CANDIDATE_DB_BUSY_TIMEOUT_MS';
    case "READ_BUDGET_MS":
      return owner === "withReadDeadline" && p.parent.getText() === "deadline ?? performance.now() + READ_BUDGET_MS";
    // Fixed integrity fences for placement and import, and the ceiling for shorter caller waits.
    case "MUTATION_BUSY_TIMEOUT_MS":
      if (file === "memory/mutation.ts") return (ts.isParameter(p) && p.name.getText() === "busyTimeoutMs")
        || use === "busyTimeoutMs > MUTATION_BUSY_TIMEOUT_MS"
        || use === "Math.min(Math.max(0, busyTimeoutMs), MUTATION_BUSY_TIMEOUT_MS)";
      return (scope === "steppedMutation" && use === "Math.min(MUTATION_PROBE_STEP_MS, MUTATION_BUSY_TIMEOUT_MS, left)")
        || (scope === "initialize" && ts.isCallExpression(p) && p.expression.getText() === "acquireMutation" && p.arguments[3] === id && p.arguments[4]?.getText() === "placementLockBusy");
    // The file writers fill missing fields in their return value. They do not resolve the effective shard policy.
    case "CAPTURE_DEFAULT_CAP_MB":
      return (owner === "writeCaptureConfig" && use === "next.capMb ?? CAPTURE_DEFAULT_CAP_MB")
        || (use === "capMb: CAPTURE_DEFAULT_CAP_MB" && ts.isCallExpression(p.parent.parent) && p.parent.parent.expression.getText() === "writeCaptureWindowsFile");
    case "CAPTURE_DEFAULT_RETENTION_DAYS":
      return owner === "writeCaptureConfig" && use === "next.retentionDays ?? CAPTURE_DEFAULT_RETENTION_DAYS";
    case "CAPTURE_DEFAULT_TOOL_RETENTION_DAYS":
      return owner === "ADVISOR_TOOL_DAYS" && ts.isVariableDeclaration(p) && p.initializer === id;
    // Validate stored rows and screen the entire bounded input before applying any narrower capture caps.
    case "CAPTURE_MAX_EXCERPT":
      return (owner === "checkedPaths" && p.parent.getText() === "Buffer.byteLength(row.excerpt) > CAPTURE_MAX_EXCERPT * 4")
        || (scope === "clipScreened" && owner === "bounded" && use === "clipCaptureUtf8(text, CAPTURE_MAX_EXCERPT)")
        || (scope === "normalizeCaptureFields" && owner === "bounded" && use === "text.slice(0, CAPTURE_MAX_EXCERPT)")
        || (owner === "clipScreened" && use === "maximumBytes < CAPTURE_MAX_EXCERPT")
        || (scope === "normalizeCaptureFields" && owner === "maxExcerpt" && clamp === "Math.min(CAPTURE_MAX_EXCERPT, caps.excerptBytes ?? CAPTURE_MAX_EXCERPT)");
    case "CAPTURE_MAX_PATHS":
      return (owner === "checkedPaths" && use === "paths.length > CAPTURE_MAX_PATHS")
        || (scope === "normalizeCaptureFields" && owner === "maxPaths" && clamp === "Math.min(CAPTURE_MAX_PATHS, caps.paths ?? CAPTURE_MAX_PATHS)");
    default: return false;
  }
}

function reads(file: string, text: string): string[] {
  const found = new Set<string>();
  if (!candidate.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && constants.has(node.text) && !isBuiltIn(node, file)) found.add(`${file}:${node.text}`);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return [...found];
}
const files = () => sources(root).map(path => ({ rel: relative(root, path).split("\\").join("/"), text: readFileSync(path, "utf8") }));
export function directReads(): string[] {
  return files().flatMap(({ rel, text }) => reads(rel, text)).sort();
}

test("every registry constant is declared in the module it names", () => {
  const files = new Map(sources(root).map(path => [basename(path), readFileSync(path, "utf8")]));
  for (const def of SETTINGS) for (const constant of def.constants) {
    const [module, symbol] = constant.split(":") as [string, string];
    expect(files.get(module) ?? "", `${def.key}: ${constant}`).toMatch(new RegExp(`export const [^;]*\\b${symbol}\\b`));
  }
});

test("every effective setting read goes through the resolver with its own key", () => {
  expect(directReads()).toEqual([...ALLOWED]);
});

test("an extra direct read fails even beside a legitimate use", () => {
  for (const { rel, text } of files()) {
    const names = [...constants.keys()].filter(name => text.includes(name));
    if (!names.length) continue;
    const injected = text + `\nvoid [${names.join(", ")}];`;
    expect(reads(rel, injected).sort(), rel).toEqual(names.map(name => `${rel}:${name}`).sort());
  }
});

test("the configuration reference covers every editable range and every fixed value with a reason", () => {
  const docs = readFileSync(join(root, "../docs/configuration.md"), "utf8");
  const rows = docs.split("\n").filter(line => line.startsWith("| `")).map(line => line.split("|").slice(1, -1).map(cell => cell.trim()));
  for (const def of SETTINGS) {
    const range = def.min === Number.MIN_VALUE ? "above 0, up to 1" : `${def.min} to ${def.max}`;
    const matches = rows.filter(([name, , , effect]) => name === "`" + def.key + "`" && effect);
    expect(matches, def.key).toHaveLength(1);
    expect(matches[0]![1]!.split(" ")[0], def.key).toBe(String(def.default ?? "unset"));
    expect(matches[0]![2], def.key).toBe(range);
  }
  for (const fixed of GROUP_C) {
    const row = rows.find(([name]) => name === "`" + fixed.name + "`");
    expect(row?.[1], fixed.name).toBe(String(fixed.value));
    expect(row?.[2], fixed.name).toBeTruthy();
  }
});

const settingCalls = /\b(?:setting|hookSettings\(base\))\("([a-z0-9_.]+)", ([A-Z_]+)\)/g;
test("every setting(key, constant) read names a registry key and that key's own constant", () => {
  let calls = 0;
  for (const path of sources(root)) for (const [call, key, symbol] of readFileSync(path, "utf8").matchAll(settingCalls)) {
    calls++;
    const def = SETTINGS.find(entry => entry.key === key);
    expect(def?.constants.map(constant => constant.split(":")[1]), `${relative(root, path)}: ${call}`).toContain(symbol);
  }
  expect(calls).toBeGreaterThan(0);
});
