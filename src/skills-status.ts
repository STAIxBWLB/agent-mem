import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { realPath } from "./memory/platform.ts";
import { skillHostSuiteBound, SKILL_REMOVE_TARGETS } from "./setup.ts";
import { SKILL_NAMES, skillRoot, verifiedSkillMarker } from "./skills-install.ts";

/** #822: read-only per-host skill install state. Writes nothing, spawns nothing, uses no network. */
export const SKILLS_STATUS_SCHEMA = "amem.skills-status/v1";
export type SkillOwner = "suite-link" | "setup-copy" | "export-copy" | "modified" | "foreign" | "absent";
export type SkillStatusRow = {
  host: "claude" | "codex" | "kimi" | "qwen" | "agy"; scope: "user" | "project"; root: string | null;
  linkedRoot: { path: string; target: string } | null; name: string; owner: SkillOwner;
  ownerEvidence: "marker" | "inferred" | "none"; version: string | null; versionSource: "marker" | "package.json" | null;
  repair: string | null; note?: string;
};
export type SkillsStatusReport = { schema: typeof SKILLS_STATUS_SCHEMA; packageVersion: string; workspace: string | null; rows: SkillStatusRow[] };

const defaultPackageRoot = fileURLToPath(new URL("..", import.meta.url));

const shellQuote = (value: string): string => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

function lstat(path: string) { try { return lstatSync(path); } catch { return undefined; } }

/** The first symlink among the root and its ancestors, resolved through realPath. */
function linkedAncestor(root: string): { path: string; target: string } | null {
  for (let cursor = root; ; ) {
    if (lstat(cursor)?.isSymbolicLink()) { try { return { path: cursor, target: realPath(cursor) }; } catch { return { path: cursor, target: "" }; } }
    const parent = dirname(cursor); if (parent === cursor) return null; cursor = parent;
  }
}

/** Version of the amem package that contains `path`, from its package.json. */
function packageVersionOf(path: string): string | null {
  for (let cursor = path; ; ) {
    try {
      const value = JSON.parse(readFileSync(join(cursor, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
      if (value.name === "@staix/agent-mem" && typeof value.version === "string") return value.version;
    } catch { /* keep walking */ }
    const parent = dirname(cursor); if (parent === cursor) return null; cursor = parent;
  }
}

function workspaceOf(cwd: string, given: string | undefined): string | null {
  if (given !== undefined) { try { return realPath(resolve(cwd, given)); } catch { return null; } }
  return lstat(join(cwd, ".agents"))?.isDirectory() ? (() => { try { return realPath(cwd); } catch { return null; } })() : null;
}

export function skillsStatus(options: { cwd: string; workspace?: string; env?: NodeJS.ProcessEnv; packageRoot?: string }): SkillsStatusReport {
  const env = options.env ?? process.env, home = realPath(resolve(env.HOME?.trim() || homedir()));
  const packageVersion = packageVersionOf(options.packageRoot ?? defaultPackageRoot) ?? "unknown";
  const workspace = workspaceOf(options.cwd, options.workspace);
  const configuredSuite = env.AGENT_SUITE_HOME?.trim() || join(env.AGENTHUB_HOME?.trim() || join(home, ".agenthub"), "suite");
  let suitePkgs: string | undefined;
  try { suitePkgs = join(realPath(resolve(configuredSuite)), "pkgs", "amem") + sep; } catch { suitePkgs = undefined; }
  const noWorkspace = options.workspace !== undefined ? `the given --workspace ${options.workspace} does not resolve to a directory` : "no workspace: pass --workspace <dir> to check the agy project scope";
  const rows: SkillStatusRow[] = [];
  // asuite sync --hosts agy always needs a workspace; without one no agy sync command can be named.
  const agySync = workspace ? `asuite sync --tools amem --hosts agy --workspace ${shellQuote(workspace)} --apply` : null;
  const geminiHome = env.GEMINI_CLI_HOME;
  let targetsHome = geminiHome === undefined || geminiHome === "";
  if (geminiHome && isAbsolute(geminiHome)) {
    try { targetsHome = realPath(resolve(geminiHome)) === home; } catch { targetsHome = false; }
  }
  type RootCandidate = { root: string; sync: string | null; reason?: string };
  type Root = { host: SkillStatusRow["host"]; scope: SkillStatusRow["scope"]; root: string | null; managed: boolean; suite: boolean; sync: string | null; fallbacks?: RootCandidate[] };
  const roots: Root[] = SKILL_REMOVE_TARGETS.map(host => ({ host, scope: "user" as const, root: skillRoot(host, env, home) ?? null, managed: true, suite: skillHostSuiteBound(host, env), sync: `asuite sync --tools amem --hosts ${host} --apply` }));
  roots.push({
    host: "agy", scope: "user", root: join(home, ".gemini", "antigravity-cli", "skills"), managed: false, suite: false, sync: agySync,
    fallbacks: [
      { root: join(home, ".gemini", "config", "skills"), sync: null, reason: "this skill root is unmanaged" },
      { root: join(home, ".gemini", "skills"), ...(targetsHome
        ? { sync: "asuite sync --tools amem --hosts gemini --apply" }
        : { sync: null, reason: "GEMINI_CLI_HOME must be unset, empty or an absolute path resolving to HOME" }) },
    ],
  });
  roots.push({ host: "agy", scope: "project", root: workspace ? join(workspace, ".agents", "skills") : null, managed: false, suite: false, sync: agySync });
  for (const r of roots) {
    for (const name of SKILL_NAMES) {
      if (!r.root) {
        rows.push({ host: r.host, scope: r.scope, root: null, linkedRoot: null, name, owner: "absent", ownerEvidence: "none", version: null, versionSource: null, repair: null, note: noWorkspace });
        continue;
      }
      const candidates: RootCandidate[] = [{ root: r.root, sync: r.sync }, ...(r.fallbacks ?? [])];
      const matched = candidates.find(candidate => lstat(join(candidate.root, name))) ?? candidates[0]!;
      const matchedRoot = matched.root, linkedRoot = linkedAncestor(matchedRoot);
      const sync = linkedRoot && matchedRoot !== r.root ? null : matched.sync;
      const base = { host: r.host, scope: r.scope, root: matchedRoot, linkedRoot, name };
      const path = join(matchedRoot, name), stat = lstat(path);
      const linkNote = matched.reason ? { note: matched.reason }
        : linkedRoot ? { note: "the skill root or an ancestor is a symlink, which asuite sync skips" } : {};
      if (!stat) {
        rows.push({ ...base, owner: "absent", ownerEvidence: "none", version: null, versionSource: null, ...linkNote,
          repair: r.managed ? (r.suite ? sync : `amem setup ${r.host} --apply`) : null });
        continue;
      }
      if (stat.isSymbolicLink()) {
        let target: string | undefined; try { target = realPath(path); } catch { target = undefined; }
        // ponytail: suite ownership is inferred from the link target alone because agent-suite publishes no skill receipt contract (its receipts use a private key and schema).
        // Upgrade path: a documented agent-suite skill receipt contract, filed as an agent-suite spec issue, lets this row report receipt evidence instead.
        if (target && suitePkgs && target.startsWith(suitePkgs)) {
          const version = packageVersionOf(target);
          const reason = matchedRoot !== r.root ? linkNote.note
            : version !== packageVersion && !sync ? "pass --workspace <dir> to name the agy sync" : undefined;
          rows.push({ ...base, owner: "suite-link", ownerEvidence: "inferred", version, versionSource: version ? "package.json" : null,
            repair: version !== packageVersion ? sync : null,
            note: `agent-suite receipt not verifiable by amem; inferred from the link target${reason ? `; ${reason}` : ""}` });
        } else rows.push({ ...base, owner: "foreign", ownerEvidence: "none", version: null, versionSource: null, repair: null, note: matched.reason ?? (target ? `symlink to ${target}` : "dangling symlink") });
        continue;
      }
      const marker = stat.isDirectory() ? verifiedSkillMarker(path) : undefined;
      if (marker === "modified") { rows.push({ ...base, owner: "modified", ownerEvidence: "marker", version: null, versionSource: null, repair: null, note: "amem marker does not match the files; inspect by hand", ...linkNote }); continue; }
      if (!marker) { rows.push({ ...base, owner: "foreign", ownerEvidence: "none", version: null, versionSource: null, repair: null, ...linkNote }); continue; }
      const stale = marker.version !== packageVersion;
      rows.push({ ...base, owner: r.managed ? "setup-copy" : "export-copy", ownerEvidence: "marker", version: marker.version, versionSource: "marker",
        repair: r.managed && stale ? (r.suite ? sync : `amem setup ${r.host} --apply`) : null, ...linkNote });
    }
  }
  return { schema: SKILLS_STATUS_SCHEMA, packageVersion, workspace, rows };
}
