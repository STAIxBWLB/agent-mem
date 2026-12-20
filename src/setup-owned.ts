import { isDeepStrictEqual } from "node:util";
import { isAbsolute } from "node:path";
import { SETUP_CONFIG_BYTES, insertTomlArrayItems, restoreRemovedItems, setTomlPath, updateTomlArray } from "./setup-toml.ts";
import { readJcodeMcp, putJcodeMcp, restoreJcodeMcp, jcodeHooksManaged, jcodeRetiresOriginalHook, restoreJcodeHooks } from "./setup-jcode.ts";
import { readAgyMcp, putAgyMcp, restoreAgyMcp } from "./setup-agy.ts";
import { readOpencodeMcp, putOpencodeMcp, restoreOpencodeMcp } from "./setup-opencode.ts";
export interface ConfigImage { bytes: string | null; mode: number }
export const sameImage = (a: ConfigImage, b: ConfigImage): boolean => a.bytes === b.bytes && a.mode === b.mode;
const text = (image: ConfigImage) => image.bytes === null ? "" : new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(image.bytes, "base64"));
const object = (value: unknown): Record<string, unknown> => { if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("setup configuration must be an object"); return value as Record<string, unknown>; };
const json = (image: ConfigImage) => image.bytes === null ? {} : object(JSON.parse(text(image)));
const toml = (image: ConfigImage) => image.bytes === null ? {} : object(Bun.TOML.parse(text(image)));
const rendered = (value: string, current: ConfigImage): ConfigImage => ({ bytes: Buffer.from(value).toString("base64"), mode: current.mode });
function finishJson(value: Record<string, unknown>, current: ConfigImage, original: ConfigImage): ConfigImage {
  if (isDeepStrictEqual(value, json(current))) return current;
  if (original.bytes === null && Object.keys(value).length === 0) return { ...original, mode: current.mode };
  const pretty = JSON.stringify(value, null, 2) + "\n", output = Buffer.byteLength(pretty) <= SETUP_CONFIG_BYTES ? pretty : JSON.stringify(value) + "\n";
  if (Buffer.byteLength(output) > SETUP_CONFIG_BYTES) throw Error("semantic setup restore exceeds the size bound");
  return rendered(output, current);
}
export function mcpRecord(target: string, image: ConfigImage): unknown {
  if (target === "agy") return readAgyMcp(image);
  if (target === "opencode") return readOpencodeMcp(image);
  if (target === "jcode") return readJcodeMcp(image);
  const doc = target === "codex" ? toml(image) : json(image), servers = doc[target === "codex" ? "mcp_servers" : "mcpServers"];
  return servers === undefined ? undefined : object(servers).amem;
}
export function putMcpRecord(target: string, current: ConfigImage, value: unknown): ConfigImage {
  if (target === "agy") return putAgyMcp(current, value);
  if (target === "opencode") return putOpencodeMcp(current, value);
  if (target === "jcode") return putJcodeMcp(current, value);
  if (target === "codex") return rendered(setTomlPath(text(current), ["mcp_servers", "amem"], value), current);
  const doc = json(current), servers = { ...object(doc.mcpServers ?? {}) };
  if (value === undefined) delete servers.amem; else servers.amem = value;
  if (Object.keys(servers).length) doc.mcpServers = servers; else delete doc.mcpServers;
  return finishJson(doc, current, { bytes: null, mode: current.mode });
}
interface Hook { event: string; matcher: string; core: Record<string, unknown>; id: string; command: string }
// QwenLM/qwen-code 1ce1731 packages/core/src/hooks/types.ts HOOKS_CONFIG_FIELDS.
// These are user-owned controls, not event groups; setup never enables or restores them.
const qwenHookControls = new Set(["enabled", "disabled", "notifications"]);
const matcher = (value: unknown) => value === undefined || value === "" || value === "*" ? "*" : String(value);
function hook(event: string, group: Record<string, unknown>, value: unknown, strict = false, normalizeCommand?: (command: string) => string): Hook | undefined {
  const raw = object(value);
  const h = normalizeCommand && typeof raw.command === "string" ? { ...raw, command: normalizeCommand(raw.command) } : raw;
  const core = h.type === "command" && !strict ? { type: h.type, command: h.command, ...(h.timeout !== undefined ? { timeout: h.timeout } : {}) }
    : Object.fromEntries(Object.entries(h).filter(([key]) => !["trusted_hash", "trustedHash"].includes(key)).sort(([a], [b]) => a.localeCompare(b)));
  const match = matcher(group.matcher);
  const groupCore = strict ? Object.fromEntries(Object.entries(group).filter(([key]) => !["matcher", "hooks"].includes(key)).sort(([a], [b]) => a.localeCompare(b))) : undefined;
  return { event, matcher: match, core, command: typeof h.command === "string" ? h.command : "", id: JSON.stringify([event, match, core, ...(strict ? [groupCore] : [])]) };
}
function hooks(doc: Record<string, unknown>, strict = false, normalizeCommand?: (command: string) => string): Hook[] {
  const out: Hook[] = [];
  for (const [event, raw] of Object.entries(object(doc.hooks ?? {}))) {
    if (strict && qwenHookControls.has(event)) continue;
    if (!Array.isArray(raw)) throw Error("setup hook groups must be arrays");
    for (const value of raw) { const group = object(value); if (!Array.isArray(group.hooks)) throw Error("setup hook handlers must be arrays"); for (const h of group.hooks) { const row = hook(event, group, h, strict, normalizeCommand); if (row) out.push(row); } }
  }
  return out;
}
function added<T>(before: T[], after: T[], key: (value: T) => string): T[] {
  const counts = new Map<string, number>(); for (const row of before) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
  return after.filter(row => { const id = key(row), n = counts.get(id) ?? 0; if (!n) return true; counts.set(id, n - 1); return false; });
}
function restoreJsonHooks(before: ConfigImage, after: ConfigImage, current: ConfigImage, strict = false): ConfigImage {
  const b = json(before), a = json(after), c = json(current), original = hooks(b, strict), installed = hooks(a, strict), live = hooks(c, strict);
  const ours = added(original, installed, row => row.id), remaining = new Map<string, number>();
  for (const row of ours) {
    const count = live.filter(value => value.id === row.id).length;
    if (!count && live.some(value => value.command === row.command && !original.some(old => old.id === value.id))) throw Error("setup-owned hook changed; refusing to overwrite it");
    if (count) remaining.set(row.id, (remaining.get(row.id) ?? 0) + 1);
  }
  const groups = object(c.hooks ?? {});
  for (const [event, raw] of Object.entries(groups)) {
    if (strict && qwenHookControls.has(event)) continue;
    const next: unknown[] = [];
    for (const value of raw as unknown[]) {
      const group = object(value); let removed = false;
      const handlers = (group.hooks as unknown[]).filter(h => {
        const row = hook(event, group, h, strict), n = row && (remaining.get(row.id) ?? 0);
        if (!row || !n) return true; remaining.set(row.id, n - 1); removed = true; return false;
      });
      if (handlers.length || !removed) next.push({ ...group, hooks: handlers });
    }
    if (!next.length && object(b.hooks ?? {})[event] === undefined) delete groups[event]; else groups[event] = next;
  }
  // Replacement removes adopted rows too; restore their original position/group,
  // keeping current groups, native metadata and unrelated handlers intact.
  const removed = added(installed, original, row => row.id);
  c.hooks = groups;
  if (removed.some(row => hooks(c, strict).some(value => value.command === row.command && !original.some(old => old.id === value.id))))
    throw Error("setup-owned hook changed; refusing to overwrite it");
  for (const [event, raw] of Object.entries(object(b.hooks ?? {}))) {
    if (strict && qwenHookControls.has(event)) continue;
    const entries = (rows: readonly unknown[]) => rows.flatMap(value => { const group = object(value);
      return (group.hooks as unknown[]).flatMap(value => { const row = hook(event, group, value, strict); return row ? [{ group, sourceGroup: group, value, row }] : []; }); });
    const beforeRows = entries(raw as unknown[]), afterRows = entries((object(a.hooks ?? {})[event] as unknown[] | undefined) ?? []);
    const liveGroups = (groups[event] as Record<string, unknown>[] | undefined) ?? [], liveRows = entries(liveGroups), existing = new Set(liveRows);
    const order = restoreRemovedItems(beforeRows, afterRows, liveRows, value => value.row.id), placed = new Map<Record<string, unknown>, Record<string, unknown>>();
    const originalIds = new Map((raw as Record<string, unknown>[]).map(group => [group, new Set(beforeRows.filter(row => row.group === group && afterRows.some(installed => installed.row.id === row.row.id)).map(row => row.row.id))]));
    for (let index = 0; index < order.length; index++) {
      const row = order[index]!; if (existing.has(row)) continue;
      const source = row.group, ids = originalIds.get(source)!;
      const next = order.slice(index + 1).find(value => existing.has(value) && ids.has(value.row.id));
      const prior = order.slice(0, index).reverse().find(value => existing.has(value) ? ids.has(value.row.id) : value.sourceGroup === source);
      let group = placed.get(source) ?? next?.group ?? prior?.group;
      if (!group) {
        group = { ...source, hooks: [] };
        const following = order.slice(index + 1).find(value => existing.has(value))?.group;
        liveGroups.splice(following ? liveGroups.indexOf(following) : liveGroups.length, 0, group);
      }
      const handlers = group.hooks as unknown[], nextAt = next?.group === group ? handlers.indexOf(next.value) : -1;
      const priorAt = prior?.group === group ? handlers.indexOf(prior.value) : -1;
      handlers.splice(nextAt >= 0 ? nextAt : priorAt >= 0 ? priorAt + 1 : handlers.length, 0, row.value);
      placed.set(source, group); row.group = group;
    }
    if (order.length) groups[event] = liveGroups;
  }
  if (!Object.keys(groups).length && b.hooks === undefined) delete c.hooks; else if (c.hooks !== undefined) c.hooks = groups;
  return finishJson(c, current, before);
}
function kimiHooks(image: ConfigImage): Record<string, unknown>[] {
  const value = toml(image).hooks ?? []; if (!Array.isArray(value)) throw Error("Kimi hooks must be an array"); return value.map(object);
}
const kimiKey = (row: Record<string, unknown>) => JSON.stringify([row.event, row.command, matcher(row.matcher), row.timeout]);
function restoreKimi(before: ConfigImage, after: ConfigImage, current: ConfigImage): ConfigImage {
  const b = kimiHooks(before), a = kimiHooks(after), c = kimiHooks(current), ours = added(b, a, kimiKey);
  for (const row of ours) {
    const at = c.findIndex(value => kimiKey(value) === kimiKey(row));
    if (at >= 0) c.splice(at, 1);
    else if (c.some(value => value.command === row.command && !b.some(old => kimiKey(old) === kimiKey(value)))) throw Error("setup-owned Kimi hook changed; refusing to overwrite it");
  }
  const withoutInstalled = [...c];
  for (const row of added(a, b, kimiKey)) if (c.some(value => value.command === row.command && !b.some(old => kimiKey(old) === kimiKey(value))))
    throw Error("setup-owned Kimi hook changed; refusing to overwrite it");
  c.splice(0, c.length, ...restoreRemovedItems(b, a, c, kimiKey));
  if (isDeepStrictEqual(c, kimiHooks(current))) return current;
  const original = toml(before);
  const value = !c.length && original.hooks === undefined ? undefined : c;
  const retired = updateTomlArray(text(current), ["hooks"], withoutInstalled);
  const result = value === undefined ? setTomlPath(retired, ["hooks"], undefined) : insertTomlArrayItems(retired, ["hooks"], value);
  if (before.bytes === null && Object.keys(object(Bun.TOML.parse(result))).length === 0) return { ...before, mode: current.mode };
  return rendered(result, current);
}
function restoreMcpOwned(target: string, before: ConfigImage, after: ConfigImage, current: ConfigImage): ConfigImage {
  const b = mcpRecord(target, before), a = mcpRecord(target, after), c = mcpRecord(target, current);
  if (isDeepStrictEqual(c, b) && !(target === "codex" && b === undefined && toml(before).mcp_servers === undefined && toml(current).mcp_servers !== undefined && Object.keys(object(toml(current).mcp_servers)).length === 0)) return current;
  if (c !== undefined && !isDeepStrictEqual(c, a)) throw Error("setup-owned MCP entry changed; refusing to overwrite it");
  let result = putMcpRecord(target, current, b);
  if (target === "codex" && b === undefined && toml(before).mcp_servers === undefined && Object.keys(object(toml(result).mcp_servers ?? {})).length === 0) result = rendered(setTomlPath(text(result), ["mcp_servers"], undefined), current);
  if (target !== "codex" && json(before).mcpServers !== undefined && json(result).mcpServers === undefined) { const value = json(result); value.mcpServers = {}; result = rendered(JSON.stringify(value, null, 2) + "\n", current); }
  if (result.bytes === null && before.bytes !== null) return target === "codex" ? rendered("", current) : finishJson({}, current, before);
  if (before.bytes === null && Object.keys(target === "codex" ? toml(result) : json(result)).length === 0) return { ...before, mode: current.mode };
  return result;
}
/** Exact restore when untouched; otherwise reverse only this receipt's managed entry/rows. */
export function restoreOwned(target: string, index: number, before: ConfigImage, after: ConfigImage, current: ConfigImage, suiteOwnedMcp = false): ConfigImage {
  if (suiteOwnedMcp && index === 0) {
    if (target === "qwen" || target === "gemini") {
      if (sameImage(before, after)) return current;
      if (sameImage(current, after) && isDeepStrictEqual(mcpRecord(target, before), mcpRecord(target, after))) return before;
      return restoreJsonHooks(before, after, current, target === "qwen");
    }
    return current;
  }
  if (target === "agy" && index === 0) return restoreAgyMcp(before, after, current);
  if (target === "opencode" && index === 0) return restoreOpencodeMcp(before, after, current);
  if (target === "jcode" && index === 0) return restoreJcodeMcp(before, after, current);
  if (target === "jcode" && index === 1) return restoreJcodeHooks(before, after, current);
  if (sameImage(current, after)) return before;
  if (sameImage(current, before)) return current;
  // Qwen keeps both managed surfaces in one settings file and one receipt image.
  if (target === "qwen" && index === 0) return restoreJsonHooks(before, after, restoreMcpOwned(target, before, after, current), true);
  // #647: Gemini's settings.json holds the MCP entry and the SessionEnd capture hook.
  if (target === "gemini" && index === 0) return restoreJsonHooks(before, after, restoreMcpOwned(target, before, after, current));
  if (index === 0) return restoreMcpOwned(target, before, after, current);
  if (target === "claude" || target === "codex") return restoreJsonHooks(before, after, current);
  if (target === "kimi") return restoreKimi(before, after, current);
  if (current.bytes === after.bytes) return { ...before, mode: current.mode };
  if (current.bytes === before.bytes) return current;
  throw Error("setup-owned Pi extension changed; refusing to overwrite it");
}
/** Only removal of an original/adopted hook needs receipt v2; added-only receipts remain v1-readable. */
export function retiresOriginalHook(target: string, index: number, before: ConfigImage, after: ConfigImage): boolean {
  if ((target === "qwen" || target === "gemini") && index === 0 || ["claude", "codex"].includes(target) && index === 1) {
    const strict = target === "qwen";
    return added(hooks(json(after), strict), hooks(json(before), strict), row => row.id).length > 0;
  }
  if (index !== 1) return false;
  if (target === "kimi") return added(kimiHooks(after), kimiHooks(before), kimiKey).length > 0;
  if (target === "jcode") return jcodeRetiresOriginalHook(before, after);
  return target === "pi" && before.bytes !== null && before.bytes !== after.bytes;
}
export function managedAfter(target: string, index: number, before: ConfigImage, after: ConfigImage, current: ConfigImage): boolean {
  if (target === "qwen" && index === 0) {
    const needed = added(hooks(json(before), true), hooks(json(after), true), row => row.id), live = hooks(json(current), true);
    const retired = added(hooks(json(after), true), hooks(json(before), true), row => row.id), installed = hooks(json(after), true);
    return isDeepStrictEqual(mcpRecord(target, after), mcpRecord(target, current)) && needed.every(row => live.some(value => value.id === row.id))
      && retired.every(row => live.filter(value => value.id === row.id).length <= installed.filter(value => value.id === row.id).length);
  }
  if (target === "gemini" && index === 0) {
    const needed = added(hooks(json(before)), hooks(json(after)), row => row.id), live = hooks(json(current));
    const retired = added(hooks(json(after)), hooks(json(before)), row => row.id), installed = hooks(json(after));
    return isDeepStrictEqual(mcpRecord(target, after), mcpRecord(target, current)) && needed.every(row => live.some(value => value.id === row.id))
      && retired.every(row => live.filter(value => value.id === row.id).length <= installed.filter(value => value.id === row.id).length);
  }
  if (index === 0) return isDeepStrictEqual(mcpRecord(target, after), mcpRecord(target, current));
  if (target === "jcode") return jcodeHooksManaged(before, after, current);
  if (target === "claude" || target === "codex") {
    const needed = added(hooks(json(before)), hooks(json(after)), row => row.id), live = hooks(json(current));
    const retired = added(hooks(json(after)), hooks(json(before)), row => row.id), installed = hooks(json(after));
    return needed.every(row => live.some(value => value.id === row.id))
      && retired.every(row => live.filter(value => value.id === row.id).length <= installed.filter(value => value.id === row.id).length);
  }
  if (target === "kimi") {
    const original = kimiHooks(before), installed = kimiHooks(after), live = kimiHooks(current);
    return added(original, installed, kimiKey).every(row => live.some(value => kimiKey(value) === kimiKey(row)))
      && added(installed, original, kimiKey).every(row => live.filter(value => kimiKey(value) === kimiKey(row)).length <= installed.filter(value => kimiKey(value) === kimiKey(row)).length);
  }
  return current.bytes === after.bytes;
}

/** Read-only receipt diagnostics; use the same hook identity rules as semantic undo. */
export function managedHookEntries(target: string, before: ConfigImage, after: ConfigImage, current: ConfigImage,
  expected: readonly { event: string; command: string }[], normalizeCommand?: (command: string) => string): { entry: string; present: boolean }[] {
  if (target === "kimi") {
    const original = kimiHooks(before), installed = kimiHooks(after);
    const live = new Set(kimiHooks(current).map(row => kimiKey(normalizeCommand && typeof row.command === "string" ? { ...row, command: normalizeCommand(row.command) } : row)));
    const ours = new Set(added(original, installed, kimiKey).map(kimiKey));
    return installed.filter(row => ours.has(kimiKey(row)) || expected.some(value => value.event === row.event && value.command === row.command))
      .map(row => ({ entry: `hooks.${String(row.event)}`, present: live.has(kimiKey(row)) }));
  }
  const strict = target === "qwen", original = hooks(json(before), strict), installed = hooks(json(after), strict), live = hooks(json(current), strict, normalizeCommand);
  const ours = new Set(added(original, installed, row => row.id).map(row => row.id));
  return installed.filter(row => ours.has(row.id) || expected.some(value => value.event === row.event && value.command === row.command))
    .map(row => ({ entry: `hooks.${row.event}`, present: live.some(value => value.id === row.id) }));
}

/**
 * #512: the one matcher for an amem capture hook command, whatever its install root:
 * `<bun> --smol <...>/@staix/agent-mem/bin/amem.js ingest <target>[ --json]`, each path raw or single-quoted shell style.
 * Used for Codex hooks.json, Qwen settings.json, Kimi config.toml and the Pi extension launch.
 */
export function setupCommandTokens(command: string): string[] | undefined {
  const tokens: string[] = [];
  let i = 0;
  while (i < command.length) {
    while (command[i] === " ") i++;
    if (i >= command.length) break;
    let token = "";
    while (i < command.length && command[i] !== " ") {
      if (command[i] === "'") { const end = command.indexOf("'", i + 1); if (end < 0) return undefined; token += command.slice(i + 1, end); i = end + 1; }
      else if (command[i] === "\\") { token += command[i + 1] ?? ""; i += 2; }
      else if (command[i] === '"') return undefined;
      else token += command[i++];
    }
    tokens.push(token);
  }
  return tokens;
}

export function amemCaptureCommand(command: string): { target: string; bun: string; entry: string } | undefined {
  const tokens = setupCommandTokens(command);
  if (!tokens) return undefined;
  // #647: Gemini's form reads its SessionEnd stdin: `ingest gemini --hook-input --json`.
  if (tokens[4] === "gemini" && tokens[5] === "--hook-input") tokens.splice(5, 1);
  const [bun, smol, entry, verb, target, json, ...rest] = tokens;
  if (!bun || !entry || !target || smol !== "--smol" || verb !== "ingest" || rest.length || (json !== undefined && json !== "--json")) return undefined;
  if (!bun.startsWith("/") || !entry.startsWith("/") || !entry.endsWith("/@staix/agent-mem/bin/amem.js") || !/^[a-z]+$/.test(target)) return undefined;
  return { target, bun, entry };
}

/** A generated host-specific SessionStart command, including the legacy Codex form setup must retire. */
export function amemSessionStartCommand(command: string): { bun: string; entry: string; host: "codex" | "qwen" | "kimi" } | undefined {
  const tokens = setupCommandTokens(command);
  if (!tokens || ![5, 7].includes(tokens.length)) return;
  const [bun, smol, entry, verb, event, marker, host] = tokens;
  if (!bun || smol !== "--smol" || !entry || !isAbsolute(bun) || !isAbsolute(entry)
    || !["/@staix/agent-mem/bin/amem.js", "/src/cli.ts"].some(suffix => entry.endsWith(suffix)) || verb !== "hook" || event !== "SessionStart"
    || tokens.length === 7 && (marker !== "--host" || !["codex", "qwen", "kimi"].includes(host ?? ""))) return;
  return { bun, entry, host: tokens.length === 5 ? "codex" : host as "codex" | "qwen" | "kimi" };
}

/** Gemini's managed BeforeAgent context command, independent of the unchanged capture-event allowlist. */
export function amemBeforeAgentCommand(command: string): { bun: string; entry: string } | undefined {
  const tokens = setupCommandTokens(command);
  if (!tokens || tokens.length !== 7) return;
  const [bun, smol, entry, verb, event, marker, host] = tokens;
  if (!bun || smol !== "--smol" || !entry || !isAbsolute(bun) || !isAbsolute(entry)
    || !["/@staix/agent-mem/bin/amem.js", "/src/cli.ts"].some(suffix => entry.endsWith(suffix))
    || verb !== "hook" || event !== "BeforeAgent" || marker !== "--host" || host !== "gemini") return;
  return { bun, entry };
}

/** The Pi extension's launch as a capture command, or undefined when the file is not an amem setup extension. */
export function piExtensionCommand(image: ConfigImage): string | undefined {
  const match = /^\/\/ amem setup managed session-end ingest;[\s\S]*?spawnSync\(("(?:[^"\\]|\\.)*"), \['--smol', ("(?:[^"\\]|\\.)*"), 'ingest', 'pi'\]/.exec(text(image));
  if (!match) return undefined;
  try { const q = (v: string) => "'" + v.replaceAll("'", "'\\''") + "'"; return `${q(JSON.parse(match[1]!))} --smol ${q(JSON.parse(match[2]!))} ingest pi`; } catch { return undefined; }
}

/** The runtime of a generated `<bun> --smol <entry> mcp` server record, if the record is exactly that shape. */
export function mcpLauncher(value: unknown, target?: string): { bun: string; entry: string } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const server = value as Record<string, unknown>;
  if (target === "opencode") {
    if (server.type !== "local" || !Array.isArray(server.command) || server.command.length !== 4) return;
    return mcpLauncher({ command: server.command[0], args: server.command.slice(1) });
  }
  const args = server.args;
  return typeof server.command === "string" && isAbsolute(server.command) && Array.isArray(args) && args.length === 3
    && args[0] === "--smol" && typeof args[1] === "string" && isAbsolute(args[1]) && args[2] === "mcp" ? { bun: server.command, entry: args[1] } : undefined;
}

/** Direct MCP launch used by the relocatable release executable. It cannot attest an npm writer root. */
export function compiledMcpLauncher(value: unknown, target?: string): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const server = value as Record<string, unknown>;
  const args = target === "opencode" && server.type === "local" && Array.isArray(server.command)
    ? server.command : Array.isArray(server.args) ? [server.command, ...server.args] : [];
  const [command, verb] = args;
  if (args.length === 2 && verb === "mcp" && typeof command === "string" && command.length <= 4096
    && !command.includes("\0") && isAbsolute(command)) return command;
}

/** Every amem capture hook of `target` in a hook surface image, with its event, in file order (#512). */
export function amemCaptureHooks(target: string, image: ConfigImage): { event: string; command: string }[] {
  if (target === "pi") { const command = piExtensionCommand(image); return command ? [{ event: "session_shutdown", command }] : []; }
  const rows = setupHookCommands(target, image);
  // Only the event setup manages: a matching command under another event is not touched by apply, so it is neither removed nor diagnosed.
  return rows.filter(row => row.event === "SessionEnd" && amemCaptureCommand(row.command)?.target === target);
}


/** Command hooks across all events in a setup-managed JSON or Kimi TOML surface. */
export function setupHookCommands(target: string, image: ConfigImage): { event: string; command: string }[] {
  return target === "kimi" ? kimiHooks(image).map(row => ({ event: String(row.event), command: typeof row.command === "string" ? row.command : "" }))
    : hooks(json(image), target === "qwen").map(row => ({ event: row.event, command: row.command }));
}


/** Codex also supports native hooks in config.toml alongside hooks.json. */
export function codexInlineHookCommands(image: ConfigImage): { event: string; command: string }[] {
  const { state: _trust, ...events } = object(toml(image).hooks ?? {});
  return hooks({ hooks: events }).map(row => ({ event: row.event, command: row.command }));
}
