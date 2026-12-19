// Disposable #1083 investigation: this file is never merged or published.
import { writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { processSignatureAsync } from "./memory/platform.ts";

export function workerReapDiagnostic(file: string, hookStartedAt: number) {
  let signature: Promise<string | undefined> | undefined, loadBefore: number[] | undefined;
  const killAttempts: { atMs: number; result: string }[] = [];
  return {
    started(pid: number) {
      loadBefore = loadavg();
      signature = processSignatureAsync(pid);
    },
    killed(result: string) {
      killAttempts.push({ atMs: performance.now() - hookStartedAt, result });
    },
    async ended(worker: Bun.Subprocess, reaped: boolean, finishedAt: number) {
      const reapAtMs = finishedAt - hookStartedAt;
      const identity = await signature;
      try {
        writeFileSync(file, JSON.stringify({ pid: worker.pid, signature: identity ?? null,
          killAttempts, reapAtMs, reaped, exitCode: worker.exitCode, signal: worker.signalCode,
          loadBefore, loadAfter: loadavg() }));
      } catch { /* An absent trace is unknown. */ }
    },
  };
}
