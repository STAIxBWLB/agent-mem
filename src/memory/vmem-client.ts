import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { memorySubprocessEnv } from "./platform.ts";

/**
 * #1165: the only connection to vault-mem is its installed `vmem` command, started on demand with an argument list and no shell.
 * Its output is untrusted input: every field used here is checked for shape and size. Nothing in this module can confirm a write.
 */
export const VMEM_MIN_VERSION = "0.26.2";
const CALL_MS = 30_000, OUTPUT_BYTES = 4 * 1024 * 1024, PAGES = 64;
/** The keys vmem itself declares (`MCP_ENV_KEYS` in its src/runtime.ts). AMEM_HOME is always the home amem resolved. */
const ENV_KEYS = ["VMEM_HOME", "AGENTHUB_HOME", "AMEM_HOME", "HOME", "PATH", "XDG_CONFIG_HOME", "TMPDIR", "TMP", "TEMP", "USER", "LOGNAME", "LANG", "LC_ALL"] as const;

/** As in style.ts, which the plan writer must not import (#592). */
const singleLine = (value: string): string => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");

/** A refusal with its cause and next step. A marked session sees it only after the policy screen. */
export class VaultPromoteRefusal extends Error {
  /** `declined`: the error vmem itself printed for this request, as opposed to a timeout, an output limit or a malformed answer. */
  constructor(message: string, readonly exitCode: 1 | 2 = 1, readonly declined?: string) { super(singleLine(message)); this.name = "VaultPromoteRefusal"; }
}

export interface VmemVault { id: string; path: string; kind: "personal" | "org"; write: "mcp" | "cli" | "none"; domains: string[]; registry: string | null; policyDigestInput: unknown }
export interface VmemIssue { code: string; severity: string; message: string; path?: string }
export interface VmemPreview {
  ok: boolean; action: "create" | "link"; path: string | null; text: string | null;
  /** The issues that concern this item: see `concerns`. */
  issues: VmemIssue[];
  /** How many warnings vmem gave about other notes in the vault. */
  otherWarnings: number;
  possibleDuplicates: string[]; choices: string[]; linked: string | null; alreadyLinked: boolean;
  /** Content hash of the existing note a link points to. */
  targetHash: string | null;
}
export interface VmemPreviewRequest { id: string; project: string; vault: string; domain?: string; topics?: readonly string[]; type?: string; stem?: string; logProject?: string; linkTo?: string }
export interface VmemClient {
  readonly version: string;
  vaults(): VmemVault[];
  /** Stems of the vault's topic (`moc`) notes, or undefined when vmem cannot list them. */
  topicNotes(vault: string): string[] | undefined;
  preview(request: VmemPreviewRequest): VmemPreview;
}

const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const malformed = (what: string): never => { throw new VaultPromoteRefusal(`vmem returned an unexpected ${what}; nothing was saved. Check vmem doctor, then run amem vault-promote again.`); };
function text(value: unknown, max: number, what: string): string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0") ? value : malformed(what);
}
function list<T>(value: unknown, max: number, what: string, item: (entry: unknown) => T): T[] {
  return Array.isArray(value) && value.length <= max ? value.map(item) : malformed(what);
}
const optional = <T>(value: unknown, read: (value: unknown) => T): T | null => value === undefined || value === null ? null : read(value);

/**
 * vmem also reports existing problems in notes the item does not touch. An item keeps every error, every possible duplicate (V08, whose
 * path is the similar existing note), every issue without a path and every issue on its own path.
 */
const concerns = (issue: VmemIssue, path: string | null) => issue.severity === "error" || issue.code === "V08" || issue.path === undefined || issue.path === path;

/** The note path vmem gives a stem (its `notePath`). */
const stemPath = (stem: string) => stem.startsWith("notes/") ? stem : `notes/${stem.endsWith(".md") ? stem : `${stem}.md`}`;

/** The path as found, never its link target: a suite install links `vmem` to one launcher that picks the tool by the name it was started with. */
function findVmem(path: string | undefined): string {
  for (const dir of (path ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, "vmem");
    try { if (!statSync(file).isFile()) continue; accessSync(file, constants.X_OK); return file; } catch { /* not in this directory */ }
  }
  throw new VaultPromoteRefusal(`vmem is not installed or not on PATH. Install vault-mem ${VMEM_MIN_VERSION} or later, then run amem vault-promote again. Other amem commands do not need it.`);
}

function supported(version: string): boolean {
  const parse = (value: string) => /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(value)?.slice(1).map(Number);
  const have = parse(version), need = parse(VMEM_MIN_VERSION)!;
  if (!have) return false;
  for (let i = 0; i < 3; i++) if (have[i] !== need[i]) return have[i]! > need[i]!;
  return true;
}

/** `remaining` is the time left for the whole command; a call never outlives it. */
export function openVmem(base: string, options: { env?: NodeJS.ProcessEnv; remaining?: () => number } = {}): VmemClient {
  const source = options.env ?? memorySubprocessEnv(), env: NodeJS.ProcessEnv = {};
  for (const key of ENV_KEYS) if (source[key] !== undefined) env[key] = source[key];
  env.AMEM_HOME = base;
  const file = findVmem(source.PATH), cwd = existsSync(base) ? base : tmpdir();

  const run = (args: string[]): { status: number; stdout: string; stderr: string } => {
    const timeout = Math.max(1, Math.min(CALL_MS, Math.floor(options.remaining?.() ?? CALL_MS)));
    const result = spawnSync(file, args, { cwd, env, encoding: "utf8", shell: false, stdio: ["ignore", "pipe", "pipe"], timeout, killSignal: "SIGKILL", maxBuffer: OUTPUT_BYTES });
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ETIMEDOUT") throw new VaultPromoteRefusal("vmem did not answer in time; nothing was saved. Check vmem doctor, or select fewer notes, then run amem vault-promote again.");
    if (code === "ENOBUFS") throw new VaultPromoteRefusal("vmem returned more output than amem accepts; nothing was saved. Select fewer notes, then run amem vault-promote again.");
    if (result.error || result.status === null) throw new VaultPromoteRefusal("vmem could not be started or was stopped; nothing was saved. Check vmem doctor, then run amem vault-promote again.");
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  /** `refusable`: exit 1 with a JSON result is an answer (a refused preview), not a failed call. */
  const json = (args: string[], what: string, refusable = false): Record<string, unknown> | unknown[] => {
    const result = run([...args, "--json"]);
    let value: unknown;
    try { value = JSON.parse(result.stdout); } catch { value = undefined; }
    if (result.status === 0 || refusable && result.status === 1 && value !== undefined) {
      // A preview's exit code and its `ok` must agree: a success body from a failed process is not a success.
      if (value === null || typeof value !== "object" || refusable && (value as Record<string, unknown>).ok !== (result.status === 0)) return malformed(what);
      return value as Record<string, unknown> | unknown[];
    }
    const detail = singleLine(result.stderr).trim().replace(/^vmem: /, "").slice(0, 300);
    throw new VaultPromoteRefusal(`vmem refused the ${what}${detail ? `: ${detail}` : ""}. Nothing was saved. Correct it, then run amem vault-promote again.`, 1, result.status === 1 && !result.stdout.trim() && detail ? detail : undefined);
  };

  const versionResult = run(["--version"]), version = versionResult.stdout.trim();
  if (versionResult.status !== 0 || !supported(version))
    throw new VaultPromoteRefusal(`vmem ${/^[\w.+-]{1,40}$/.test(version) ? version : "(unknown version)"} is not supported. Install vault-mem ${VMEM_MIN_VERSION} or a later release, then run amem vault-promote again.`);

  return {
    version,
    vaults() {
      return list(json(["vaults", "list"], "vault list"), 1000, "vault list", entry => {
        const row = record(entry) ?? malformed("vault list");
        const write = row.write === "mcp" || row.write === "cli" || row.write === "none" ? row.write : malformed("vault write policy");
        const kind = row.kind === "personal" || row.kind === "org" ? row.kind : malformed("vault kind");
        return { id: text(row.id, 200, "vault ID"), path: text(row.path, 4096, "vault path"), kind, write,
          domains: list(row.domains, 1000, "domain list", value => text(value, 200, "domain")),
          registry: optional(row.registry, value => text(value, 4096, "registry path")),
          policyDigestInput: { kind, write, domains: row.domains, registry: row.registry ?? null, pii: row.pii ?? null, piiPolicy: row.piiPolicy ?? null } };
      });
    },
    topicNotes(vault) {
      const stems = new Set<string>();
      let page: string | undefined;
      for (let count = 0; count < PAGES; count++) {
        let value: Record<string, unknown>;
        try { value = record(json(["graph", "snapshot", vault, ...(page === undefined ? [] : ["--page", page])], "topic list")) ?? malformed("topic list"); }
        catch (error) { if (error instanceof VaultPromoteRefusal && error.declined !== undefined) return undefined; throw error; }
        // An answer of another shape must not read as a vault without topics.
        const columns = record(value.columns) ?? malformed("topic list");
        if (value.schema !== 1 || value.vault !== vault || value.next !== null && typeof value.next !== "string") malformed("topic list");
        if (value.kind === "edges" && page !== undefined && Array.isArray(columns.source) && Array.isArray(columns.target) && columns.source.length === columns.target.length) break; // edges follow the last page of notes
        if (value.kind !== "nodes") malformed("topic list");
        const ids = list(columns.id, 100_000, "topic list", id => typeof id === "string" ? id : malformed("topic list")), types = list(columns.type, 100_000, "topic list", type => type === null || typeof type === "string" ? type : malformed("topic list"));
        if (ids.length !== types.length) malformed("topic list");
        ids.forEach((id, index) => { if (types[index] === "moc") stems.add(text(id, 512, "topic note")); });
        const next = optional(value.next, token => text(token, 4096, "topic page"));
        if (next === null) break;
        if (next.startsWith("-") || count === PAGES - 1) return undefined;
        page = next;
      }
      return [...stems].sort();
    },
    preview(request) {
      const value = record(json(["promote-from-amem", request.vault, `mem:${request.id}`, "--project", request.project,
        ...(request.linkTo === undefined ? [] : ["--link-to", request.linkTo]), ...(request.domain === undefined ? [] : ["--domain", request.domain]),
        ...(request.topics?.length ? ["--topics", request.topics.join(",")] : []), ...(request.type === undefined ? [] : ["--type", request.type]),
        ...(request.stem === undefined ? [] : ["--stem", request.stem]), ...(request.logProject === undefined ? [] : ["--log-project", request.logProject])], "preview", true)) ?? malformed("preview");
      if (typeof value.ok !== "boolean" || value.id !== request.id || value.applied !== false || value.action !== "create" && value.action !== "link") return malformed("preview");
      // vmem refuses some entries before it looks at the link target, and then answers with its default action, create.
      const action: "create" | "link" = !value.ok && request.linkTo !== undefined ? "link" : value.action, path = optional(value.path, item => text(item, 1024, "note path"));
      // The output limit is the only bound on these lists: vmem reports one warning for each affected note in the vault.
      const strings = (field: unknown, what: string) => field === undefined ? [] : list(field, Infinity, what, item => text(item, 2048, what));
      const reported = list(value.issues, Infinity, "issue list", entry => {
        const row = record(entry) ?? malformed("issue");
        return { code: text(row.code, 40, "issue code"), severity: row.severity === "error" || row.severity === "warning" ? row.severity : malformed("issue severity"), message: text(row.message, 4000, "issue message"),
          ...(row.path === undefined ? {} : { path: text(row.path, 1024, "issue path") }) };
      });
      if (value.ok && (value.preview !== true || path === null || typeof value.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.fingerprint))) malformed("preview");
      if (value.ok && action === "create" && (typeof value.text !== "string" || !value.text.trim())) malformed("preview");
      // vmem 0.26.2 (`promoteFromAmem`, `applyWrite`): `ok` is false exactly when an issue is an error.
      if (value.ok === reported.some(issue => issue.severity === "error")) malformed("preview");
      const linked = optional(value.linked, item => text(item, 1024, "linked path"));
      if (value.ok && action === "link" ? value.alreadyLinked !== (linked === path) : value.alreadyLinked === true) malformed("preview");
      // A successful answer must be for the choice that was sent. A create request may still come back as a link: vmem found the note an
      // earlier promotion wrote. A refused link request carries vmem's default action, create.
      if (value.ok && action === "create" && (request.linkTo !== undefined || request.stem !== undefined && path !== stemPath(request.stem))) malformed("preview");
      const issues = reported.filter(issue => concerns(issue, path));
      let targetHash: string | null = null;
      if (value.ok && action === "link") {
        // Only the hash is needed, but vmem refuses a window smaller than the first character, and a note may start with a byte order mark.
        const note = record(json(["show", request.vault, path!, "--max-bytes", "64"], "linked note")) ?? malformed("linked note");
        // vmem resolves aliases even for a full path, so another note could answer. The returned path is relative to `notes/`.
        targetHash = typeof note.hash === "string" && /^[a-f0-9]{64}$/.test(note.hash) && `notes/${String(note.path)}` === path ? note.hash : malformed("linked note");
      }
      return { ok: value.ok, action, path, text: optional(value.text, item => text(item, 1024 * 1024, "note text")), issues, otherWarnings: reported.length - issues.length,
        possibleDuplicates: strings(value.possibleDuplicates, "duplicate list"), choices: strings(value.choices, "choice list"),
        linked, alreadyLinked: value.alreadyLinked === true, targetHash };
    },
  };
}
