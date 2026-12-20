import { clipCaptureUtf8, TOOL_INPUT_LINE_BYTES, withholdAnswerCommand } from "./capture-input.ts";
import { stripPrivateSpans } from "./private-spans.ts";

/**
 * Tool-event excerpt shaping (#196, #1100). Loaded lazily from the hook spool (#729): only tool events need it, so Stop,
 * SessionEnd and prompt hooks keep the smaller eager closure. Pure: no store, file, prior row or network.
 */
const TOOL_INPUT_ORDER = ["command", "pattern", "query", "url", "description", "prompt", "skill", "subject"] as const;
const TOOL_INPUT_OMIT = new Set(["content", "old_string", "new_string", "edits"]);
/** Display roles that only restate another value; an exact copy of an earlier kept value adds nothing searchable. */
const RESTATING = /^(description|prompt|subject|title|summary)$/i;

/**
 * Deterministic, value-only fields of tool_input in display order, private spans stripped before clipping. A restating role's
 * exact copy is dropped unless `all` (the pre-#1100 line, used only to screen). `whole[i]` is true when field i is its input
 * unchanged (not clipped, withheld or control-flattened); only such a field can prove an echo.
 */
export function toolInputFields(input: unknown, all = false): string[] & { whole: boolean[] } {
  const out = Object.assign([] as string[], { whole: [] as boolean[] });
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  const byKey = new Map(Object.entries(input).filter(([key, value]) => typeof value === "string" && !TOOL_INPUT_OMIT.has(key.toLowerCase()) && value.length > 0));
  const other = [...byKey.keys()].filter(key => !(TOOL_INPUT_ORDER as readonly string[]).includes(key)).sort();
  for (const key of [...TOOL_INPUT_ORDER.filter(key => byKey.has(key)), ...other]) {
    const raw = byKey.get(key) as string;
    const value = clipCaptureUtf8(withholdAnswerCommand(stripPrivateSpans(raw)).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " "), TOOL_INPUT_LINE_BYTES);
    if (!value || !all && RESTATING.test(key) && out.includes(value)) continue;
    out.push(value); out.whole.push(value === raw);
  }
  return out;
}

const joinInput = (fields: readonly string[]): string => clipCaptureUtf8(fields.join(" | "), TOOL_INPUT_LINE_BYTES).trimEnd();

/** Deterministic, value-only summary of tool_input. */
export const toolInputLine = (input: unknown): string => joinInput(toolInputFields(input));

/**
 * Join tool input and private-span-stripped content into the persisted excerpt. The first unchanged field that the content
 * repeats exactly, as all of it or as its first complete line, is stored once (in the content); every other field stays,
 * even an equal value in another role. Under `max` bytes an outcome that fits is kept whole and the input takes the rest;
 * a larger outcome leaves the input a quarter. The result is clipped on a UTF-8 boundary.
 */
export function toolCaptureExcerpt(fields: readonly string[] & { whole?: boolean[] }, content: string, max = Number.MAX_SAFE_INTEGER): string {
  const text = stripPrivateSpans(content), size = Buffer.byteLength(text) + 1;
  const hit = text ? fields.findIndex((field, i) => fields.whole?.[i] !== false && (text === field || text.startsWith(field + "\n"))) : -1;
  let line = joinInput(fields.filter((_, i) => i !== hit));
  if (line && text) line = clipCaptureUtf8(line, size < max ? max - size : max >> 2).trimEnd();
  return clipCaptureUtf8(line && text ? `${line}\n${text}` : line || text, max);
}
