import { HOOK_INPUT_BYTES } from "./hook-contract.ts";
import type { HookOptions } from "./hooks.ts";
import type { MemoryPolicy } from "./memory/policy.ts";
import { types } from "node:util";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { canonicalPath, realPath } from "./memory/platform.ts";
import { configuredPolicyOptions } from "./memory/config.ts";
import { createStandalonePolicy, type StandalonePolicyOptions } from "./memory/policy.ts";

const object = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);

export interface GeminiReplay {
  header?: Record<string, any>;
  messages: Map<string, Record<string, any>>;
  invalid: number;
  summary?: string;
  summaryAfter?: unknown;
  interrupted?: true;
}

export const GEMINI_TRANSCRIPT_PROBE_BYTES = 256 * 1024;

/** Copy only Gemini BeforeAgent metadata. In particular, never inspect the prompt property. */
export function sanitizeGeminiBeforeAgentInput(input: unknown): Record<string, string> | undefined {
  if (!object(input) || types.isProxy(input)) return;
  const result: Record<string, string> = {};
  for (const key of ["session_id", "transcript_path", "cwd", "hook_event_name", "timestamp"] as const) {
    let descriptor: PropertyDescriptor | undefined;
    try { descriptor = Object.getOwnPropertyDescriptor(input, key); } catch { return; }
    if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "string") return;
    const value = descriptor.value;
    if (value.length > (key === "transcript_path" || key === "cwd" ? 4096 : key === "session_id" ? 256 : 256)) return;
    result[key] = value;
  }
  return result;
}

/** Replays Gemini session rows in the same order used by its native loader. */
export function replayGemini(text: string, options: { timeRemaining?: () => number } = {}): GeminiReplay {
  const messages = new Map<string, Record<string, any>>(); let header: Record<string, any> | undefined, invalid = 0, summary: string | undefined, summaryAfter: unknown, interrupted = false;
  for (const line of text.split("\n")) {
    if (options.timeRemaining && options.timeRemaining() <= 0) { interrupted = true; break; }
    if (!line.trim()) continue;
    let record: unknown;
    try { record = JSON.parse(line); } catch { invalid++; continue; }
    if (!object(record)) { invalid++; continue; }
    if (typeof record.$rewindTo === "string") {
      let found = false;
      for (const id of [...messages.keys()]) { if (id === record.$rewindTo) found = true; if (found) messages.delete(id); }
      if (!found) messages.clear();
    } else if (object(record.$patch)) {
      const patches = [record.$patch, ...(Array.isArray(record.$patch.updates) ? record.$patch.updates : [])];
      for (const patch of patches) if (object(patch) && typeof patch.id === "string" && messages.has(patch.id) && patch.content !== undefined) messages.get(patch.id)!.content = patch.content;
      if (Array.isArray(record.$patch.removeIds)) for (const id of record.$patch.removeIds) if (typeof id === "string") messages.delete(id);
    } else if (object(record.$set)) {
      // Gemini's session summary is written one session late; the newest one wins.
      if (typeof record.$set.summary === "string") { summary = record.$set.summary; summaryAfter = [...messages.values()].at(-1)?.timestamp; }
      if (Array.isArray(record.$set.messages)) { messages.clear(); for (const message of record.$set.messages) if (object(message) && typeof message.id === "string") messages.set(message.id, message); }
    } else if (typeof record.sessionId === "string" && typeof record.projectHash === "string") header = { ...header, ...record };
    else if (typeof record.id === "string") messages.set(record.id, record);
    else invalid++;
  }
  return { header, messages, invalid, ...(summary !== undefined ? { summary, summaryAfter } : {}), ...(interrupted ? { interrupted: true as const } : {}) };
}

function isOnlyWrapper(content: unknown, tag: "hook_context" | "session_context"): boolean {
  const parts = typeof content === "string" ? [content]
    : Array.isArray(content) ? content.filter(part => object(part) && typeof part.text === "string" && part.thought !== true).map(part => part.text as string)
      : [];
  const nonempty = parts.map(part => part.trim()).filter(Boolean);
  return nonempty.length === 1 && new RegExp(`^<${tag}>[\\s\\S]*<\\/${tag}>$`).test(nonempty[0]!);
}

/** The before-agent hook may add context only when the effective transcript has no user or model turn yet. */
export function geminiTranscriptHasPriorTurn(replay: GeminiReplay): boolean | undefined {
  if (!replay.header || replay.header.kind !== "main" || replay.invalid !== 0 || replay.interrupted) return;
  for (const message of replay.messages.values()) {
    if (message.type === "gemini") return true;
    if (message.type === "user") {
      if (isOnlyWrapper(message.content, "session_context") || isOnlyWrapper(message.content, "hook_context")) continue;
      return true;
    }
    return;
  }
  return false;
}

/** Classify a Gemini transcript with bounded, policy-screened reads and without retaining prompt text. */
export async function probeGeminiTranscriptState(transcriptPath: string, options: { cwd: string; base: string; deadline: number; maxBytes?: number; policy?: StandalonePolicyOptions; expired?: () => undefined }): Promise<"fresh" | "used" | undefined> {
  const maxBytes = options.maxBytes ?? GEMINI_TRANSCRIPT_PROBE_BYTES;
  if (!isAbsolute(transcriptPath) || transcriptPath.length > 4096 || transcriptPath.includes("\0")
    || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(transcriptPath) || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > GEMINI_TRANSCRIPT_PROBE_BYTES) return;
  const within = async <T>(work: Promise<T>): Promise<T | undefined> => {
    const remaining = options.deadline - performance.now();
    if (remaining <= 0) return options.expired?.();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([work.catch(() => undefined), new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(options.expired?.()), remaining); })]); }
    finally { if (timer) clearTimeout(timer); }
  };
  let fd: number | undefined;
  try {
    const cwd = realPath(options.cwd), base = canonicalPath(options.base);
    const policy = createStandalonePolicy(configuredPolicyOptions(base, cwd, options.policy));
    if (await within(policy.screen({ transcript_path: transcriptPath, cwd })) !== true) return;
    const canonicalTranscript = realPath(transcriptPath);
    if (await within(policy.screen({ transcript_path: canonicalTranscript, cwd })) !== true) return;
    const pathStat = lstatSync(transcriptPath);
    if (!pathStat.isFile() || pathStat.isSymbolicLink() || pathStat.size > maxBytes) return;
    fd = openSync(transcriptPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const initial = fstatSync(fd);
    if (!initial.isFile() || initial.size > maxBytes || initial.dev !== pathStat.dev || initial.ino !== pathStat.ino) return;
    const bytes = Buffer.alloc(initial.size);
    let offset = 0;
    while (offset < bytes.length) {
      if (options.deadline - performance.now() <= 0) return options.expired?.();
      const read = readSync(fd, bytes, offset, Math.min(bytes.length - offset, 16 * 1024), offset);
      if (read <= 0) return;
      offset += read;
    }
    const final = fstatSync(fd), finalPath = lstatSync(transcriptPath);
    if (!final.isFile() || !finalPath.isFile() || finalPath.isSymbolicLink()
      || initial.dev !== final.dev || initial.ino !== final.ino || initial.size !== final.size || initial.mtimeMs !== final.mtimeMs
      || finalPath.dev !== final.dev || finalPath.ino !== final.ino || finalPath.size !== final.size || finalPath.mtimeMs !== final.mtimeMs) return;
    const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const replay = replayGemini(source, { timeRemaining: () => options.deadline - performance.now() });
    if (replay.interrupted && !replay.invalid) return options.expired?.();
    const state = geminiTranscriptHasPriorTurn(replay);
    return state === undefined ? undefined : state ? "used" : "fresh";
  } catch { return; }
  finally { if (fd !== undefined) try { closeSync(fd); } catch { /* A refused probe never changes hook output. */ } }
}

export async function validateGeminiBeforeAgentInput(input: Record<string, string>, options: HookOptions, base: string, deadline: number,
  publicBefore: (policy: MemoryPolicy, value: unknown, deadline: number) => Promise<boolean | null | undefined>, expired?: () => undefined): Promise<Record<string, string> | undefined> {
  if (options.policy?.host) return undefined;
  try {
    const policy = createStandalonePolicy(configuredPolicyOptions(base, options.cwd, options.policy));
    const first = await publicBefore(policy, input, deadline);
    if (!first) return first === undefined ? expired?.() : undefined;
    const clone: unknown = structuredClone(input);
    if (!clone || typeof clone !== "object" || Array.isArray(clone)
      || (Object.getPrototypeOf(clone) !== Object.prototype && Object.getPrototypeOf(clone) !== null)
      || Buffer.byteLength(JSON.stringify(clone)) > HOOK_INPUT_BYTES) return undefined;
    const value = clone as Record<string, string>;
    const second = await publicBefore(policy, value, deadline);
    if (!second) return second === undefined ? expired?.() : undefined;
    if (value.hook_event_name !== "BeforeAgent"
      || realPath(value.cwd!) !== realPath(options.cwd)) return undefined;
    const directory = await publicBefore(policy, { cwd: realPath(options.cwd) }, deadline);
    if (!directory) return directory === undefined ? expired?.() : undefined;
    return value;
  } catch { return undefined; }
}

// Installed check only. No path comes from the diagnostic value. "1" remains
// the worker reap diagnostic and cannot select a BeforeAgent marker.
export function writeGeminiDeadline(token: string, compiled: boolean): void {
  try {
    const base = process.env.AMEM_HOME;
    if (!base || !isAbsolute(base) || basename(base) !== "memory") return;
    const root = dirname(base), dir = lstatSync(root);
    if (!basename(root).startsWith("amem-hooks-") || !dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) return;
    const file = join(root, "before-agent.fifo");
    const matches = (stat: import("node:fs").BigIntStats) => stat.isFIFO() && stat.nlink === 1n &&
      stat.uid === BigInt(dir.uid) && (stat.mode & 0o7777n) === 0o600n &&
      token === `before-agent:${compiled ? "compiled" : "jit"}:${stat.dev}:${stat.ino}`;
    if (!matches(lstatSync(file, { bigint: true }))) return;
    const fd = openSync(file, constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try { if (matches(fstatSync(fd, { bigint: true }))) writeSync(fd, "D"); }
    finally { closeSync(fd); }
  } catch { /* Failed diagnostics cannot affect a hook. */ }
}
