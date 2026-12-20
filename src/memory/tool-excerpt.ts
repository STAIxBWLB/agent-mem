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

/** The excerpt the pre-#1100 writer stored, kept only so compaction can be held to the same screens. */
export function legacyToolExcerpt(input: unknown, contentText: string, max: number): string {
  const line = joinInput(toolInputFields(input, true)), text = stripPrivateSpans(contentText);
  return clipCaptureUtf8(line ? text ? `${line}\n${text}` : line : text, max);
}

/** Split an exact echo off the start of `text`: the index of the echoed field (-2 for the whole joined line) and the rest. */
function splitEcho(fields: readonly string[] & { whole?: boolean[] }, text: string): { hit: number; rest: string } {
  const at = (head: string) => text === head ? "" : text.startsWith(head + "\n") ? text.slice(head.length + 1) : undefined;
  const joined = fields.join(" | ");
  // The whole joined line proves an echo only when every field is unchanged and the join was not clipped.
  if (fields.length > 1 && fields.every((_, i) => fields.whole?.[i] !== false) && Buffer.byteLength(joined) <= TOOL_INPUT_LINE_BYTES) {
    const rest = at(joined.trimEnd());
    if (rest !== undefined) return { hit: -2, rest };
  }
  for (let i = 0; i < fields.length; i++) {
    if (fields.whole?.[i] === false) continue;
    const rest = at(fields[i]!);
    if (rest !== undefined) return { hit: i, rest };
  }
  return { hit: -1, rest: text };
}

/**
 * Join tool input and private-span-stripped content into the persisted excerpt. An unchanged field (or the whole joined line)
 * that the content repeats exactly, as all of it or as its first complete line, is stored once; for a structured result the
 * check reads its `stdout` and `stderr` strings and keeps every other field. Only the first such field is removed; an equal
 * value in another role stays. Budgeting puts the distinct outcome first: when it fits `max` it is kept whole and the input
 * takes only what remains; a larger outcome leaves the input a quarter. If the proved echo fits that input budget,
 * optional fields can only use what remains after it. The result is clipped on a UTF-8 boundary.
 */
export function toolCaptureExcerpt(fields: readonly string[] & { whole?: boolean[] }, content: unknown, max = Number.MAX_SAFE_INTEGER): string {
  let hit = -1, outcome: string;
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const value = { ...content as Record<string, unknown> };
    for (const key of ["stdout", "stderr"]) {
      if (typeof value[key] !== "string") continue;
      const split = splitEcho(fields, stripPrivateSpans(value[key] as string));
      if (split.hit !== -1) { hit = split.hit; value[key] = split.rest; break; }
    }
    outcome = stripPrivateSpans(JSON.stringify(value) ?? "");
  } else {
    const split = splitEcho(fields, stripPrivateSpans(typeof content === "string" ? content : JSON.stringify(content) ?? ""));
    hit = split.hit; outcome = split.rest;
  }
  const other = hit === -2 ? "" : joinInput(fields.filter((_, i) => i !== hit));
  const echoed = hit === -2 ? joinInput(fields) : hit >= 0 ? fields[hit]! : "";
  const input = [other, echoed].filter(Boolean).join("\n");
  if (!input) return clipCaptureUtf8(outcome, max);
  const outcomeBytes = Buffer.byteLength(outcome);
  const inputBudget = !outcome ? max : outcomeBytes <= max ? Math.max(0, max - outcomeBytes - 1) : Math.floor(max / 4);
  const echoBytes = Buffer.byteLength(echoed);
  const head = other && echoed && echoBytes <= inputBudget && Buffer.byteLength(input) > inputBudget
    ? [clipCaptureUtf8(other, Math.max(0, inputBudget - echoBytes - 1)).trimEnd(), echoed].filter(Boolean).join("\n")
    : clipCaptureUtf8(input, inputBudget);
  if (!outcome) return head;
  const trimmed = head.trimEnd();
  return clipCaptureUtf8(trimmed ? `${trimmed}\n${outcome}` : outcome, max);
}
