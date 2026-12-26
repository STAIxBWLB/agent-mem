/** #729: the eager (static `import` statement) closure of src/hooks.ts. Every module in it is parsed and retained by every
 * hook process, and hook RSS tracks its size (about 1.27 MB per 100 KB on the remote Linux benchmark host). `require()` and
 * `import()` edges are lazy and not counted here; scripts/check-boundary.ts still checks them for reachability. */
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export const HOOK_CLOSURE_ENTRY = "src/hooks.ts";

export function hookEagerClosure(repoRoot: string, entry = HOOK_CLOSURE_ENTRY): { modules: string[]; bytes: number; importer: Map<string, string> } {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const sizes = new Map<string, number>(), importer = new Map<string, string>(), stack = [resolve(repoRoot, entry)];
  while (stack.length) {
    const file = stack.pop()!;
    if (sizes.has(file)) continue;
    const source = readFileSync(file, "utf8");
    sizes.set(file, Buffer.byteLength(source));
    for (const edge of transpiler.scanImports(source)) {
      if (edge.kind !== "import-statement" || !edge.path.startsWith(".")) continue;
      const target = resolve(dirname(file), edge.path);
      const key = relative(repoRoot, target);
      if (!importer.has(key)) importer.set(key, relative(repoRoot, file));
      stack.push(target);
    }
  }
  const modules = [...sizes.keys()].map(file => relative(repoRoot, file)).sort();
  return { modules, bytes: [...sizes.values()].reduce((sum, size) => sum + size, 0), importer };
}

/** Modules that src/memory loads through lazyModule; a static import of any of them on the hook path is a regression. */
export const LAZY_HOOK_MODULES = ["src/memory/mutation.ts", "src/memory/sync-placement-active.ts", "src/memory/sync-placement-realm-effective.ts", "src/memory/search-fts.ts"];

export type HookClosureAllow = { maxKB: number; maxModules: number; modules: string[] };

/** Refusals for an eager hook closure that grew past the recorded allowance; each names the module and its static importer. */
export function hookClosureFailures(closure: ReturnType<typeof hookEagerClosure>, allow: HookClosureAllow): string[] {
  const failures: string[] = [], known = new Set(allow.modules), edge = (module: string) => `${module} (imported by ${closure.importer.get(module) ?? "?"})`;
  const reverted = closure.modules.filter(module => LAZY_HOOK_MODULES.includes(module));
  if (reverted.length) failures.push(`${HOOK_CLOSURE_ENTRY} eager closure statically imports lazy-loaded ${reverted.map(edge).join(", ")}; load it through lazyModule (src/memory/lazy-module.ts) as before (#729)`);
  const added = closure.modules.filter(module => !known.has(module) && !LAZY_HOOK_MODULES.includes(module));
  const kb = Math.round(closure.bytes / 1024);
  if (added.length || kb > allow.maxKB || closure.modules.length > allow.maxModules)
    failures.push(`${HOOK_CLOSURE_ENTRY} eager import closure is ${closure.modules.length} modules / ${kb} KB (allowed ${allow.maxModules} / ${allow.maxKB} KB)`
      + (added.length ? `; new static modules: ${added.map(edge).join(", ")}` : "")
      + `. Every hook process parses this code and hook RSS grows with it (#729): load the new code lazily on the path that needs it, or update scripts/hook-closure.allow.json in the same PR with remote hook RSS evidence.`);
  return failures;
}

if (import.meta.main) {
  const { modules, bytes } = hookEagerClosure(join(import.meta.dir, ".."));
  console.log(JSON.stringify({ entry: HOOK_CLOSURE_ENTRY, modules: modules.length, kb: Math.round(bytes / 1024) }));
  if (process.argv.includes("--list")) for (const module of modules) console.log(module);
}
