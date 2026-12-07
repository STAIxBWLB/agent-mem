import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hookClosureFailures, hookEagerClosure, LAZY_HOOK_MODULES, type HookClosureAllow } from "../scripts/hook-closure.ts";
import { lazyModule } from "../src/memory/lazy-module.ts";

const repo = join(import.meta.dir, "..");
const allow = JSON.parse(readFileSync(join(repo, "scripts/hook-closure.allow.json"), "utf8")) as HookClosureAllow;

function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "amem-hook-closure-"));
  for (const [path, body] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), body); }
  return root;
}

describe("#729 hook eager import closure", () => {
  test("the repository closure is within its allowance and excludes the lazy-loaded modules", () => {
    const closure = hookEagerClosure(repo);
    expect(hookClosureFailures(closure, allow)).toEqual([]);
    for (const module of LAZY_HOOK_MODULES) expect(closure.modules).not.toContain(module);
  });

  test("require() and import() edges are not counted; a static import is, and the refusal names it with its importer", () => {
    const root = fixture({
      "src/hooks.ts": 'import { a } from "./a.ts";\nconst lazy = () => require("./lazy.ts");\nconst later = () => import("./later.ts");\nexport { a, lazy, later };\n',
      "src/a.ts": 'import { b } from "./b.ts";\nexport const a = b;\n', "src/b.ts": "export const b = 1;\n",
      "src/lazy.ts": "export const lazy = 1;\n", "src/later.ts": "export const later = 1;\n",
    });
    try {
      const closure = hookEagerClosure(root);
      expect(closure.modules).toEqual(["src/a.ts", "src/b.ts", "src/hooks.ts"]);
      const failures = hookClosureFailures(closure, { maxKB: 100, maxModules: 10, modules: ["src/hooks.ts", "src/a.ts"] });
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain("new static modules: src/b.ts (imported by src/a.ts)");
      expect(failures[0]).toContain("scripts/hook-closure.allow.json");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("a lazy loader reverted to a static import is refused by name", () => {
    const root = fixture({
      "src/hooks.ts": 'import "./memory/shard.ts";\n',
      "src/memory/shard.ts": 'import { searchFileName } from "./search-fts.ts";\nexport { searchFileName };\n',
      "src/memory/search-fts.ts": "export const searchFileName = () => 'search.db';\n",
    });
    try {
      const failures = hookClosureFailures(hookEagerClosure(root), { maxKB: 100, maxModules: 10, modules: ["src/hooks.ts", "src/memory/shard.ts"] });
      expect(failures[0]).toContain("statically imports lazy-loaded src/memory/search-fts.ts (imported by src/memory/shard.ts)");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("lazyModule memoizes a successful load and propagates a failed one without caching it", () => {
    let calls = 0, fail = true;
    const load = lazyModule(() => { calls++; if (fail) throw new Error("load failed"); return { value: calls }; });
    expect(() => load()).toThrow("load failed");
    fail = false;
    const first = load();
    expect(load()).toBe(first);
    expect(calls).toBe(2);
  });
});
