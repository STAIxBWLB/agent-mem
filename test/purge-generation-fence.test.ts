import { expect, test } from "bun:test";
import "./home.ts";
import { githubPurgeTarget, verifyRemotePurgeFence, type RemotePurgeHttp } from "../src/memory/purge-remote-fence.ts";

const env = { GH_TOKEN: "fixture-admin-token" };
const target = githubPurgeTarget("https://github.com/fixture/repo.git");
const generation = "a".repeat(32);
const nextGeneration = "b".repeat(32);
const oldConditions = { ref_name: { include: ["refs/heads/amem/u", "refs/heads/amem/p/**/*"], exclude: [] } };
const generationConditions = (value: string) => ({ ref_name: { include: [
  `refs/heads/amem-next/${value}/u`, `refs/heads/amem-next/${value}/p/**/*`,
], exclude: [] } });
const active = { enforcement: "active", target: "branch", source_type: "Repository" };
const deletionActor = [{ actor_type: "Integration", actor_id: 30, bypass_mode: "always" }];
const idRules = (id: number) => [{ type: "creation", ruleset_id: id }, { type: "update", ruleset_id: id }];
const deleteRules = (id: number) => [{ type: "deletion", ruleset_id: id }];

function makeHttp(options: { duplicate?: boolean; overlap?: boolean; staticOverlap?: boolean; specialSelector?: string; count?: number; pages?: boolean } = {}): {
  http: RemotePurgeHttp; calls: string[];
} {
  const calls: string[] = [];
  const oldPair = [
    { ...active, id: 1, conditions: oldConditions, rules: [{ type: "creation" }, { type: "update" }], bypass_actors: [] },
    { ...active, id: 2, conditions: oldConditions, rules: [{ type: "deletion" }], bypass_actors: deletionActor },
  ];
  const currentPair = [
    { ...active, id: 3, conditions: generationConditions(generation), rules: [{ type: "creation" }, { type: "update" }], bypass_actors: [] },
    { ...active, id: 4, conditions: generationConditions(generation), rules: [{ type: "deletion" }], bypass_actors: deletionActor },
  ];
  const extra = options.duplicate ? [
    { ...active, id: 5, conditions: generationConditions(generation), rules: [{ type: "creation" }, { type: "update" }], bypass_actors: [] },
  ] : [];
  const inactive = Array.from({ length: options.count ?? 0 }, (_, index) => ({ target: "branch", source_type: "Repository", enforcement: "disabled", id: 100 + index }));
  const staticOverlap = options.staticOverlap ? [{ ...active, id: 6,
    conditions: { ref_name: { include: [`refs/heads/amem-next/${nextGeneration}/p/some-specific-branch`], exclude: [] } },
    rules: [{ type: "creation" }, { type: "update" }], bypass_actors: [] }] : [];
  const special = options.specialSelector ? [{ ...active, id: 7,
    conditions: { ref_name: { include: [options.specialSelector], exclude: [] } },
    rules: [{ type: "update" }], bypass_actors: [] }] : [];
  const all = [...oldPair, ...currentPair, ...extra, ...staticOverlap, ...special, ...inactive];
  const detail = new Map(all.map(item => [item.id, item]));
  const http: RemotePurgeHttp = async url => {
    calls.push(url);
    const parsed = new URL(url);
    const path = parsed.pathname;
    if (path === "/repos/fixture/repo") return { id: 12, full_name: "fixture/repo", private: true, visibility: "private" };
    if (path === "/repos/fixture/repo/rulesets") {
      const page = Number(parsed.searchParams.get("page"));
      if (options.pages && page === 1) return Array.from({ length: 100 }, (_, index) =>
        ({ target: "branch", source_type: "Repository", enforcement: "disabled", id: 1000 + index }));
      if (options.pages && page === 2) return [];
      return all;
    }
    const ruleSet = /^\/repos\/fixture\/repo\/rulesets\/(\d+)$/.exec(path);
    if (ruleSet) return detail.get(Number(ruleSet[1])) ?? {};
    if (path.startsWith("/repos/fixture/repo/rules/branches/")) {
      const branch = decodeURIComponent(path.slice("/repos/fixture/repo/rules/branches/".length));
      if (options.overlap && branch.startsWith(`amem-next/${nextGeneration}/`)) {
        return [...idRules(3), ...deleteRules(4)];
      }
      if (branch.startsWith(`amem-next/${generation}/`)) return [...idRules(3), ...deleteRules(4)];
      if (branch.startsWith("amem/u") || branch.startsWith("amem/p/")) return [...idRules(1), ...deleteRules(2)];
      return [];
    }
    throw new Error("unexpected fixture endpoint");
  };
  return { http, calls };
}

test("selects only the exact generation pair and checks the successor and binding stay outside old fences", async () => {
  const { http, calls } = makeHttp();
  const proof = await verifyRemotePurgeFence(target, env, http, ["amem-next/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/p/123"], 30,
    { generation, successorGeneration: nextGeneration, bindingEpoch: "c".repeat(64) });
  expect(proof.repositoryId).toBe(12);
  expect(calls).toContain("https://api.github.com/repos/fixture/repo/rulesets/3");
  expect(calls).toContain("https://api.github.com/repos/fixture/repo/rulesets/4");
  expect(proof.fence).not.toBe("");
  expect(calls.some(url => url.includes("/rules/branches/amem-next%2Fbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb%2Fu"))).toBe(true);
  expect(calls.some(url => url.includes("/rules/branches/amem-purge%2F" + "c".repeat(64)))).toBe(true);
});

test("refuses duplicate exact generation pairs and active old fences overlapping a successor", async () => {
  const duplicate = makeHttp({ duplicate: true });
  const shape = { generation, successorGeneration: nextGeneration, bindingEpoch: "c".repeat(64) };
  await expect(verifyRemotePurgeFence(target, env, duplicate.http, [], 30, shape)).rejects.toThrow("fence mismatch");
  await expect(verifyRemotePurgeFence(target, env, makeHttp({ staticOverlap: true }).http, [], 30, shape)).rejects.toThrow("fence mismatch");
  const overlap = makeHttp({ overlap: true });
  await expect(verifyRemotePurgeFence(target, env, overlap.http, [], 30, {
    generation, successorGeneration: nextGeneration, bindingEpoch: "c".repeat(64),
  })).rejects.toThrow("fence mismatch");
});

test("counts every repository branch ruleset across pages against the GitHub limit", async () => {
  const capacity = makeHttp({ count: 72 });
  await expect(verifyRemotePurgeFence(target, env, capacity.http, [], 30, { generation })).rejects.toThrow("75 repository rulesets");
  const paginated = makeHttp({ pages: true });
  await expect(verifyRemotePurgeFence(target, env, paginated.http, [], 30, { generation })).rejects.toThrow("75 repository rulesets");
  expect(paginated.calls.some(url => url.endsWith("page=2"))).toBe(true);
});


test("allows a disjoint default-branch rule and refuses an all-branches restriction", async () => {
  const shape = { generation, successorGeneration: nextGeneration, bindingEpoch: "c".repeat(64) };
  await expect(verifyRemotePurgeFence(target, env, makeHttp({ specialSelector: "~DEFAULT_BRANCH" }).http, [], 30, shape))
    .resolves.toMatchObject({ repositoryId: 12 });
  await expect(verifyRemotePurgeFence(target, env, makeHttp({ specialSelector: "~ALL" }).http, [], 30, shape))
    .rejects.toThrow("fence mismatch");
});
