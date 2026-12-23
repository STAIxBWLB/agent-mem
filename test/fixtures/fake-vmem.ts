// Stand-in for the installed `vmem` (#1165). It replays the JSON shapes recorded from vmem 0.26.2 and logs each call.
// amem passes only an allowlisted environment, so the script finds its configuration through VMEM_HOME.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface FakeVmem {
  version?: string; vaults?: unknown; topics?: string[]; titles?: Record<string, string>; revision?: string;
  previews?: Record<string, Record<string, unknown>>; raw?: Record<string, string>; sleepMs?: number; sleepOn?: string; fail?: string; exits?: Record<string, number>;
  /** The answer for every page of the topic list after the first. */ laterPage?: unknown;
}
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
  if (command === "show") out({ path: args[2]!.replace(/^notes\//, ""), hash: "c".repeat(64), text: "-" });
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
