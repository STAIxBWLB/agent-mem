import { readFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";
import { processGroupLiveness, processLiveness } from "../src/memory/platform.ts";

interface WorkerTrace {
  pid: number;
  signature: string | null;
  reapAtMs: number;
  reaped: boolean;
  killAttempts: { atMs: number; result: string }[];
}
const workers = new Map<string, { label: string; trace: WorkerTrace }>();
const traceFile = (root: string) => join(root, "worker-reap.json");
export function reapDiagnosticEnv(root: string): Record<string, string> {
  return process.env.AMEM_REAP_DIAGNOSTIC === "1" ? { AMEM_DIAGNOSTIC_REAP_FILE: traceFile(root) } : {};
}

export function workerLiveness(trace: WorkerTrace) {
  const pid = processLiveness(trace.pid, trace.signature ?? undefined);
  return { pid: pid === "live" && !trace.signature ? "unknown" : pid, group: processGroupLiveness(trace.pid) };
}

export function traceWorkerAfterExit(root: string, label: string) {
  if (process.env.AMEM_REAP_DIAGNOSTIC !== "1") return;
  let trace: WorkerTrace | undefined;
  try { trace = JSON.parse(readFileSync(traceFile(root), "utf8")) as WorkerTrace; } catch {}
  if (trace) workers.set(root, { label, trace });
  console.log(JSON.stringify({ kind: "worker-reap-after-exit", label, trace: trace ?? null,
    liveness: trace ? workerLiveness(trace) : null, load: loadavg(), cpus: availableParallelism() }));
}

export function trackedWorker(root: string) {
  return workers.get(root)?.trace;
}

export function reportWorkersAtEnd() {
  for (const { label, trace } of workers.values()) {
    console.log(JSON.stringify({ kind: "worker-reap-at-end", label, pid: trace.pid, signature: trace.signature,
      liveness: workerLiveness(trace), load: loadavg(), cpus: availableParallelism() }));
  }
}
