import { existsSync } from "node:fs";
import { join } from "node:path";
import { readWorkBrief, workLogSegments, workPolicyRevision } from "./brief-work.ts";
import { configuredPolicyOptions } from "./memory/config.ts";
import { machineId } from "./memory/machine.ts";
import { recordBriefPublicationFailure } from "./memory/metrics.ts";
import { aliasedKeys, resolveAlias, shardDir } from "./memory/shard.ts";
import { openWorkListStoreIfPresent } from "./memory/work-lists.ts";
import { lenientStore } from "./memory/wait-settings.ts";

/** Explicit off-hook preparation for existing work logs, including logs written before snapshots existed.
 * `busyTimeoutMs` (#893) bounds the work-list lock waits; a display read passes 0 so a held work-list lock skips preparation. */
export async function prepareWorkBriefCache(base: string, project: string, cwd: string, options: { busyTimeoutMs?: number } = {}): Promise<void> {
  try {
    const canonical = resolveAlias(base, project), aliases = aliasedKeys(base, canonical);
    const sourceKeys = [canonical, ...aliases], cacheProject = sourceKeys.find(key => existsSync(join(shardDir(base, key), "work", "log")));
    if (!cacheProject) return;
    const segments = workLogSegments(base, canonical, aliases);
    if (!segments) return recordBriefPublicationFailure(base, "work", "source_unavailable");
    const machine = machineId(base).id, policyOptions = () => configuredPolicyOptions(base, cwd);
    const homeRevision = workPolicyRevision(configuredPolicyOptions(base)), effectiveRevision = workPolicyRevision(policyOptions());
    const current = (policy: string, revision?: string) => {
      const brief = readWorkBrief({ base, project: cacheProject, machine, revision });
      return brief?.policy === policy && JSON.stringify(brief.segments) === JSON.stringify(segments);
    };
    if (current(homeRevision) && (homeRevision === effectiveRevision || current(effectiveRevision, effectiveRevision))) return;
    const store = openWorkListStoreIfPresent({ ...lenientStore(base), base, project: canonical, aliases, briefProject: cacheProject, policy: () => false, briefPolicyOptions: policyOptions, ...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }) });
    if (!store) return;
    try { await store.publishBrief(); }
    finally { store.close(); }
  } catch { recordBriefPublicationFailure(base, "work", "source_unavailable"); }
}
