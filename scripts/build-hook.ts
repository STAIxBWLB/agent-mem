/**
 * #694 T1: build a derived, unshipped stage whose hook entry and session-brief worker are single bundled modules.
 * The stage copies the whole package tree and replaces only src/hooks.ts and src/session-brief-worker.ts, so
 * bin/amem.js (byte-identical) still imports ../src/hooks.ts and every other module path is unchanged.
 * Path-relative sites in the bundle closure are resolved against the package root: each one is listed below
 * and the build fails on any reachable site that is not on this list or whose source text no longer matches.
 * ponytail: stage-only build for measurement and AC2; shipping dist/ with a launcher fallback is #694 T2.
 */
import { cpSync, mkdtempSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const entries = ["src/hooks.ts", "src/session-brief-worker.ts"] as const;
const pathSite = /import\.meta\.(url|dir|dirname|path|filename|resolve)|createRequire|__dirname|__filename|require\.resolve/;

/** Every path-relative site reachable from the two entries and how the bundled module resolves it. */
export const bundleSites: Record<string, { text: string; resolution: string; rewrite?: [string, string] }> = {
  "src/hooks.ts": { text: 'new URL("./session-brief-worker.ts", import.meta.url)',
    resolution: "unchanged: the bundle sits at src/hooks.ts, so the URL names the stage's bundled src/session-brief-worker.ts" },
  "src/memory/formats.ts": { text: 'new URL("../../package.json", import.meta.url)',
    resolution: "rewritten to ../package.json: inlined into src/<entry>, the package root is one level up",
    rewrite: ['new URL("../../package.json", import.meta.url)', 'new URL("../package.json", import.meta.url)'] },
  "src/memory/platform.ts": { text: "createRequire(import.meta.url)",
    resolution: "unchanged: the require only loads the builtin node:child_process, which resolves from any file" },
  "src/memory/sync-placement-checkpoint-person.ts": { text: 'new URL("../..", import.meta.url)',
    resolution: "rewritten to ..: writer attestation ownRoot default; inlined into src/<entry>, the package root is one level up",
    rewrite: ['new URL("../..", import.meta.url)', 'new URL("..", import.meta.url)'] },
  "src/sync-placement-writer-context.ts": { text: 'new URL("..", import.meta.url)',
    resolution: "unchanged: writer attestation ownRoot; the module already sits in src/, the same depth as the bundle" },
};

export interface HookBuild { stage: string; inputs: string[]; sites: { file: string; line: number; text: string }[] }

export async function buildHookStage(stage?: string): Promise<HookBuild> {
  const sites: HookBuild["sites"] = [], unknown: string[] = [];
  const result = await Bun.build({
    entrypoints: entries.map(entry => join(root, entry)), target: "bun", root: join(root, "src"), metafile: true, splitting: false, throw: false,
    plugins: [{ name: "package-root-sites", setup(b) {
      b.onLoad({ filter: /[/]src[/].*\.ts$/ }, ({ path }) => {
        const file = relative(root, path);
        let contents = readFileSync(path, "utf8");
        contents.split("\n").forEach((line, i) => { if (pathSite.test(line)) sites.push({ file, line: i + 1, text: line.trim() }); });
        const known = bundleSites[file];
        const found = contents.split("\n").filter(line => pathSite.test(line) && !/^\s*(\/\/|\*|import )/.test(line));
        for (const line of found) if (!known || !line.includes(known.text)) unknown.push(`${file}: ${line.trim()}`);
        if (known && contents.split(known.text).length !== 2) unknown.push(`${file}: expected site ${known.text} exactly once, found ${contents.split(known.text).length - 1}`);
        if (known && found.length > 1) unknown.push(`${file}: ${found.length} path sites where the reviewed entry covers one`);
        if (known?.rewrite) contents = contents.replace(known.rewrite[0], known.rewrite[1]);
        return { contents, loader: "ts" };
      });
    } }],
  });
  if (!result.success) {
    throw new Error("hook bundle build failed: fix the reported build errors and rerun bun scripts/build-hook.ts.\n" + result.logs.map(String).join("\n"));
  }
  if (unknown.length) throw new Error("unrewritten path-relative sites in the hook bundle closure:\n" + unknown.join("\n")
    + "\nAdd or correct the reviewed entry for each site in bundleSites (scripts/build-hook.ts) and record it in docs/bench/hook-bundle-694.md, then retry.");
  // Never erase a caller path: a stage is either a fresh temp directory or a new directory that must not exist yet.
  if (stage === undefined) stage = mkdtempSync(join(tmpdir(), "amem-hook-stage-"));
  else if (existsSync(stage)) throw new Error(`build-hook: ${stage} already exists; choose a new path or omit --out for a fresh temp stage`);
  else { mkdirSync(dirname(stage), { recursive: true }); mkdirSync(stage); }
  for (const item of ["bin", "src", "test", "scripts", "docs", "package.json", "tsconfig.json", "bun.lock"])
    if (existsSync(join(root, item))) cpSync(join(root, item), join(stage, item), { recursive: true });
  symlinkSync(join(root, "node_modules"), join(stage, "node_modules"));
  for (const output of result.outputs) {
    const name = output.path.slice(output.path.lastIndexOf("/") + 1).replace(/\.js$/, ".ts");
    writeFileSync(join(stage, "src", name), "// @ts-nocheck derived #694 T1 bundle; do not edit\n" + await output.text());
  }
  const inputs = Object.keys(result.metafile?.inputs ?? {}).sort();
  mkdirSync(dirname(join(stage, ".hook-build.json")), { recursive: true });
  writeFileSync(join(stage, ".hook-build.json"), JSON.stringify({ inputs: inputs.length, sites }, null, 1));
  return { stage, inputs, sites };
}

if (import.meta.main) {
  const at = process.argv.indexOf("--out"), out = at >= 0 ? process.argv[at + 1] : undefined;
  if (at >= 0 && (!out || out.startsWith("--"))) {
    throw new Error("The --out path is missing. Rerun bun scripts/build-hook.ts --out <new-path>, or omit --out for a fresh temporary stage.");
  }
  const built = await buildHookStage(out === undefined ? undefined : resolve(out)).catch(error => {
    if (!(error instanceof Error) || !("code" in error)) throw error;
    throw new Error(`Could not write the hook stage: ${error.message}. Fix the filesystem error and rerun bun scripts/build-hook.ts with a fresh destination.`);
  });
  console.log(JSON.stringify({ stage: built.stage, inputs: built.inputs.length, sites: built.sites }));
}
