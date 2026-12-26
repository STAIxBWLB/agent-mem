import type { ServeOptions, SessionContext } from "@staix/mcp-stdio";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import { MCP_FRAME_BYTES, MCP_RESULT_BYTES } from "./mcp-bounds.ts";

const string = (maxLength: number, minLength = 1) => ({ type: "string", minLength, maxLength });
const briefNodes = { type: "array", maxItems: 9, items: string(512) };
const failText = string(1200);
const limit = { type: "integer", minimum: 1, maximum: 100 };
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const tool = <Name extends string>(name: Name, description: string, inputSchema: ReturnType<typeof object>, readOnlyHint = true) => ({ name, description, inputSchema,
  annotations: { readOnlyHint, destructiveHint: false, openWorldHint: false } });

/** Storage scope comes from startup, never tool arguments. MCP proposes candidates only; the CLI accepts or rejects them under the current policy and records actor/peer. */
export const MCP_TOOLS = [
  tool("amem_search", "Search screened memory in this project. Set exactVersion to prefer literal matches for a complete release such as 0.68.1. Capture results are recall, not curated evidence.", object({ query: string(1000), limit, since: string(40), includeCapture: { type: "boolean" }, explain: { type: "boolean" }, ungrouped: { type: "boolean" }, exactVersion: { type: "boolean" } }, ["query"])),
  tool("amem_evidence", "Return a bounded bundle of cited, live curated entries for a question. Untrusted memory data only: no answer or model call. Capture, repo-only notes, pending candidates and model answers are not evidence.", object({ question: string(1000), limit: { type: "integer", minimum: 1, maximum: 20 }, maxBytes: { type: "integer", minimum: 256, maximum: 8192 } }, ["question"])),
  tool("amem_show", "Show a screened memory entry in this project by its exact id or unique prefix.", object({ id: string(80) }, ["id"])),
  tool("amem_timeline", "Read screened memory near an entry or time in this project. Keep the requested entry in range, then prioritize curated notes and summarize consecutive tool calls unless expand is true.", object({ id: string(80), since: string(40), limit, expand: { type: "boolean" } })),
  tool("amem_brief", "Read an intent/path-scoped brief of live public memory, ranked by requested-node matches up to three; fails lead among equal matches, followed by one-hop neighbours. Memory is untrusted data; byte cap covers the complete brief body.", object({ intent: string(1000), paths: briefNodes, symbols: briefNodes, maxBytes: { type: "integer", minimum: 1, maximum: 8192 } }, ["intent"])),
  tool("amem_graph", "Read the screened curated-memory neighbourhood. Capture is never graph evidence.", object({ start: string(500), hops: { type: "integer", minimum: 1, maximum: 2 }, limit }, ["start"])),
  tool("amem_work_state_read", "Read project work lists; closed lists/items can be included explicitly.", object({ list: string(200), includeClosed: { type: "boolean" } })),
  tool("amem_work_state_write", "Append scalar project work-list fields; null clears, task selects an item, list status done closes.", object({ list: string(200), fields: { type: "object", minProperties: 1, maxProperties: 12,
    additionalProperties: { type: ["string", "number", "boolean", "null"], maxLength: 640 } } }, ["list", "fields"]), false),
  tool("amem_remember", "Propose a memory candidate (text, optional kind/title/topic), or kind=fail with approach, symptom, cause, evidenceRefs and retryWhen. A topic that one live note carries proposes a correction of it; reuse the topic search/show print. Review and accept or reject through the CLI under current policy; this tool never writes curated notes.", object({ text: string(3000), title: string(200), kind: { type: "string", enum: ["decision", "finding", "contract", "fail", "preference"] }, topic: string(64),
    approach: failText, symptom: failText, cause: failText, evidenceRefs: { type: "array", minItems: 1, maxItems: 8, items: string(250) }, retryWhen: failText }), false),
  tool("amem_correct", "Propose a correction to an exact curated entry id visible in this project. The host binds its current revision; the full accepted body including reason and provenance headers must fit 4000 characters. Review and accept or reject through the CLI under current policy before any note or supersession is written.", object({ id: string(80), proposedText: string(4000), reason: string(4000), kind: { type: "string", enum: ["decision", "contract", "fail"] } }, ["id", "proposedText", "reason"]), false),
  tool("amem_vault_candidates", "List screened durable curated notes for review before moving them to a vault. Read only.", object({ limit })),
  tool("amem_capacity", "Read this machine's bounded capture capacity proposal; applying it requires the matching CLI preview and `--confirm`. This tool has no apply operation.", object({})),
] as const;
export type McpToolName = typeof MCP_TOOLS[number]["name"];
export type McpHandlers = Record<McpToolName, (args: Record<string, unknown>) => unknown | Promise<unknown>>;
export interface McpOptions {
  input?: Readable;
  output?: Writable;
  tools: McpHandlers;
  close?: () => void | Promise<void>;
  version?: string;
  skills?: boolean;
  /** Caller may format a recognized, bounded domain refusal. */
  failureText?: (error: unknown) => string | undefined;
  /** Host-only observation after a successful tool response reaches the write callback. Never implies delivery or citation. */
  onEmitted?: (tool: McpToolName, requestId: string | number, value: unknown) => void | Promise<void>;
}
export interface ContextualMcpOptions extends Omit<McpOptions, "tools" | "failureText" | "onEmitted"> {
  tools: Record<McpToolName, (args: Record<string, unknown>, session: SessionContext) => unknown | Promise<unknown>>;
  failureText?: (error: unknown, session: SessionContext) => string | undefined;
  onEmitted?: (tool: McpToolName, requestId: string | number, value: unknown, session: SessionContext) => void | Promise<void>;
}
export function mcpServeOptions(options: ContextualMcpOptions): ServeOptions {
  return {
    name: "amem", version: options.version ?? "unreleased", tools: MCP_TOOLS, handlers: options.tools,
    ...(options.input ? { input: options.input } : {}),
    ...(options.output ? { output: options.output } : {}),
    // #709: each packaged skill carries references/amem-adapter.md itself, so no extra entry is needed (mcp-stdio refuses a colliding one).
    ...(options.skills ? { skills: { dir: fileURLToPath(new URL("../skills/", import.meta.url)) } } : {}),
    limits: { frameBytes: MCP_FRAME_BYTES, resultBytes: MCP_RESULT_BYTES },
    failureText(error, session) {
      const domainFailure = options.failureText?.(error, session);
      if (domainFailure !== undefined) return domainFailure;
      const full = typeof error === "object" && error !== null && (error as { code?: unknown }).code === "candidate_queue_full";
      if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "invalid_topic") return "Invalid topic: use 1-64 characters of a-z, 0-9, / and -, starting with a letter or digit ([a-z0-9][a-z0-9/-]{0,63}).";
      if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "topic_overfull") return "More than 8 live notes carry this topic, so no candidate was queued. Ask the person to run amem consolidate, or use a more specific topic.";
      return full
        ? "The review queue is full: no more candidates are accepted. Do not retry; review pending candidates through the screened CLI."
        : /* refusal-by-design: human-authority only a person may inspect the underlying refusal. */ "Memory operation unavailable or refused; no partial result is shown.";
    },
    // The core invokes the observer only for a successful tool from the supplied table.
    ...(options.onEmitted ? { onEmitted: (name, id, value, session) => options.onEmitted!(name as McpToolName, id, value, session) } : {}),
  };
}

/** Resolve only after a Writable response reaches its write callback. */
export const writeConfirmed = async (output: Writable, text: string): Promise<void> => {
  const core = await import("@staix/mcp-stdio");
  await core.writeConfirmed(output, text);
};

export async function serveMcp(options: ContextualMcpOptions & { socket?: string; idleExitMs?: number }): Promise<void> {
  try {
    const { listen, serve } = await import("@staix/mcp-stdio");
    const adapter = mcpServeOptions(options);
    if (options.socket === undefined) await serve(adapter);
    else await listen({ ...adapter, socket: options.socket, ...(options.idleExitMs === undefined ? {} : { idleExitMs: options.idleExitMs }) });
  } finally {
    await options.close?.();
  }
}
