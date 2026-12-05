import { isBuiltin } from "node:module";
import { readdirSync, readFileSync, statSync, lstatSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import ts from "typescript";
import { SKILL_NAMES } from "../src/skills-install.ts";
import { realPath } from "../src/memory/platform.ts";
import { dependencyReach } from "./boundary-graph.ts";
import { hookClosureFailures, hookEagerClosure, type HookClosureAllow } from "./hook-closure.ts";

const root = realPath(resolve(import.meta.dir, "../src"));
const failures: string[] = [];
const manifest = JSON.parse(readFileSync(resolve(root, "../package.json"), "utf8")) as { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string>; peerDependencies?: Record<string, string> };
const runtimeDependencies = { "@staix/cli-output": "0.1.6", "@staix/mcp-stdio": "1.2.1" };
const declared = manifest.dependencies ?? {};
if (Object.keys(declared).length !== Object.keys(runtimeDependencies).length
  || Object.entries(runtimeDependencies).some(([name, version]) => declared[name] !== version)
  || Object.keys(manifest.optionalDependencies ?? {}).length || Object.keys(manifest.peerDependencies ?? {}).length)
  failures.push("package.json: keep the exact cli-output and mcp-stdio runtime pins; remove other runtime, optional or peer dependencies");
let files = 0;
const inside = (path: string) => { const rel = relative(root, path); return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel); };

function check(path: string): void {
  files++;
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  function fail(node: ts.Node, message: string): void {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    failures.push(`${relative(root, path)}:${line}: ${message}`);
  }
  function dependency(node: ts.Node, specifier: ts.Node | undefined): void {
    if (!specifier || !ts.isStringLiteralLike(specifier)) { fail(node, "dependency must be a string literal"); return; }
    const name = specifier.text;
    if (isBuiltin(name) || name === "bun:sqlite" || Object.hasOwn(runtimeDependencies, name)) return;
    if (!name.startsWith("./") && !name.startsWith("../")) { fail(node, `non-built-in dependency ${name}`); return; }
    try {
      const target = realPath(resolve(dirname(path), name));
      if (!inside(target) || !statSync(target).isFile()) fail(node, `dependency leaves src or is not a file: ${name}`);
    } catch { fail(node, `unresolved dependency ${name}`); }
  }
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) dependency(node, node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      dependency(node, node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node)) {
      dependency(node, ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      dependency(node, node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
function walk(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = resolve(dir, entry.name);
    if (entry.isSymbolicLink()) { failures.push(`${relative(root, path)}: source symlinks are not allowed`); continue; }
    if (entry.isDirectory()) walk(path);
    else if ([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"].includes(extname(path))) check(path);
  }
}
walk(root);
const skillsRoot = resolve(root, "../skills");
function skillWalk(dir: string): void {
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) { failures.push(`${dir}: skill directory must be real`); return; }
    for (const entry of readdirSync(dir)) {
      const file = resolve(dir, entry), st = lstatSync(file);
      if (st.isSymbolicLink()) failures.push(`${file}: skill symlink is forbidden`);
      else if (st.isDirectory()) skillWalk(file);
      else if (!st.isFile()) failures.push(`${file}: skill file must be regular`);
    }
  } catch { failures.push(`${dir}: skill directory unavailable`); }
}
skillWalk(skillsRoot);
for (const name of ["_shared/amem-adapter.md", ...SKILL_NAMES.map(name => `${name}/SKILL.md`)]) {
  try { const st = lstatSync(resolve(skillsRoot, name)); if (!st.isFile() || st.isSymbolicLink()) throw Error(); }
  catch { failures.push(`${name}: required skill file missing or unsafe`); }
}
// #709: each packaged skill ships a byte-identical copy of the shared adapter, so a directly linked skill is self-contained.
for (const name of SKILL_NAMES) {
  try {
    const copy = resolve(skillsRoot, name, "references/amem-adapter.md"), st = lstatSync(copy);
    if (!st.isFile() || st.isSymbolicLink()) failures.push(`${name}: references/amem-adapter.md is not a regular file; replace it with a regular-file copy of skills/_shared/amem-adapter.md`);
    else if (!readFileSync(copy).equals(readFileSync(resolve(skillsRoot, "_shared/amem-adapter.md")))) failures.push(`${name}: references/amem-adapter.md differs from skills/_shared/amem-adapter.md; copy skills/_shared/amem-adapter.md over it`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code, path = (error as NodeJS.ErrnoException).path;
    if (code === "ENOENT" && path === resolve(skillsRoot, name, "references/amem-adapter.md")) failures.push(`${name}: references/amem-adapter.md missing; copy skills/_shared/amem-adapter.md into it`);
    else failures.push(`${name}: cannot inspect ${path ?? "the packaged adapter"} (${code ?? String(error)}); make that path a readable regular file, then rerun bun scripts/check-boundary.ts`);
  }
}
const reach = dependencyReach(root);
failures.push(...reach.failures);
// #729: hook RSS tracks the eager import closure of src/hooks.ts; keep it within the recorded allowance.
failures.push(...hookClosureFailures(hookEagerClosure(resolve(root, "..")), JSON.parse(readFileSync(resolve(root, "../scripts/hook-closure.allow.json"), "utf8")) as HookClosureAllow));
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else console.log(`boundary: OK (${files} source files, ${reach.roots} write-path roots, none reach a runtime dependency)`);
