import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

// [URL argument, count, behavior in the release executable]. Keep counts so
// another use of a familiar path still needs to be classified.
const installedPaths: Record<string, [string, number, string][]> = {
  "cli.ts": [
    ["../package.json", 1, "build-time version with an npm fallback"],
    ["..", 9, "npm-only writer attestation and format evidence"],
  ],
  "hooks.ts": [["./session-brief-worker.ts", 1, "npm hook worker only"]],
  "mcp.ts": [["../skills/", 1, "embedded assets"]],
  "setup.ts": [["../bin/amem.js", 1, "npm setup entry"], ["..", 3, "npm setup writer evidence, and a build-time version with an npm fallback"]],
  "setup-drift.ts": [["..", 1, "package version display"]],
  "setup-console.ts": [["./ui/plugin.ts", 1, "npm console registration"]],
  "setup-hook-runtime.ts": [["./hook-spool.ts", 1, "local hook build"], ["./memory/capture.ts", 1, "local hook build"]],
  "skills-install.ts": [["..", 1, "embedded skills or npm skill setup"]],
  "skills-status.ts": [["..", 1, "npm skill installation paths"]],
  "sync-placement-writer-context.ts": [["..", 1, "npm writer evidence"]],
  "memory/doctor.ts": [["../../", 2, "npm writer diagnostics"]],
  "memory/eval-fixture.ts": [["./eval-set.json", 1, "embedded fixture"], ["./eval-set-ko.json", 1, "embedded fixture"]],
  "memory/formats.ts": [["../../package.json", 1, "build-time version with an npm fallback"]],
  "memory/purge-generation.ts": [["../..", 1, "npm placement writer remediation"]],
  "memory/sync-placement-checkpoint-person.ts": [["../..", 1, "npm checkpoint writer evidence"]],
  "memory/sync-placement-realm-admission.ts": [["../..", 1, "npm realm writer evidence"]],
  "memory/sync-placement-remote-admission.ts": [["../..", 1, "npm remote writer evidence"]],
  "ui/inbox-cache.ts": [["./inbox-worker.ts", 1, "npm console worker"]],
  "ui/inbox-worker-version.ts": [["file", 1, "npm console worker version"]],
  "ui/plugin.ts": [["name", 1, "npm console assets"]],
};

const root = join(import.meta.dir, "../src");
const keys = new Map<string, { count: number; behavior: string }>(Object.entries(installedPaths).flatMap(([file, uses]) =>
  uses.map(([path, count, behavior]) => [file + " " + path, { count, behavior }] as const)));
const failures: string[] = [];
for (const path of new Bun.Glob("**/*.ts").scanSync({ cwd: root })) {
  const source = ts.createSourceFile(path, readFileSync(join(root, path), "utf8"), ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node) {
    if (ts.isNewExpression(node) && node.expression.getText(source) === "URL"
      && node.arguments?.[1]?.getText(source) === "import.meta.url") {
      const argument = node.arguments[0]!;
      const key = path + " " + (ts.isStringLiteralLike(argument) ? argument.text : argument.getText(source));
      const item = keys.get(key);
      if (item && item.count > 0) item.count--;
      else failures.push(key + " has an unclassified release executable path");
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
for (const [key, entry] of keys) if (entry.count) failures.push(key + " has a stale classification (" + entry.behavior + ")");
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else console.log("compiled paths: OK");
