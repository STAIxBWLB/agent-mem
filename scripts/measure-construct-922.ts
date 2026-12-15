// #922. The history driver owns the fixture. Each observation runs in a new
// child, with all production checks intact and no search or index catch-up.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PlacementProjection } from "../src/memory/sync-placement-projection.ts";

type Mode = "window" | "anchors" | "open" | "extra-digest" | "open-digest";
const round = (n: number) => Math.round(n * 1000) / 1000;
function memory() {
  const status = readFileSync("/proc/self/status", "utf8");
  const peak = Number(/^VmHWM:\s+(\d+)\s+kB$/m.exec(status)?.[1]);
  const rss = Number(/^VmRSS:\s+(\d+)\s+kB$/m.exec(status)?.[1]);
  if (!peak || !rss) throw Error("missing Linux process counters");
  return { peak: round(peak / 1024), rss: round(rss / 1024) };
}

// Observe the first cold verification, the compact replay and the complete
// projection comparison. Fail on source drift. These edits never reach disk.
function observeProof(mode: Mode) {
  const phases: Record<string, { ms: number; peak: number; rss: number }> = {};
  const counts = { members: 0, verifiedBytes: 0, chunks: 0, decodedBytes: 0, records: 0 };
  const rechecks: [number, number][] = [];
  const start = () => performance.now();
  const end = (name: string, since: number) => {
    if (phases[name]) throw Error("unexpected repeated " + name);
    phases[name] = { ms: round(performance.now() - since), ...memory() };
  };
  let replay = 0, validation = 0, digest = "";
  Object.assign(globalThis, { __proof: {
    verify() {
      if (counts.records) rechecks.push([memory().peak, 0]);
      return start();
    },
    checked() { if (counts.records) rechecks.at(-1)![1] = memory().peak; },
    verified(since: number, members: number, bytes: number) {
      counts.members = members; counts.verifiedBytes = bytes;
      end("verify", since);
    },
    chunk(bytes: number) { counts.chunks++; counts.decodedBytes += bytes; },
    replay() { replay = start(); },
    beforeValidation() { end("replay", replay); validation = start(); },
    validated(hash: string) { end("validation", validation); digest = hash; },
    anchored(projection: PlacementProjection, seals: string[]) {
      if (projection.sequence !== seals.length || projection.headHash !== seals.at(-1)) throw Error("invalid compact frontier");
      counts.records = seals.length;
      if (!digest) end("replay", replay);
      // Live-only positive control: add the same full digest to the same
      // projection, after applying every row. Never omit a frozen comparison.
      if (mode === "extra-digest" || mode === "open-digest") {
        const since = start();
        digest = projection.digest();
        end("validation", since);
      }
    },
  } });
  Bun.plugin({ name: "synthetic-construct", setup(builder) {
    builder.onLoad({ filter: /[/]src[/]memory[/]sync-placement-(checkpoint|journal)-storage[.]ts$/ }, ({ path }) => {
      let source = readFileSync(path, "utf8");
      const before = (needle: string, code: string) => {
        const parts = source.split(needle);
        if (parts.length !== 2) throw Error("check the construction probe anchor " + needle);
        source = parts.join(code + "\n" + needle);
      };
      if (path.endsWith("checkpoint-storage.ts")) {
        before("const stamps: unknown[] = [];", "const verifyStart = globalThis.__proof.verify();");
        before("archiveProof = key;", "globalThis.__proof.verified(verifyStart, members, bytes);");
        before("return sha(Buffer.from(key));", "globalThis.__proof.checked();");
      } else {
        before("let start = 0;", "globalThis.__proof.chunk(bytes.length);");
        before("const archive = replayArchive(", "globalThis.__proof.replay();");
        before("const sealed = p.window.projection;", "if (projection.sequence) globalThis.__proof.beforeValidation();");
        before("if (!seals) archiveReplay =", "if (projection.sequence) globalThis.__proof.validated(sealed.projectionHash);");
        before("if (seals) return rememberAnchors(", "if (seals) globalThis.__proof.anchored(projection, seals);");
      }
      return { contents: source, loader: "ts" };
    });
  } });
  return { start, end, phases, counts, rechecks, digest: () => digest };
}

async function traceConstruct(mode: Mode, home: string) {
  const probe = observeProof(mode);
  const { readPlacementRuntimeMarkers } = await import("../src/memory/sync-placement-guard.ts");
  const { readActivePlacementBinding } = await import("../src/memory/sync-placement-active.ts");
  const { resolvePlacementWindow } = await import("../src/memory/sync-placement-checkpoint-storage.ts");
  const { readPlacementWriterJournalAnchors } = await import("../src/memory/sync-placement-journal-storage.ts");
  const { memoryProjectKey } = await import("../src/memory/project.ts");
  const { openExistingShardStore } = await import("../src/memory/store.ts");
  const project = memoryProjectKey(process.cwd()), markers = readPlacementRuntimeMarkers(home);
  const hash = readActivePlacementBinding(home, markers.profile, markers.shards)!.profile.placementHead;
  const initial = memory();
  if (mode === "window") {
    const since = probe.start();
    resolvePlacementWindow(home, hash);
    probe.end("window", since);
  } else {
    if (mode === "anchors" || mode === "extra-digest") {
      const since = probe.start();
      readPlacementWriterJournalAnchors(home, hash);
      probe.end("anchors", since);
    }
    if (mode !== "extra-digest") {
      const since = probe.start();
      const store = openExistingShardStore({ memoryDir: home, project, deferPromotions: true });
      if (!store) throw Error("synthetic shard missing");
      try { probe.end(mode === "anchors" ? "warmOpen" : "coldOpen", since); }
      finally { store.close(); }
    }
  }
  return { initial, phases: probe.phases, counts: probe.counts, rechecks: probe.rechecks, digest: probe.digest() };
}

if (import.meta.main) {
  const root = process.env.HOME, mode = process.argv[2];
  if (!root?.includes("/amem-search-r3-870-") || process.env.TMPDIR !== root || process.cwd() !== join(root, "project")
    || process.env.AMEM_HOME !== join(root, "memory") || !["window", "anchors", "open", "extra-digest", "open-digest"].includes(mode ?? ""))
    throw Error("use the isolated --construct-phases driver");
  console.log(JSON.stringify(await traceConstruct(mode as Mode, process.env.AMEM_HOME)));
}

// Keep only the synthetic comparison hash in the parent, never output it.
let liveDigest: string | undefined;
export async function measureConstructPhases(root: string, home: string, cwd: string, stage: string, smoke: boolean) {
  const frozen = stage === "frozen-journal";
  const modes: Mode[] = ["window", "anchors", "open"];
  if (!frozen) modes.push("extra-digest", "open-digest");
  const env = { HOME: root, AMEM_HOME: home, TMPDIR: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  for (let run = 0; run < (smoke ? 1 : 5); run++) {
    const first = run % modes.length;
    for (const mode of [...modes.slice(first), ...modes.slice(0, first)]) {
      const child = Bun.spawnSync([process.execPath, "--smol", import.meta.path, mode], { cwd, env, stdout: "pipe", stderr: "pipe" });
      if (!child.success) throw Error(child.stderr.toString().slice(-1000));
      const { digest, ...sample } = JSON.parse(child.stdout.toString()) as Awaited<ReturnType<typeof traceConstruct>>;
      const { counts, phases } = sample;
      if (!phases.verify || !counts.members || !counts.verifiedBytes || (mode !== "window" &&
        (!phases.replay || counts.chunks !== (smoke ? 2 : 238) || counts.records !== (smoke ? 8 : 14280) || !counts.decodedBytes)))
        throw Error("unexpected construction probe counts");
      if (mode.endsWith("-digest")) liveDigest ??= digest;
      if ((mode.endsWith("-digest") || (frozen && mode !== "window")) && (!phases.validation || !digest || digest !== liveDigest))
        throw Error("synthetic projection validation mismatch");
      const load = Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0]);
      if (!Number.isFinite(load)) throw Error("missing Linux load");
      console.log(JSON.stringify({ stage, run: run + 1, mode, load, ...sample }));
    }
  }
}
