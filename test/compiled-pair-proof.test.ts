import { expect, test } from "bun:test";
import { checkPairCoverage, pairCases } from "../scripts/check-compiled-pair.ts";

test("a slow paired start reports the overrun without failing the proof", async () => {
  const { reportPairedStart } = await import("../scripts/compiled-pair-proof.ts");
  const lines: string[] = [], warnings: string[] = [];
  const output = { log: (line: string) => lines.push(line), warn: (line: string) => warnings.push(line) };
  const samples = (p95: number) => [...Array(18).fill(125), 210, p95];
  reportPairedStart(samples(199.8), samples(144.6), output);
  expect(JSON.parse(lines[0]!)).toMatchObject({ kind: "paired-start", rounds: 20, budgetMs: 150,
    withinBudget: false, delegatedMs: { p50: 125, p95: 199.8 }, npmMs: { p95: 144.6 } });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatch(/^::warning::.*199.80 ms.*150 ms.*144.60 ms/);
  reportPairedStart(samples(139), samples(138), output);
  expect(JSON.parse(lines[1]!).withinBudget).toBe(true);
  expect(warnings).toHaveLength(1);
});

test("paired proof covers COMMANDS and reports the omitted path", () => {
  const paths = pairCases.map(row => row.path);
  checkPairCoverage(paths);
  expect(() => checkPairCoverage(paths.filter(path => path !== "ingest"))).toThrow("Missing paired parity rows: ingest");
});

test("release uploads wait for the same native targets as the dispatch proof", async () => {
  const workflow = async (name: string) => Bun.YAML.parse(await Bun.file(
    new URL("../.github/workflows/" + name + ".yml", import.meta.url)).text()) as {
      on: Record<string, unknown>;
      jobs: Record<string, { needs: string[]; strategy: { matrix: { include: { target: string }[] } }; steps: { run?: string }[] }>;
    };
  const proof = await workflow("compiled-proof"), release = await workflow("release");
  expect(Object.keys(proof.on)).toContain("workflow_dispatch");
  const build = release.jobs["build-executable"]!, upload = release.jobs["upload-executable"]!;
  expect(upload.needs).toContain("build-executable");
  expect(upload.strategy).toEqual(build.strategy);
  expect(build.strategy).toEqual(proof.jobs.native!.strategy);
  expect(build.strategy.matrix.include.map(row => row.target).sort()).toEqual(["aarch64-apple-darwin", "x86_64-unknown-linux-gnu"]);
  for (const job of [build, proof.jobs.native!]) {
    const commands = job.steps.map(step => step.run).join("\n");
    expect(commands).toContain("measure-compiled-mcp.ts --archive");
    expect(commands).not.toContain("gh release upload");
  }
});
