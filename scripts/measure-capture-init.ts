/** #1076. Linux diagnostic only. Never modify the checkout or feed these instrumented
 * observations into the installed equivalence or budget proof. */
import { ok, strictEqual } from "node:assert";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readHookSpoolStatus } from "../src/hook-spool.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { realPath } from "../src/memory/platform.ts";
import { hookFixture } from "../test/fakes/hooks-fixture.ts";
import { replaceOnce } from "./measure-hook-aot.ts";

const release = "d65856057974e9b62819d4824eb17a8048e49ec4"; // v0.63.0
const root = dirname(import.meta.dir);

function checked(argv: string[], cwd = root, env?: NodeJS.ProcessEnv) {
  const r = Bun.spawnSync(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 150_000 });
  strictEqual(r.exitCode, 0, argv[0] + " failed");
  return r.stdout.toString().trim();
}

function stage(lab: string, name: string, revision: string, trace?: string) {
  const tree = join(lab, name), tar = tree + ".tar";
  mkdirSync(tree);
  const files = ["src", "bin", "package.json"];
  const entries = checked(["git", "ls-tree", "-r", revision, ...files]);
  ok(entries.split("\n").every(line => /^100(644|755) blob /.test(line)));
  checked(["git", "archive", "--format=tar", "-o", tar, revision, ...files]);
  checked(["tar", "-xf", tar, "-C", tree]);
  symlinkSync(join(root, "node_modules"), join(tree, "node_modules"));
  const file = join(tree, "src/memory/capture.ts");
  ok(realPath(file) === file && lstatSync(file).nlink === 1);
  if (trace) {
    // A synchronous marker survives SIGKILL. A start without an end is censored,
    // never a zero duration. Only synthetic inputs are used in these trees.
    let code = readFileSync(file, "utf8");
    for (const [label, anchor] of [
      ["open", "const db = new Database(file, { create: true });"],
      ["wal", 'db.run("PRAGMA journal_mode = WAL");'],
      ["schema", "boundWal(db);"],
      ["fts", "this.ensureFts();"],
      ["append", "const result = this.db.transaction((): CaptureAppend => {"],
      ["committed", 'if ("id" in result && (row.event === "Record"'],
    ] as const) {
      const before = 'probe("' + label + '"); ';
      const after = label === "wal" || label === "open" || label === "fts" ? ' probe("' + label + 'End");' : "";
      code = replaceOnce(file, code, anchor, before + anchor + after);
    }
    writeFileSync(file, 'import {appendFileSync as mark} from "node:fs";\n' +
      'const probe = key => mark(' + JSON.stringify(trace) + ', JSON.stringify([key,performance.timeOrigin+performance.now()])+"\\n");\n' + code);
  }
  return join(tree, "bin/amem.js");
}

function attempt(entry: string, home: string, trace: string, arm: string, run: number) {
  const f = hookFixture();
  try {
    const call = (marker: string) => {
      writeFileSync(trace, "", { mode: 0o600 });
      const started = performance.timeOrigin + performance.now();
      const result = Bun.spawnSync([process.execPath, "--smol", entry, "hook", "UserPromptSubmit"], {
        env: { ...f.env, HOME: home, TMPDIR: tmpdir() }, cwd: f.cwd, stdin: Buffer.from(JSON.stringify({
          session_id: "first-write", hook_event_name: "UserPromptSubmit", cwd: f.cwd, prompt: marker,
        })), stdout: "pipe", stderr: "pipe", timeout: 3000,
      });
      const wall = performance.timeOrigin + performance.now() - started;
      const spool = readHookSpoolStatus(f.base), metrics = join(f.base, "metrics.jsonl");
      const metric = existsSync(metrics) ? JSON.parse(readFileSync(metrics, "utf8").trim().split("\n").at(-1)!) : {};
      const marks = readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => {
        const [key, at] = JSON.parse(line);
        return [key, +(at - started).toFixed(3)];
      });
      const files = existsSync(f.base) ? readdirSync(f.base, { recursive: true, encoding: "utf8" }) : [];
      const journal = files.some(p => p.endsWith("capture.db-journal"));
      const shardPending = files.filter(p => p.startsWith("projects/") && p.includes("/spool/spool-")).length;
      return { exit: result.exitCode, signal: result.signalCode ?? null, wall: +wall.toFixed(3), marks, journal, shardPending,
        pending: spool.complete ? spool.active.files + spool.reserve.files : null,
        mode: metric.hookRuntime, drained: metric.drained, abandoned: metric.abandonedChildren, handler: metric.wallMs };
    };
    const first = call("initial sample");
    const next = first.pending === 1 ? call("later sample") : undefined;
    // Observe rows only after the possible recovery. Opening the DB between these
    // events could itself affect the recovery of a hot rollback journal.
    let counts: number[] | null = null;
    try {
      const store = new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.cwd, readOnly: true });
      try {
        const rows = store.readPage({ project: f.project, limit: 5 }).rows;
        counts = ["initial sample", "later sample"].map(value => rows.filter(row => row.excerpt === value).length);
      } finally { store.close(); }
    } catch { /* Missing or unreadable is a null observation. */ }
    console.log(JSON.stringify({ kind: "capture-init", arm, run, first, next, counts }));
  } finally { f.close(); }
}

function main() {
  strictEqual(process.platform, "linux");
  const lab = realPath(mkdtempSync(join(tmpdir(), "amem-init-"))), before = process.env.TMPDIR;
  try {
    const trace = join(lab, "times"), tmp = join(lab, "tmp"), head = "d94e11cf768d360e51f17ec87168c4c5f26f9f78";
    mkdirSync(tmp);
    process.env.TMPDIR = tmp;
    const candidate = stage(lab, "candidate", head, trace);
    const suites = [
      ["release", stage(lab, "original", release)],
      ["jit", candidate], ["compiled", candidate],
    ].map(([arm, entry]) => {
      const home = join(lab, "home-" + arm);
      mkdirSync(home, { mode: 0o700 });
      return { arm: arm!, entry: entry!, home };
    });
    const { home } = suites[2]!;
    const status = checked([process.execPath, "--smol", candidate, "setup", "hook-runtime", "--apply", "--json"], lab,
      { PATH: process.env.PATH, HOME: home, AMEM_HOME: join(home, "memory"), TMPDIR: tmp });
    console.log(JSON.stringify({ kind: "init-control", head, release, bun: Bun.version, fs: checked(["stat", "-f", "-c", "%T", tmp]), setup: JSON.parse(status).hookRuntime }));
    ok(JSON.parse(status).hookRuntime.includes("activated"));
    for (let run = 0; run < 90; run++) for (let i = 0; i < suites.length; i++) {
      const { arm, entry, home } = suites[(i + run) % suites.length]!;
      attempt(entry, home, trace, arm, run);
    }
  } finally {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    rmSync(lab, { recursive: true, force: true });
  }
}
if (import.meta.main) main();
