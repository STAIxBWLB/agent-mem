import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { COMMANDS, type CommandDefinition } from "../src/commands-table.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { realPath } from "../src/memory/platform.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { MemoryStore } from "../src/memory/store.ts";

// #1129 R3 and D8: a command a person runs either never looks at settings.json, or refuses an invalid one. A flag given
// explicitly skips the configured default, so each command runs here with its flags. Only D8's three reports go on.
const EXEMPT = ["status", "status --json", "projects", "projects --all", "sync --status"];
/** Not run here: they write outside the memory home, need a terminal or an agent host, or run until stopped. */
const NOT_RUN = ["setup", "skills status", "skills remove", "skills export", "mcp", "hook", "ingest", "review walk", "completion", "help", "version"];
const CASES = `consolidate|consolidate --project KEY|manifest|vault-promote|vault-promote --project KEY|vault-candidates --limit 5|vault-candidates --all-projects --limit 5|vault-candidates --project KEY --limit 5
list --limit 5|list --limit 5 --history|search probe --limit 5|search probe --limit 5 --explain|search probe --all-projects --limit 5|brief --for probe --bytes 500|usage --limit 5|usage --limit 5 --json|usage --limit 5 --all
eval --k 5|eval audit sample --n 1 --seed a --project KEY|eval audit score OUT|spool replay|gc --batches 1|gc --batches 1 --confirm|gc --empty-shards|gc --empty-shards --confirm
capture export KEY --session a --format jsonl --read-only|capture prune --class hook --project KEY --before 2026-01-01|capture prune --class hook --all --before 2026-01-01|capture compact --project KEY|capture compact --all|capture offload --to OUT --project KEY|capture offload --to OUT --all
project export KEY --to OUT|project export KEY --to OUT --include-capture|project export KEY --format jsonl --read-only --limit 5|project import KEY --from FILE|project archive KEY|project unarchive KEY|project forget KEY|project forget KEY --json|project forget KEY --confirm|project keep-separate
show NOTE|show NOTE --history|show NOTE --read-only|graph NOTE --hops 1|suggestions|confirm NOTE|reject NOTE|promote NOTE|demote NOTE|forget NOTE|supersede NOTE NOTE2|note add text --kind decision|rebuild|dedupe|dedupe --apply
repo status|repo attributes|repo attributes --confirm|sync|sync --force|machine|machine --label box|import claude-mem --limit 5 --capture-days 5|import claude-auto --from DIR|import codex --from DIR
goal list|goal list --all|goal show x|goal new title|goal link x 1|goal state x doing|goal done x|goal take x --force
review import FILE|review show CANDIDATE|review targets --limit 5|review targets --project KEY --limit 5|review list --limit 5|review accept CANDIDATE|review reject CANDIDATE|review decide CANDIDATE accept|review decide CANDIDATE accept --confirm
decay --days 30|decay NOTE --propose|migrate --shards --dry-run|migrate --dry-run|migrate --check|formats raise capture 1|doctor|doctor --json|purge NOTE|purge NOTE --json|purge remote --out OUT|prune --cutoff CUTOFF --dry-run
config show|config set search.limit 5|capacity --disk-share 0.02|capacity --disk-share 0.02 --json|capacity apply --disk-share 0.02|capacity apply --split --disk-share 0.02|capacity apply --cap-mb 100 --retention-days 40
alias list|alias add github.com/a/b KEY|alias remove github.com/a/b|alias compare github.com/a/b KEY`.split(/[|\n]/);

const roots: string[] = [], saved = process.env.AMEM_HOME;
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; });

/** The candidate cites a session whose capture shard exists, so `review decide` opens that shard. */
const SESSION = "0123456789abcdef";
function rig() {
  const root = realPath(fs.mkdtempSync(join(tmpdir(), "amem-strict-"))), base = join(root, "memory"), cwd = join(root, "repo"); roots.push(root);
  for (const dir of [base, cwd, join(root, "dir")]) fs.mkdirSync(dir);
  fs.writeFileSync(join(root, "file.jsonl"), "");
  expect(Bun.spawnSync(["git", "init", "-q", cwd]).exitCode).toBe(0);
  const project = memoryProjectKey(cwd), store = new MemoryStore({ memoryDir: base, deferPromotions: true });
  const note = (text: string) => store.note({ op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", about: ["path:a.ts"], text })!;
  let ids: string[]; try { ids = [note("probe alpha"), note("probe beta")]; } finally { store.close(); }
  const capture = new CaptureStore({ memoryDir: base, project }); try { capture.append({ project, agent: "codex", event: "Stop", excerpt: "probe alpha", session: SESSION }); } finally { capture.close(); }
  const candidates = new CandidateStore({ memoryDir: base }); let candidate: string;
  try { candidate = candidates.put({ kind: "memory", project, text: "probe gamma", noteKind: "decision", evidenceRefs: ["file:a.ts"], origin: "manual" } as unknown as Parameters<CandidateStore["put"]>[0], "public", { session: SESSION }); } finally { candidates.close(); }
  const words: Record<string, string> = { KEY: project, OUT: join(root, "out"), DIR: join(root, "dir"), FILE: join(root, "file.jsonl"), NOTE: ids[0]!, NOTE2: ids[1]!, CANDIDATE: candidate, CUTOFF: new Date(Date.now() - 1000).toISOString() };
  return { root, base, cwd, file: join(base, "settings.json"), argv: (line: string) => line.split(" ").map(word => words[word] ?? word) };
}

const tree = (dir: string) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name)).filter(file => !/-(wal|shm)$/.test(file)).map(file => `${file} ${Bun.hash(fs.readFileSync(file))}`).sort();

/** Runs one command against a settings file (invalid by default); `looked` says whether it opened or checked that file, `opens` how often it read it. */
async function run(line: string, settings = "{ broken", first?: string, repository?: string) {
  const f = rig(); process.env.AMEM_HOME = f.base; fs.writeFileSync(f.file, settings);
  const watched = repository === undefined ? f.file : join(f.cwd, ".amem", "settings.json");
  if (repository !== undefined) { fs.mkdirSync(join(f.cwd, ".amem")); fs.writeFileSync(watched, repository); }
  if (first !== undefined) await runCli(f.argv(first), { cwd: f.cwd, env: {}, stdinTTY: false });
  const real = { openSync: fs.openSync, lstatSync: fs.lstatSync }; let looked = false, opens = 0; const before = tree(f.root);
  for (const name of ["openSync", "lstatSync"] as const) (fs as any)[name] = (path: unknown, ...rest: unknown[]) => { looked ||= path === watched; if (name === "openSync" && path === watched) opens++; return (real[name] as any)(path, ...rest); };
  syncBuiltinESMExports();
  // vault-promote must never find an installed vmem here: it would read a real vault registry.
  try { const error = await runCli(f.argv(line), { cwd: f.cwd, env: line.startsWith("vault-promote") ? { PATH: "/usr/bin:/bin" } : {}, stdinTTY: false }).then(() => undefined, error => String(error?.message)); return { error, looked, opens, changed: tree(f.root).filter(row => !before.includes(row)) }; }
  finally { Object.assign(fs, real); syncBuiltinESMExports(); }
}

test("every command has a case, or a reason not to run here", () => {
  const leaves: string[] = [], walk = (definition: CommandDefinition, path: string) => {
    if (definition.commands) for (const [name, child] of Object.entries(definition.commands)) walk(child, `${path} ${name}`); else leaves.push(path);
  };
  for (const [name, definition] of Object.entries(COMMANDS)) walk(definition, name);
  const covered = [...CASES, ...EXEMPT, ...NOT_RUN];
  expect(leaves.filter(leaf => !covered.some(line => line === leaf || line.startsWith(`${leaf} `)))).toEqual([]);
});

test("a command that looks at an invalid settings file refuses it", async () => {
  const served: string[] = [], refused: string[] = [], wrote: string[] = [];
  for (const line of CASES) { const r = await run(line); if (r.error?.includes("settings.json")) { refused.push(line); if (r.changed.length) wrote.push(`${line} -> ${r.changed.join(", ")}`); } else if (r.looked) served.push(`${line} -> ${r.error ?? "ran"}`); }
  expect(served).toEqual([]);
  expect(wrote).toEqual([]); // a refusal comes before the first effect
  // The explicit flags the reviews found, and the rule's own positive case.
  for (const line of ["usage --limit 5", "usage --limit 5 --json", "usage --limit 5 --all", "capacity --disk-share 0.02", "capacity --disk-share 0.02 --json", "gc --batches 1 --confirm", "project forget KEY", "review list --limit 5"]) expect(refused).toContain(line);
}, 120_000);

test("a command that looks at an invalid repository settings file refuses it before its first effect", async () => {
  const served: string[] = [], refused: string[] = [], wrote: string[] = [];
  for (const line of CASES) {
    const r = await run(line, "{}", undefined, JSON.stringify({ "capture.max_excerpt": 5, unknown: 1 }));
    if (r.error?.includes("settings.json")) { refused.push(line); if (r.changed.length) wrote.push(`${line} -> ${r.changed.join(", ")}`); } else if (r.looked) served.push(`${line} -> ${r.error ?? "ran"}`);
  }
  expect(served).toEqual([]);
  expect(wrote).toEqual([]);
  for (const line of ["import claude-mem --limit 5 --capture-days 5", "review decide CANDIDATE accept"]) expect(refused).toContain(line);
}, 120_000);

test("D8: only status, projects and sync --status go on with an invalid settings file", async () => {
  for (const line of EXEMPT) expect((await run(line)).error, line).toBeUndefined();
}, 60_000);

test("R3: a command reads settings.json at most once", async () => {
  const CONFIRMED: [string, string?][] = [["gc --confirm"], ["gc"], ["gc --empty-shards --confirm"], ["decay"], ["decay --propose"], ["decay --days 30 --apply --confirm"], ["decay --days 30 --apply --confirm --forget"],
    ["capacity apply --confirm", "capacity apply"], ["capacity apply --split --confirm", "capacity apply --split"], ["project forget KEY --confirm"], ["search probe"], ["search probe --all-projects"], ["list"],
    ["brief --for probe"], ["vault-candidates"], ["review list"], ["migrate --shards --apply"], ["review decide CANDIDATE reject --confirm"]];
  const repeated: string[] = [], opened = new Map<string, number>();
  for (const [line, first] of [...CASES.map((line): [string] => [line]), ...CONFIRMED]) {
    const { opens } = await run(line, JSON.stringify({ "search.limit": 7 }), first);
    opened.set(line, opens); if (opens > 1) repeated.push(`${line}: ${opens}`);
  }
  expect(repeated).toEqual([]);
  // The counter works: these are known to need a setting.
  for (const line of ["gc --confirm", "decay", "review accept CANDIDATE", "consolidate", "forget NOTE", "search probe", "capacity apply --split --confirm", "project export KEY --to OUT --include-capture"]) expect(opened.get(line), line).toBe(1);
}, 180_000);
