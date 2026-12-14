// #878 measurement harness, not part of the test suite. Run by hand, one heavy job per repository:
//   dot admit -- bun test/perf/placement-due-progress.ts [--projects 25] [--synthetic-roots 15] [--max-due 8] [--repeats 3]
// Isolated homes and a local bare Git remote only; the real deadline (30 s), writer checks and policy stay as shipped.
// The fixture-only --force skips the schedule wait, never the deadline. Output names no realm, path or content.
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadavg } from "node:os";
import { fileURLToPath } from "node:url";
import { hookFixture } from "../fakes/hooks-fixture.ts";
import { activationOwnRoot } from "../fakes/sync-placement-activation.ts";
import { createInspectionRemote } from "../fakes/sync-placement-inspection.ts";
import { MemoryStore } from "../../src/memory/store.ts";
import { migrateShards } from "../../src/memory/shard-migration.ts";
import { activatePublicPruneView } from "../../src/memory/public-prune-activation.ts";
import { readSyncState } from "../../src/memory/sync-cadence.ts";

const arg = (name: string, fallback: number) => { const at = process.argv.indexOf(name); return at < 0 ? fallback : Number(process.argv[at + 1]); };
const PROJECTS = arg("--projects", 25), SYNTHETIC = arg("--synthetic-roots", 15), MAX_DUE = arg("--max-due", 8), REPEATS = arg("--repeats", 3);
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
/** Empty project directories (no generation.json), as unopened projects leave them, up to `total` entries. */
function fillProjectEntries(base: string, total: number) {
  const projects = join(base, "projects"), names = new Set(readdirSync(projects));
  for (let i = 0; names.size < total; i++) { const name = `e${i.toString(16).padStart(15, "0")}`; if (names.has(name)) continue; mkdirSync(join(projects, name), { mode: 0o700 }); names.add(name); }
}
function activate(f: Fixture, roots: string[]) {
  const r = run(f, ["migrate", "--sync-placement", ...roots.flatMap(root => ["--writer-root", root]), "--apply", "--json"]);
  if (r.exitCode !== 0) throw Error(`activation failed: ${r.stderr.slice(0, 400)}`);
}

interface Realm { realm: string; outcome: string; publication?: number }
interface Row { exit: string; recommitted: number; scenario: string; run: string; load: string; ms: number; ok: boolean | "skipped" | "crash"; pairsDone: number; pairs: number; newPairs: number; cumulative: number; positions: string; resumed: string; revalidated: number; cacheHits: number; failures: number; lastOk: string; stop: string; phases: string; perPublication: string; proofs: string }
// Cumulative canonical coverage per scenario. `publication` in the JSON is the position inside that run, and a retained
// (resumed) reservation runs first, so each realm is mapped to its canonical pair here: the user realm first, then project
// key hashes in byte order, two per pair (placementInventoryBatches). Only pair ordinals are printed.
const covered = new Set<number>();
function record(scenario: string, label: string, r: ReturnType<typeof run>, base: string, load: number): Row {
  let json: { ok?: boolean; skipped?: string; failure?: { cause?: string }; placementRealms?: Realm[] } = {}, parsed = true;
  try { json = JSON.parse(r.stdout.trim().split("\n").filter(line => line.startsWith("{") || line.startsWith("  ") || line === "}").join("\n")); } catch { json = {}; parsed = false; }
  // #878 follow-up: the child's own exit status is checked first. A signal or timeout (null), or a non-zero exit without a
  // result document, is a crash, never read as a sync outcome.
  const exit = r.exitCode === null ? "signal" : String(r.exitCode), crashed = r.exitCode === null || (!parsed && r.exitCode !== 0) || !parsed;
  const local = (json.placementRealms ?? []).filter(realm => realm.outcome !== "inactive" && realm.outcome !== "not-local" && realm.outcome !== "held");
  const canonical = [...local.filter(realm => realm.realm === "user"), ...local.filter(realm => realm.realm !== "user").sort((a, b) => a.realm < b.realm ? -1 : a.realm > b.realm ? 1 : 0)];
  const pairOf = new Map(canonical.map((realm, index) => [realm.realm, Math.floor(index / 2) + 1]));
  const pairs = Math.ceil(canonical.length / 2), outcomeOf = new Map<number, string[]>();
  for (const realm of local) { const pair = pairOf.get(realm.realm)!; outcomeOf.set(pair, [...(outcomeOf.get(pair) ?? []), realm.outcome]); }
  const firstRun = local.filter(realm => realm.publication === 1).map(realm => pairOf.get(realm.realm)!);
  const resumedPairs = firstRun.length && !firstRun.every(pair => pair === 1) ? [...new Set(firstRun)] : [];
  const pairDone = (pair: number) => (outcomeOf.get(pair) ?? []).every(outcome => outcome === "committed" || outcome === "not-needed") && (outcomeOf.get(pair) ?? []).length > 0;
  const done = Array.from({ length: pairs }, (_, index) => index + 1).filter(pairDone);
  const fresh = done.filter(pair => !covered.has(pair));
  // Duplicate effects: a pair committed again after this scenario already confirmed it (its data did not change in between).
  const recommitted = done.filter(pair => covered.has(pair) && (outcomeOf.get(pair) ?? []).includes("committed")).length;
  for (const pair of done) covered.add(pair);
  // Progress events: a publication (run position) that evaluated policy rows revalidated; one that did not was a no-op cache hit.
  const events = r.stderr.split("\n").filter(line => line.startsWith("{")).map(line => { try { return JSON.parse(line) as { phase?: string; elapsedMs?: number; proofs?: { complete: number; fence: number }; inventory?: { completed: number } }; } catch { return {}; } });
  let current = 0; const evaluated = new Set<number>();
  for (const event of events) { if (event.inventory) current = event.inventory.completed + 1; if (event.phase === "policy-evaluation") evaluated.add(current); }
  const runPositionOf = new Map(local.filter(realm => realm.publication !== undefined).map(realm => [pairOf.get(realm.realm)!, realm.publication!]));
  const revalidated = done.filter(pair => evaluated.has(runPositionOf.get(pair) ?? -1)).length;
  // Time per phase group: the gap between consecutive progress events goes to the earlier event's phase (a phase change is
  // always emitted at once). Bound: writer measurements also run inside later phases (the capture re-check), and fence
  // checks are interleaved with plan, journal and publication, so "wv" is the writer-verification phase, not all writer
  // work, and fences are not separable from the phase they guard.
  const groups: Record<string, string> = { "writer-verification": "wv", "remote-verification": "rv", "source-capture": "cap", "policy-evaluation": "pol", "dependency-decisions": "plan", "artifact-construction": "plan", "publication-plan": "plan", journal: "jrnl", publication: "push", acknowledgment: "push", import: "push", receipt: "push" };
  const spent: Record<string, number> = { wv: 0, rv: 0, cap: 0, pol: 0, plan: 0, jrnl: 0, push: 0 };
  const timed = events.filter(event => typeof event.elapsedMs === "number" && event.phase);
  for (let at = 1; at < timed.length; at++) { const group = groups[timed[at - 1]!.phase!]; if (group) spent[group]! += timed[at]!.elapsedMs! - timed[at - 1]!.elapsedMs!; }
  const proofs = [...events].reverse().find(event => event.proofs)?.proofs;
  const attempted = new Set(local.filter(realm => realm.publication !== undefined && realm.outcome !== "not-run").map(realm => realm.publication!)).size;
  const state = readSyncState(base) as { failures?: number; lastOkAt?: string };
  const lastPhase = [...events].reverse().find(event => event.phase)?.phase ?? "-";
  const symbol = (outcomes: string[]) => outcomes.every(o => o === "committed" || o === "not-needed") ? (outcomes.includes("committed") ? "C" : "N") : outcomes.includes("unknown") ? "?" : outcomes.includes("failed") ? "F" : ".";
  return { exit, recommitted, scenario, run: label, load: load.toFixed(1), ms: r.ms, ok: crashed ? "crash" : json.skipped ? "skipped" : json.ok === true, pairsDone: done.length, pairs, newPairs: fresh.length, cumulative: covered.size,
    positions: Array.from({ length: pairs }, (_, index) => symbol(outcomeOf.get(index + 1) ?? [])).join(""), resumed: resumedPairs.length ? resumedPairs.join("+") : "-",
    revalidated, cacheHits: done.length - revalidated, failures: state.failures ?? 0, lastOk: state.lastOkAt ? "set" : "none", stop: json.ok ? "-" : `${json.failure?.cause ?? "?"}/${lastPhase}`,
    phases: Object.values(spent).map(ms => (ms / 1000).toFixed(1)).join("/"), perPublication: attempted ? (r.ms / attempted / 1000).toFixed(1) : "-", proofs: proofs ? `${proofs.complete}/${proofs.fence}` : "-" };
}
const header = "| scenario | run | exit | load1 | ms | ok | re-committed | pairs done | new | cumulative | canonical pairs | first pair run | revalidated | cache hits | failures | lastOkAt | stop | s per publication with an outcome | phase s wv/rv/cap/pol/plan/jrnl/push | proofs complete/fence |\n|---|---|---|---:|---:|---|---:|---:|---:|---:|---|---|---:|---:|---:|---|---|---:|---|---|";
const line = (row: Row) => `| ${row.scenario} | ${row.run} | ${row.exit} | ${row.load} | ${row.ms} | ${row.ok} | ${row.recommitted} | ${row.pairsDone}/${row.pairs} | ${row.newPairs} | ${row.cumulative}/${row.pairs} | \`${row.positions}\` | ${row.resumed} | ${row.revalidated} | ${row.cacheHits} | ${row.failures} | ${row.lastOk} | ${row.stop} | ${row.perPublication} | ${row.phases} | ${row.proofs} |`;
const due = (f: Fixture, url: string) => ["sync", "--if-due", "--force", "--remote", url, "--json", "--progress", "json"];
const timedRun = (scenario: string, label: string, f: Fixture, args: string[]) => { const load = loadavg()[0]!; return record(scenario, label, run(f, args), f.base, load); };

async function dueUntilOk(scenario: string, f: Fixture, url: string) {
  covered.clear();
  for (let attempt = 1; attempt <= MAX_DUE; attempt++) { const row = timedRun(scenario, `due ${attempt}`, f, due(f, url)); emit(line(row)); if (row.ok === true) return; }
}
async function main() {
  emit(`# #878 due-run progress (due resume, ${process.env.PERF_LABEL ?? "branch"}), ${PROJECTS} project realms + user, ${1 + SYNTHETIC} writer roots (${SYNTHETIC} synthetic x ${FILES_PER_ROOT} files x ${FILE_BYTES} B), ${REPEATS} repeats, Bun ${Bun.version}, ${new Date().toISOString()}`);
  emit("Canonical pairs: C committed, N not-needed, . not-run, ? unknown, F failed; one character per canonical pair (user first, then key-hash order). First pair run: the canonical pair that ran first when it is not pair 1 (a retained reservation, or a due run starting at its resume point). Exit: the child process status, checked before its result; crash means no result document. Re-committed: pairs this scenario had already confirmed that were committed again. Cumulative: canonical pairs confirmed by any run of this scenario. load1: 1-minute load average at the start of the run.\n");
  emit(header);
  for (let repeat = 1; repeat <= REPEATS; repeat++) {
    const { f, roots } = await build();
    try {
      activate(f, roots); const { url } = localRemote(f);
      await dueUntilOk(`cold #${repeat}`, f, url);
      covered.clear(); emit(line(timedRun(`cold #${repeat}`, "plain control", f, ["sync", "--remote", url, "--json", "--progress", "json"])));
      covered.clear(); for (let i = 1; i <= 3; i++) emit(line(timedRun(`warm #${repeat}`, `due ${i}`, f, due(f, url))));
      roots.push(syntheticRoot(f, SYNTHETIC + repeat)); activate(f, roots); await dueUntilOk(`writer+1 #${repeat}`, f, url);
      // (e) inventory change: project directories without generations up to the 2,048-entry snapshot cap (#892), then due runs.
      fillProjectEntries(f.base, 2048); await dueUntilOk(`entries2048 #${repeat}`, f, url);
    } finally { f.close(); }
  }
  for (let repeat = 1; repeat <= REPEATS; repeat++) {
    const { f, roots } = await build();
    try { activate(f, roots); const { url } = localRemote(f); covered.clear(); emit(line(timedRun(`cold plain #${repeat}`, "plain", f, ["sync", "--remote", url, "--json", "--progress", "json"]))); } finally { f.close(); }
  }
}
await main();
