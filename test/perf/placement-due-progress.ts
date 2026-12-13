// #878 measurement harness, not part of the test suite. Run by hand, one heavy job per repository:
//   dot admit -- bun test/perf/placement-due-progress.ts [--projects 25] [--synthetic-roots 15] [--max-due 8]
// Isolated homes and a local bare Git remote only; the real deadline (30 s), writer checks and policy stay as shipped.
// The fixture-only --force skips the schedule wait, never the deadline. Output names no realm, path or content.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hookFixture } from "../fakes/hooks-fixture.ts";
import { activationOwnRoot } from "../fakes/sync-placement-activation.ts";
import { createInspectionRemote } from "../fakes/sync-placement-inspection.ts";
import { MemoryStore } from "../../src/memory/store.ts";
import { migrateShards } from "../../src/memory/shard-migration.ts";
import { activatePublicPruneView } from "../../src/memory/public-prune-activation.ts";
import { readSyncState } from "../../src/memory/sync-cadence.ts";

const arg = (name: string, fallback: number) => { const at = process.argv.indexOf(name); return at < 0 ? fallback : Number(process.argv[at + 1]); };
const PROJECTS = arg("--projects", 25), SYNTHETIC = arg("--synthetic-roots", 15), MAX_DUE = arg("--max-due", 8);
const FILES_PER_ROOT = 290, FILE_BYTES = 12 * 1024;
const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const out = process.env.PERF_OUT;
const emit = (line: string) => { console.log(line); if (out) appendFileSync(out, line + "\n"); };

type Fixture = ReturnType<typeof hookFixture>;
function run(f: Fixture, args: string[], timeoutMs = 600_000) {
  const env = { ...f.env }; delete env.CLAUDECODE;
  const source = `import {runCli} from ${JSON.stringify(cli)};try{const out=await runCli(${JSON.stringify(args)},{cwd:${JSON.stringify(f.cwd)},env:process.env});if(out)console.log(out);}catch(error){console.error(error.message);process.exitCode=1;}`;
  const started = performance.now();
  const result = Bun.spawnSync([process.execPath, "-e", source], { cwd: f.cwd, env, stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
  return { ms: Math.round(performance.now() - started), exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}
function syntheticRoot(f: Fixture, index: number): string {
  const root = join(f.root, `writer-${String(index).padStart(2, "0")}`);
  for (const dir of [root, join(root, "src"), join(root, "bin")]) mkdirSync(dir, { mode: 0o755 });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: "0.22.0" }), { mode: 0o644 });
  writeFileSync(join(root, "bin", "amem.js"), "// synthetic measured writer, never executed\n", { mode: 0o755 });
  writeFileSync(join(root, "src", "index.ts"), "// synthetic measured writer entry, never executed\n", { mode: 0o644 });
  for (let file = 0; file < FILES_PER_ROOT; file++) writeFileSync(join(root, "src", `m${file}.ts`), `// ${index}/${file}\n` + "x".repeat(FILE_BYTES), { mode: 0o644 });
  return root;
}
function localRemote(f: Fixture) {
  const remote = createInspectionRemote(f.root), url = "https://github.com/amem-fixture/sync-placement.git", bin = join(f.root, "fixture-bin"); mkdirSync(bin, { mode: 0o700 });
  const git = Bun.which("git"); if (!git) throw Error("fixture needs its native git binary");
  writeFileSync(join(bin, "gh"), '#!/usr/bin/env bun\nif(process.argv[2]!=="repo"||process.argv[3]!=="view")process.exit(2);console.log("PRIVATE");\n', { mode: 0o700 });
  writeFileSync(join(bin, "git"), `#!/usr/bin/env bun\nconst args=process.argv.slice(2);const transport=args.some(x=>["fetch","push","ls-remote"].includes(x));const mapped=transport?args.map(x=>x==="origin"||x===${JSON.stringify(url)}?${JSON.stringify(remote)}:x):args;const p=Bun.spawnSync([${JSON.stringify(git)},...mapped],{stdout:"inherit",stderr:"inherit",stdin:"ignore",timeout:120000});process.exit(p.exitCode);\n`, { mode: 0o700 });
  f.env.PATH = bin + ":" + f.env.PATH; return { remote, url };
}
async function build() {
  const f = hookFixture("https://example.test/placement/perf.git");
  const seed = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  try {
    const note = (project: string, text: string) => seed.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", peer: "person", source: "person", text, about: [] });
    note(f.project, "perf shared fixture note for the bound project");
    for (let i = 1; i < PROJECTS; i++) note(`perf.test/placement/p${String(i).padStart(2, "0")}`, `perf fixture note ${i}`);
    seed.note({ op: "note", project: f.project, scope: "shared", tier: "long", kind: "finding", peer: "person", source: "person", text: "perf user realm note", about: [] });
  } finally { seed.close(); }
  if (!(await migrateShards({ memoryDir: f.base, generation: "b".repeat(32), mode: "apply", authorizedPerson: true, tty: true })).active) throw Error("migration incomplete");
  await activatePublicPruneView({ memoryDir: f.base, mode: "apply", authorizedPerson: true, tty: true });
  writeFileSync(join(f.base, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.22.0", since: "2026-11-06" }]) + "\n", { mode: 0o600 });
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["NEVER_PUBLIC_"] }) + "\n", { mode: 0o600 });
  const roots = [activationOwnRoot, ...Array.from({ length: SYNTHETIC }, (_, i) => syntheticRoot(f, i))];
  return { f, roots };
}
function activate(f: Fixture, roots: string[]) {
  const r = run(f, ["migrate", "--sync-placement", ...roots.flatMap(root => ["--writer-root", root]), "--apply", "--json"]);
  if (r.exitCode !== 0) throw Error(`activation failed: ${r.stderr.slice(0, 400)}`);
}

interface Realm { realm: string; outcome: string; publication?: number }
interface Row { scenario: string; run: string; ms: number; ok: boolean | "skipped"; confirmed: number; total: number; newlyReached: number; positions: string; revalidated: number; cacheHits: number; failures: number; lastOk: string; stop: string }
const reached = new Set<number>();
function record(scenario: string, label: string, r: ReturnType<typeof run>, base: string): Row {
  let json: { ok?: boolean; skipped?: string; failure?: { cause?: string }; placementRealms?: Realm[] } = {};
  try { json = JSON.parse(r.stdout.trim().split("\n").filter(line => line.startsWith("{") || line.startsWith("  ") || line === "}").join("\n")); } catch { json = {}; }
  const realms = json.placementRealms ?? [], publications = new Map<number, string>();
  for (const realm of realms) if (realm.publication !== undefined) publications.set(realm.publication, realm.outcome);
  const total = Math.max(0, ...realms.map(realm => realm.publication ?? 0), Math.ceil(PROJECTS / 2));
  const done = [...publications].filter(([, outcome]) => outcome === "committed" || outcome === "not-needed").map(([index]) => index).sort((a, b) => a - b);
  const fresh = done.filter(index => !reached.has(index)); for (const index of done) reached.add(index);
  // Progress events: a publication that evaluated policy rows revalidated; one that did not was a no-op cache hit.
  const events = r.stderr.split("\n").filter(line => line.startsWith("{")).map(line => { try { return JSON.parse(line) as { phase?: string; inventory?: { completed: number } }; } catch { return {}; } });
  let current = 0; const evaluated = new Set<number>();
  for (const event of events) { if (event.inventory) current = event.inventory.completed + 1; if (event.phase === "policy-evaluation") evaluated.add(current); }
  const revalidated = done.filter(index => evaluated.has(index)).length;
  const state = readSyncState(base) as { failures?: number; lastOkAt?: string };
  const lastPhase = [...events].reverse().find(event => event.phase)?.phase ?? "-";
  return { scenario, run: label, ms: r.ms, ok: json.skipped ? "skipped" : json.ok === true, confirmed: done.length, total, newlyReached: fresh.length,
    positions: [...publications].sort((a, b) => a[0] - b[0]).map(([, outcome]) => ({ committed: "C", "not-needed": "N", "not-run": ".", unknown: "?", failed: "F" } as Record<string, string>)[outcome] ?? "x").join(""),
    revalidated, cacheHits: done.length - revalidated, failures: state.failures ?? 0, lastOk: state.lastOkAt ? "set" : "none", stop: json.ok ? "-" : `${json.failure?.cause ?? "?"}/${lastPhase}` };
}
const header = "| scenario | run | ms | ok | confirmed/total | newly reached | per publication | revalidated | cache hits | failures | lastOkAt | stop |\n|---|---|---:|---|---:|---:|---|---:|---:|---:|---|---|";
const line = (row: Row) => `| ${row.scenario} | ${row.run} | ${row.ms} | ${row.ok} | ${row.confirmed}/${row.total} | ${row.newlyReached} | \`${row.positions}\` | ${row.revalidated} | ${row.cacheHits} | ${row.failures} | ${row.lastOk} | ${row.stop} |`;

async function dueUntilOk(scenario: string, f: Fixture, url: string) {
  reached.clear();
  for (let attempt = 1; attempt <= MAX_DUE; attempt++) {
    const row = record(scenario, `due ${attempt}`, run(f, ["sync", "--if-due", "--force", "--remote", url, "--json", "--progress", "json"]), f.base);
    emit(line(row)); if (row.ok === true) return;
  }
}
async function main() {
  emit(`# #878 due-run progress, ${PROJECTS} project realms + user, ${1 + SYNTHETIC} writer roots (${SYNTHETIC} synthetic x ${FILES_PER_ROOT} files x ${FILE_BYTES} B), Bun ${Bun.version}, ${new Date().toISOString()}`);
  emit("Positions: C committed, N not-needed, . not-run, ? unknown, F failed; one character per publication in canonical order.\n");
  emit(header);
  // (a) Cold publication to an empty remote, due runs only.
  { const { f, roots } = await build(); try { activate(f, roots); const { url } = localRemote(f); await dueUntilOk("cold", f, url);
      // (b) warm: after the cycle completes (or a plain sync control), repeated due passes are cache hits.
      reached.clear(); const plain = record("cold", "plain control", run(f, ["sync", "--remote", url, "--json", "--progress", "json"]), f.base); emit(line(plain));
      reached.clear(); for (let i = 1; i <= 2; i++) emit(line(record("warm", `due ${i}`, run(f, ["sync", "--if-due", "--force", "--remote", url, "--json", "--progress", "json"]), f.base)));
      // (c) inventory change: one more verified writer root, renewed by the person, then due runs revalidate.
      roots.push(syntheticRoot(f, SYNTHETIC)); activate(f, roots); await dueUntilOk("writer+1", f, url);
    } finally { f.close(); } }
  // (d) Plain sync from cold, as the canonical control.
  { const { f, roots } = await build(); try { activate(f, roots); const { url } = localRemote(f); reached.clear(); emit(line(record("cold plain", "plain", run(f, ["sync", "--remote", url, "--json", "--progress", "json"]), f.base))); } finally { f.close(); } }
}
await main();
