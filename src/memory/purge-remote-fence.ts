import type { DeletionAppHttp } from "./purge-github-app.ts";
import { canonicalJSON, hashJSON } from "./generation.ts";
import { remotePurgeRefusal as refused } from "./purge-remote-refusal.ts";

export type RemotePurgeHttp = (url: string, headers: Readonly<Record<string, string>>) => Promise<unknown>;
export interface GitHubPurgeTarget { repository: string; cloneUrl: string }

export function githubPurgeTarget(remote: string): GitHubPurgeTarget {
  const value = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(remote);
  if (!value || !value[1] || !value[2] || /^(?:\.{1,2})$/.test(value[2])) {
    throw refused("unsupported remote");
  }
  return { repository: `${value[1]}/${value[2]}`.toLowerCase(), cloneUrl: remote };
}

const selection = { ref_name: { include: ["refs/heads/amem/u", "refs/heads/amem/p/**/*"], exclude: [] } };
type ObjectRow = Record<string, unknown>;
const object = (input: unknown): ObjectRow => input && typeof input === "object" && !Array.isArray(input) ? input as ObjectRow : {};
const list = (input: unknown): ObjectRow[] => Array.isArray(input) ? input.map(object) : [];
const numberId = (input: unknown): input is number => typeof input === "number" && Number.isSafeInteger(input) && input > 0;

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

export async function verifyRemotePurgeFence(target: GitHubPurgeTarget, env: Readonly<Record<string, string | undefined>>,
  http: RemotePurgeHttp, branches: readonly string[], expectedDeletionAppId?: number): Promise<{ repository: string; fence: string; repositoryId: number }> {
  const { repository, repositoryId, read } = await readRepository(target, env, http);
  const candidates = list(await read("/rulesets?includes_parents=true&per_page=100"));
  if (candidates.length < 2 || candidates.length >= 100) throw refused("fence mismatch");
  type Fence = { id: number; rules: string[]; actors: ObjectRow[] };
  const fences: Fence[] = [];
  for (const candidate of candidates) {
    if (candidate.enforcement !== "active" || candidate.target !== "branch" || candidate.source_type !== "Repository" || !numberId(candidate.id)) continue;
    const ruleset = object(await read(`/rulesets/${candidate.id}`));
    if (ruleset.id !== candidate.id || ruleset.target !== "branch" || ruleset.enforcement !== "active"
      || canonicalJSON(ruleset.conditions) !== canonicalJSON(selection)) continue;
    const rules = list(ruleset.rules).map(rule => rule.type).sort();
    if (canonicalJSON(rules) !== '["creation","update"]' && canonicalJSON(rules) !== '["deletion"]') continue;
    if (!Object.hasOwn(ruleset, "bypass_actors")) throw refused("fence bypass evidence unavailable");
    if (!Array.isArray(ruleset.bypass_actors)) throw refused("fence mismatch");
    const actors = list(ruleset.bypass_actors);
    if (rules[0] === "creation" ? actors.length !== 0
      : actors.length !== 1 || actors[0]!.actor_type !== "Integration" || actors[0]!.bypass_mode !== "always" || !numberId(actors[0]!.actor_id)) throw refused("fence mismatch");
    fences.push({ id: candidate.id, rules: rules as string[], actors });
  }
  const writeRule = fences.find(item => item.rules[0] === "creation"), deleteRule = fences.find(item => item.rules[0] === "deletion");
  if (!writeRule || !deleteRule || fences.length !== 2 || (expectedDeletionAppId !== undefined && deleteRule.actors[0]?.actor_id !== expectedDeletionAppId)) throw refused("fence mismatch");
  for (const branch of [...new Set(["amem/u", "amem/p/probe", "amem/p/nested/probe", ...branches])]) {
    const effective = list(await read(`/rules/branches/${encodeURIComponent(branch)}?per_page=100`));
    if (effective.length >= 100 || ![["creation", writeRule.id], ["update", writeRule.id], ["deletion", deleteRule.id]]
      .every(([kind, id]) => effective.some(rule => rule.type === kind && rule.ruleset_id === id))) throw refused("fence mismatch");
  }
  return { repository, repositoryId, fence: hashJSON([writeRule, deleteRule]) };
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
