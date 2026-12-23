import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Database } from "bun:sqlite";
import { candidateTargetRevision } from "../src/memory/candidates.ts";
import { pendingSummary } from "../src/memory/candidate-pending.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { installRuntimeFixtures } from "./fakes/runtime-dependencies.ts";

async function shippingFixture(root: string) {
  const install = join(root, "shipping-install"), checkout = resolve(import.meta.dir, "..");
  mkdirSync(install);
  for (const name of ["src", "bin"]) cpSync(join(checkout, name), join(install, name), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
  writeFileSync(join(install, "package.json"), JSON.stringify({ ...manifest, version: "0.51.0" }));
  installRuntimeFixtures(install);
  const url = (name: string) => pathToFileURL(join(install, "src", name)).href;
  const { runCli } = await import(url("cli.ts")) as typeof import("../src/cli.ts");
  const { createMemoryMcp } = await import(url("mcp-memory.ts")) as typeof import("../src/mcp-memory.ts");
  const { CandidateStore, withPendingCandidates } = await import(url("memory/candidates.ts")) as typeof import("../src/memory/candidates.ts");
  return { runCli, createMemoryMcp, CandidateStore, withPendingCandidates };
}

async function raiseCandidateFloor(cli: typeof import("../src/cli.ts").runCli, fixture: ReturnType<typeof hookFixture>) {
  await cli(["formats", "raise", "candidates", "0.51.0", "--confirm"], { cwd: fixture.cwd, env: fixture.env, processTable: () => "" });
}

const proposed = (proposalId: string, extra: object = {}) => ({
  proposalId, kind: "note", text: "A host observation awaiting review", origin: "model-derived", privacyTier: "private",
  producer: { provider: "fixture", model: "fixture", version: "1", promptSha256: "a".repeat(64), createdAt: "2026-01-01T00:00:00.000Z" },
  sourceRefs: [{ kind: "capture", id: "fixture", sha256: "b".repeat(64) }], targets: [], ...extra,
});

test("host intake isolates pending private data and preserves privacy through acceptance and walk edits", async () => {
  const f = hookFixture(), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  const { runCli, createMemoryMcp, CandidateStore, withPendingCandidates } = await shippingFixture(f.root);
  const env = { ...f.env, CLAUDECODE: undefined };
  const cli = (args: string[]) => runCli(args, { cwd: f.cwd, env });
  const submit = async (...records: object[]) => JSON.parse(await runCli(["review", "import", "-", "--json"], {
    cwd: f.cwd, env, stdin: () => records.map(record => JSON.stringify(record)).join("\n"),
  }));
  const marker = "Unique cinnamon provenance phrase";
  try {
    const before = new CandidateStore({ memoryDir: f.base });
    before.close();
    const file = join(f.base, "candidates.db"), original = readFileSync(file);
    await expect(submit(proposed("blocked"))).rejects.toThrow("amem formats raise candidates 0.51.0 --confirm");
    expect(readFileSync(file)).toEqual(original);
    const check = new Database(file, { readonly: true });
    try { expect(check.query("SELECT name FROM sqlite_schema WHERE name LIKE 'model_review_%'").all()).toEqual([]); }
    finally { check.close(); }
    await raiseCandidateFloor(runCli, f);
    const accepted = await submit(proposed("first", { text: marker }), proposed("pii", { privacyTier: "pii" }), proposed("unknown", { privacyTier: "unknown" }));
    expect(accepted.imported).toBe(1);
    expect(accepted.refused["pii-tier"]).toBe(1);
    expect(accepted.refused["unknown-tier"]).toBe(1);
    const [candidate] = JSON.parse(await cli(["review", "list", "--json"]));
    expect(candidate.input).toEqual(proposed("first", { text: marker }));
    expect(JSON.parse(await cli(["review", "show", candidate.id, "--json"])).input.text).toBe(marker);
    // #1163: a host proposal reads no capture limits, so its preview ignores an invalid repository settings file.
    const limits = join(f.cwd, ".amem", "settings.json"); mkdirSync(join(f.cwd, ".amem"), { recursive: true }); writeFileSync(limits, JSON.stringify({ "capture.max_excerpt": 0 }));
    expect(JSON.parse(await cli(["review", "decide", candidate.id, "accept", "--json"]))).toMatchObject({ id: candidate.id, decision: "accept" });
    await expect(cli(["review", "decide", "f".repeat(64), "accept"])).rejects.toThrow("settings.json");
    writeFileSync(limits, "{}");
    const markedShow = () => runCli(["review", "show", candidate.id, "--json"], { cwd: f.cwd, env: f.env });
    expect(JSON.parse(await markedShow()).input.text).toBe(marker);
    const config = join(f.base, "amem.config.json");
    writeFileSync(config, JSON.stringify({ piiPatterns: [marker] }));
    await expect(markedShow()).rejects.toThrow("policy_withheld");
    expect(JSON.parse(await cli(["review", "show", candidate.id, "--json"])).input.text).toBe(marker);
    writeFileSync(config, "{}");
    const legacy = new CandidateStore({ memoryDir: f.base });
    try {
      expect(legacy.list({ project: f.project, status: "all" })).toEqual([]);
      expect(legacy.get(candidate.id, f.project)).toBeUndefined();
    } finally { legacy.close(); }
    expect(withPendingCandidates(f.base, reader => reader.list([f.project]))).toEqual([]);
    expect(pendingSummary(f.base, [f.project], Date.now()).count).toBe(0);
    for (const args of [["search", marker, "--json"], ["list", "--json"], ["brief", "--for", "project review", "--json"]]) {
      expect(await cli(args)).not.toContain(marker);
    }
    expect(await cli(["graph", "path:src/fixture.ts", "--json"])).not.toContain(marker);
    expect(await cli(["project", "export", f.project, "--format", "jsonl", "--read-only"])).not.toContain(marker);
    const mcp = createMemoryMcp({ cwd: f.cwd, base: f.base, project: f.project });
    try {
      expect(JSON.stringify(await mcp.tools.amem_evidence!({ question: marker }))).not.toContain(candidate.id);
      expect(JSON.stringify(await mcp.tools.amem_search!({ query: marker }))).not.toContain(marker);
      expect(JSON.stringify(await mcp.tools.amem_vault_candidates!({}))).not.toContain(candidate.id);
    } finally { mcp.close(); }
    expect(await cli(["review", "decide", candidate.id, "accept", "--json"])).toContain(marker);
    const result = JSON.parse(await cli(["review", "decide", candidate.id, "accept", "--confirm", "--json"]));
    const store = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
    try {
      const note = store.get(result.noteId, f.project);
      expect(note).toMatchObject({ tier: "short", local: true, scope: "project" });
      expect(note?.text).toBe(`Accepted candidate: ${candidate.id}\nOrigin: model-derived\nProducer: {"provider":"fixture","model":"fixture","version":"1"}\n\n${marker}`);
    } finally { store.close(); }
    const published = join(f.base, "log");
    const outbound = existsSync(published) ? readdirSync(published).map(name => readFileSync(join(published, name), "utf8")).join("") : "";
    expect(outbound).not.toContain(marker);
    expect((await submit(proposed("first", { text: marker }))).duplicate).toBe(1);
    await submit(proposed("edit"));
    await runCli(["review", "walk"], { cwd: f.cwd, env, stdinTTY: true, stdoutTTY: true, write() {}, prompt: () => "e", edit: () => "Edited locally" });
    const edited = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
    try { expect(edited.list({ project: f.project }).find(note => note.text.endsWith("\n\nEdited locally"))).toMatchObject({ tier: "short", local: true }); }
    finally { edited.close(); }
  } finally {
    if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous;
    f.close();
  }
});

test("host intake checks exact targets, replacement reach and current policy before mutation", async () => {
  const f = hookFixture(), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  const { runCli } = await shippingFixture(f.root);
  const env = { ...f.env, CLAUDECODE: undefined };
  const cli = (args: string[]) => runCli(args, { cwd: f.cwd, env });
  const submit = async (...records: object[]) => JSON.parse(await runCli(["review", "import", "-", "--json"], {
    cwd: f.cwd, env, stdin: () => records.map(record => JSON.stringify(record)).join("\n"),
  }));
  try {
    const store = new MemoryStore({ memoryDir: f.base, screen: () => "promote" });
    const target = (text: string, tier: "long" | "short" = "long", kind: "finding" | "contract" = "finding") => {
      const id = store.note({ op: "note", project: f.project, scope: "project", tier, kind, peer: "person", source: "person", about: [], text });
      return { id, revision: candidateTargetRevision(store.get(id, f.project)!) };
    };
    const original = target("First retained assertion"), second = target("Second retained assertion"), third = target("Third retained assertion", "long", "contract");
    const localA = target("First local assertion", "short"), localB = target("Second local assertion", "short");
    store.close();
    await raiseCandidateFloor(runCli, f);
    const result = await submit(
      proposed("rejected", { kind: "supersedes", targets: [original] }),
      proposed("stale", { kind: "supersedes", targets: [{ ...original, revision: "0".repeat(64) }] }),
      proposed("supersedes", { privacyTier: "public", kind: "supersedes", targets: [third] }),
      proposed("consolidate", { privacyTier: "public", kind: "consolidate", targets: [original, second] }),
      proposed("local-consolidate", { kind: "consolidate", targets: [localA, localB] }),
      proposed("contradicts", { kind: "contradicts", targets: [original, second], text: "These claims disagree over the budget" }),
    );
    expect(result.imported, JSON.stringify(result)).toBe(4);
    expect(result.refused["target-stale"]).toBe(1);
    expect(result.refused["private-replacement-target"]).toBe(1);
    const rows = JSON.parse(await cli(["review", "list", "--json"]));
    const find = (kind: string) => rows.find((row: { input: { kind: string } }) => row.input.kind === kind).id;
    const idFor = (proposalId: string) => rows.find((row: { input: { proposalId: string } }) => row.input.proposalId === proposalId).id;
    await cli(["review", "reject", idFor("consolidate")]);
    const local = JSON.parse(await cli(["review", "accept", idFor("local-consolidate"), "--json"]));
    const replacement = JSON.parse(await cli(["review", "accept", find("supersedes"), "--json"]));
    const id = find("contradicts"), config = join(f.base, "amem.config.json");
    writeFileSync(config, JSON.stringify({ piiPatterns: ["disagree over the budget"] }));
    await expect(cli(["review", "accept", id])).rejects.toThrow();
    writeFileSync(config, "{}");
    const receipt = JSON.parse(await cli(["review", "accept", id, "--json"]));
    const read = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
    try {
      expect(read.get(original.id, f.project)?.supersededBy).toBeNull();
      expect(read.get(second.id, f.project)?.supersededBy).toBeNull();
      expect(read.get(third.id, f.project)?.supersededBy).toBe(replacement.noteId);
      const revised = read.get(replacement.noteId, f.project);
      expect(revised).toMatchObject({ kind: "contract" });
      expect(revised?.text).toContain(`Target: mem:${third.id} revision ${third.revision}`);
      expect(read.get(localA.id, f.project)?.supersededBy).toBe(local.noteId);
      expect(read.get(localB.id, f.project)?.supersededBy).toBe(local.noteId);
      expect(read.get(local.noteId, f.project)).toMatchObject({ local: true, tier: "short", kind: "decision" });
      expect(read.get(receipt.noteId, f.project)).toMatchObject({ local: true, about: [`mem:${original.id}`, `mem:${second.id}`] });
    } finally { read.close(); }
    // Age a decided row and keep its seen identity across payload retirement.
    const db = new Database(join(f.base, "candidates.db"));
    try { db.run("UPDATE model_review_candidates SET at = ? WHERE id = ?", [Date.now() - 2 * 86400_000, idFor("consolidate")]); }
    finally { db.close(); }
    writeFileSync(join(f.base, "settings.json"), JSON.stringify({ "review_import.decided_days": 1 }));
    expect((await submit(proposed("new-review"))).imported).toBe(1);
    const history = JSON.parse(await cli(["review", "list", "--status", "all", "--json"]));
    expect(history.map((row: { id: string }) => row.id)).not.toContain(idFor("consolidate"));
    expect((await submit(proposed("consolidate"))).imported).toBe(0);
  } finally {
    if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous;
    f.close();
  }
});
