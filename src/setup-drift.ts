import { type Dir, existsSync, lstatSync, opendirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { decodeReceipt, setupReceiptRemedy, type SetupTarget } from "./setup-writer-roots.ts";
import { compiledPackageVersion } from "./memory/formats.ts";
import { SETUP_CONFIG_BYTES } from "./setup-toml.ts";
import { amemBeforeAgentCommand, amemCaptureCommand, amemCaptureHooks, amemSessionStartCommand, compiledMcpLauncher, managedHookEntries, piExtensionCommand, setupCommandTokens, mcpLauncher, mcpRecord, setupHookCommands, type ConfigImage } from "./setup-owned.ts";
import { resolveSetupPaths, type SetupEnvironment } from "./setup-paths.ts";
import { readSuiteConfigImage, resolvedPath, suiteAmemRoot, suiteAmemShim, suiteHookEntry, suiteReceiptRuntime } from "./setup-suite-wiring.ts";
import { jcodeHooksManaged } from "./setup-jcode.ts";
import { HOOK_EVENTS } from "./hook-contract.ts";
import { realPath } from "./memory/platform.ts";
import { consoleManifestFile } from "./setup-console.ts";
import { installVersion, versionBelow } from "./memory/formats-raise.ts";

export type SetupDriftStatus = "ok" | "attention" | "skipped" | "unavailable";
export interface SetupDriftEntry {
  /** `console` is the acon plugin manifest (#659), which has no setup receipt. */
  target: SetupTarget | "console";
  file: string;
  entry: string;
  reason: string;
  kind: "drift" | "unavailable" | "review-needed";
  expectedFile?: string;
  /** Present only where the receipt itself is the finding, so the person sees which receipt state blocks use (#520). */
  phase?: "applied";
}
export interface SetupDriftReport {
  status: SetupDriftStatus;
  checked: number;
  entries: SetupDriftEntry[];
  reason?: string;
  suiteManagedTargets?: SetupTarget[];
  suiteApplyTargets?: SetupTarget[];
}

interface ReceiptChange { key: string; path: string; before: ConfigImage; after: ConfigImage }
interface Receipt { version: 1 | 2; target: SetupTarget; phase: "prepared" | "applied"; changes: ReceiptChange[] }
const JOURNAL_BYTES = 12 * SETUP_CONFIG_BYTES;
// ponytail: at most 32 MiB of receipt/config input per doctor call; use metadata-only receipts before widening.
const READ_BYTES = 32 * 1024 * 1024;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function safeImage(path: string, max: number, budget: { remaining: number }): ConfigImage {
  const image = readSuiteConfigImage(path, max, budget);
  if (image === "unsafe") throw Error("unsafe");
  if (image === "changed") throw Error("changed");
  return image;
}

function parseImage(value: unknown): ConfigImage {
  if (!plain(value) || !Number.isInteger(value.mode) || Number(value.mode) < 0 || Number(value.mode) > 0o777) throw Error("invalid receipt");
  if (value.bytes !== null && (typeof value.bytes !== "string" || value.bytes.length > 2 * SETUP_CONFIG_BYTES || Buffer.from(value.bytes, "base64").toString("base64") !== value.bytes)) throw Error("invalid receipt");
  return { bytes: value.bytes as string | null, mode: Number(value.mode) };
}

function parseReceipt(value: unknown, target: SetupTarget, count: number): Receipt {
  if (!plain(value) || (value.version !== 1 && value.version !== 2) || value.target !== target || !/^[a-f0-9]{64}$/.test(String(value.intent)) || !["applied", "prepared"].includes(String(value.phase)) || !Array.isArray(value.changes) || value.changes.length !== count && !(target === "jcode" && value.changes.length === 1)) throw Error("invalid receipt");
  const changes: ReceiptChange[] = [];
  for (let index = 0; index < value.changes.length; index++) {
    const item: unknown = value.changes[index];
    if (!plain(item) || item.key !== `${target}:${index}` || typeof item.path !== "string" || !isAbsolute(item.path) || item.path.length > 4096 || item.path.includes("\0")) throw Error("invalid receipt");
    changes.push({ key: `${target}:${index}`, path: item.path, before: parseImage(item.before), after: parseImage(item.after) });
  }
  return { version: value.version as 1 | 2, target, phase: value.phase as Receipt["phase"], changes };
}

function workspaceRoot(cwd: string): string | undefined {
  let current = realPath(resolve(cwd));
  while (true) {
    try {
      const marker = lstatSync(join(current, ".git"));
      if (marker.isDirectory() || marker.isFile()) return realPath(current);
    } catch { /* Continue toward the filesystem root. */ }
    const parent = dirname(current); if (parent === current) return undefined; current = parent;
  }
}

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
function suiteHookNormalizer(receiptEntry: string): (command: string) => string {
  return command => {
    const [bun, flag, entry] = setupCommandTokens(command) ?? [];
    if (!bun || flag !== "--smol" || !entry) return command;
    const prefix = shellQuote(bun) + " --smol ";
    const launch = prefix + shellQuote(entry) + " ";
    if (!command.startsWith(launch) || !suiteHookEntry(entry, receiptEntry)) return command;
    return prefix + shellQuote(receiptEntry) + " " + command.slice(launch.length);
  };
}

function suitePiHookMatches(after: ConfigImage, current: ConfigImage, receiptEntry: string): boolean {
  if (current.bytes === after.bytes) return true;
  const command = piExtensionCommand(current);
  const live = command && amemCaptureCommand(command);
  if (!live || !current.bytes || !after.bytes || !suiteHookEntry(live.entry, receiptEntry)) return false;
  const source = Buffer.from(current.bytes, "base64").toString("utf8");
  const expected = Buffer.from(after.bytes, "base64").toString("utf8");
  return source.replace(JSON.stringify(live.entry), JSON.stringify(receiptEntry)) === expected;
}

function launch(record: unknown): string | undefined {
  if (compiledMcpLauncher(record)) return;
  if (!plain(record) || typeof record.command !== "string" || !Array.isArray(record.args) || !record.args.every(arg => typeof arg === "string")) return undefined;
  const args = [...record.args as string[]];
  if (args.at(-1) === "mcp") args.pop();
  return [shellQuote(record.command), ...args.map(arg => arg === "--smol" ? arg : shellQuote(arg))].join(" ");
}

function expectedManagedHookCommands(target: SetupTarget, after: ConfigImage): { event: string; command: string }[] {
  if (["jcode", "opencode", "agy"].includes(target)) return [];
  if (target === "gemini") {
    const base = launch(mcpRecord(target, after));
    return base && amemCaptureHooks("gemini", after).length ? [
      { event: "SessionEnd", command: `${base} ingest gemini --hook-input --json` },
      { event: "BeforeAgent", command: `${base} hook BeforeAgent --host gemini` },
    ] : [];
  }
  const base = launch(mcpRecord(target, after));
  if (!base) return [];
  if (target === "claude") return HOOK_EVENTS.map(event => ({ event, command: `${base} hook ${event}` }));
  if (target === "pi") return [];
  if (target === "codex") return [
    { event: "SessionEnd", command: `${base} ingest codex --json` },
    { event: "SessionStart", command: `${base} hook SessionStart --host codex` },
  ];
  if (target === "qwen" || target === "kimi") return [
    { event: "SessionEnd", command: `${base} ingest ${target} --json` },
    { event: "SessionStart", command: `${base} hook SessionStart --host ${target}` },
  ];
  return [{ event: "SessionEnd", command: `${base} ingest ${target} --json` }];
}

/** Codex stores trust in config.toml under hooks.state, keyed by hooks.json path and handler position. */
function codexMissingTrust(hooksPath: string, hooksImage: ConfigImage, configImage: ConfigImage, expected: { event: string; command: string }[], normalizeCommand?: (command: string) => string): string[] {
  if (hooksImage.bytes === null || configImage.bytes === null) return [];
  const hooksDocument: unknown = JSON.parse(Buffer.from(hooksImage.bytes, "base64").toString("utf8"));
  const configDocument: unknown = Bun.TOML.parse(Buffer.from(configImage.bytes, "base64").toString("utf8"));
  if (!plain(hooksDocument) || !plain(configDocument)) throw Error("invalid Codex configuration");
  const hookGroups = plain(hooksDocument.hooks) ? hooksDocument.hooks : Object.create(null);
  const stateRoot: Record<string, unknown> = plain(configDocument.hooks) && plain(configDocument.hooks.state) ? configDocument.hooks.state : Object.create(null);
  const missing: string[] = [];
  for (const event of new Set(expected.map(row => row.event))) {
    const nativeEvent = event.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`).replace(/^_/, "");
    const groups: unknown[] = Array.isArray(hookGroups[event]) ? hookGroups[event] as unknown[] : [];
    const wanted = new Set(expected.filter(row => row.event === event).map(row => row.command));
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      const group = groups[groupIndex]; if (!plain(group) || !Array.isArray(group.hooks)) continue;
      for (let handlerIndex = 0; handlerIndex < group.hooks.length; handlerIndex++) {
        const handler = group.hooks[handlerIndex];
        if (!plain(handler) || typeof handler.command !== "string" || !wanted.has(normalizeCommand?.(handler.command) ?? handler.command)) continue;
        const key = `${hooksPath}:${nativeEvent}:${groupIndex}:${handlerIndex}`;
        const state = stateRoot[key];
        // Presence is not proof that the stored digest still matches; amem only detects a missing record.
        if (!plain(state) || typeof state.trusted_hash !== "string" || !state.trusted_hash || state.enabled === false) missing.push(key);
      }
    }
  }
  return missing;
}

function entry(target: SetupTarget, file: string, name: string, reason: string, kind: SetupDriftEntry["kind"]): SetupDriftEntry {
  return { target, file, entry: name, reason, kind };
}

/** #520: the receipt's managed MCP launcher names a runtime root that was positively identified as absent (ENOENT/ENOTDIR).
 * The identification is the writer inventory's own: a non-directory or unreadable root is not reported as a missing install. */
function installMissing(target: SetupTarget, after: ConfigImage): "missing" | "unavailable" | false {
  try {
    // The writer inventory refuses an applied receipt without a supported launcher (unsupported), so it is never silently fine here.
    const record = mcpRecord(target, after), compiled = compiledMcpLauncher(record, target);
    if (compiled) {
      const stat = lstatSync(compiled, { throwIfNoEntry: false });
      return !stat ? "missing" : !stat.isFile() || !(stat.mode & 0o111) ? "unavailable" : false;
    }
    const launch = mcpLauncher(record, target);
    if (!launch || launch.bun.includes("\0") || launch.entry.length > 4096 || launch.entry.includes("\0") || !["/bin/amem.js", "/src/cli.ts"].some(suffix => launch.entry.endsWith(suffix))
      || target === "opencode" && [launch.bun, launch.entry].some(value => /\{(?:env|file):/.test(value))) return "unavailable";
    let root: string;
    try { root = realPath(dirname(dirname(launch.entry))); }
    catch (error) { const code = (error as NodeJS.ErrnoException).code; return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unavailable"; }
    // An existing non-directory root is refused by the writer inventory anonymously; it is never called a missing install.
    return lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ? false : "unavailable";
  } catch { return "unavailable"; }
}

const installUnavailable = (target: SetupTarget) => `the applied ${target} setup receipt's amem install cannot be confirmed; placement sync refuses until amem setup ${target} --apply or amem setup ${target} --undo repairs it`;
function installEntry(target: SetupTarget, file: string, state: "missing" | "unavailable"): SetupDriftEntry {
  return state === "missing" ? { ...entry(target, file, "amem install", setupReceiptRemedy(target, true), "drift"), phase: "applied" }
    : entry(target, file, "amem install", installUnavailable(target), "unavailable");
}

/** Match the placement writer inventory's 256-name bound, including non-receipt entries. */
function agyReceiptNames(directory: string): string[] | undefined {
  const names: string[] = [];
  let scanned = 0, overflow = false, dir: Dir | undefined;
  try {
    // The writer inventory refuses a linked or non-directory setup/; never enumerate through one.
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw Object.assign(Error("setup is not a plain directory"), { code: "ENOTPLAIN" });
    if (stat) dir = opendirSync(directory);
    for (;dir;) {
      const item = dir.readSync(); if (!item) break;
      if (++scanned > 256) { overflow = true; break; }
      if (/^agy-[a-f0-9]{64}\.json$/.test(item.name)) names.push(item.name);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  } finally { dir?.closeSync(); }
  return overflow ? undefined : names.sort();
}

type AgyReceiptLocation = { workspace: string; state: "current" | "stale"; apply: string; undo: string };

/** Explicit setup listing: only receipt metadata and launcher roots, never native config files. */
export function listAgyReceiptLocations(home: string): { receipts: AgyReceiptLocation[]; incomplete: boolean } {
  const directory = join(home, "setup"), budget = { remaining: READ_BYTES };
  const receipts: AgyReceiptLocation[] = [];
  let names: string[] | undefined;
  try { names = agyReceiptNames(directory); }
  catch { return { receipts, incomplete: true }; }
  if (!names) return { receipts, incomplete: true };
  let incomplete = false;
  for (const name of names) {
    try {
      const raw = safeImage(join(directory, name), JOURNAL_BYTES, budget);
      if (raw.bytes === null) continue;
      const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(raw.bytes, "base64")));
      if (!plain(value)) throw Error("invalid receipt");
      const receipt = decodeReceipt(value, "agy", 1, true);
      if (receipt.phase !== "applied") throw Error("pending receipt");
      const change = receipt.changes[0]!;
      const workspace = dirname(dirname(change.path));
      if (change.path !== resolveSetupPaths({}, workspace, workspace).paths.agy[0] || name !== `agy-${hash(workspace)}.json`
        || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(workspace)) throw Error("invalid workspace");
      const install = installMissing("agy", change.after);
      if (install === "unavailable") throw Error("unavailable install");
      const command = `cd ${shellQuote(workspace)} && amem setup agy`;
      receipts.push({ workspace, state: install === "missing" ? "stale" : "current", apply: `${command} --apply`, undo: `${command} --undo` });
    } catch { incomplete = true; }
  }
  receipts.sort((a, b) => a.workspace.localeCompare(b.workspace));
  return { receipts, incomplete };
}

export const CONSOLE_DRIFT_REASON = "the acon console plugin manifest names a missing module or one whose hash changed; run amem setup console --apply to refresh it or amem setup console --undo to remove it";
/** The manifest and its module, read without following links and bounded. */
function consoleDrift(env: SetupEnvironment, budget: { remaining: number }): SetupDriftEntry | "absent" | "current" {
  const file = consoleManifestFile(env), finding = (kind: SetupDriftEntry["kind"], reason: string): SetupDriftEntry => ({ target: "console", file, entry: "plugin manifest", reason, kind });
  let manifest: Record<string, unknown>;
  try {
    const raw = safeImage(file, 64 * 1024, budget);
    if (raw.bytes === null) return "absent";
    const value: unknown = JSON.parse(Buffer.from(raw.bytes, "base64").toString("utf8"));
    if (!plain(value) || typeof value.module !== "string" || !isAbsolute(value.module) || typeof value.sha256 !== "string") return finding("drift", CONSOLE_DRIFT_REASON);
    manifest = value;
  } catch { return finding("unavailable", "the acon console plugin manifest cannot be read safely; inspect it or run amem setup console --apply"); }
  try {
    const module = safeImage(String(manifest.module), SETUP_CONFIG_BYTES, budget);
    if (module.bytes === null || createHash("sha256").update(Buffer.from(module.bytes, "base64")).digest("hex") !== manifest.sha256) return finding("drift", CONSOLE_DRIFT_REASON);
  } catch { return finding("unavailable", "the acon console plugin module cannot be read safely; run amem setup console --apply"); }
  // An intact module from an older install still loads, but it serves that release's panels: refresh it to this one.
  const theirs = installVersion(dirname(dirname(dirname(String(manifest.module))))),
    ours = compiledPackageVersion() ?? installVersion(fileURLToPath(new URL("..", import.meta.url)));
  if (theirs !== null && ours !== null && versionBelow(theirs, ours)) return finding("drift", `the acon console plugin manifest names amem ${theirs}, older than this amem ${ours}; run amem setup console --apply to refresh it`);
  return "current";
}

/** Read setup receipts and only the resolver-selected native config files. This function never writes. */
export function readSetupDrift(options: { home: string; env?: SetupEnvironment; cwd?: string; inspectUnreceipted?: boolean }): SetupDriftReport {
  const env = options.env ?? process.env;
  const root = workspaceRoot(options.cwd ?? process.cwd());
  let resolved: ReturnType<typeof resolveSetupPaths>;
  try { resolved = resolveSetupPaths(env, undefined, root); }
  catch { return { status: "unavailable", checked: 0, entries: [], reason: "setup paths could not be resolved" }; }
  const entries: SetupDriftEntry[] = [], budget = { remaining: READ_BYTES };
  const suiteManagedTargets: SetupTarget[] = [], suiteApplyTargets: SetupTarget[] = [];
  let checked = 0, unavailable = false, anyReceipt = false;
  for (const target of Object.keys(resolved.paths) as SetupTarget[]) {
    const expectedPaths = resolved.paths[target];
    if (!expectedPaths.length) continue;
    const receiptPath = join(options.home, "setup", target === "agy" ? `agy-${hash(root)}.json` : `${target}.json`);
    let raw: ConfigImage;
    try { raw = safeImage(receiptPath, JOURNAL_BYTES, budget); }
    catch {
      entries.push(entry(target, receiptPath, "receipt", "receipt cannot be read safely or exceeds the read bound", "unavailable")); unavailable = true;
      continue;
    }
    let liveMcp: ConfigImage | undefined;
    let shim: string | undefined;
    const inspectMcp = () => {
      try {
        liveMcp = safeImage(expectedPaths[0]!, SETUP_CONFIG_BYTES, budget);
        shim = suiteAmemShim(mcpRecord(target, liveMcp), target);
        if (shim) suiteManagedTargets.push(target);
      } catch { /* MCP read errors are reported below for applied receipts. */ }
    };
    if (options.inspectUnreceipted) inspectMcp();
    if (raw.bytes === null) continue;
    let receipt: Receipt;
    try {
      const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(raw.bytes, "base64")));
      if (plain(value) && value.target === target && value.phase === "prepared") continue;
      anyReceipt = true; checked++;
      receipt = parseReceipt(value, target, expectedPaths.length);
    } catch {
      entries.push(entry(target, receiptPath, "receipt", "receipt is invalid or unavailable", "unavailable")); unavailable = true; continue;
    }
    // Never open a manifest-selected file before the full set of paths matches the shared resolver.
    const mismatches = receipt.changes.filter((change, index) => change.path !== expectedPaths[index]);
    if (mismatches.length) {
      for (const change of mismatches) entries.push({ ...entry(target, change.path, change.key,
        "manifest path no longer matches the resolved target; referenced files were not opened", "drift"),
        expectedFile: expectedPaths[receipt.changes.indexOf(change)] });
      continue;
    }
    if (!options.inspectUnreceipted) inspectMcp();
    // #520: flag a missing recorded install while keeping doctor independent of placement writer selection.
    // The entry names the target and receipt phase only: the recorded path, version and command text are never diagnostics.
    const activeSuiteRoot = shim ? suiteAmemRoot(shim, env, installVersion) : undefined;
    const suiteApply = `agent-suite manages MCP; run amem setup ${target} --apply to update the setup receipt and hooks`;
    let suiteOwned = false;
    try { suiteOwned = !!suiteReceiptRuntime(target, receipt.changes[0]!); } catch { /* Diagnosed at the MCP comparison. */ }
    const install = installMissing(target, receipt.changes[0]!.after);
    if (install) {
      const finding = installEntry(target, "setup receipt", install);
      if (shim) finding.reason = activeSuiteRoot ? suiteApply
        : "agent-suite manages MCP; its active amem install could not be verified";
      entries.push(finding);
      if (install === "unavailable") unavailable = true;
    }
    let receiptEntry: string | undefined;
    try { receiptEntry = mcpLauncher(mcpRecord(target, receipt.changes[0]!.after), target)?.entry; } catch { /* Diagnosed at the MCP comparison. */ }
    const normalizeCommand = receiptEntry ? suiteHookNormalizer(receiptEntry) : undefined;
    const liveImages: (ConfigImage | undefined)[] = [];
    for (const change of receipt.changes) {
      let current: ConfigImage;
      try { current = change === receipt.changes[0] && liveMcp ? liveMcp : safeImage(change.path, SETUP_CONFIG_BYTES, budget); }
      catch {
        liveImages.push(undefined);
        entries.push(entry(target, change.path, change.key, "resolved configuration cannot be read safely", "unavailable")); unavailable = true; continue;
      }
      liveImages.push(current);
      const isMcp = change.key === `${target}:0`;
      if (isMcp) {
        const name = target === "codex" ? "mcp_servers.amem" : target === "jcode" ? "servers.amem" : target === "opencode" ? "mcp.amem" : "mcpServers.amem";
        try {
          const expected = mcpRecord(target, change.after);
          if (expected === undefined) throw Error("receipt has no MCP registration");
          if (shim) {
            const recorded = receiptEntry && resolvedPath(dirname(dirname(receiptEntry)));
            if (!activeSuiteRoot) {
              entries.push(entry(target, change.path, name, "agent-suite manages MCP; its active amem install could not be verified", "unavailable"));
              unavailable = true;
            } else if (activeSuiteRoot !== recorded) {
              entries.push(entry(target, change.path, name, `agent-suite manages MCP; its active amem install differs from the setup receipt; run amem setup ${target} --apply to update the receipt and hooks`, "drift"));
            } else if (!suiteOwned) {
              entries.push(entry(target, receiptPath, "receipt", suiteApply, "review-needed"));
            }
          } else if (!isDeepStrictEqual(expected, mcpRecord(target, current))) entries.push(entry(target, change.path, name, "managed MCP registration is missing or changed", "drift"));
          else if (target === "claude" && plain(expected) && (!plain(expected.env) || expected.env.AMEM_ORIGIN_HOST !== "claude"))
            entries.push(entry(target, change.path, name, "direct Claude MCP registration lacks session attribution; run amem setup claude --apply to update it", "drift"));
        } catch { entries.push(entry(target, change.path, name, "managed MCP registration could not be checked", "unavailable")); unavailable = true; }
      }
      const hookDrift = shim ? `managed hook is missing or changed; agent-suite manages MCP; run amem setup ${target} --apply to update the hooks` : "managed hook is missing or changed";
      const hasHookSurface = (target === "qwen" || target === "gemini") && change.key === `${target}:0` || target === "claude" && change.key === `${target}:1` || target === "codex" && change.key === `${target}:1` || target === "kimi" && change.key === `${target}:1`;
      if (hasHookSurface) {
        try {
          const expected = expectedManagedHookCommands(target, receipt.changes[0]!.after);
          const expectedStart = ["codex", "qwen", "kimi"].includes(target) ? expected.find(row => row.event === "SessionStart") : undefined;
          const liveStart = expectedStart && setupHookCommands(target, current).some(row => row.event === "SessionStart"
            && expectedStart.command === (normalizeCommand?.(row.command) ?? row.command));
          const expectedBeforeAgent = target === "gemini" ? expected.find(row => row.event === "BeforeAgent") : undefined;
          const liveBeforeAgent = expectedBeforeAgent && setupHookCommands(target, current).some(row => row.event === "BeforeAgent"
            && expectedBeforeAgent.command === (normalizeCommand?.(row.command) ?? row.command));
          for (const row of managedHookEntries(target, change.before, change.after, current, expected, normalizeCommand)) {
            if (!row.present && !(row.entry === "hooks.SessionStart" && expectedStart && !liveStart)
              && !(row.entry === "hooks.BeforeAgent" && expectedBeforeAgent && !liveBeforeAgent))
              entries.push(entry(target, change.path, row.entry, hookDrift, "drift"));
          }
          if (expectedStart && !liveStart)
              entries.push(entry(target, change.path, "hooks.SessionStart",
                `managed SessionStart hook is missing or changed; rerun amem setup ${target} --apply to install it`, "drift"));
          if (expectedBeforeAgent && !liveBeforeAgent)
            entries.push(entry(target, change.path, "hooks.BeforeAgent",
              "managed BeforeAgent hook is missing or changed; rerun amem setup gemini --apply to install it", "drift"));
        } catch { entries.push(entry(target, change.path, "hooks", "managed hooks could not be checked", "unavailable")); unavailable = true; }
      }
      // #512: an amem capture hook whose launch path is gone fails on every session end. Named by target, file and event, never its command.
      const captureSurface = { codex: "codex:1", kimi: "kimi:1", qwen: "qwen:0", pi: "pi:1", gemini: "gemini:0" }[target as string];
      if (captureSurface === change.key) {
        try {
          for (const row of amemCaptureHooks(target, current)) {
            const launch = amemCaptureCommand(row.command);
            if (launch && (!existsSync(launch.entry) || !existsSync(launch.bun))) entries.push(entry(target, change.path, `hooks.${row.event}`, shim ? "managed capture hook launches an amem install that no longer exists; review the hook and agent-suite installation" : "managed capture hook launches an amem install that no longer exists; rerun amem setup " + target + " --apply to replace it", "drift"));
          }
        } catch { entries.push(entry(target, change.path, "hooks", "managed capture hooks could not be checked", "unavailable")); unavailable = true; }
      }
      if ((target === "codex" && change.key === "codex:1") || (target === "qwen" && change.key === "qwen:0") || (target === "kimi" && change.key === "kimi:1")) {
        try {
          for (const row of setupHookCommands(target, current).filter(row => row.event === "SessionStart")) {
            const launch = amemSessionStartCommand(normalizeCommand?.(row.command) ?? row.command);
            if (launch?.host === target && (!existsSync(launch.entry) || !existsSync(launch.bun))) entries.push(entry(target, change.path, "hooks.SessionStart", shim
              ? "managed SessionStart hook launches an amem install that no longer exists; review the hook and agent-suite installation"
              : `managed SessionStart hook launches an amem install that no longer exists; rerun amem setup ${target} --apply to replace it`, "drift"));
          }
        } catch { entries.push(entry(target, change.path, "hooks.SessionStart", "managed SessionStart hooks could not be checked", "unavailable")); unavailable = true; }
      }
      if (target === "gemini" && change.key === "gemini:0") {
        try {
          for (const row of setupHookCommands(target, current).filter(row => row.event === "BeforeAgent")) {
            const launch = amemBeforeAgentCommand(normalizeCommand?.(row.command) ?? row.command);
            if (launch && (!existsSync(launch.entry) || !existsSync(launch.bun))) entries.push(entry(target, change.path, "hooks.BeforeAgent", shim
              ? "managed BeforeAgent hook launches an amem install that no longer exists; review the hook and agent-suite installation"
              : "managed BeforeAgent hook launches an amem install that no longer exists; rerun amem setup gemini --apply to replace it", "drift"));
          }
        } catch { entries.push(entry(target, change.path, "hooks.BeforeAgent", "managed BeforeAgent hooks could not be checked", "unavailable")); unavailable = true; }
      }
      if (target === "pi" && change.key === "pi:1" && !(receiptEntry ? suitePiHookMatches(change.after, current, receiptEntry) : current.bytes === change.after.bytes)) entries.push(entry(target, change.path, "session_shutdown extension", "managed hook extension is missing or changed", "drift"));
      // #203: jcode's capture hooks are command elements in config.toml [hooks]; a pre-#203 receipt has no such change.
      if (target === "jcode" && change.key === "jcode:1" && !jcodeHooksManaged(change.before, change.after, current, normalizeCommand)) entries.push(entry(target, change.path, "hooks", hookDrift, "drift"));
      if (target === "codex" && change.key === "codex:1") {
        // Codex owns trust state. Doctor checks only whether an entry exists; it never writes or verifies trusted_hash.
        const runtimePaths = resolved.redirects.some(row => row.target === "codex") ? resolved.legacyPaths.codex : expectedPaths;
        const configPath = runtimePaths[0]!, hooksPath = runtimePaths[1]!;
        try {
          const configImage = configPath === receipt.changes[0]!.path ? liveImages[0] : safeImage(configPath, SETUP_CONFIG_BYTES, budget);
          if (!configImage) throw Error("Codex config is unavailable");
          const hookImage = hooksPath === change.path ? current : safeImage(hooksPath, SETUP_CONFIG_BYTES, budget);
          const expected = expectedManagedHookCommands(target, receipt.changes[0]!.after);
          if (hooksPath !== change.path && (hookImage.bytes === null || configImage.bytes === null || managedHookEntries(target, change.before, change.after, hookImage, expected, normalizeCommand).some(row => !row.present))) {
            entries.push(entry(target, hooksPath, "hooks", "personal hook source is waiting for the managed runtime copy; start a new Orca session, then review the hook", "review-needed"));
          } else {
            for (const key of codexMissingTrust(hooksPath, hookImage, configImage, expected, normalizeCommand)) entries.push(entry(target, configPath, `hooks.state.${key}`, "Codex hook has no enabled trust record; treat it as untrusted and review it in Codex", "review-needed"));
          }
        } catch { entries.push(entry(target, configPath, "hooks.state", "Codex hook trust could not be checked safely", "unavailable")); unavailable = true; }
      }
    }
    if (activeSuiteRoot && (!suiteOwned || entries.some(row => row.target === target && row.kind === "drift")))
      suiteApplyTargets.push(target);
  }
  // #520: placement sync reads every `agy-<hash>.json` under setup/, so another workspace's receipt whose install is gone
  // blocks it too. Only that receipt and its launcher root are read; the other workspace's native files are never opened.
  const ownAgy = root === undefined ? undefined : `agy-${hash(root)}.json`;
  const incomplete = (reason: string) => { entries.push(entry("agy", "setup receipt of another workspace", "receipts", reason, "unavailable")); unavailable = true; };
  let names: string[] | undefined = [];
  try { names = agyReceiptNames(join(options.home, "setup")); }
  catch { incomplete("the setup receipt directory could not be listed; placement sync may refuse until it is readable"); }
  if (!names) incomplete("the setup receipt directory holds more entries than the inventory bound; placement sync refuses until receipts are removed with amem setup <target> --undo");
  else for (const name of names) {
    if (name === ownAgy) continue;
    let raw: ConfigImage;
    try { raw = safeImage(join(options.home, "setup", name), JOURNAL_BYTES, budget); }
    catch { incomplete("an agy setup receipt of another workspace cannot be read safely; placement sync refuses until it is readable"); continue; }
    if (raw.bytes === null) continue; // removed since the listing
    let receipt: Receipt;
    try {
      const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(raw.bytes, "base64")));
      if (plain(value) && value.phase === "prepared") { incomplete("an agy setup receipt of another workspace is not applied; run amem setup agy --apply or amem setup agy --undo from that workspace"); continue; }
      receipt = parseReceipt(value, "agy", 1);
    } catch { incomplete("an agy setup receipt of another workspace is invalid; run amem setup agy --undo from that workspace"); continue; }
    anyReceipt = true; checked++;
    const install = installMissing("agy", receipt.changes[0]!.after);
    if (install) { entries.push(installEntry("agy", "setup receipt of another workspace", install)); if (install === "unavailable") unavailable = true; }
  }
  // #659: an acon plugin manifest goes stale when amem moves or its UI module changes; only an existing manifest is checked.
  const plugin = consoleDrift(env, budget);
  if (plugin !== "absent") { anyReceipt = true; checked++; }
  if (typeof plugin === "object") { if (plugin.kind === "unavailable") unavailable = true; entries.push(plugin); }
  const status: SetupDriftStatus = entries.some(value => value.kind === "drift" || value.kind === "review-needed") ? "attention"
    : unavailable ? "unavailable" : anyReceipt ? "ok" : "skipped";
  return { status, checked, entries, ...(suiteManagedTargets.length ? { suiteManagedTargets } : {}), ...(suiteApplyTargets.length ? { suiteApplyTargets } : {}), ...(!anyReceipt && !entries.length ? { reason: "no applied setup receipts found" } : {}) };
}
