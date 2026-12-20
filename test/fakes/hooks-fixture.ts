import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { MemoryStore } from "../../src/memory/store.ts";
import { WorkListStore } from "../../src/memory/work-lists.ts";
import { CaptureStore } from "../../src/memory/capture.ts";
import { memoryProjectKey } from "../../src/memory/project.ts";
import { realPath } from "../../src/memory/platform.ts";

export const hookEvents = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "SessionEnd"] as const;
export const hookBin = resolve(import.meta.dir, "../../bin/amem.js");
export const workMarker = "p3-work-marker";

// #970: worker metrics cover the current file only, and even a successfully fitted compact
// excerpt reports partial coverage. Observe the actual inner deadline checks in this call.
export function recapDeadlineProbe(root: string, phase: "sibling" | "compact") {
  const preload = join(root, `recap-${crypto.randomUUID()}.ts`), marker = preload + ".deadline";
  const worker = resolve(import.meta.dir, "../../src/session-brief-worker.ts");
  const file = phase === "sibling" ? "hook-transcript.ts" : "session-brief.ts";
  let source = readFileSync(resolve(import.meta.dir, "../../src", file), "utf8");
  const replace = (anchor: string, observed: string, count = 1) => {
    if (source.split(anchor).length !== count + 1) throw Error("recap deadline anchor changed: " + anchor);
    source = source.replaceAll(anchor, observed);
  };
  if (phase === "sibling") {
    replace("Math.min(options.timeRemaining(), deadline - performance.now())", "globalThis.observeRemaining($&)");
    replace('if (!progress || progress.stopReason === "unavailable")', 'if (progress?.stopReason === "deadline") globalThis.observeRemaining(0); $&');
  } else {
    replace("compact && remainingRead()", "compact && globalThis.observeRemaining(remainingRead())");
    replace("due: () => remainingRead()", "due: () => globalThis.observeRemaining(remainingRead())");
    replace("if (remainingScan() <= 0)", "if (globalThis.observeRemaining(remainingScan()) <= 0)", 2);
  }
  writeFileSync(preload, `import { writeFileSync } from "node:fs";
globalThis.observeRemaining = ms => { if (ms <= 0) writeFileSync(${JSON.stringify(marker)}, "deadline"); return ms; };
Bun.plugin({ name: "recap-deadline", setup(b) {
  b.onLoad({ filter: /[/]${file.replace(".", "[.]")}$/ }, () => ({ loader: "ts", contents: ${JSON.stringify(source)} }));
} });
const spawn = Bun.spawn.bind(Bun);
Bun.spawn = (argv, opts) => Array.isArray(argv) && argv[2] === ${JSON.stringify(worker)}
  ? spawn([argv[0], argv[1], "--preload", import.meta.path, ...argv.slice(2)], opts) : spawn(argv, opts);`);
  return { env: { BUN_OPTIONS: `--preload=${preload}` }, stopped: () => existsSync(marker) };
}

export function hookFixture(remote?: string) {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-hooks-"))), cwd = join(root, "project"), base = join(root, "memory");
  const home = join(root, "home"); mkdirSync(cwd); mkdirSync(home);
  const env: NodeJS.ProcessEnv = { PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`, HOME: home, AMEM_HOME: base, AGENTHUB_HOME: root, XDG_CONFIG_HOME: join(home, ".config"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0", CLAUDECODE: "1", CODEX_HOME: join(home, ".codex") };
  const git = Bun.spawnSync(["git", "init", "--quiet", cwd], { env, stdout: "pipe", stderr: "pipe", timeout: 3000 });
  if (git.exitCode !== 0) throw new Error("fixture git init failed");
  if (remote) {
    const configured = Bun.spawnSync(["git", "-C", cwd, "remote", "add", "origin", remote], { env, stdout: "pipe", stderr: "pipe", timeout: 3000 });
    if (configured.exitCode !== 0) throw new Error("fixture remote configuration failed");
  }
  // The fixture's own Git env cannot reach this lookup: drop inherited GIT_DIR-style routing.
  const project = memoryProjectKey(cwd, { repositoryIsolation: true });
  let functionalEntry: string | undefined;

  return { root, cwd, base, env, project,
    close: () => rmSync(root, { recursive: true, force: true }),
    run(event: string, payload: unknown = {}, extra: NodeJS.ProcessEnv = {}, host?: "gemini") {
      return Bun.spawnSync([hookBin, "hook", event, ...(host ? ["--host", host] : [])], { cwd, env: { ...env, ...extra }, stdin: typeof payload === "string" ? Buffer.from(payload) : Buffer.from(JSON.stringify({ session_id: "p3-fixture", hook_event_name: event, cwd, ...payload as object })), stdout: "pipe", stderr: "pipe", timeout: 3000 });
    },
    // Test-only transport: run the real parser/handler without making functional assertions depend on R2 timing.
    // The actual bin path above and dedicated budget/cold probes keep their native 140/150/100 limits.
    /** `hostDeadlineMs` (default 2000) is the explicit host handler budget; tests that must reach a worker point use it. */
    runFunctional(event: string, payload: unknown = {}, extra: NodeJS.ProcessEnv = {}, hostDeadlineMs = 2000, hookHost?: "codex" | "qwen" | "kimi" | "gemini") {
      if (!functionalEntry) {
        functionalEntry = join(root, "functional-hook.ts");
        const hooks = resolve(import.meta.dir, "../../src/hooks.ts");
        writeFileSync(functionalEntry, `import { hookMain } from ${JSON.stringify(hooks)};const startedAt=performance.now();const output=await hookMain(process.argv.slice(2),startedAt,{deadlineMs:Number(process.env.AMEM_TEST_HOST_DEADLINE_MS)||2000});if(output)console.log(output);`, { mode: 0o600, flag: "wx" });
      }
      return Bun.spawnSync([process.execPath, "--smol", functionalEntry, event, ...(hookHost ? ["--host", hookHost] : [])], { cwd, env: { ...env, ...extra, AMEM_TEST_HOST_DEADLINE_MS: String(hostDeadlineMs) }, stdin: typeof payload === "string" ? Buffer.from(payload) : Buffer.from(JSON.stringify({ session_id: "p3-fixture", hook_event_name: event, cwd, ...payload as object })), stdout: "pipe", stderr: "pipe", timeout: 3000 + hostDeadlineMs });
    },
    rows() {
      // ponytail: retry schema/lock races for 1 s only; an explicit worker-ready barrier is the upgrade.
      const deadline = performance.now() + 1000;
      for (;;) {
        try {
          const capture = new CaptureStore({ home: root, project });
          // #1091: page by id; one rows() call is the oldest 1,000 rows only.
          try {
            const all: ReturnType<typeof capture.rows> = [];
            for (let sinceId: number | undefined; ;) {
              const page = capture.rows({ project, sinceId, limit: 1000 });
              all.push(...page);
              if (page.length < 1000) return all;
              sinceId = page.at(-1)!.id;
            }
          } finally { capture.close(); }
        } catch (error) {
          if (!/no such table: rows|lock|busy/i.test((error as Error)?.message ?? "") || performance.now() >= deadline) throw error;
          Bun.sleepSync(20);
        }
      }
    },
    async seed() {
      const store = new MemoryStore({ home: root, screen: () => "keep" });
      try { store.note({ op: "note", project, scope: "project", tier: "long", kind: "contract", peer: "fixture", text: "p3 curated public fixture", about: [], source: "person" }); } finally { store.close(); }
      const work = new WorkListStore({ base, project, policy: () => true });
      try { await work.write("p3-budget-work", { task: workMarker, status: "doing" }); } finally { work.close(); }
      const capture = new CaptureStore({ home: root, project });
      try { capture.append({ project, agent: "fixture", event: "PostToolUse", excerpt: "p3 public capture fixture" }); } finally { capture.close(); }
    },
  };
}
