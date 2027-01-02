import { assertFormatFloor, FormatFloorError } from "./memory/formats.ts";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, renameSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { CaptureAppend, CaptureInput } from "./memory/capture.ts";
import { parseRecordLines, type ParsedRecord, type RecordDropReason } from "./hook-record.ts";
import { captureSessionKey, TRANSCRIPT_CAPTURE_EVENTS, legacySummaryReceipt, RecordNormalizationRefusal, clipScreened, normalizeCaptureFields, toolCaptureExcerpt, toolInputLine, type CaptureFields, type NormalizedCaptureFields } from "./memory/capture-input.ts";
import { canonicalPath, realPath } from "./memory/platform.ts";
import { createStandalonePolicy, type StandalonePolicyOptions } from "./memory/policy.ts";
import { configuredPolicyOptions } from "./memory/config.ts";
import { lazyModule } from "./memory/lazy-module.ts";
import { fold } from "./memory/policy.ts";
import { stripPrivateSpans } from "./memory/private-spans.ts";
import { looksSecret } from "./memory/screen.ts";
import { appendMetrics, type CaptureDropReason } from "./memory/metrics.ts";
import { projectState } from "./memory/lifecycle.ts";
import { AliasLogError } from "./memory/aliases.ts";
import { HOOK_EVENTS, HOOK_INPUT_BYTES } from "./hook-contract.ts";
import { isOwnAmemReadCall } from "./amem-read-tools.ts";
const limits = lazyModule((): typeof import("./hook-limits.ts") => require("./hook-limits.ts"));

// #199: v1 records (closed key set, no format field) are read, never written. Every 0.14-0.17 decoder deletes a record it cannot verify,
// so a record that adds a field publishes under a name the v1 pattern does not match (`hook-v2-`); old versions then ignore it
// (they still count it toward their file and byte caps). A later format that adds fields takes a new prefix again.
// #203: format 3 (`hook-v3-`) carries every record 0.18.0 cannot decode, today jcode-agent rows; 0.14-0.18 match neither
// `hook-` nor `hook-v2-` for it, so they leave it alone. Claude native rows stay format 2, byte for byte, so 0.18.0 keeps draining them.
const SCHEMA = "agent-mem.hook-capture/v1", FAMILY = "agent-mem.hook-capture", FORMAT = 2, PREFIX = "hook-v2-", FORMAT_V3 = 3, PREFIX_V3 = "hook-v3-", FORMAT_V4 = 4, PREFIX_V4 = "hook-v4-";
// #369: 0.24.0 retires non-Claude Records under v3; only these new Records use an unmatched prefix.
const RECORD_AGENTS = ["codex", "kimi", "pi", "qwen", "jcode"] as const;
const nonClaudeRecord = (agent: string, event: string) => event === "Record" && (RECORD_AGENTS as readonly string[]).includes(agent);
const RECORD_BYTES = HOOK_INPUT_BYTES + 8192, MAX_FILES = 256, MAX_BYTES = 2 * 1024 * 1024;
// One hook previously performed one replay of at most 32 files / 256 KiB.
// Interleaved subpasses share these same ceilings; they do not each get a fresh allowance.
export const HOOK_REPLAY_MAX_FILES = 32, HOOK_REPLAY_MAX_BYTES = 256 * 1024;
const DRAIN_FILES = HOOK_REPLAY_MAX_FILES, DRAIN_BYTES = HOOK_REPLAY_MAX_BYTES;
export interface HookReplayBudget { files: number; bytes: number; seen: Set<string> }
export const hookReplayBudget = (): HookReplayBudget => ({ files: HOOK_REPLAY_MAX_FILES, bytes: HOOK_REPLAY_MAX_BYTES, seen: new Set() });
// ponytail: a finite native admission reserve covers deferred replay, not unlimited locked intake.
// Upgrade: coordinated append-only capacity accounting and observable backpressure at exhaustion.
const CAPACITY_FILES = 32, CAPACITY_BYTES = 256 * 1024;
const namePattern = /^(hook-(?:v[234]-)?([a-f0-9]{64})-([a-f0-9]{64})-([a-f0-9]{32})\.json)(?:\.draining-[a-f0-9]{24})?$/;
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const summaryEvent = (event: string) => TRANSCRIPT_CAPTURE_EVENTS.includes(event);
function recordCapture(input: Pick<CaptureFields, "excerpt" | "paths">): ParsedRecord | undefined {
  const parsed = parseRecordLines(input.excerpt ?? ""), record = parsed.records[0];
  return record !== undefined && parsed.records.length === 1 && !Object.keys(parsed.drops).length && record.line === input.excerpt
    && JSON.stringify(record.anchors) === JSON.stringify(input.paths ?? []) ? record : undefined;
}
interface Record { schema: string; format?: number; cwd: string; scope: string | null; root?: string; nonce: string; capture: NormalizedCaptureFields }
/** `backlog` reports older project work pending around a publication and says nothing about this call's record, which may
 * be brand new; `duplicate` is the precise witness that an identical durable body already existed, so nothing was added. */
export interface PendingHookCapture { name: string; cwd: string; receipt: string; deferred?: true; backlog?: true; duplicate?: true }
export class HookSpoolFull extends Error { constructor() { super("hook storage full"); } }
/** #203: the agent a staged record belongs to. Claude hooks and jcode lifecycle observers share this spool, budget and replay. */
export const HOOK_AGENTS = ["claude", "jcode"] as const;
export type HookAgent = typeof HOOK_AGENTS[number];
interface Options { cwd: string; base: string; policy?: StandalonePolicyOptions; deferAtCapacity?: true; agent?: HookAgent; onPolicyRefusal?: () => void }
const directory = (base: string) => join(base, "hook-spool");
/** A hook below the home's hook-spool floor (#199 AC5) stages, drains and maintains nothing; it still never denies a native action. */
function belowFloor(base: string): boolean {
  try { assertFormatFloor(base, "hook-spool"); return false; } catch (error) { if (error instanceof FormatFloorError) return true; throw error; }
}
function physicalRoot(cwd: string): string {
  const stat = lstatSync(cwd);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("hook root unavailable");
  // macOS can assign a different st_dev after reboot. Keep the directory's inode
  // and birth time; open-file ownership still compares dev as well as inode.
  return hash(`${stat.ino}:${stat.birthtimeMs}`);
}

/** #385: a cwd with no `.git` in itself or its ancestors (32 levels, the captureScope walk) belongs to no repository.
 * Its per-directory fallback key is not a project the person works in. An unprovable walk, or a missing cwd (cwd_removed owns it), counts as a project cwd. */
function nonProjectCwd(cwd: string): boolean {
  try {
    if (!lstatSync(cwd).isDirectory()) return false;
    for (let folder = cwd, depth = 0; depth < 32; depth++) {
      if (lstatSync(join(folder, ".git"), { throwIfNoEntry: false })) return false;
      const parent = dirname(folder); if (parent === folder) return true; folder = parent;
    }
  } catch { /* Unprovable ancestry keeps the ordinary per-cwd rules. */ }
  return false;
}

function privateDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("hook storage unavailable");
  chmodSync(dir, 0o700);
}
function entries(base: string, capacity = false, coverage?: { complete: boolean }): { name: string; size: number; modified: number; dev: number; ino: number }[] {
  if (coverage) coverage.complete = false;
  const dir = capacity ? join(directory(base), ".capacity") : directory(base), maximum = capacity ? CAPACITY_FILES : MAX_FILES, stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) { if (coverage) coverage.complete = true; return []; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("hook storage unavailable");
  const reader = opendirSync(dir), rows: { name: string; size: number; modified: number; dev: number; ino: number }[] = [];
  try {
    for (let scanned = 0; scanned <= maximum + 4; scanned++) {
      const entry = reader.readSync(); if (!entry) { if (coverage) coverage.complete = true; return rows; }
      if ([".writing", ".quarantine", ".capacity", ".maintenance"].includes(entry.name) && entry.isDirectory()) continue;
      if (rows.length === maximum) return rows;
      const item = lstatSync(join(dir, entry.name), { throwIfNoEntry: false });
      if (item) rows.push({ name: entry.name, size: item.size, modified: item.mtimeMs, dev: item.dev, ino: item.ino });
    }
    return rows;
  } finally { reader.closeSync(); }
}

/** A bounded diagnostic count of this cwd's active publications (names only, no stat).
 * Task 110 schedules replay by publication/backpressure progress, not this legacy count. */
export function hookPendingCount(cwd: string, base: string): number {
  try {
    const dir = directory(canonicalPath(base)), wanted = hash(realPath(cwd)), reader = opendirSync(dir);
    let count = 0;
    try {
      for (let scanned = 0; scanned < MAX_FILES; scanned++) {
        const entry = reader.readSync(); if (!entry) break;
        const match = namePattern.exec(entry.name);
        if (match && match[2] === wanted) count++;
      }
    } finally { reader.closeSync(); }
    return count;
  } catch { return 0; }
}

/** Read-only bounded metadata inventory. Counts are lower bounds when complete is false. */
export function readHookSpoolStatus(base: string) {
  assertFormatFloor(base, "hook-spool");
  let claimed = 0, oldest = Infinity, complete = true;
  const publications: { folder: string; name: string; size: number; modified: number }[] = [];
  const tier = (capacity: boolean) => {
    const dir = capacity ? join(directory(base), ".capacity") : directory(base);
    const maxFiles = capacity ? CAPACITY_FILES : MAX_FILES, maxBytes = capacity ? CAPACITY_BYTES : MAX_BYTES;
    const named = lstatSync(dir, { throwIfNoEntry: false });
    let files = 0, bytes = 0;
    if (!named) return { files, bytes, maxFiles, maxBytes };
    if (!named.isDirectory() || named.isSymbolicLink()) throw new Error("hook storage unavailable");
    const reader = opendirSync(dir);
    try {
      for (let scanned = 0; scanned <= maxFiles + 4; scanned++) {
        const entry = reader.readSync();
        if (!entry) return { files, bytes, maxFiles, maxBytes };
        if (!capacity && [".writing", ".quarantine", ".capacity", ".maintenance"].includes(entry.name) && entry.isDirectory()) continue;
        if (files === maxFiles) break;
        const item = lstatSync(join(dir, entry.name), { throwIfNoEntry: false });
        if (!item) { complete = false; continue; }
        files++; bytes += item.size; oldest = Math.min(oldest, item.mtimeMs);
        publications.push({ folder: dir, name: entry.name, size: item.size, modified: item.mtimeMs });
        if (namePattern.test(entry.name) && entry.name.includes(".draining-")) claimed++;
      }
      complete = false;
      return { files, bytes, maxFiles, maxBytes };
    } finally { reader.closeSync(); }
  };
  const active = tier(false), reserve = tier(true), budget = maintenanceBudget();
  let native = 0, summaries = 0;
  for (const row of publications) {
    const match = namePattern.exec(row.name);
    if (!match || row.size > RECORD_BYTES) continue;
    if (!budget.files || row.size > budget.bytes) break;
    budget.files--; budget.bytes -= row.size;
    let file: OwnedFile | undefined;
    try {
      file = openOwned(join(row.folder, row.name));
      if (file.initial.size !== row.size || file.initial.mtimeMs !== row.modified) continue;
      const record = decoded(file);
      if (!record || record.unknown || hash(record.value.cwd) !== match[2] || (record.value.scope ?? "0".repeat(64)) !== match[3] || record.value.nonce !== match[4]) continue;
      if (summaryEvent(record.value.capture.event)) summaries++; else native++;
    } catch { /* Body classification stays unknown; metadata does not become a false zero. */ }
    finally { if (file) closeSync(file.fd); }
  }
  const unclassified = active.files + reserve.files - native - summaries;
  const kinds = { native, summaries, unclassified, complete: complete && unclassified === 0 };
  return { active, reserve, claimed, oldestAt: Number.isFinite(oldest) ? new Date(oldest).toISOString() : null, complete, kinds };
}

/** Validate ordinary Git value syntax even for ignored keys: invalid unused configuration can make
 * native Git refuse the whole file, so ignoring its syntax could falsely certify project resolution. */
function validateConfigValue(value: string): void {
  let quoted = false;
  for (let index = 0; index < value.length; index++) {
    const character = value[index]!;
    if (character === "\\") {
      const escaped = value[++index];
      if (escaped === undefined || !["n", "t", "b", "\\", '"'].includes(escaped)) throw new Error("unsupported Git config escape");
    } else if (character === '"') quoted = !quoted;
    else if (!quoted && (character === "#" || character === ";")) break;
  }
  if (quoted) throw new Error("unclosed Git config quote");
}

/** Strict subset, not a substitute Git parser. Native Git decides include conditions and values;
 * this parser discovers bounded candidate dependencies without applying them as active config. */
function identityConfig(text: string, include?: (path: string, condition?: string) => void): [string, string][] {
  const relevant: [string, string][] = [];
  let section = "", subsection = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^[#;]/.test(line)) continue;
    if (line.startsWith("[")) {
      const match = /^\[([a-zA-Z0-9-]+)(?:\s+"([^"\\]*)")?\]\s*(?:[#;].*)?$/.exec(line);
      if (!match) throw new Error("unsupported Git config section");
      section = match[1]!.toLowerCase(); subsection = match[2] ?? "";
      continue;
    }
    const match = /^([a-zA-Z][a-zA-Z0-9-]*)(?:\s*=\s*(.*))?$/.exec(line);
    if (!section || !match) throw new Error("unsupported Git config entry");
    const key = match[1]!.toLowerCase();
    let value = match[2] ?? "true";
    validateConfigValue(value);
    const includePath = (section === "include" || section === "includeif") && key === "path";
    const deciding = includePath || section === "remote" && subsection === "origin" && key === "url"
      || section === "url" && key === "insteadof"
      || section === "core" && ["bare", "worktree"].includes(key)
      || section === "extensions" && key === "worktreeconfig";
    if (!deciding) continue; // Valid alias/user/etc. values never affect project identity.
    if (value.includes("\\")) throw new Error("unsupported identity config escape");
    if (value.startsWith('"')) {
      const quoted = /^"([^"\\]*)"\s*(?:[#;].*)?$/.exec(value);
      if (!quoted) throw new Error("unsupported Git config value");
      value = quoted[1]!;
    } else {
      if (value.includes('"')) throw new Error("unsupported Git config value");
      value = value.split(/[#;]/, 1)[0]!.trim();
    }
    if (includePath) {
      if (!value || section === "includeif" && !subsection) throw new Error("unsupported Git include path");
      include?.(value, section === "includeif" ? subsection : undefined);
    } else if (section === "remote" && subsection === "origin" && key === "url") relevant.push(["origin", value]);
    else if (section === "url" && key === "insteadof") relevant.push([`rewrite:${subsection}`, value]);
    else if (section === "core" && ["bare", "worktree"].includes(key) || section === "extensions" && key === "worktreeconfig") {
      if (key !== "worktree") {
        const folded = value.toLowerCase();
        if (!["true", "false", "yes", "no", "on", "off", "1", "0", ""].includes(folded)) throw new Error("invalid Git boolean");
        value = ["true", "yes", "on", "1"].includes(folded) ? "true" : "false";
      }
      relevant.push([`${section}.${key}`, value]);
    }
  }
  return relevant;
}

/** Physical cwd/common-dir identity plus project-deciding configuration, never branch HEAD or config inode.
 * ponytail: strict unsupported Git configuration remains unknown, not guessed. A native historical-origin
 * receipt would broaden that supported subset without relaxing the physical replacement boundary. */
export function hookCaptureScope(cwd: string, base: string, cacheValidity = false, extraGitConfig?: string): string | undefined {
  return captureScope(cwd, base, cacheValidity, extraGitConfig, false);
}
/** 0.19.0 and older write a device-bound scope. Only its current-boot value is knowable;
 * never guess an old device or silently rebind a record whose HOME/Git identity changed. */
function captureScope(cwd: string, base: string, cacheValidity: boolean, extraGitConfig: string | undefined, legacyDevice: boolean): string | undefined {
  try {
    const parts: string[] = [], identity = (file: string) => {
      const stat = lstatSync(file);
      if (!stat.isDirectory()) throw new Error("physical scope unavailable");
      return `${legacyDevice || cacheValidity ? `${stat.dev}:` : ""}${stat.ino}:${stat.birthtimeMs}`;
    };
    const content = (file: string, maximum = 64 * 1024): string => {
      const named = lstatSync(file, { throwIfNoEntry: false });
      if (!named) return "";
      const actual = realPath(file), fd = openSync(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > maximum) throw new Error("control bound");
        const bytes = Buffer.alloc(stat.size), length = readSync(fd, bytes, 0, bytes.length, 0), after = lstatSync(actual);
        if (length !== stat.size || stat.dev !== after.dev || stat.ino !== after.ino || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs) throw new Error("control changed");
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        // Pending capture survives harmless Git rewrites. A derived native-identity cache
        // has a stricter validity binding: even an ignored/unsupported config change must miss.
        if (cacheValidity) parts.push(`${file}:${hash(text)}`);
        return text;
      } finally { closeSync(fd); }
    };
    cwd = realPath(cwd);
    const home = canonicalPath(process.env.HOME?.trim() || homedir());
    parts.push(`${cwd}:${identity(cwd)}`, `home:${home}`);
    // The fixed worker keeps HOME but strips inherited Git routing/override environment. Check the ordinary
    // system locations conservatively too; unsupported identity-affecting configuration refuses resolution.
    const configuration: [string, string][] = [];
    let hasIncludes = false;
    const includedFiles = new Map<string, { digest: string; depth: number; deciding: boolean }>();
    // ponytail: at most four nested include levels and sixteen candidate files (64 KiB each).
    // Conditions are not interpreted here; identity-changing dynamic conditions stay unknown
    // until a bounded native activation receipt can bind their effect without hashing branch state.
    const configurationFile = (file: string, depth = 0, ancestors = new Set<string>()): { relevant: [string, string][]; digest: string; depth: number; deciding: boolean } => {
      const text = content(file);
      if (ancestors.has(file)) throw new Error("cyclic Git config include");
      const next = new Set(ancestors).add(file), dependencies: [string, string][] = [];
      let nesting = 0, nestedDeciding = false;
      const relevant = identityConfig(text, (candidate, condition) => {
        hasIncludes = true;
        if (depth >= 4 || candidate.startsWith("~") && !candidate.startsWith("~/") || candidate.includes("%(")) throw new Error("unsupported Git config include");
        const target = candidate.startsWith("~/") ? resolve(home, candidate.slice(2)) : resolve(dirname(file), candidate);
        if (next.has(target)) throw new Error("cyclic Git config include");
        let dependency = includedFiles.get(target);
        if (!dependency) {
          if (includedFiles.size >= 16) throw new Error("Git config include file bound");
          // Reserve before recursion: the bound covers all candidates, not just completed subtrees.
          includedFiles.set(target, { digest: "", depth: 0, deciding: false });
          dependency = configurationFile(target, depth + 1, next);
          includedFiles.set(target, dependency);
        }
        nesting = Math.max(nesting, 1 + dependency.depth);
        if (depth + nesting > 4) throw new Error("Git config include depth bound");
        if (!cacheValidity && dependency.deciding && condition && !/^gitdir(?:\/i)?:/i.test(condition)) throw new Error("dynamic Git identity condition unavailable");
        nestedDeciding ||= dependency.deciding;
        // Bind only the same deciding subset as ordinary config. Included origins are
        // dependencies, never active values used by the direct-origin ambiguity check.
        if (dependency.deciding) dependencies.push([condition ?? "", dependency.digest]);
      });
      return { relevant, digest: hash(JSON.stringify([relevant, dependencies])), depth: nesting, deciding: relevant.length > 0 || nestedDeciding };
    };
    const addConfiguration = (file: string) => { const parsed = configurationFile(file); configuration.push(...parsed.relevant); parts.push(`configuration:${file}:${parsed.digest}`); };
    for (const file of new Set(["/etc/gitconfig", "/usr/local/etc/gitconfig", "/opt/homebrew/etc/gitconfig", ...(cacheValidity && extraGitConfig ? [extraGitConfig] : [])])) addConfiguration(file);
    for (const file of [join(home, ".config", "git", "config"), join(home, ".gitconfig")]) addConfiguration(file);
    let found = false, reachedRoot = false;
    for (let folder = cwd, depth = 0; depth < 32; depth++) {
      const git = join(folder, ".git"), stat = lstatSync(git, { throwIfNoEntry: false });
      if (stat) {
        found = true;
        const actual = realPath(git), actualStat = lstatSync(actual);
        let gitDir = actual;
        if (actualStat.isFile()) {
          const pointer = /^gitdir:\s*(.+)\s*$/i.exec(content(actual, 4096).trim());
          if (!pointer) throw new Error("git pointer unavailable");
          gitDir = realPath(resolve(folder, pointer[1]!));
        } else if (!actualStat.isDirectory()) throw new Error("git directory unavailable");
        const common = content(join(gitDir, "commondir"), 4096).trim();
        const commonDir = common ? realPath(resolve(gitDir, common)) : gitDir;
        parts.push(`${gitDir}:${identity(gitDir)}`, `${commonDir}:${identity(commonDir)}`);
        if (cacheValidity) {
          const head = lstatSync(join(gitDir, "HEAD"));
          if (!head.isFile() || head.isSymbolicLink()) return undefined;
          parts.push(`HEAD:${hash(content(join(gitDir, "HEAD"), 4096))}`);
          for (const name of ["objects", "refs"]) parts.push(`${name}:${identity(join(commonDir, name))}`);
        }
        // Git still consults legacy remote definitions when config has no origin.
        // Bind bytes for both pending capture and the stricter identity cache.
        for (const dir of new Set([commonDir, gitDir])) for (const legacy of ["remotes", "branches"]) {
          const file = join(dir, legacy, "origin");
          parts.push(`${file}:${hash(content(file))}`);
        }
        addConfiguration(join(commonDir, "config"));
        const worktreeConfig = configuration.filter(([key]) => key === "extensions.worktreeconfig").at(-1)?.[1];
        if (worktreeConfig === "true") addConfiguration(join(gitDir, "config.worktree"));
        else if (hasIncludes) {
          // An included candidate may enable this source; bind it without guessing whether it does.
          const file = join(gitDir, "config.worktree"), candidate = configurationFile(file); if (candidate.deciding) parts.push(`worktree-candidate:${candidate.digest}`);
        }
        break;
      }
      const parent = dirname(folder); if (parent === folder) { reachedRoot = true; break; } folder = parent;
    }
    if (!found && (!reachedRoot || cacheValidity)) return undefined;
    if (configuration.filter(([key]) => key === "origin").length > 1) return undefined;
    const scalars = new Map(configuration.filter(([key]) => !key.startsWith("rewrite:")));
    const rewrites = configuration.filter(([key]) => key.startsWith("rewrite:"));
    parts.push(found ? "git" : "no-git", JSON.stringify([...scalars].sort()), JSON.stringify(rewrites));
    // Opaque bounded binding only. Actual schema/project interpretation stays with the worker's core readers;
    // importing those here would load SQLite in the low-RSS parent. File replacement alone is irrelevant.
    if (cacheValidity) for (const file of ["aliases.jsonl", "profile.json", "shards.json"]) parts.push(`${file}:${hash(content(join(base, file)))}`);
    return hash(parts.join("\n"));
  } catch { return undefined; }
}

interface OwnedFile { file: string; fd: number; initial: Stats }
interface Quarantined { name: string; size: number; modified: number; dev: number; ino: number }
function owns(file: OwnedFile): boolean {
  const named = lstatSync(file.file, { throwIfNoEntry: false }), now = fstatSync(file.fd), initial = file.initial;
  return !!named && named.isFile() && !named.isSymbolicLink() && named.nlink === 1
    && named.dev === initial.dev && named.ino === initial.ino && named.size === initial.size && named.mtimeMs === initial.mtimeMs
    && now.dev === initial.dev && now.ino === initial.ino && now.size === initial.size && now.mtimeMs === initial.mtimeMs;
}
function openOwned(file: string): OwnedFile {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const initial = fstatSync(fd), owned = { file, fd, initial };
    if (!initial.isFile() || initial.nlink !== 1 || !owns(owned)) throw new Error("hook record unavailable");
    return owned;
  } catch (error) { closeSync(fd); throw error; }
}
/** Claim only the inode just inspected; subsequent cleanup addresses this unique name, never the old one. */
function claimOwned(base: string, name: string, file: OwnedFile): OwnedFile | undefined {
  const match = namePattern.exec(name);
  if (!match || !owns(file)) return undefined;
  const claim = join(dirname(file.file), `${match[1]}.draining-${randomBytes(12).toString("hex")}`);
  renameSync(file.file, claim);
  const owned = { ...file, file: claim };
  return owns(owned) ? owned : undefined;
}
/** #1014: summary identity survives envelope changes. */
function drainReceipt(record: { value: Record; bytes: string | Uint8Array }): string {
  return summaryEvent(record.value.capture.event) ? hash(JSON.stringify([record.value.format, record.value.nonce])) : hash(record.bytes);
}
function hookAppendOptions(record: { value: Record; bytes: Uint8Array }) {
  const receipt = drainReceipt(record);
  return summaryEvent(record.value.capture.event) ? { receipt, [legacySummaryReceipt]: hash(record.bytes) } : { receipt };
}

/** Unknown schemas stay pending until TTL. */
function decoded(file: OwnedFile): { value: Record; bytes: Buffer; unknown?: true } | undefined {
  if (file.initial.size > RECORD_BYTES) return undefined; // Positively oversized: do not materialize its body.
  const bytes = Buffer.alloc(file.initial.size);
  if (readSync(file.fd, bytes, 0, bytes.length, 0) !== bytes.length || !owns(file)) throw new Error("hook record changed");
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record;
    if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.cwd !== "string" || typeof value.nonce !== "string" || !/^[a-f0-9]{32}$/.test(value.nonce)
      || value.scope !== null && (typeof value.scope !== "string" || !/^[a-f0-9]{64}$/.test(value.scope))) return undefined;
    const v1 = value.schema === SCHEMA && !("format" in value), v3 = value.schema === FAMILY && value.format === FORMAT_V3;
    const v4 = value.schema === FAMILY && value.format === FORMAT_V4;
    const current = value.schema === FAMILY && value.format === FORMAT || v3 || v4;
    if (!v1 && !current) return typeof value.schema === "string" ? { value, bytes, unknown: true } : undefined;
    const keys = current ? 1 : 0;
    if (![5 + keys, 6 + keys].includes(Object.keys(value).length)
      || Object.keys(value).some(key => !["schema", "cwd", "scope", "root", "nonce", "capture", ...current ? ["format"] : []].includes(key))
      || value.root !== undefined && (typeof value.root !== "string" || !/^[a-f0-9]{64}$/.test(value.root))) return undefined;
    const c = value.capture;
    if (!c || typeof c !== "object" || Array.isArray(c) || Object.keys(c).length < 8 || Object.keys(c).length > 10
      || Object.keys(c).some(key => !["at", "agent", "event", "tool", "paths", "status", "excerpt", "bytes", "session", "subagent"].includes(key))
      || (v4 ? !nonClaudeRecord(c.agent, c.event) : !(HOOK_AGENTS as readonly string[]).includes(c.agent)
        || (c.agent === "claude" && !TRANSCRIPT_CAPTURE_EVENTS.includes(c.event)) === v3)
      || ![...HOOK_EVENTS, ...TRANSCRIPT_CAPTURE_EVENTS].includes(c.event)
      || typeof c.at !== "string" || !Number.isFinite(Date.parse(c.at)) || typeof c.excerpt !== "string"
      || !Array.isArray(c.paths) || c.paths.some(path => typeof path !== "string")) return undefined;
    if (c.event === "Record" && ((!v4 && c.agent !== "claude") || c.subagent === true || !recordCapture(c))) return undefined;
    const normalized = normalizeCaptureFields({ agent: c.agent, event: c.event, at: c.at, paths: c.paths, excerpt: c.excerpt,
      ...(c.tool === null ? {} : { tool: c.tool }), ...(c.status === null ? {} : { status: c.status }),
      ...(c.session === undefined ? {} : { session: c.session }), ...(c.subagent === undefined ? {} : { subagent: c.subagent }) });
    const actual = c as unknown as {[key: string]: unknown};
    // A record staged under a configured cap is already inside the built-in one, so normalizing it again must leave every field unchanged.
    if (Object.keys(actual).length !== Object.keys(normalized).length) return undefined;
    if (Object.entries(normalized).some(([key, item]) => JSON.stringify(actual[key]) !== JSON.stringify(item))) return undefined;
    return { value, bytes };
  } catch { return undefined; }
}
function quarantineEntries(dir: string): Quarantined[] {
  const reader = opendirSync(dir), rows: Quarantined[] = [];
  try {
    for (let scanned = 0; scanned <= MAX_FILES; scanned++) {
      const entry = reader.readSync(); if (!entry) break;
      const item = lstatSync(join(dir, entry.name), { throwIfNoEntry: false });
      if (!item || !item.isFile() || item.isSymbolicLink() || item.nlink !== 1) continue;
      rows.push({ name: entry.name, size: item.size, modified: item.mtimeMs, dev: item.dev, ino: item.ino });
    }
  } finally { reader.closeSync(); }
  return rows.sort((a, b) => a.modified - b.modified || a.name.localeCompare(b.name));
}
interface QuarantineBatch { held?: Quarantined[] }
function trimQuarantine(base: string, files = 0, bytes = 0, batch?: QuarantineBatch): boolean {
  const dir = join(directory(base), ".quarantine");
  if (!lstatSync(dir, { throwIfNoEntry: false })) { if (batch) batch.held = []; return true; }
  privateDirectory(dir);
  const held = batch?.held ?? quarantineEntries(dir);
  if (batch) batch.held = held;
  let size = held.reduce((sum, row) => sum + row.size, 0), count = held.length;
  for (const row of held) {
    if (count + files <= MAX_FILES && size + bytes <= MAX_BYTES) return true;
    let file: OwnedFile | undefined;
    try {
      file = openOwned(join(dir, row.name));
      if (file.initial.dev !== row.dev || file.initial.ino !== row.ino || file.initial.size !== row.size || file.initial.mtimeMs !== row.modified) continue;
      if (owns(file)) {
        rmSync(file.file); size -= row.size; count--;
        if (batch) batch.held = batch.held!.filter(kept => kept !== row);
      }
    } catch { /* A replacement is never removed using an older inventory receipt. */ }
    finally { if (file) closeSync(file.fd); }
  }
  return count + files <= MAX_FILES && size + bytes <= MAX_BYTES;
}
/** Policy refusals retain only a bounded numeric receipt, never the rejected capture body. */
function retireClaim(base: string, file: OwnedFile, preserve: boolean, batch?: QuarantineBatch): boolean {
  if (!owns(file)) return false;
  if (!preserve) { rmSync(file.file); return true; }
  const quarantine = join(directory(base), ".quarantine"); privateDirectory(quarantine);
  const body = JSON.stringify({ schema: "agent-mem.hook-quarantine/v1", reason: "policy", bytes: file.initial.size, at: Date.now() });
  if (!trimQuarantine(base, 1, Buffer.byteLength(body), batch) || !owns(file)) return false;
  const name = `${file.file.slice(file.file.lastIndexOf("/") + 1)}.quarantined-${randomBytes(12).toString("hex")}`;
  const destination = join(quarantine, name);
  writeFileSync(destination, body, { mode: 0o600, flag: "wx" });
  if (!owns(file)) { rmSync(destination); return false; }
  rmSync(file.file);
  if (batch) {
    const stat = lstatSync(destination);
    batch.held!.push({ name, size: stat.size, modified: stat.mtimeMs, dev: stat.dev, ino: stat.ino });
    batch.held!.sort((a, b) => a.modified - b.modified || a.name.localeCompare(b.name));
  }
  return true;
}

/** Reuse the existing body-free policy quarantine; refused Records must not monopolize replay slots. */
function retireRecordPolicy(base: string, file: OwnedFile): boolean {
  if (!owns(file)) return false;
  appendMetrics(base, [{ at: new Date().toISOString(), kind: "hook", captureDrops: 1, captureDropReason: "record_policy" }]);
  return retireClaim(base, file, true);
}

const RETIRE_AFTER_MS = 7 * 24 * 3600_000, MISSING_CWD_AFTER_MS = 3600_000;
interface MaintenanceBudget { files: number; bytes: number }
const maintenanceBudget = (): MaintenanceBudget => ({ files: DRAIN_FILES, bytes: DRAIN_BYTES });
/** Unpublished private files are not captures. Inspect at most four entries within this publication's maintenance allowance. */
function cleanStaleWriting(writing: string, budget: MaintenanceBudget): void {
  // ponytail: only the first four directory entries are inspected; young or unremovable entries can starve later stale files.
  // Upgrade: rotate the bounded scan start with an owned maintenance cursor, like retirementCursor.
  const reader = opendirSync(writing);
  try {
    for (let scanned = 0; scanned < 4 && budget.files > 0; scanned++) {
      const entry = reader.readSync(); if (!entry) break;
      budget.files--;
      const canonical = entry.name.replace(/\.writing-[a-f0-9]{24}$/, ""), match = namePattern.exec(canonical);
      if (!match || match[1] !== canonical) continue;
      let file: OwnedFile | undefined;
      try {
        file = openOwned(join(writing, entry.name));
        if (typeof process.getuid !== "function" || file.initial.uid !== process.getuid() || file.initial.mode & 0o077
          || Date.now() - file.initial.mtimeMs < MISSING_CWD_AFTER_MS || file.initial.size > budget.bytes) continue;
        budget.bytes -= file.initial.size;
        const current = fstatSync(file.fd);
        if (current.uid === process.getuid() && !(current.mode & 0o077) && owns(file)) rmSync(file.file);
      } catch { /* Partial, replaced or unsafe evidence stays private; never acknowledge it as a capture. */ }
      finally { if (file) closeSync(file.fd); }
    }
  } finally { reader.closeSync(); }
}
/** A writer can change its own size/mtime before a failed write, but never owns a replacement or a shared inode. */
function ownsWriting(file: OwnedFile): boolean {
  const named = lstatSync(file.file, { throwIfNoEntry: false }), current = fstatSync(file.fd), uid = process.getuid?.();
  return !!named && named.isFile() && !named.isSymbolicLink() && named.nlink === 1 && current.nlink === 1
    && uid !== undefined && current.uid === uid && !(current.mode & 0o077)
    && named.dev === file.initial.dev && named.ino === file.initial.ino && current.dev === file.initial.dev && current.ino === file.initial.ino;
}
/** Private numeric maintenance cursor: each invocation inspects a different bounded slice. */
function retirementCursor(base: string, capacity: boolean, length: number, pressure = false): { start: number; save(n: number): void } {
  const dir = join(directory(base), ".maintenance"); privateDirectory(dir);
  const name = join(dir, `${capacity ? "reserve" : "active"}${pressure ? "-pressure" : ""}`);
  let start = 0, file: OwnedFile | undefined;
  try {
    file = openOwned(name);
    if (file.initial.size <= 16) {
      const bytes = Buffer.alloc(file.initial.size);
      if (readSync(file.fd, bytes, 0, bytes.length, 0) === bytes.length && owns(file) && /^\d+$/.test(bytes.toString())) start = Number(bytes.toString()) % Math.max(1, length);
    }
  } catch { /* A missing or invalid derived cursor starts at the first slice. */ }
  finally { if (file) closeSync(file.fd); }
  return { start, save(n) {
    const temporary = join(dir, `.cursor-${randomBytes(12).toString("hex")}`);
    try { writeFileSync(temporary, String(n % Math.max(1, length)), { mode: 0o600, flag: "wx" }); renameSync(temporary, name); }
    finally { rmSync(temporary, { force: true }); }
  } };
}
/** Bounded, counted retirement: missing cwds after one hour, other unresolvable known
 * scopes after seven days, and fair-share pressure. Newer schemas retain their seven-day
 * protection. A semantic/physical scope mismatch alone never proves a cwd was replaced.
 * ponytail: fair shares are cooperative admission, not an atomic multi-process quota.
 * Upgrade: coordinated byte/file reservations with crash recovery. */
function retireUnresolved(base: string, admittingCwd: string | undefined, inventory: ReturnType<typeof entries>, incomingBytes: number, minimal: boolean, capacity = false, budget = maintenanceBudget(), scanLimit = DRAIN_FILES): Set<string> {
  const retired = new Set<string>(), cwdHash = admittingCwd === undefined ? undefined : hash(admittingCwd);
  let count = inventory.length, bytes = inventory.reduce((sum, row) => sum + row.size, 0);
  const maximum = capacity ? CAPACITY_FILES : MAX_FILES, byteMaximum = capacity ? CAPACITY_BYTES : MAX_BYTES, share = maximum / 4;
  const groups = new Map<string, number>();
  for (const row of inventory) {
    const match = namePattern.exec(row.name); if (match) groups.set(match[2]!, (groups.get(match[2]!) ?? 0) + 1);
  }
  const quota = () => cwdHash !== undefined && (groups.get(cwdHash) ?? 0) >= share;
  // #385 AC3: a repository cwd under pressure may retire non-project rows; a non-project cwd never evicts for itself.
  let admittingKnown: boolean | undefined; const orphans = new Map<string, boolean>();
  const admittingProject = () => admittingCwd !== undefined && (admittingKnown ??= !nonProjectCwd(admittingCwd));
  const pressure = () => cwdHash !== undefined && (quota() || count >= maximum || bytes + incomingBytes > byteMaximum);
  const due = inventory.some(row => Date.now() - row.modified >= MISSING_CWD_AFTER_MS);
  const pressured = pressure();
  if (!inventory.length || minimal && !pressured) return retired;
  const active = [...inventory].sort((a, b) => a.modified - b.modified || a.name.localeCompare(b.name));
  let cursor: ReturnType<typeof retirementCursor>;
  try { cursor = retirementCursor(base, capacity, active.length, pressured); } catch { return retired; }
  let scanned = 0;
  const scopes = new Map<string, string | undefined>();
  // Pressure first visits the largest share; HOME variants of one cwd share one allowance.
  const ordered = pressure() ? [...active].sort((a, b) => {
    const group = (row: typeof a) => namePattern.exec(row.name)?.[2];
    const score = (row: typeof a) => { const key = group(row); return quota() ? Number(key === cwdHash) * (maximum + 1) : groups.get(key ?? "") ?? 0; };
    return score(b) - score(a) || a.modified - b.modified || a.name.localeCompare(b.name);
  }) : active;
  const candidates = ordered.slice(cursor.start).concat(ordered.slice(0, cursor.start));
  const held: { file: OwnedFile; row: typeof inventory[number]; group: string }[] = [];
  let classified = 0, nativeSeen = false;
  try {
    for (const row of candidates) {
      if (!budget.files || scanned >= scanLimit || !pressure() && (minimal || pressured && !due)) break;
      const match = namePattern.exec(row.name); if (!match) { scanned++; continue; }
      if (row.size <= RECORD_BYTES && row.size > budget.bytes) break;
      budget.files--; scanned++;
      let file: OwnedFile | undefined;
      try {
        file = openOwned(join(capacity ? join(directory(base), ".capacity") : directory(base), row.name));
        if (file.initial.size !== row.size || file.initial.mtimeMs !== row.modified) continue;
        if (row.size <= RECORD_BYTES) budget.bytes -= row.size;
        const record = decoded(file);
        const valid = record && hash(record.value.cwd) === match[2] && record.value.nonce === match[4] && (record.value.scope ?? "0".repeat(64)) === match[3];
        let reason: CaptureDropReason | undefined;
        if (valid && record.unknown) {
          if (Date.now() - row.modified < RETIRE_AFTER_MS) continue;
          reason = "unknown_schema_expired";
        } else if (valid) {
          classified++;
          const summary = summaryEvent(record.value.capture.event);
          if (!summary) nativeSeen = true;
          const age = Date.now() - Date.parse(record.value.capture.at);
          if (age >= MISSING_CWD_AFTER_MS && Date.now() - row.modified >= MISSING_CWD_AFTER_MS) {
            try { lstatSync(record.value.cwd); }
            catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") reason = "cwd_removed"; }
          }
          // #385 route B: a non-project row that neither its own cwd's hook nor a same-session project hook drained within
          // one hour retires with a counted reason; so does one crowding a repository cwd out of the global caps (never its own share).
          if (!reason) {
            if (!orphans.has(record.value.cwd)) orphans.set(record.value.cwd, nonProjectCwd(record.value.cwd));
            if (orphans.get(record.value.cwd) && (age >= MISSING_CWD_AFTER_MS && Date.now() - row.modified >= MISSING_CWD_AFTER_MS
              || admittingProject() && (count >= maximum || bytes + incomingBytes > byteMaximum) && match[2] !== cwdHash)) reason = "nonproject_unattributed";
          }
          if (!reason && age >= RETIRE_AFTER_MS) {
            if (record.value.scope === null) reason = "scope_unknown";
            else {
              if (!scopes.has(record.value.cwd)) scopes.set(record.value.cwd, hookCaptureScope(record.value.cwd, base));
              const currentScope = scopes.get(record.value.cwd);
              if (currentScope === undefined) reason = "scope_unknown";
              else if (currentScope !== record.value.scope && captureScope(record.value.cwd, base, false, undefined, true) !== record.value.scope) reason = "undrainable_expired";
            }
          }
          if (!reason && pressure()) {
            if (summary) {
              // An advanced transcript cursor relies on accepted summaries. Hold their
              // descriptors only to prove a complete all-summary foreign inventory.
              if (!quota()) { held.push({ file, row, group: match[2]! }); file = undefined; }
              continue;
            }
            if (!quota() || match[2] === cwdHash) reason = "scope_capacity";
          }
          if (!reason) continue;
        }
        const claim = claimOwned(base, row.name, file);
        if (!claim || !owns(claim)) continue;
        if (reason === "cwd_removed") {
          try { lstatSync(record!.value.cwd); continue; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue; }
        }
        // Persist the numeric loss receipt BEFORE removing a replayable body.
        if (reason) appendMetrics(base, [{ at: new Date().toISOString(), kind: "hook", captureDrops: 1, captureDropReason: reason }]);
        if (retireClaim(base, claim, false)) {
          retired.add(row.name); count--; bytes -= row.size;
          groups.set(match[2]!, Math.max(0, (groups.get(match[2]!) ?? 0) - 1));
        }
      } catch { /* Transient I/O and changed evidence stay pending. */ }
      finally { if (file) closeSync(file.fd); }
    }
    // ponytail: a cap of summaries from four or more orphaned cwds can still
    // refuse intake until TTL/replay: 32 files/256 KiB cannot prove native absence
    // across the whole cap. Upgrade: a bounded derived classification cache.
    if (pressure() && !quota() && !nativeSeen && classified === inventory.length && held.length === inventory.length
      && held.every(item => owns(item.file))) {
      const coverage = { complete: false }, current = entries(base, capacity, coverage);
      if (coverage.complete && current.length === inventory.length && current.every(row => inventory.some(prior => prior.name === row.name && prior.size === row.size && prior.modified === row.modified))) {
        const victims = held.filter(item => item.group !== cwdHash).sort((a, b) => (groups.get(b.group) ?? 0) - (groups.get(a.group) ?? 0) || a.row.modified - b.row.modified || a.row.name.localeCompare(b.row.name));
        for (const victim of victims) {
          if (!pressure()) break;
          try {
            const claim = claimOwned(base, victim.row.name, victim.file);
            if (!claim || !owns(claim)) continue;
            appendMetrics(base, [{ at: new Date().toISOString(), kind: "hook", captureDrops: 1, captureDropReason: "summary_capacity" }]);
            if (retireClaim(base, claim, false)) {
              retired.add(victim.row.name); count--; bytes -= victim.row.size;
              groups.set(victim.group, Math.max(0, (groups.get(victim.group) ?? 0) - 1));
            }
          } catch { /* Failed counting or changed ownership preserves the body. */ }
        }
      }
    }
  } finally {
    for (const item of held) closeSync(item.file.fd);
    try { cursor.save(retired.size ? 0 : cursor.start + Math.max(1, scanned)); } catch { /* A derived cursor never acknowledges capture. */ }
  }
  return retired;
}

/** INTERNAL malformed-publication maintenance. A native Git failure is not permission to
 * discard a valid pending record; only positively invalid publications leave admission. */
export function quarantineHookScope(options: { cwd: string; base: string; scope: string }): { retired: number } {
  let retired = 0;
  if (belowFloor(options.base) || !/^[a-f0-9]{64}$/.test(options.scope)) return { retired };
  const cwd = realPath(options.cwd), base = canonicalPath(options.base), cwdHash = hash(cwd);
  trimQuarantine(base);
  const rows = entries(base).filter(row => {
    const match = namePattern.exec(row.name); return match && match[2] === cwdHash && match[3] === options.scope;
  }).sort((a, b) => a.modified - b.modified || a.name.localeCompare(b.name));
  let remaining = DRAIN_BYTES;
  for (const row of rows.slice(0, DRAIN_FILES)) {
    if (row.size <= RECORD_BYTES && row.size > remaining) break;
    let file: OwnedFile | undefined;
    try {
      file = openOwned(join(directory(base), row.name));
      if (file.initial.size !== row.size || file.initial.mtimeMs !== row.modified) continue;
      const claim = claimOwned(base, row.name, file); if (!claim) continue;
      if (claim.initial.size <= RECORD_BYTES) remaining -= claim.initial.size;
      const record = decoded(claim), match = namePattern.exec(row.name)!;
      const valid = !!record && record.value.cwd === cwd && record.value.scope === options.scope && record.value.nonce === match[4];
      if (!valid && retireClaim(base, claim, false)) retired++;
    } catch { /* A transient failure or foreign replacement is never treated as acknowledgement. */ }
    finally { if (file) closeSync(file.fd); }
  }
  return { retired };
}

function refusedByPolicy(options: Options): undefined {
  try { options.onPolicyRefusal?.(); } catch { /* Observation cannot change intake. */ }
  return undefined;
}

/** Validate a hook envelope without publishing it, for host context-only consumers. */
export async function validateHookContextInput(event: string, input: unknown, options: Options): Promise<{[key: string]: unknown} | undefined> {
  if (!(HOOK_EVENTS as readonly string[]).includes(event)) return undefined;
  if (options.policy?.host) return refusedByPolicy(options);
  if (belowFloor(options.base)) return undefined;
  try {
    const policy = createStandalonePolicy(configuredPolicyOptions(options.base, options.cwd, options.policy));
    if (!await policy.screen(input)) return refusedByPolicy(options);
    const clone: unknown = structuredClone(input);
    if (!clone || typeof clone !== "object" || Array.isArray(clone) ||
      (Object.getPrototypeOf(clone) !== Object.prototype && Object.getPrototypeOf(clone) !== null) ||
      Buffer.byteLength(JSON.stringify(clone)) > HOOK_INPUT_BYTES) return undefined;
    const value = clone as {[key: string]: unknown};
    if (!await policy.screen(value)) return refusedByPolicy(options);
    if (value.hook_event_name !== undefined && value.hook_event_name !== event) return undefined;
    if (value.cwd !== undefined && (typeof value.cwd !== "string" || realPath(value.cwd) !== realPath(options.cwd))) return undefined;
    return value;
  } catch { return undefined; }
}

/** Only screened normalized capture fields are retained, never the native input envelope. */
export async function stageHookCapture(event: string, input: unknown, options: Options): Promise<PendingHookCapture | undefined> {
  const value = await validateHookContextInput(event, input, options);
  if (!value) return undefined;
  // #540: amem's own read calls are recall, not work; their rows would echo the running query back to it and flood timeline.
  // Read from the screened plain clone, never the native input (no accessor runs before the policy screen). Exact amem-owned
  // names only; the hook outcome is unchanged. Rows captured before this stay until retention ages them out.
  if ((event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure") && isOwnAmemReadCall(options.agent, value.tool_name, value.tool_input)) return undefined;
  const cwd = realPath(options.cwd), base = canonicalPath(options.base);
  const tool = value.tool_input && typeof value.tool_input === "object" && !Array.isArray(value.tool_input) ? value.tool_input as {[key: string]: unknown} : {};
  const paths = [tool.file_path, tool.path, ...(Array.isArray(tool.paths) ? tool.paths : [])].filter((p): p is string => typeof p === "string");
  const content = event === "PostToolUseFailure" ? value.error ?? value.tool_response ?? "" : value.prompt ?? value.last_assistant_message ?? value.tool_response ?? "";
  // F4: the person's configured caps apply at staging. Replay (`decoded`) re-normalizes with the built-in caps, which are the ceiling, so a record
  // staged under a tighter cap still verifies after the cap is raised or removed.
  const configured = limits().hookCaptureConfig(base, cwd);   // the repository's .amem/config narrows here too
  const toolEvent = event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure";
  const contentText = typeof content === "string" ? content : JSON.stringify(content) ?? "";
  const matches = (text: string) => looksSecret(text) || configured.piiPatterns.some(pattern => fold(text).includes(fold(pattern)));
  // Joining the fields can form a match the envelope screen did not see.
  const excerpt = toolEvent ? clipScreened(toolCaptureExcerpt(toolInputLine(tool), contentText), configured.excerptBytes, matches) : contentText;
  if (excerpt === undefined) return undefined;
  // #173: attribution. Only a fixed-width hash of the native session id is kept, never the id or transcript path;
  // a non-empty agent_id marks a subagent (or in-process teammate) event. Both are read from the already-screened input.
  const session = captureSessionKey(value.session_id);
  const subagent = typeof value.agent_id === "string" && value.agent_id.length > 0;
  let screened = false; // the marker is absent when it does not fit capture.max_excerpt
  const capture = normalizeCaptureFields({ agent: options.agent ?? "claude", event, paths, status: event === "PostToolUseFailure" ? "failed" : "ok",
    ...(session ? { session } : {}), ...(subagent ? { subagent: true } : {}),
    ...(typeof value.tool_name === "string" ? { tool: value.tool_name } : {}), excerpt },
    undefined,
    (text: string) => screened = matches(text),   // keep the normalizer's screen as well as the full envelope and bounded tool text screens
    { excerptBytes: configured.excerptBytes, paths: configured.capturePaths, ...(configured.denyPaths.length ? { denyPaths: configured.denyPaths } : {}) });
  // The unchanged normalizer screen and final whole-capture policy also cover the joined input/content.
  // Enriched tool rows are refused rather than persisting the normalizer's redaction marker.
  if (toolEvent && (screened || capture.excerpt === "[secret-screened]")) return undefined;
  const policy = createStandalonePolicy(configuredPolicyOptions(base, cwd, options.policy));
  if (!await policy.screen({ cwd, capture })) return refusedByPolicy(options);
  return publishCapture(event, capture, { ...options, cwd, base });
}

/** Transcript text is screened in full before caps, then shares the ordinary durable spool. */
export async function stageTranscriptCapture(input: CaptureFields, options: Options, receiptIdentity?: string, onRecordDrop?: (reason: RecordDropReason) => void, beforePublish?: () => void): Promise<PendingHookCapture | undefined> {
  const nativeRecord = nonClaudeRecord(input.agent, input.event);
  if (options.policy?.host && !nativeRecord || belowFloor(options.base) || !TRANSCRIPT_CAPTURE_EVENTS.includes(input.event)
    || !nativeRecord && input.agent !== "claude" && !(input.agent === "jcode" && (input.event === "Title" || input.event === "Compact"))) return;
  const cwd = realPath(options.cwd), base = canonicalPath(options.base);
  const policy = createStandalonePolicy(configuredPolicyOptions(base, cwd, options.policy));
  const record = input.event === "Record";
  if (!record && !await policy.screen({ cwd, input })) return;
  const configured = limits().hookCaptureConfig(base, cwd);
  if (record && (configured.records === false || input.subagent === true)) return;
  if (record) {
    if (typeof input.at !== "string" || !Number.isFinite(Date.parse(input.at))) { onRecordDrop?.("record_timestamp"); return; }
    if (stripPrivateSpans(input.excerpt ?? "") !== input.excerpt) { onRecordDrop?.("record_policy"); return; }
    const line = recordCapture(input);
    if (!line) { onRecordDrop?.("record_invalid"); return; }
    if (stripPrivateSpans(line.line) !== line.line
      || !await policy.screen({ cwd, input, paths: line.anchors.map(anchor => anchor.split("#")[0]!) })) { onRecordDrop?.("record_policy"); return; }
    if (Buffer.byteLength(line.line) > configured.excerptBytes) { onRecordDrop?.("record_length"); return; }
  }
  let screened = false;
  const matches = (text: string) => screened = looksSecret(text) || configured.piiPatterns.some(pattern => fold(text).includes(fold(pattern)));
  const excerpt = clipScreened(stripPrivateSpans(input.excerpt ?? ""), configured.excerptBytes, matches); // removing a span can form a match
  if (excerpt === undefined) { if (record) onRecordDrop?.("record_policy"); return; }
  const capture = normalizeCaptureFields({ ...input, excerpt }, undefined, matches,
    { excerptBytes: configured.excerptBytes, paths: configured.capturePaths, denyPaths: configured.denyPaths });
  if (record && (capture.excerpt !== input.excerpt || JSON.stringify(capture.paths) !== JSON.stringify(input.paths ?? []))) { onRecordDrop?.("record_policy"); return; }
  if (screened || capture.excerpt === "[secret-screened]" || !await policy.screen({ cwd, capture })) { if (record) onRecordDrop?.("record_policy"); return; }
  beforePublish?.();
  return publishCapture(input.event, capture, { ...options, cwd, base }, hash(receiptIdentity === undefined ? JSON.stringify(capture) : JSON.stringify([capture, receiptIdentity])).slice(0, 32));
}

function publishCapture(event: string, capture: NormalizedCaptureFields, options: Options, nonce = randomBytes(16).toString("hex")): PendingHookCapture {
  const { cwd, base } = options;
  const scope = hookCaptureScope(cwd, base) ?? null;
  const v4 = nonClaudeRecord(capture.agent, event), v3 = capture.agent !== "claude" || TRANSCRIPT_CAPTURE_EVENTS.includes(event);
  const record: Record = { schema: FAMILY, format: v4 ? FORMAT_V4 : v3 ? FORMAT_V3 : FORMAT, cwd, scope, root: physicalRoot(cwd), nonce, capture }, bytes = JSON.stringify(record);
  if (Buffer.byteLength(bytes) > RECORD_BYTES) throw new Error("hook record bound");
  const dir = directory(base), writing = join(dir, ".writing"); privateDirectory(dir); privateDirectory(writing);
  let destination = dir, deferred = false, backlog = false;
  const budget = maintenanceBudget(), incomingBytes = Buffer.byteLength(bytes), cwdHash = hash(cwd);
  if (event !== "SessionStart") cleanStaleWriting(writing, budget);
  const withinShare = (rows: ReturnType<typeof entries>, maximum: number) => rows.filter(row => namePattern.exec(row.name)?.[2] === cwdHash).length < maximum / 4;
  const name = `${v4 ? PREFIX_V4 : v3 ? PREFIX_V3 : PREFIX}${cwdHash}-${scope ?? "0".repeat(64)}-${nonce}.json`;
  let activeInventory: ReturnType<typeof entries> | undefined, reserveInventory: ReturnType<typeof entries> | undefined;
  if (TRANSCRIPT_CAPTURE_EVENTS.includes(event)) {
    // Transcript cursor recovery can repeat a deterministic publication. An already
    // durable identical body needs no new slot, including when a drainer owns it.
    for (const capacity of [false, true]) {
      const inventory = entries(base, capacity);
      if (capacity) reserveInventory = inventory; else activeInventory = inventory;
      for (const row of inventory) {
        if (!namePattern.test(row.name) || row.name !== name && !row.name.startsWith(name + ".draining-")) continue;
        if (!budget.files || row.size > budget.bytes) break;
        budget.files--; budget.bytes -= row.size;
        let existing: OwnedFile | undefined;
        try {
          existing = openOwned(join(capacity ? join(dir, ".capacity") : dir, row.name));
          if (existing.initial.size !== incomingBytes) continue;
          const held = Buffer.alloc(incomingBytes);
          if (readSync(existing.fd, held, 0, held.length, 0) === held.length && owns(existing) && held.equals(Buffer.from(bytes))) {
            return { name, cwd, receipt: drainReceipt({ value: record, bytes }), backlog: true, duplicate: true, ...(capacity ? { deferred: true as const } : {}) };
          }
        } catch { /* Changed or unavailable evidence is not acknowledgement. */ }
        finally { if (existing) closeSync(existing.fd); }
      }
    }
  }
  if (event === "SessionStart") {
    // ponytail: reserve-only admission scans at most 32 metadata entries, not O(1).
    // Never inspect/retire the active tier on the brief deadline. Fixed-slot byte
    // reservations with crash recovery are the upgrade if this bound is too costly.
    destination = join(dir, ".capacity"); privateDirectory(destination);
    const inventory = entries(base, true);
    const retired = retireUnresolved(base, cwd, inventory, incomingBytes, true, true, budget);
    const reserved = inventory.filter(row => !retired.has(row.name));
    if (!withinShare(reserved, CAPACITY_FILES) || reserved.length >= CAPACITY_FILES || reserved.reduce((sum, row) => sum + row.size, 0) + Buffer.byteLength(bytes) > CAPACITY_BYTES) throw new HookSpoolFull();
    deferred = true; backlog = reserved.length > 0;
  } else {
    let inventory = activeInventory ?? entries(base);
    const overCap = (rows: typeof inventory) => rows.length >= MAX_FILES || rows.reduce((sum, row) => sum + row.size, 0) + incomingBytes > MAX_BYTES;
    if (summaryEvent(event) && (!withinShare(inventory, MAX_FILES) || overCap(inventory))) {
      // #385 AC3: a repository cwd's summary first retires non-project rows that fill the shared caps.
      // ponytail: one bounded maintenance pass (32 files); a cap of repository rows still refuses. Upgrade: a reserved non-project tier.
      if (!withinShare(inventory, MAX_FILES) || nonProjectCwd(cwd)) throw new HookSpoolFull();
      const freed = retireUnresolved(base, cwd, inventory, incomingBytes, false, false, maintenanceBudget());
      inventory = inventory.filter(row => !freed.has(row.name));
      if (overCap(inventory)) throw new HookSpoolFull();
    }
    let reserved = reserveInventory ?? entries(base, true);
    // Split a nonempty two-tier backlog's inspection budget so neither tier starves.
    const retired = retireUnresolved(base, cwd, inventory, incomingBytes, false, false, budget, reserved.length ? DRAIN_FILES / 2 : DRAIN_FILES);
    const queued = inventory.filter(row => !retired.has(row.name));
    const activeFits = withinShare(queued, MAX_FILES) && queued.length < MAX_FILES && queued.reduce((sum, row) => sum + row.size, 0) + incomingBytes <= MAX_BYTES;
    // If active admission failed, reserve pressure gets the remaining budget first.
    if (activeFits) {
      const retiredCapacity = retireUnresolved(base, undefined, reserved, 0, false, true, budget);
      reserved = reserved.filter(row => !retiredCapacity.has(row.name));
    }
    backlog = queued.length > 0 || reserved.length > 0;
    if (!activeFits) {
      if (options.deferAtCapacity !== true) throw new HookSpoolFull();
      destination = join(dir, ".capacity"); privateDirectory(destination);
      const retiredReserve = retireUnresolved(base, cwd, reserved, incomingBytes, true, true, budget);
      reserved = reserved.filter(row => !retiredReserve.has(row.name));
      if (!withinShare(reserved, CAPACITY_FILES) || reserved.length >= CAPACITY_FILES || reserved.reduce((sum, row) => sum + row.size, 0) + Buffer.byteLength(bytes) > CAPACITY_BYTES) throw new HookSpoolFull();
      deferred = true;
    }
  }
  const temporary = join(writing, `${name}.writing-${randomBytes(12).toString("hex")}`);
  let fd: number | undefined, created: OwnedFile | undefined;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    created = { file: temporary, fd, initial: fstatSync(fd) };
    if (!ownsWriting(created)) throw new Error("Hook publication refused: private temporary ownership unavailable. Retry the hook; inspect spool permissions and ownership if it repeats.");
    writeFileSync(fd, bytes);
    if (!ownsWriting(created) || !owns({ ...created, initial: fstatSync(fd) })) throw new Error("Hook publication refused: private temporary changed before publication. Retry the hook; inspect competing writers if it repeats.");
    renameSync(temporary, join(destination, name));
  } finally {
    try { if (created && ownsWriting(created)) rmSync(temporary); }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  return { name, cwd, receipt: drainReceipt({ value: record, bytes }), ...(deferred ? { deferred: true as const } : {}), ...(backlog ? { backlog: true as const } : {}) };
}

export function hookCapturePending(base: string, name: string): boolean {
  try {
    if ([...entries(base), ...entries(base, true)].some(row => row.name === name || row.name.startsWith(name + "."))) return true;
    const quarantine = join(directory(base), ".quarantine");
    if (!lstatSync(quarantine, { throwIfNoEntry: false })) return false;
    return quarantineEntries(quarantine).some(row => row.name === name || row.name.startsWith(name + "."));
  } catch { return true; } // Unreadable evidence is pending, never an acknowledgement.
}

/** `session` (a captureSessionKey) lets a repository cwd's hook attribute that session's non-project rows to its project (#385 route A). */
/** A hook keeps what it cannot store for a later retry. An alias log that cannot be read ends the drain, with `stopAtAliasLog` by throwing that error (#1314). */
export async function drainHookCaptures(options: Options & { project: string; stopAtAliasLog?: boolean; expectedScope?: string; current?: string; timeRemaining?: () => number; replayBudget?: HookReplayBudget; session?: string; onDrainDeadline?: () => void },
  append: (input: CaptureInput, receipt: string, options: ReturnType<typeof hookAppendOptions>) => CaptureAppend): Promise<{ captured: string[]; blocked: number }> {
  const budget = options.replayBudget ?? hookReplayBudget();
  if (!Number.isSafeInteger(budget.files) || budget.files < 0 || budget.files > HOOK_REPLAY_MAX_FILES
    || !Number.isSafeInteger(budget.bytes) || budget.bytes < 0 || budget.bytes > HOOK_REPLAY_MAX_BYTES
    || !(budget.seen instanceof Set) || budget.seen.size > HOOK_REPLAY_MAX_FILES) throw new Error("hook replay budget is invalid; create a fresh hookReplayBudget for this hook");
  const cwd = realPath(options.cwd), base = canonicalPath(options.base), stamp = hookCaptureScope(cwd, base), captured: string[] = [];
  if (belowFloor(base)) return { captured, blocked: 1 };
  if (!stamp || options.expectedScope !== undefined && options.expectedScope !== stamp) return { captured, blocked: 1 };
  // F4: the configured policy applies at drain too. `options.policy` carries it, so the anchored line below (a test diagnostic matches its exact text) stays as it was.
  options = { ...options, policy: configuredPolicyOptions(base, cwd, options.policy) };
  const policy = createStandalonePolicy(options.policy), dir = directory(base);
  const legacyStamp = captureScope(cwd, base, false, undefined, true);
  const accepts = (scope: string | null) => scope === stamp || legacyStamp !== undefined && scope === legacyStamp;
  const matching = (rows: ReturnType<typeof entries>, capacity: boolean) => rows.filter(row => {
    const m = namePattern.exec(row.name); return m && m[2] === hash(cwd) && accepts(m[3]!);
  }).sort((a, b) => a.modified - b.modified || a.name.localeCompare(b.name)).map(row => ({ ...row, capacity }));
  const reserve = entries(base, true), active = entries(base), ownNonProject = nonProjectCwd(cwd);
  const own = [...matching(reserve, true), ...matching(active, false)]
    .sort((a, b) => a.modified - b.modified || a.name.localeCompare(b.name)).map(row => ({ ...row, foreign: false }));
  // #385 route A: other-cwd rows after this cwd's own. Eligibility is decided before the loop and never spends a replay slot:
  // one bounded decode per cwd group proves the cwd is non-project, so repository cwds' rows are skipped for free.
  // ponytail: at most 32 newest foreign rows and 8 group probes per hook. Upgrade: an owned session cursor over the spool.
  const groupNonProject = new Map<string, boolean>();
  const eligibleGroup = (row: { name: string; capacity: boolean }, group: string): boolean => {
    const known = groupNonProject.get(group); if (known !== undefined) return known;
    if (groupNonProject.size >= 8) return false;
    let probe: OwnedFile | undefined, ok = false;
    try { probe = openOwned(join(row.capacity ? join(dir, ".capacity") : dir, row.name)); const value = decoded(probe)?.value; ok = !!value && hash(value.cwd) === group && nonProjectCwd(value.cwd); }
    catch { /* Unreadable evidence is not eligible. */ } finally { if (probe) closeSync(probe.fd); }
    groupNonProject.set(group, ok); return ok;
  };
  const foreign = options.session === undefined || ownNonProject ? [] : [...reserve.map(row => ({ ...row, capacity: true })), ...active.map(row => ({ ...row, capacity: false }))]
    .filter(row => { const m = namePattern.exec(row.name); return m && m[2] !== hash(cwd); })
    .sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name))
    .filter(row => eligibleGroup(row, namePattern.exec(row.name)![2]!)).slice(0, DRAIN_FILES).map(row => ({ ...row, foreign: true }));
  const rows = [...own, ...foreign];
  const identity = (row: typeof rows[number]) => `${namePattern.exec(row.name)![1]}:${row.dev}:${row.ino}`;
  let remaining = budget.bytes, blocked = 0;
  for (const row of [...own.filter(row => !budget.seen.has(identity(row))).slice(0, budget.files), ...foreign.filter(row => !budget.seen.has(identity(row)))]) {
    if (options.timeRemaining && options.timeRemaining() < 8) {
      if (!blocked) options.onDrainDeadline?.();
      break;
    }
    if (row.size <= RECORD_BYTES && row.size > remaining) break;
    const match = namePattern.exec(row.name)!, name = match[1]!;
    // A foreign row is charged a replay slot only once it is proven attributable below (#385).
    if (!row.foreign) { budget.files--; budget.seen.add(identity(row)); }
    let file: OwnedFile | undefined;
    try {
      file = openOwned(join(row.capacity ? join(dir, ".capacity") : dir, row.name));
      if (file.initial.size !== row.size || file.initial.mtimeMs !== row.modified) { if (!row.foreign) blocked++; continue; }
      let foreignCwd: string | undefined;
      if (row.foreign) {
        // Attribute only an exact session match from a non-project cwd whose recorded scope still holds; never claim another row.
        if (file.initial.size > RECORD_BYTES || file.initial.size > remaining) continue;
        const probe = decoded(file)?.value;
        if (!probe || probe.scope === null || hash(probe.cwd) !== match[2] || probe.capture.session === undefined || probe.capture.session !== options.session
          || !nonProjectCwd(probe.cwd) || hookCaptureScope(probe.cwd, base) !== probe.scope) continue;
        foreignCwd = probe.cwd;
        if (budget.files <= 0) break;
        budget.files--; budget.seen.add(identity(row));
      }
      const claim = claimOwned(base, row.name, file);
      if (!claim) { blocked++; continue; }
      if (claim.initial.size <= RECORD_BYTES) { remaining -= claim.initial.size; budget.bytes -= claim.initial.size; }
      const record = decoded(claim);
      if (!record || record.value.cwd !== (foreignCwd ?? cwd) || record.value.scope !== match[3] || record.value.nonce !== match[4]) {
        retireClaim(base, claim, false); blocked++; continue;
      }
      // #199: an unknown or newer schema stays claimed and pending (later passes reclaim it) until the TTL, then retires with a counted reason.
      // ponytail: pending unknown records still take drain slots oldest first; a writer that adds fields uses a new prefix, so this is the fallback only.
      if (record.unknown) {
        if (Date.now() - row.modified < RETIRE_AFTER_MS) { blocked++; continue; }
        appendMetrics(base, [{ at: new Date().toISOString(), kind: "hook", captureDrops: 1, captureDropReason: "unknown_schema_expired" }]);
        if (!retireClaim(base, claim, false)) blocked++;
        continue;
      }
      const value = record.value, c = value.capture;
      if (value.scope === null) { blocked++; continue; }
      // #15 T5: a project the person archived or forgot takes no new capture. Retire the record here with a counted reason instead of leaving it pending:
      // the home-wide spool is bounded, so a kept record would crowd out every active project. Read per record: an op can land mid-drain. A receipt that
      // cannot be written keeps the body pending, as for every other retirement.
      const state = projectState(base, options.project);
      if (state !== "active") {
        appendMetrics(base, [{ at: new Date().toISOString(), kind: "hook", captureDrops: 1, captureDropReason: state === "archived" ? "project_archived" : "project_forgotten" }]);
        if (!retireClaim(base, claim, false)) blocked++;
        continue;
      }
      const input: CaptureInput = { project: options.project, agent: c.agent, event: c.event, at: c.at, paths: c.paths,
        ...(c.tool === null ? {} : { tool: c.tool }), ...(c.status === null ? {} : { status: c.status }), excerpt: c.excerpt,
        ...(c.session === undefined ? {} : { session: c.session }), ...(c.subagent === undefined ? {} : { subagent: c.subagent }) };
      if (!await policy.screen(value) || !await policy.screen(input)) { retireClaim(base, claim, true); blocked++; continue; }
      if (!owns(claim) || hookCaptureScope(cwd, base) !== stamp || foreignCwd !== undefined && hookCaptureScope(foreignCwd, base) !== value.scope || value.scope === legacyStamp && captureScope(cwd, base, false, undefined, true) !== legacyStamp) { blocked++; continue; }
      try {
        const opts = hookAppendOptions(record);
        append(input, opts.receipt, opts);
      }
      catch (error) {
        if (!(error instanceof RecordNormalizationRefusal) || input.event !== "Record") throw error;
        retireRecordPolicy(base, claim); blocked++; continue;
      }
      if (owns(claim)) { rmSync(claim.file); captured.push(name); }
      else blocked++;
    } catch (error) { if (error instanceof AliasLogError) { if (options.stopAtAliasLog) throw error; blocked++; break; } blocked++; } // Transient failure keeps the unique claim for a later idempotent retry.
    finally { if (file) closeSync(file.fd); }
  }
  return { captured, blocked };
}

/**
 * #217 PR2: the narrow internal surface the CLI-only replay (src/hook-spool-replay.ts) reuses, so replay keeps exactly the
 * hook path's owned-file, decoder and claim rules. No format or ownership fork; the replay module is never imported by hooks.
 */
export const hookSpoolReplayInternals = {
  namePattern, RECORD_BYTES, MAX_FILES,
  openOwned: (file: string) => openOwned(file),
  owns: (file: OwnedFile) => owns(file),
  decoded: (file: OwnedFile) => decoded(file),
  hookAppendOptions,
  belowFloor: (base: string) => belowFloor(base),
  retireRecordPolicy: (base: string, file: OwnedFile) => retireRecordPolicy(base, file),
  /** Claim under a caller-chosen deterministic suffix (#217 decision B: hash(plan digest, publication)), never a random one. */
  claimAs(file: OwnedFile, name: string, suffix: string): OwnedFile | undefined {
    const match = namePattern.exec(name);
    if (!match || !/^[a-f0-9]{24}$/.test(suffix) || !owns(file)) return undefined;
    const claim = join(dirname(file.file), `${match[1]}.draining-${suffix}`);
    renameSync(file.file, claim);
    const owned = { ...file, file: claim };
    return owns(owned) ? owned : undefined;
  },
  /** Remove exactly the owned claim, only while it is still the inspected inode. */
  retireOwned(file: OwnedFile): boolean { if (!owns(file)) return false; rmSync(file.file); return true; },
};
export type HookSpoolOwnedFile = OwnedFile;
/** The 0.19.0-and-older device-bound scope for this cwd, computable only for the current boot (drain accepts it too). */
export function hookLegacyCaptureScope(cwd: string, base: string): string | undefined { return captureScope(cwd, base, false, undefined, true); }
