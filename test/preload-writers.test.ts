import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { planFormatRaise, runningAmemRoots } from "../src/memory/formats-raise.ts";
import { listPlacementWriters, omittedLiveRoots, placementWritersText } from "../src/memory/sync-placement-writer-listing.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { activationOwnRoot, placementActivationFixture } from "./fakes/sync-placement-activation.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function install(dir: string, version: string) {
  const root = join(dir, "node_modules", "@staix", "agent-mem");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "src", "index.ts"), "// isolated writer");
  writeFileSync(join(root, "bin", "amem.js"), "// isolated writer", { mode: 0o755 });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version }));
  return root;
}

test("#875: Bun recovery preload cannot shadow the actual host or silently drop a floor reference", async () => {
  const f = await placementActivationFixture();
  cleanup.push(f.close);
  await activateSyncPlacement(f.options("apply"));
  const app = join(f.root, "checkout"), release = join(f.root, "release");
  const old = install(app, "0.44.0"), host = install(release, "0.58.0");
  const capture = join(app, "capture.ts"), main = join(release, "main.js");
  writeFileSync(main, "// main");
  const table = () => `5712 /usr/local/bin/bun --preload ${capture} ${main} --project ${app}`;
  const list = () => listPlacementWriters(f.base, activationOwnRoot, { table, path: "" }, { measure: false });
  const missing = list();
  expect(missing.runningHosts).toEqual([{ pid: 5712, root: host, version: "0.58.0", host: main }]);
  expect(missing.suggestedRoots).toContain(host);
  expect(missing.suggestedRoots).not.toContain(old);
  expect(omittedLiveRoots(missing, [activationOwnRoot])).toEqual([host]);
  expect(placementWritersText(missing)).toContain(old);
  expect(missing.roots?.find(row => row.root === old)).toMatchObject({ class: "unproven", suggested: false });
  expect(missing.renewal?.apply).not.toContain(old);
  const prior = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  cleanup.push(() => { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; });
  const preview = JSON.parse(await runCli(["migrate", "--sync-placement", "--dry-run", "--json"], { cwd: f.root, env: {}, processTable: table }));
  expect(preview.writers.roots.map((row: { root: string }) => row.root).sort()).toEqual(missing.suggestedRoots);
  expect(preview.sequence).toBe(0);
  expect(list().inventory).toEqual(missing.inventory);
  const floor = JSON.parse(await runCli(["formats", "raise", "home", "0.50.0", "--json"], { cwd: f.root, env: {}, processTable: table }));
  expect(floor.writers.map((w: { root: string }) => w.root)).toEqual(expect.arrayContaining([old, host]));
  expect(floor.refusal).toContain(old);
  const gone = join(f.root, "gone");
  const deleted = planFormatRaise(f.base, "home", "0.50.0", {
    writers: [{ source: "sync-placement", root: join(gone, "node_modules", "@staix", "agent-mem"), version: null }],
    incomplete: [], processArgs: [`5712 bun --preload=${gone}/init.ts ${main}`],
  });
  expect(deleted.absent).toEqual([]);
  expect(deleted.ready).toBe(false);
  writeFileSync(capture, "import '@staix/agent-mem';");
  expect(list().suggestedRoots).toEqual(expect.arrayContaining([host, old]));
  // A vanished preload cannot suppress stronger evidence from the same or another process.
  const other = listPlacementWriters(f.base, activationOwnRoot, {
    table: () => table() + "\n5713 bun --preload " + join(app, "missing.js") + " " + main, path: "",
  }, { measure: false });
  expect(other.roots?.find(row => row.root === old)).toMatchObject({ class: "live", suggested: true });
}, 60_000);

test("#875: multiple Bun preloads, an inline flag, and an ordinary CLI keep their own evidence", () => {
  const seen = (args: string) => runningAmemRoots(() => "5712 bun " + args, dir => ["/one", "/two", "/release"].includes(dir)).map(r => r.host ?? r.root);
  expect(seen("--preload /one/init.ts --preload=/two/init.js /release/main.ts")).toEqual(["/release/main.ts", "/one/init.ts", "/two/init.js"]);
  expect(seen("--preload /one/init.ts /cli/bin/amem.js mcp")).toEqual(["/cli", "/one/init.ts"]);
  expect(seen("/cli/bin/amem.js mcp")).toEqual(["/cli"]);
  expect(seen("/release/main.ts /one/data.ts")).toEqual(["/release/main.ts"]);
  expect(seen("--preload /one/init.ts /release/main.ts /two/src/cli.ts")).toEqual(["/release/main.ts", "/one/init.ts"]);
});

test("#875: a vanished preload alone cannot drop an existing pin", async () => {
  const f = await placementActivationFixture();
  cleanup.push(f.close);
  const app = join(f.root, "app"), pinned = install(app, "0.44.0");
  await activateSyncPlacement({ ...f.options("apply"), writerRoots: [activationOwnRoot, pinned] });
  const table = () => `5712 bun --preload ${app}/removed.ts ${activationOwnRoot}/bin/amem.js mcp`;
  const listing = listPlacementWriters(f.base, activationOwnRoot, { table, path: "" }, { measure: false });
  expect(listing.roots?.find(row => row.root === pinned)).toMatchObject({ class: "unproven", suggested: true });
  expect(listing.inventoryMatches).toBe(true);
  expect(omittedLiveRoots(listing, [activationOwnRoot])).toEqual([]);
}, 60_000);
