// Stand-in for the installed `vmem` (#1165). It replays the JSON shapes recorded from vmem 0.26.2 and logs each call.
// amem passes only an allowlisted environment, so the script finds its configuration through VMEM_HOME.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface FakeVmem {
  version?: string; vaults?: unknown; topics?: string[]; titles?: Record<string, string>; revision?: string;
  previews?: Record<string, Record<string, unknown>>; raw?: Record<string, string>; sleepMs?: number; sleepOn?: string; fail?: string; exits?: Record<string, number>;
  /** The answer for every page of the topic list after the first. */ laterPage?: unknown;
  /** Keep notes and log lines in `state.json` and record real vault links, as vmem's confirm does. */
  live?: boolean; ids?: Record<string, { project: string }>;
  /** Where a live confirm stops: killed (`die`), failing (`fail`) or waiting (`waitAt`: it writes the file `waiting.<point>`, then waits until the file `go` exists). `only` limits it to one entry. */
  die?: "start" | "note" | "log" | "link"; failAt?: "log" | "link"; waitAt?: "lock" | "start" | "note" | "log" | "link"; only?: string;
  refuse?: Record<string, { code: string; message: string }>; warnings?: string[];
  /** A shell command run after a live confirm wrote everything and before it answers, to break something in amem's home. */ afterWrite?: string;
}
export interface FakeState { notes: Record<string, string>; log: string[] }
if (import.meta.main) {
  const home = process.env.VMEM_HOME!, config = JSON.parse(readFileSync(join(home, "fake.json"), "utf8")) as FakeVmem, args = process.argv.slice(2);
  appendFileSync(join(home, "calls.jsonl"), JSON.stringify({ args, env: process.env }) + "\n");
  if (config.sleepMs) await Bun.sleep(config.sleepMs);
  const flag = (name: string) => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
  const out = (value: unknown, code = 0): never => { console.log(typeof value === "string" ? value : JSON.stringify(value)); process.exit(code); };
  const command = args[0] === "vaults" || args[0] === "graph" ? `${args[0]} ${args[1]}` : args[0]!;
  if (config.sleepOn === command) await Bun.sleep(5000);
  if (config.fail === command) { console.error("vmem: fixture failure"); process.exit(1); }
  if (config.raw?.[command] !== undefined) out(config.raw[command]);
  if (command === "--version") out(config.version ?? "0.26.2");
  if (command === "vaults list") out(config.vaults ?? [{ id: "example", path: "/fixture/vault", kind: "personal", write: "cli", registry: "/fixture/registry.yaml", domains: ["research", "projects"], pii: "allow", piiPolicy: {} }]);
  if (command === "graph snapshot") {
    if (flag("--page") !== undefined && config.laterPage !== undefined) out(config.laterPage);
    const topics = config.topics ?? ["pipelines"], second = flag("--page") !== undefined, ids = second ? topics.slice(1) : ["a-plain-note", ...topics.slice(0, 1)];
    out({ schema: 1, vault: args[2], kind: "nodes", columns: { id: ids, type: ids.map(id => id === "a-plain-note" ? "insight" : "moc") }, next: !second && topics.length > 1 ? "page-2" : null });
  }
  const stateFile = join(home, "state.json"), state: FakeState = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) as FakeState : { notes: {}, log: [] };
  const store = () => writeFileSync(stateFile, JSON.stringify(state)), sha = (value: string) => createHash("sha256").update(value).digest("hex");
  if (command === "show" && config.live) {
    const text = state.notes[args[2]!];
    if (text === undefined) { console.error("vmem: note: unknown target"); process.exit(1); }
    out({ path: args[2]!.replace(/^notes\//, ""), hash: sha(text!), content: text!.slice(0, Number(flag("--max-bytes"))), truncated: false });
  }
  if (command === "log") out({ ok: true, lines: state.log.filter(line => line.includes(args[3]!)), dataLines: state.log.length, warnings: config.warnings ?? [], issues: [] });
  if (command === "promote-from-amem" && config.live) {
    const id = args[2]!.slice(4), project = flag("--project")!, link = flag("--link-to"), title = config.titles?.[id] ?? `Note ${id.slice(0, 8)}`;
    const { openExistingShardStore, openShardStore } = await import("../../src/memory/store.ts"), { aliasedKeys } = await import("../../src/memory/aliases.ts"), { projectState } = await import("../../src/memory/lifecycle.ts"), { recordVaultLink } = await import("../../src/memory/vault.ts"), { createStandalonePolicy } = await import("../../src/memory/policy.ts");
    // From 0.26.7 a project is read with its active older keys, and a missing shard is not created; earlier releases read the current key alone.
    const memoryDir = process.env.AMEM_HOME!, older = aliasedKeys(memoryDir, project), shared = { memoryDir, deferPromotions: true, reconcile: { canonical: project, aliases: older.filter(key => projectState(memoryDir, key) === "active") } };
    const open = () => Bun.semver.order(config.version ?? "0.26.2", "0.26.7") < 0 ? openShardStore({ memoryDir, project, screen: () => "promote" })
      : openExistingShardStore({ ...shared, project }) ?? openExistingShardStore({ ...shared, user: true })!;
    const reader = open(), linked = reader.vaultLinks(project).find(row => row.target === id)?.path ?? null, missing = older.length > 0 && !reader.vaultEntries(project).some(row => row.view.id === id); reader.close();
    if (missing) out({ ok: false, preview: !args.includes("--confirm"), action: "create", applied: false, id, path: null, issues: [{ code: "AMEM", severity: "error", message: "entry is not an available curated entry of this project" }] }, 1);
    const own = Object.keys(state.notes).find(path => state.notes[path]!.includes(`"promoted_from": "mem:${id}"`)), target = link === undefined ? own : `notes/${link}.md`;
    if (link !== undefined && state.notes[target!] === undefined) { console.error("vmem: note: unknown target"); process.exit(1); }
    const path = target ?? `notes/${flag("--stem") ?? title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.md`, body = `---\n"title": "x"\n"promoted_from": "mem:${id}"\n"promoted_at": "2026-12-23"\n---\n# ${title}\n`;
    const fingerprint = sha(JSON.stringify([state.notes, linked, path, config.revision ?? ""]));
    const base = { action: target ? "link" : "create", applied: false, id, path, issues: [] as unknown[], linked, ...(target ? { alreadyLinked: linked === path, ...(link === undefined ? { choices: [`link-only ${path}`] } : {}) } : { text: body }), fingerprint };
    const refusal = config.refuse?.[id];
    if (!args.includes("--confirm")) out({ ...base, ok: true, preview: true, ...config.previews?.[id] });
    const refused = (code: string, message: string) => out({ ...base, ok: false, issues: [{ code, severity: "error", message }] }, 1);
    const at = async (point: "lock" | "start" | "note" | "log" | "link") => {
      if (config.only !== undefined && config.only !== id) return;
      if (config.waitAt === point) {
        const waiting = join(home, `waiting.${point}`); writeFileSync(waiting, "");
        while (!existsSync(join(home, "go"))) await Bun.sleep(20);
        rmSync(waiting);
      }
      if (config.die === point) process.kill(process.pid, "SIGKILL");
    };
    if (existsSync(join(home, "mutation.lock"))) refused("LOCKED", "vault mutation lock unavailable; existing lock is preserved");
    if (refusal) refused(refusal.code, refusal.message);
    if (flag("--fingerprint") !== fingerprint) refused("V09", "stale or missing preview fingerprint");
    await at("lock");
    writeFileSync(join(home, "mutation.lock"), "");
    const { unlinkSync } = await import("node:fs"), record = async () => { const writer = open(); try { await recordVaultLink(writer, id, path, { project, policy: createStandalonePolicy() }); } finally { writer.close(); } };
    await at("start");
    let logged = true;
    if (!target) {
      state.notes[path] = body; store(); await at("note");
      if (config.failAt === "log" && (config.only ?? id) === id) logged = false;
      else { state.log.push(`2026-12-23 12:00  LEARN  ${flag("--log-project")}  mem:${id} → ${path}  — promoted: decision`); store(); }
      await at("log");
    }
    if (config.failAt === "link" && (config.only ?? id) === id) { unlinkSync(join(home, "mutation.lock")); out({ ...base, ok: false, applied: true, linked: null, issues: [{ code: "LINK", severity: "error", message: "note created but the agent-mem link failed" }], note: { changes: [{ path, sha256: sha(body) }] } }, 1); }
    await record(); await at("link"); unlinkSync(join(home, "mutation.lock"));
    if (config.afterWrite !== undefined && (config.only ?? id) === id) Bun.spawnSync(["/bin/sh", "-c", config.afterWrite]);
    out({ ...base, ok: logged, applied: true, linked: path, issues: logged ? [] : [{ code: "LOG_IO", severity: "error", message: "log append failed after successful mutation" }], ...(target ? {} : { note: { changes: [{ path, sha256: sha(body) }] } }) }, logged ? 0 : 1);
  }
  if (command === "show") out({ path: args[2]!.replace(/^notes\//, ""), hash: "c".repeat(64), content: "-", truncated: true });
  if (command === "promote-from-amem") {
    const id = args[2]!.slice(4), title = config.titles?.[id] ?? `Note ${id.slice(0, 8)}`, link = flag("--link-to");
    const path = `notes/${link ?? flag("--stem") ?? title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.md`;
    // As in vmem, the fingerprint of a new note covers the whole vault, here `revision`.
    const fingerprint = createHash("sha256").update(JSON.stringify([config.revision ?? "r1", args])).digest("hex");
    const base = { ok: true, action: link ? "link" : "create", applied: false, id, path, issues: [], ...(link ? {} : { text: `---\ntitle: x\n---\n# ${title}\n\nBody.\n` }), fingerprint, linked: null, ...(link ? { alreadyLinked: false } : {}), preview: true };
    const result: Record<string, unknown> = { ...base, ...config.previews?.[id] };
    if (result.text === "__missing__") delete result.text;
    // vmem 0.26.2 throws for a missing link target: stderr only, exit 1.
    if (link === "missing") { console.error("vmem: note: unknown target"); process.exit(1); }
    out(result, config.exits?.[id] ?? (result.ok ? 0 : 1));
  }
  console.error(`vmem: unexpected command ${args.join(" ")}`); process.exit(2);
}
