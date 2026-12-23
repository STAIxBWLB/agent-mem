import { completionDefinitions } from "../src/commands-table.ts";

// Keep this list independent of COMMANDS. Exercise the parser and help for destructive,
// interactive and input-dependent paths. The proof also runs real writes in scratch homes.
const probes: Record<string, string[]> = {
  setup: ["claude", "--json"], "skills status": ["--json"], ingest: ["codex", "--json"],
  list: ["--json"], projects: ["--json"], search: ["fixture", "--json"], "config show": ["--json"],
  skills: [], "skills remove": ["claude", "--json"], usage: ["--json"],
  "goal list": ["--json"], "review list": ["--json"], "repo status": ["--json"],
  "config set": [], "capacity apply": [], "goal new": [], "goal show": [], "goal link": [], "goal state": [],
  "goal take": [], "goal done": [], "project archive": [], "project unarchive": [], "project forget": [],
  "project keep-separate": [], "project import": [], "review accept": [], "review reject": [], "review show": [],
  "review decide": [], "alias add": [], "alias remove": [], "alias compare": [], "formats raise": [],
  show: [], confirm: [], reject: [], promote: [], demote: [], forget: [], supersede: [], completion: [],
  "alias list": ["--json"], version: [], help: [], manifest: [], hook: ["PreToolUse"],
};
export const pairCases = [
  "consolidate", "setup", "skills", "skills status", "skills remove", "skills export", "mcp", "manifest",
  "hook", "ingest", "vault-candidates", "vault-promote", "list", "search", "brief", "projects", "usage", "eval", "eval audit",
  "eval audit sample", "eval audit score", "spool", "spool replay", "gc", "capture", "capture export",
  "capture prune", "capture compact", "capture offload", "project", "project export", "project import",
  "project archive", "project unarchive", "project forget", "project keep-separate", "show", "graph",
  "suggestions", "confirm", "reject", "promote", "repo", "repo status", "repo attributes", "demote", "forget",
  "note", "note add", "supersede", "rebuild", "dedupe", "sync", "machine", "import", "import claude-mem",
  "import claude-auto", "import codex", "goal", "goal list", "goal show", "goal new", "goal link", "goal state",
  "goal done", "goal take", "review", "review import", "review show", "review targets", "review list",
  "review accept", "review reject", "review decide", "review walk", "decay", "migrate", "status", "formats",
  "formats raise", "doctor", "purge", "purge remote", "prune", "config", "config show", "config set", "capacity",
  "capacity apply", "alias", "alias list", "alias add", "alias remove", "alias compare", "completion", "help", "version",
].map(path => ({ path, args: [...path.split(" "), ...(probes[path] ?? ["--help"])] }));

export function checkPairCoverage(paths: readonly string[]): void {
  const missing = new Set(completionDefinitions().filter(row => row.path.length).map(row => row.path.join(" ")));
  for (const path of paths) if (!missing.delete(path)) throw Error("Unknown or duplicate parity row: " + path);
  if (missing.size) throw Error("Missing paired parity rows: " + [...missing].join(", "));
}

if (import.meta.main) {
  checkPairCoverage(pairCases.map(row => row.path));
  console.log("compiled pair: OK (" + pairCases.length + " command paths)");
}
