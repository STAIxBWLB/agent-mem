import type { DeletionAppHttp } from "./purge-github-app.ts";
import { canonicalJSON, hashJSON } from "./generation.ts";
import { remotePurgeRefusal as refused } from "./purge-remote-refusal.ts";

export type RemotePurgeHttp = (url: string, headers: Readonly<Record<string, string>>) => Promise<unknown>;
export interface GitHubPurgeTarget { repository: string; cloneUrl: string }
export interface PurgeFenceNamespace {
  /** The generation whose refs this cut will retire. */
  generation: string;
  /** The new generation published by this cut. */
  successorGeneration?: string;
  /** The epoch used by this cut's binding ref. */
  bindingEpoch?: string;
  /** Additional exact refs that must remain outside every predecessor fence. Branch names may include refs/heads/. */
  protectedRefs?: readonly string[];
  retiredGenerations?: readonly string[];
}

export function githubPurgeTarget(remote: string): GitHubPurgeTarget {
  const value = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(remote);
  if (!value || !value[1] || !value[2] || /^(?:\.{1,2})$/.test(value[2])) {
    throw refused("unsupported remote");
  }
  return { repository: `${value[1]}/${value[2]}`.toLowerCase(), cloneUrl: remote };
}

const originalSelection = { ref_name: { include: ["refs/heads/amem/u", "refs/heads/amem/p/**/*"], exclude: [] } };
type ObjectRow = Record<string, unknown>;
const object = (input: unknown): ObjectRow => input && typeof input === "object" && !Array.isArray(input) ? input as ObjectRow : {};
const list = (input: unknown): ObjectRow[] => Array.isArray(input) ? input.map(object) : [];
const numberId = (input: unknown): input is number => typeof input === "number" && Number.isSafeInteger(input) && input > 0;
const generation = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
const epoch = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const refName = (value: string) => value.startsWith("refs/heads/") ? value.slice("refs/heads/".length) : value;
const repoRuleset = (value: ObjectRow) => value.source_type === "Repository";

/** Repository rulesets are capped by GitHub at 75, including disabled and non-fence rulesets. */
export const GITHUB_REPOSITORY_RULESET_LIMIT = 75;
const REQUIRED_NEXT_CUT_CAPACITY = 2;
const RULESET_PAGE_LIMIT = 4;

async function readRepository(target: GitHubPurgeTarget, env: Readonly<Record<string, string | undefined>>, http: RemotePurgeHttp) {
  const token = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  if (!token) throw refused("token absent");
  const read = async (suffix = "") => {
    try { return await http(`https://api.github.com/repos/${target.repository}${suffix}`, { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" }); }
    catch { throw refused(suffix ? "fence mismatch" : "private repository unverified"); }
  };
  const repo = object(await read());
  if (repo.private !== true || repo.visibility !== "private" || typeof repo.full_name !== "string"
    || repo.full_name.toLowerCase() !== target.repository || !numberId(repo.id)) throw refused("private repository unverified");
  return { repository: hashJSON(["github", repo.id, target.repository]), repositoryId: repo.id, read };
}

export async function readPurgeRepositoryIdentity(target: GitHubPurgeTarget, env: Readonly<Record<string, string | undefined>>,
  http: RemotePurgeHttp): Promise<string> {
  return (await readRepository(target, env, http)).repository;
}

function selectionFor(namespace?: PurgeFenceNamespace) {
  if (!namespace) return originalSelection;
  if (!generation(namespace.generation)) throw refused("fence mismatch");
  return { ref_name: { include: [
    `refs/heads/amem-next/${namespace.generation}/u`,
    `refs/heads/amem-next/${namespace.generation}/p/**/*`,
  ], exclude: [] } };
}

function protectedBranches(namespace?: PurgeFenceNamespace): string[] {
  if (!namespace) return [];
  if (!generation(namespace.successorGeneration) || !epoch(namespace.bindingEpoch)) throw refused("fence mismatch");
  const branches: string[] = [];
  {
    const prefix = `amem-next/${namespace.successorGeneration}/`;
    branches.push(`${prefix}u`, `${prefix}p/${"0".repeat(64)}`,
      `${prefix}p/nested/${"0".repeat(64)}`);
  }
  if (namespace.bindingEpoch) branches.push(`amem-purge/${namespace.bindingEpoch}`);
  for (const ref of namespace.protectedRefs ?? []) {
    const branch = refName(ref);
    if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith("/") || branch.endsWith("/") || branch.includes("..")) {
      throw refused("fence mismatch");
    }
    branches.push(branch);
  }
  return [...new Set(branches)];
}

/** Every include must be provably disjoint from the output namespaces.
 * A literal prefix is a conservative bound for GitHub's wildcard selectors. */
function mayCoverPurgeOutput(selection: unknown, successor: string): boolean {
  const include = object(object(selection).ref_name).include;
  if (!Array.isArray(include) || !include.length) return true;
  const output = [`refs/heads/amem-next/${successor}/`, "refs/heads/amem-purge/"];
  return include.some(value => {
    if (value === "~DEFAULT_BRANCH") return false;
    if (typeof value !== "string" || !value.startsWith("refs/heads/")) return true;
    const prefix = value.split(/[*?\[\\]/, 1)[0]!;
    if (prefix === value) return output.some(name => value.startsWith(name));
    return output.some(name => name.startsWith(prefix) || prefix.startsWith(name));
  });
}

export async function verifyRemotePurgeFence(target: GitHubPurgeTarget, env: Readonly<Record<string, string | undefined>>,
  http: RemotePurgeHttp, branches: readonly string[], expectedDeletionAppId?: number,
  namespace?: PurgeFenceNamespace): Promise<{ repository: string; fence: string; repositoryId: number }> {
  const { repository, repositoryId, read } = await readRepository(target, env, http);
  const selection = selectionFor(namespace);
  const rulesets: ObjectRow[] = [];
  let repositoryRulesets = 0;
  for (let page = 1; page <= RULESET_PAGE_LIMIT; page++) {
    const response = await read(`/rulesets?includes_parents=true&per_page=100&page=${page}`);
    if (!Array.isArray(response)) throw refused("fence mismatch");
    const rows = response.map(object);
    repositoryRulesets += rows.filter(repoRuleset).length;
    rulesets.push(...rows);
    if (rows.length < 100) break;
    if (page === RULESET_PAGE_LIMIT) throw refused("fence mismatch");
  }
  if (repositoryRulesets + REQUIRED_NEXT_CUT_CAPACITY > GITHUB_REPOSITORY_RULESET_LIMIT) {
    throw refused("fence capacity");
  }

  type Fence = { id: number; rules: string[]; actors: ObjectRow[] };
  const fences: Fence[] = [];
  const matchingIds = new Set<number>();
  const retired = new Map<string, { prefix: string; writes: number[]; deletes: number[] }>();
  if (namespace) {
    for (const generation of [undefined, ...namespace.retiredGenerations ?? []]) {
      if (generation && (generation === namespace.generation || generation === namespace.successorGeneration)) throw refused("retired fence unverified");
      const conditions = generation ? selectionFor({ generation }) : originalSelection;
      const key = canonicalJSON(conditions);
      if (retired.has(key)) throw refused("retired fence unverified");
      retired.set(key, { prefix: generation ? `amem-next/${generation}` : "amem", writes: [], deletes: [] });
    }
  }
  const purgeFenceIds = new Set<number>();
  const seen = new Set<number>();
  for (const candidate of rulesets) {
    if (candidate.enforcement !== "active" || candidate.target !== "branch" || candidate.source_type !== "Repository" || !numberId(candidate.id)) continue;
    if (seen.has(candidate.id)) throw refused("fence mismatch");
    seen.add(candidate.id);
    const ruleset = object(await read(`/rulesets/${candidate.id}`));
    if (ruleset.id !== candidate.id || ruleset.target !== "branch" || ruleset.source_type !== "Repository"
      || ruleset.enforcement !== "active") continue;
    const conditions = object(ruleset.conditions), names = object(conditions.ref_name), includes = names.include;
    const targetsPurgeRefs = Array.isArray(includes) && includes.some(value =>
      typeof value === "string" && /^refs\/heads\/amem(?:-next|-purge)?\//.test(value));
    if (targetsPurgeRefs) purgeFenceIds.add(candidate.id);
    if (canonicalJSON(ruleset.conditions) === canonicalJSON(selection)) matchingIds.add(candidate.id);
    const rawRules = list(ruleset.rules).map(rule => rule.type);
    if (rawRules.some(rule => typeof rule !== "string")) throw refused("fence mismatch");
    if (namespace && rawRules.some(rule => rule === "creation" || rule === "update" || rule === "deletion")
      && mayCoverPurgeOutput(ruleset.conditions, namespace.successorGeneration!)) throw refused("fence mismatch");
    const rules = (rawRules as string[]).sort();
    const earlier = retired.get(canonicalJSON(ruleset.conditions));
    if (earlier) {
      if (canonicalJSON(rules) === '["creation","update"]' && Array.isArray(ruleset.bypass_actors) && ruleset.bypass_actors.length === 0)
        earlier.writes.push(candidate.id);
      if (canonicalJSON(rules) === '["deletion"]') earlier.deletes.push(candidate.id);
    }
    if (!matchingIds.has(candidate.id)) continue;
    if (canonicalJSON(rules) !== '["creation","update"]' && canonicalJSON(rules) !== '["deletion"]') continue;
    if (rules[0] === "deletion") purgeFenceIds.add(candidate.id);
    if (!Object.hasOwn(ruleset, "bypass_actors")) throw refused("fence bypass evidence unavailable");
    if (!Array.isArray(ruleset.bypass_actors)) throw refused("fence mismatch");
    const actors = list(ruleset.bypass_actors);
    if (rules[0] === "creation" ? actors.length !== 0
      : actors.length !== 1 || actors[0]!.actor_type !== "Integration" || actors[0]!.bypass_mode !== "always" || !numberId(actors[0]!.actor_id)) throw refused("fence mismatch");
    if (canonicalJSON(ruleset.conditions) === canonicalJSON(selection)) fences.push({ id: candidate.id, rules, actors });
  }
  if (matchingIds.size !== 2 || fences.length !== 2) throw refused("fence mismatch");
  const writeRule = fences.find(item => item.rules[0] === "creation"), deleteRule = fences.find(item => item.rules[0] === "deletion");
  if (!writeRule || !deleteRule || (expectedDeletionAppId !== undefined && deleteRule.actors[0]?.actor_id !== expectedDeletionAppId)) throw refused("fence mismatch");

  for (const { prefix, writes, deletes } of retired.values()) {
    if (writes.length !== 1 || deletes.length !== 1) throw refused("retired fence unverified");
    for (const branch of ["u", "p/probe", "p/nested/probe"].map(suffix => `${prefix}/${suffix}`)) {
      const effective = list(await read(`/rules/branches/${encodeURIComponent(branch)}?per_page=100`));
      if (effective.length >= 100 || ![["creation", writes[0]], ["update", writes[0]], ["deletion", deletes[0]]]
        .every(([type, id]) => effective.some(rule => rule.type === type && rule.ruleset_id === id))) throw refused("retired fence unverified");
    }
  }
  const protectedRefs = protectedBranches(namespace);
  const checkBranches = [...new Set([
    ...(namespace ? [] : ["amem/u", "amem/p/probe", "amem/p/nested/probe"]),
    ...branches,
    ...protectedRefs,
  ])];
  for (const branch of checkBranches) {
    const effective = list(await read(`/rules/branches/${encodeURIComponent(branch)}?per_page=100`));
    if (effective.length >= 100) throw refused("fence mismatch");
    const isProtected = protectedRefs.includes(branch);
    if (isProtected && effective.some(rule => purgeFenceIds.has(Number(rule.ruleset_id))
      || rule.type === "creation" || rule.type === "update" || rule.type === "deletion")) throw refused("fence mismatch");
    if (!isProtected && ![["creation", writeRule.id], ["update", writeRule.id], ["deletion", deleteRule.id]]
      .every(([kind, id]) => effective.some(rule => rule.type === kind && rule.ruleset_id === id))) throw refused("fence mismatch");
  }
  return { repository, repositoryId, fence: hashJSON(namespace ? [writeRule, deleteRule, selection, [...retired.values()]] : [writeRule, deleteRule]) };
}

export const fetchDeletionAppHttp: DeletionAppHttp = async (url, options) => {
  const response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(10000) });
  if (options.method === "DELETE") {
    if (response.status === 204) return;
    throw refused("deletion revoke");
  }
  if (!response.ok || !response.body) throw refused("fence mismatch");
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 1024 * 1024) throw refused("fence mismatch");
      chunks.push(next.value);
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
};

export const fetchRemotePurgeHttp: RemotePurgeHttp = (url, headers) => fetchDeletionAppHttp(url, { method: "GET", headers: { ...headers } });
