import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { memorySubprocessEnv } from "./platform.ts";

/**
 * #1165: the only connection to vault-mem is its installed `vmem` command, started on demand with an argument list and no shell.
 * Its output is untrusted input: every field used here is checked for shape and size. Only `confirm` can make vmem write.
 */
export const VMEM_MIN_VERSION = "0.26.2";
/** The first release that reads a project together with its aliased older keys; earlier ones refuse an entry saved under an older key (#1307). */
export const VMEM_ALIAS_MIN_VERSION = "0.26.7";
/** How long a confirm is waited for. It is never stopped: a stopped vmem leaves its locks and a half-finished note behind. */
export const VMEM_CONFIRM_WAIT_MS = 60_000;
const CALL_MS = 30_000, OUTPUT_BYTES = 4 * 1024 * 1024, PAGES = 64;
/** The keys vmem itself declares (`MCP_ENV_KEYS` in its src/runtime.ts), the time zone behind its local dates and the session markers its log
 * attributes a write by (`AGENT_MARKERS`). Every call gets the same ones, so a preview and its confirm cannot differ. AMEM_HOME is always the home amem resolved. */
const ENV_KEYS = ["VMEM_HOME", "AGENTHUB_HOME", "AMEM_HOME", "HOME", "PATH", "XDG_CONFIG_HOME", "TMPDIR", "TMP", "TEMP", "USER", "LOGNAME", "LANG", "LC_ALL",
  "TZ", "AGENTHUB_PEER_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "PI_SESSION_ID"] as const;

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
  /** Covers every note in the vault, so it is used for the next confirm only and never stored. */
  fingerprint: string | null;
}
/** What a finished confirm reported. `hash` is the content hash of a note it created. */
export interface VmemReceipt { ok: boolean; applied: boolean; hash: string | null; issues: VmemIssue[] }
export interface VmemNote { hash: string; /** The frontmatter value, null without one, undefined when the frontmatter could not be read. */ promotedFrom: string | null | undefined }
/** Log events for one entry. `complete` is false when vmem left lines out, so a missing event proves nothing. */
export interface VmemLogEvents { paths: (string | null)[]; complete: boolean }
export interface VmemPreviewRequest { id: string; project: string; vault: string; domain?: string; topics?: readonly string[]; type?: string; stem?: string; logProject?: string; linkTo?: string }
export interface VmemClient {
  readonly version: string;
  vaults(): VmemVault[];
  /** Stems of the vault's topic (`moc`) notes, or undefined when vmem cannot list them. */
  topicNotes(vault: string): string[] | undefined;
  preview(request: VmemPreviewRequest): VmemPreview;
  /** Write one previewed item. `running`: vmem has not answered yet and goes on by itself. `unreadable`: it ended without a usable answer. */
  confirm(request: VmemPreviewRequest, bind: { fingerprint: string; expectedRoot: string }, expectedPath: string): Promise<VmemReceipt | "running" | "unreadable">;
  /** Undefined when the vault has no note at exactly this path. */
  note(vault: string, path: string): VmemNote | undefined;
  promotions(vault: string, id: string): VmemLogEvents;
  /** Whether vmem's lock file is in this vault. True as well when that cannot be told. Only its presence is looked at. */
  locked(root: string): boolean;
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

export function vmemAtLeast(version: string, minimum: string): boolean {
  const parse = (value: string) => /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(value)?.slice(1).map(Number);
  const have = parse(version), need = parse(minimum)!;
  if (!have) return false;
  for (let i = 0; i < 3; i++) if (have[i] !== need[i]) return have[i]! > need[i]!;
  return true;
}

const promoteArgs = (request: VmemPreviewRequest): string[] => ["promote-from-amem", request.vault, `mem:${request.id}`, "--project", request.project,
  ...(request.linkTo === undefined ? [] : ["--link-to", request.linkTo]), ...(request.domain === undefined ? [] : ["--domain", request.domain]),
  ...(request.topics?.length ? ["--topics", request.topics.join(",")] : []), ...(request.type === undefined ? [] : ["--type", request.type]),
  ...(request.stem === undefined ? [] : ["--stem", request.stem]), ...(request.logProject === undefined ? [] : ["--log-project", request.logProject])];
const issueOf = (entry: unknown): VmemIssue => {
  const row = record(entry) ?? malformed("issue");
  return { code: text(row.code, 40, "issue code"), severity: row.severity === "error" || row.severity === "warning" ? row.severity : malformed("issue severity"), message: text(row.message, 4000, "issue message"),
    ...(row.path === undefined ? {} : { path: text(row.path, 1024, "issue path") }) };
};
const HASH = /^[a-f0-9]{64}$/;
function receiptOf(stdout: string, status: number | null, path: string): VmemReceipt | "unreadable" {
  try {
    const value = record(JSON.parse(stdout));
    if (!value || typeof value.ok !== "boolean" || typeof value.applied !== "boolean" || value.ok !== (status === 0)) return "unreadable";
    const changes = record(value.note)?.changes, change = Array.isArray(changes) ? changes.map(record).find(row => row?.path === path) : undefined;
    return { ok: value.ok, applied: value.applied, hash: typeof change?.sha256 === "string" && HASH.test(change.sha256) ? change.sha256 : null, issues: list(value.issues, Infinity, "issue list", issueOf) };
  } catch { return "unreadable"; }
}
/** The value of a frontmatter field vmem writes on one line, null without one, undefined when the frontmatter does not end in this text. */
function frontmatterField(source: string, field: string): string | null | undefined {
  const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(source);
  if (!opening) return null;
  const closing = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/gm; closing.lastIndex = opening[0].length;
  const end = closing.exec(source);
  if (!end) return undefined;
  return new RegExp(`^["']?${field}["']?:[ \\t]*["']?([^"'\\r\\n]*?)["']?[ \\t]*\\r?$`, "m").exec(source.slice(opening[0].length, end.index))?.[1] ?? null;
}

/** `remaining` is the time left for the whole command; a call never outlives it. */
export function openVmem(base: string, options: { env?: NodeJS.ProcessEnv; remaining?: () => number; confirmWaitMs?: number } = {}): VmemClient {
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

  /**
   * vmem resolves aliases even for a full path, so a renamed note could answer for another one: the returned path must be the one asked for.
   * It is relative to `notes/`.
   */
  const show = (vault: string, path: string, bytes: number, what: string): { hash: string; content: string } => {
    const note = record(json(["show", vault, path, "--max-bytes", String(bytes)], what)) ?? malformed(what);
    if (typeof note.hash !== "string" || !HASH.test(note.hash) || typeof note.path !== "string" || typeof note.content !== "string" || `notes/${note.path}` !== path) return malformed(what);
    return { hash: note.hash, content: note.content };
  };

  const versionResult = run(["--version"]), version = versionResult.stdout.trim();
  if (versionResult.status !== 0 || !vmemAtLeast(version, VMEM_MIN_VERSION))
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
      const value = record(json(promoteArgs(request), "preview", true)) ?? malformed("preview");
      if (typeof value.ok !== "boolean" || value.id !== request.id || value.applied !== false || value.action !== "create" && value.action !== "link") return malformed("preview");
      // vmem refuses some entries before it looks at the link target, and then answers with its default action, create.
      const action: "create" | "link" = !value.ok && request.linkTo !== undefined ? "link" : value.action, path = optional(value.path, item => text(item, 1024, "note path"));
      // The output limit is the only bound on these lists: vmem reports one warning for each affected note in the vault.
      const strings = (field: unknown, what: string) => field === undefined ? [] : list(field, Infinity, what, item => text(item, 2048, what));
      const reported = list(value.issues, Infinity, "issue list", issueOf);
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
        targetHash = show(request.vault, path!, 64, "linked note").hash;
      }
      return { ok: value.ok, action, path, text: optional(value.text, item => text(item, 1024 * 1024, "note text")), issues, otherWarnings: reported.length - issues.length,
        possibleDuplicates: strings(value.possibleDuplicates, "duplicate list"), choices: strings(value.choices, "choice list"),
        linked, alreadyLinked: value.alreadyLinked === true, targetHash, fingerprint: value.ok ? value.fingerprint as string : null };
    },
    confirm(request, bind, expectedPath) {
      // Its own process group: Ctrl-C in the terminal, which vmem does not handle, must not stop it halfway. It also finishes when amem ends first.
      const child = spawn(file, [...promoteArgs(request), "--confirm", "--fingerprint", bind.fingerprint, "--expected-root", bind.expectedRoot, "--json"], { cwd, env, shell: false, detached: true, stdio: ["ignore", "pipe", "ignore"] });
      return new Promise(resolve => {
        const chunks: Buffer[] = []; let size = 0, settled = false;
        const settle = (value: VmemReceipt | "running" | "unreadable") => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
        const timer = setTimeout(() => { child.stdout.destroy(); child.unref(); settle("running"); }, options.confirmWaitMs ?? VMEM_CONFIRM_WAIT_MS);
        // Reading goes on past the limit, so a long answer cannot block vmem before it is done.
        child.stdout.on("data", (chunk: Buffer) => { size += chunk.length; if (size <= OUTPUT_BYTES) chunks.push(chunk); });
        child.stdout.on("error", () => { /* the exit below decides */ });
        child.on("error", () => settle("unreadable"));
        child.on("close", status => settle(size > OUTPUT_BYTES ? "unreadable" : receiptOf(Buffer.concat(chunks).toString("utf8"), status, expectedPath)));
      });
    },
    note(vault, path) {
      let note: ReturnType<typeof show>;
      try { note = show(vault, path, 65_536, "note"); }
      catch (error) { if (error instanceof VaultPromoteRefusal && error.declined === "note: unknown target") return undefined; throw error; }
      return { hash: note.hash, promotedFrom: frontmatterField(note.content, "promoted_from") };
    },
    locked(root) {
      try { return lstatSync(join(root, "mutation.lock"), { throwIfNoEntry: false }) !== undefined; } catch { return true; }
    },
    promotions(vault, id) {
      const value = record(json(["log", "grep", vault, id, "--type", "LEARN", "--limit", "200"], "vault log")) ?? malformed("vault log");
      const lines = list(value.lines, 200, "vault log", line => text(line, 4096, "log line")), warnings = list(value.warnings, 100, "vault log", item => text(item, 1000, "log warning"));
      if (value.ok !== true) malformed("vault log");
      const events = lines.flatMap(line => { const found = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} {2}LEARN {2}\S+ {2}mem:([a-f0-9]{32})(?: → (.+?))? {2}— /.exec(line); return found?.[1] === id ? [found[2] ?? null] : []; });
      // The size recommendation leaves no line out; any other warning names omitted lines.
      return { paths: events, complete: lines.length < 200 && warnings.every(item => item.includes("manual archival recommended")) };
    },
  };
}
