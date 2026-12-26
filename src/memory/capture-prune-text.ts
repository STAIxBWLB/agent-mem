import type { CaptureMaintenancePreview, CaptureMaintenanceRefusal, CaptureMaintenanceResult } from "./capture-prune.ts";

const safeProject = (project: string): string => project.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");

const reasons: Record<CaptureMaintenanceRefusal["reason"], string> = {
  busy: "busy; close capture readers and writers, then preview again",
  changed: "capture changed; preview again",
  space: "insufficient free disk; free disk space, then preview again",
  // refusal-by-design: human-authority Only a person may remove an unexpected index after backing up the shard.
  tool_index_mismatch: "rows_tool_at index mismatch. Close capture readers and writers, back up the shard and have a person remove that index. Preview amem capture compact again, then confirm to rebuild it.",
  unavailable: "capture shard unavailable; inspect it with amem doctor, then preview again",
};

export function captureMaintenanceText(result: CaptureMaintenancePreview | CaptureMaintenanceResult | { reason: CaptureMaintenanceRefusal["reason"]; project?: string }): string {
  if ("reason" in result) return (result.project === undefined ? "" : `${safeProject(result.project)}: `) + reasons[result.reason];
  if (result.preview) {
    const lines = result.shards.map(shard => "rows" in shard
      ? `${safeProject(shard.project)}: ${shard.rows} rows, ${shard.excerptBytes} excerpt bytes${shard.oldest ? ` (${shard.oldest} through ${shard.newest})` : ""}${shard.aboveOffloadWatermark === undefined ? "" : `, ${shard.aboveOffloadWatermark} above the offload watermark`}`
      : `${safeProject(shard.project)}: ${shard.fileBytes} file bytes, ${shard.freelistPages} free pages (${shard.reclaimableBytes} reclaimable bytes), ${shard.freeBytes} disk bytes free, ${shard.tempBytes} temporary bytes plus ${shard.marginBytes} margin needed${shard.buildToolIndex ? ", build rows_tool_at" : ""}`);
    return ["preview", ...lines, `Repeat with --confirm --fingerprint ${result.fingerprint}`].join("\n");
  }
  return result.shards.length ? result.shards.map(shard => {
    const prefix = `${safeProject(shard.project)}: `;
    if (shard.reason) return prefix + (shard.cause ? shard.cause + ". " : "") + reasons[shard.reason];
    if (shard.fileBytes !== undefined) return prefix + `compacted to ${shard.fileBytes} bytes`;
    return prefix + `removed ${shard.removedRows} rows (${shard.removedBytes} stored bytes), ${shard.remainingRows} remaining`;
  }).join("\n") : "no local capture shards";
}
