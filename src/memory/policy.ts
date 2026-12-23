import { posix } from "node:path";
import { types } from "node:util";
import { looksSecret } from "./screen.ts";
import { DENY_NAMES, DENY_SEGMENTS, isDenied } from "./platform.ts";
import { nodePath, pathCandidates } from "./project.ts";

/** True means the complete value is public. Hosts may narrow, never replace, standalone policy. */
export interface MemoryPolicy { screen(value: unknown): Promise<boolean> }
export type StandalonePolicyDecline = "secret" | "personal-data" | "deny-path" | "private-or-invalid";
/**
 * The standalone policy. `screenStandalone` is its own part only (secrets, default PII, configured PII patterns and deny paths) as a synchronous
 * answer, for callers that cannot await (the store's promotion screen); it never asks the host, so a caller with a host uses `screen`.
 */
export interface StandalonePolicy extends MemoryPolicy {
  screenStandalone(value: unknown): boolean;
  /**
   * Only the personal-data and configured-pattern and deny-path part of `screenStandalone`, without the secret screen, for a caller that counts secrets
   * separately (the claude-mem import reports `pii` and `secret` skips as two numbers). True means the value names personal data or something configured.
   */
  declinesPersonal(text: string): boolean;
}
/** Additive inspection surface; existing StandalonePolicy implementations need no new method. */
export interface InspectableStandalonePolicy extends StandalonePolicy {
  /** Safe standalone classification only; no input, configured literal or host verdict is returned. */
  inspectStandalone(value: unknown): { ok: true } | { ok: false; category: StandalonePolicyDecline };
}
export interface StandalonePolicyOptions {
  denyPaths?: readonly string[];
  /** Case-insensitive literal substrings, not executable regular expressions. */
  piiPatterns?: readonly string[];
  host?: MemoryPolicy;
}

const MAX_DEPTH = 16, MAX_NODES = 4096, MAX_BYTES = 256 * 1024;
/** A longer string is refused for its size alone. */
export const MAX_STRING_BYTES = 16 * 1024;
export const fold = (text: string) => text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").toLowerCase().replace(/\\/g, "/");
const flags = new Set(["private", "pii", "privateturn", "isprivate", "ispii"]);

/** A snapshot refusal: a size bound, or a privacy flag / shape the policy cannot copy whole. */
type SnapshotFailure = { ok: false; cause: "bound" | "private-or-invalid" };

/** Inspect descriptors, not getters/toJSON, and build the only value a host is allowed to see. */
function snapshot(value: unknown): { ok: true; value: unknown; texts: string[] } | SnapshotFailure {
  let nodes = 0, bytes = 0;
  const seen = new Set<object>(), texts: string[] = [];
  const add = (text: string) => {
    const length = Buffer.byteLength(text);
    if (length > MAX_STRING_BYTES || (bytes += length) > MAX_BYTES) throw new Error("policy bound");
    texts.push(text);
  };
  const visit = (input: unknown, depth: number): unknown => {
    if (depth > MAX_DEPTH || ++nodes > MAX_NODES) throw new Error("policy bound");
    if (input === null || typeof input === "boolean") { bytes += 5; return input; }
    if (typeof input === "number") { if (!Number.isFinite(input)) throw new Error("policy shape"); bytes += 24; return input; }
    if (typeof input === "string") { add(input); return input; }
    if (!input || typeof input !== "object" || types.isProxy(input) || seen.has(input)) throw new Error("policy shape");
    const array = Array.isArray(input), prototype = Object.getPrototypeOf(input);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) throw new Error("policy shape");
    if (Object.getOwnPropertySymbols(input).length) throw new Error("policy shape");
    seen.add(input);
    try {
      const descriptors = Object.getOwnPropertyDescriptors(input);
      if (array) {
        const length = descriptors.length?.value;
        if (!Number.isSafeInteger(length) || Object.keys(descriptors).length !== length + 1) throw new Error("policy shape");
        // A long array is a size refusal, not a shape one: the node bound is hit while walking it.
        if (length > MAX_NODES) throw new Error("policy bound");
        const output: unknown[] = [];
        for (let index = 0; index < length; index++) {
          const descriptor = descriptors[String(index)];
          if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) throw new Error("policy shape");
          output.push(visit(descriptor.value, depth + 1));
        }
        return output;
      }
      const output: Record<string, unknown> = Object.create(null);
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (!("value" in descriptor) || !descriptor.enumerable) throw new Error("policy shape");
        add(key);
        const flag = fold(key).replace(/[_-]/g, "");
        if (flags.has(flag) && descriptor.value !== false) throw new Error("private value");
        const item = visit(descriptor.value, depth + 1);
        // A secret may be split between a metadata key and its scalar value.
        if (typeof item === "string") add(`${key}: ${item}`);
        output[key] = item;
      }
      return output;
    } finally { seen.delete(input); }
  };
  try { const copy = visit(value, 0); return bytes <= MAX_BYTES ? { ok: true, value: copy, texts } : { ok: false, cause: "bound" }; }
  catch (error) { return { ok: false, cause: error instanceof Error && error.message === "policy bound" ? "bound" : "private-or-invalid" }; }
}

/** Safe structural data copy for optional readers, before any getters/toJSON can run. It is not a public verdict. */
export function memoryPolicySnapshot<T>(value: T): T | undefined { const result = snapshot(value); return result.ok ? result.value as T : undefined; }

function literals(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > 64 || Object.getOwnPropertySymbols(value).length) throw new Error(`invalid ${label}`);
  const descriptors = Object.getOwnPropertyDescriptors(value), result: string[] = [];
  if (Object.keys(descriptors).length !== value.length + 1) throw new Error(`invalid ${label}`);
  for (let i = 0; i < value.length; i++) {
    const item = descriptors[String(i)];
    if (!item || !("value" in item) || typeof item.value !== "string" || !item.value.trim() || Buffer.byteLength(item.value) > 256 || /[\x00-\x1f\x7f]/.test(item.value)) throw new Error(`invalid ${label}`);
    const normalized = fold(item.value);
    if (!normalized.trim()) throw new Error(`invalid ${label}`);
    result.push(normalized);
  }
  return [...new Set(result)];
}

function defaultPii(text: string): boolean {
  if (/\b(?:\d{6}-\d{7}|\d{3}-\d{2}-\d{4})\b/.test(text)) return true;
  if (!text.includes("@")) return false;
  // Bound each email candidate before matching; arbitrary user regexes are never run.
  for (const token of text.split(/[\s<>()\[\]{}",;:]+/)) if (token.includes("@")) {
    if (token.length > 320 || /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(token)) return true;
  }
  return false;
}

interface DefaultPathProbe { names: string[]; segments: string[] }

/** A mandatory literal, not a deny verdict. All other regex grammar uses the canonical checker. */
function necessaryDenyLiteral(source: string): string | undefined {
  if (source.length > 256) return;
  let index = source.startsWith("^") ? 1 : 0, literal = "";
  for (; index < source.length; index++) {
    const character = source[index]!;
    if (/^[A-Za-z0-9_-]$/.test(character)) literal += character;
    else if (character === "\\" && source[index + 1] === ".") { literal += "."; index++; }
    else break;
  }
  const rest = source.slice(index);
  return literal && (rest === "" || rest === "$" || rest === "(\\.|$)") ? literal : undefined;
}

/** Do not add getter reads or assumptions about malformed/mutated exported defaults. */
function plainDefaultStrings(values: readonly string[]): boolean {
  if (types.isProxy(values) || !Array.isArray(values) || Object.getPrototypeOf(values) !== Array.prototype || values.length > 64 || Object.getOwnPropertySymbols(values).length || "toJSON" in values) return false;
  if (Object.getOwnPropertyNames(values).length !== values.length + 1) return false;
  for (let index = 0; index < values.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(values, String(index));
    if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "string") return false;
  }
  return true;
}

function defaultPathProbe(): DefaultPathProbe | undefined {
  const needles = DENY_NAMES.map(necessaryDenyLiteral);
  return needles.every((value): value is string => value !== undefined) ? { names: needles, segments: [...DENY_SEGMENTS] } : undefined;
}

function containsPathLiteral(text: string, probe: DefaultPathProbe, deny: readonly string[]): boolean {
  return text.includes("/.") || text.includes("//") || deny.some(entry => text.includes(entry))
    || probe.segments.some(entry => text.includes(entry)) || probe.names.some(needle => text.includes(needle));
}

function mayNeedPathCheck(text: string, probe: DefaultPathProbe | undefined, deny: readonly string[]): boolean {
  if (!probe || containsPathLiteral(text, probe, deny)) return true;
  // Raw/node/token paths are substrings of text; pathCandidates takes substrings after NFC.
  // Inspect both: removing ignorables or lowercasing after NFKC can leave a non-NFC result.
  const canonical = text.normalize("NFC");
  return canonical !== text && containsPathLiteral(canonical, probe, deny);
}

/** One copy of the allow/deny logic: configured literals, the default-list refresh, the text screen and the structured snapshot. */
interface StandaloneInternals {
  refresh(): void;
  textDecline(text: string): StandalonePolicyDecline | null;
  standalone(value: unknown): { ok: true; value: unknown } | { ok: false; category: StandalonePolicyDecline };
  personal(text: string): boolean;
  host: MemoryPolicy | undefined;
}

/** No filesystem, model, network or storage work occurs while constructing or screening this policy. */
function standaloneInternals(options: StandalonePolicyOptions): StandaloneInternals {
  if (!options || typeof options !== "object" || types.isProxy(options) || Object.getPrototypeOf(options) !== Object.prototype || Object.getOwnPropertySymbols(options).length) throw new Error("invalid standalone policy options");
  const descriptors = Object.getOwnPropertyDescriptors(options);
  for (const [key, descriptor] of Object.entries(descriptors)) if (!["denyPaths", "piiPatterns", "host"].includes(key) || !("value" in descriptor)) throw new Error("invalid standalone policy options");
  const deny = literals(descriptors.denyPaths?.value, "deny paths").map(path => posix.normalize(path));
  const pii = literals(descriptors.piiPatterns?.value, "PII patterns");
  const host = descriptors.host?.value as MemoryPolicy | undefined;
  if (host !== undefined && (!host || typeof host.screen !== "function")) throw new Error("invalid host policy");
  // ponytail: retain at most 512 exact strings / 64 KiB per immutable policy configuration.
  // Evict the batch when full; a measured need for better hit rates can upgrade this to an LRU.
  const textChecks = new Map<string, StandalonePolicyDecline | null>(); let textBytes = 0;
  let defaultDenyRevision = "";
  // ponytail: the negative probe supports at most 64 dense default entries and 256-character simple name sources.
  // Everything else falls back; extend the grammar only with differential proof, never an approximate verdict.
  let pathProbe: DefaultPathProbe | undefined;
  let defaultsWerePlain = false;
  // The exported default lists can be tightened by a host between calls.
  // A getter can change behavior without changing its first serialized value: validate shape every time.
  const refresh = (): void => {
    const defaultsPlain = plainDefaultStrings(DENY_NAMES) && plainDefaultStrings(DENY_SEGMENTS);
    const revision = JSON.stringify([DENY_NAMES, DENY_SEGMENTS]);
    const changed = revision !== defaultDenyRevision;
    if (changed) { textChecks.clear(); textBytes = 0; defaultDenyRevision = revision; }
    if (!defaultsPlain) pathProbe = undefined;
    else if (changed || !defaultsWerePlain) pathProbe = defaultPathProbe();
    defaultsWerePlain = defaultsPlain;
  };
  const textDecline = (text: string): StandalonePolicyDecline | null => {
    const cached = textChecks.get(text);
    if (cached !== undefined) return cached;
    const check = () => {
      if (looksSecret(text)) return "secret" as const;
      const unquoted = text.replace(/["']/g, "");
      if (unquoted !== text && looksSecret(unquoted)) return "secret" as const;
      const normalized = fold(text);
      if (defaultPii(normalized) || pii.some(pattern => normalized.includes(pattern))) return "personal-data" as const;
      if (!mayNeedPathCheck(normalized, pathProbe, deny)) return null;
      const candidates = normalized.includes("/") || /\.[a-z]/.test(normalized) ? pathCandidates(normalized) : [];
      const paths = [normalized, nodePath(normalized), ...candidates, ...normalized.split(/[\s"'`(){}\[\],;:=<>]+/)];
      return [...new Set(paths)].some(path => path && isDenied(posix.normalize(path), deny)) ? "deny-path" as const : null;
    };
    const category = check(), bytes = Buffer.byteLength(text);
    if (bytes <= 1024) {
      if (textChecks.size >= 512 || textBytes + bytes > 64 * 1024) { textChecks.clear(); textBytes = 0; }
      textChecks.set(text, category); textBytes += bytes;
    }
    return category;
  };
  const standalone = (value: unknown): { ok: true; value: unknown } | { ok: false; category: StandalonePolicyDecline } => {
    try {
      refresh();
      const complete = snapshot(value);
      if (!complete.ok) return { ok: false, category: "private-or-invalid" };
      // Only pure text checks are reused. Shape/bounds/private flags and the host's detached
      // snapshot are fresh on every call; no row or host verdict is cached.
      for (const text of complete.texts) {
        const category = textDecline(text);
        if (category !== null) return { ok: false, category };
      }
      return { ok: true, value: complete.value };
    } catch { return { ok: false, category: "private-or-invalid" }; }
  };
  const personal = (text: string): boolean => {
    const normalized = fold(text);
    if (defaultPii(normalized) || pii.some(pattern => normalized.includes(pattern))) return true;
    const candidates = normalized.includes("/") || /\.[a-z]/.test(normalized) ? pathCandidates(normalized) : [];
    const paths = [normalized, nodePath(normalized), ...candidates, ...normalized.split(/[\s"'`(){}\[\],;:=<>]+/)];
    return paths.some(path => path && isDenied(posix.normalize(path), deny));
  };
  return { refresh, textDecline, standalone, personal, host };
}

/** No filesystem, model, network or storage work occurs while constructing or screening this policy. */
export function createStandalonePolicy(options: StandalonePolicyOptions = {}): InspectableStandalonePolicy {
  const policy = standaloneInternals(options);
  return {
    screenStandalone: value => policy.standalone(value).ok,
    inspectStandalone: value => {
      const result = policy.standalone(value);
      return result.ok ? { ok: true } : { ok: false, category: result.category };
    },
    declinesPersonal: text => policy.personal(text),
    async screen(value: unknown): Promise<boolean> {
      try {
        const own = policy.standalone(value);
        if (!own.ok) return false;
        return policy.host === undefined || await policy.host.screen(own.value) === true;
      } catch { return false; }
    },
  };
}

/** A marked doctor read's refusal: a size bound this module owns, or the policy's own content category. */
export type DoctorScreenCause = "report_too_large" | StandalonePolicyDecline;

/**
 * Whether any privacy-flag key sits in the value, by the snapshot's own rule and without a depth or node bound: a bound must never hide a
 * flag. An explicit stack keeps a deep value from overflowing the call stack, and descriptors only, so no getter runs; a value the
 * snapshot would refuse as a shape reads here as no flag and keeps its own cause.
 */
function flagKeyOverrun(value: unknown): boolean {
  const stack: unknown[] = [value], seen = new Set<object>();
  while (stack.length) {
    const input = stack.pop();
    if (!input || typeof input !== "object" || types.isProxy(input) || seen.has(input)) continue;
    const array = Array.isArray(input), prototype = Object.getPrototypeOf(input);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) continue;
    seen.add(input);
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(input))) {
      if (!("value" in descriptor) || !descriptor.enumerable) continue;
      if (!array && flags.has(fold(key).replace(/[_-]/g, "")) && descriptor.value !== false) return true;
      if (descriptor.value && typeof descriptor.value === "object") stack.push(descriptor.value);
    }
  }
  return false;
}

/**
 * #1052: the marked doctor's whole-read screen, from the one module that owns the string check and both bounds. Causes are read in one
 * order: a privacy-flag key anywhere in the payload, which is a content refusal read before any size, so a flag after an overrun still
 * withholds; then the payload's bounds, refused before its content is screened; then the payload's strings; then the rendered report's
 * 256 KiB cap, read before its text is screened; then the rendered report's text. A size cause says the content was not screened. Null
 * means the read stands.
 */
export function screenDoctorRead(payload: unknown, rendered: string, options: StandalonePolicyOptions): DoctorScreenCause | null {
  const policy = standaloneInternals(options);
  try {
    policy.refresh();
    if (flagKeyOverrun(payload)) return "private-or-invalid";
    const complete = snapshot(payload);
    if (!complete.ok) return complete.cause === "bound" ? "report_too_large" : "private-or-invalid";
    for (const text of complete.texts) {
      const category = policy.textDecline(text);
      if (category !== null) return category;
    }
    return Buffer.byteLength(rendered, "utf8") > MAX_BYTES ? "report_too_large" : policy.textDecline(rendered);
  } catch { return "private-or-invalid"; }
}
