import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { realPath } from "../src/memory/platform.ts";

// #590: the human status/doctor reports changed; `--json` must stay byte-identical to main (78e411bb) for the same home.
// #1016 added `sessionRecap`. #1023 adds only `sessionRecap.captureBriefCache`.
// The goldens were written from that main commit by running this file with AMEM_WRITE_JSON_GOLDEN=1 before the renderer change.
const GOLDEN = join(import.meta.dir, "fixtures", "status-doctor-json");
// A macOS tmpdir resolves through /private; both spellings of the scratch paths normalize to the same token.
const normalize = (text: string, home: string, cwd: string) => text.replaceAll(`/private${home}`, "<home>").replaceAll(home, "<home>").replaceAll(`/private${cwd}`, "<cwd>").replaceAll(cwd, "<cwd>")
  .replace(/amem-json-cwd-[A-Za-z0-9]+@[0-9a-f]+/g, "<project>").replace(/"\d{4}-\d{2}-\d{2}T[0-9:.]+Z"/g, "\"<time>\"");

for (const command of ["status", "doctor"] as const) {
  test(`#590: ${command} --json is byte-identical to main`, async () => {
    const home = mkdtempSync(join(tmpdir(), "amem-json-golden-")), cwd = mkdtempSync(join(tmpdir(), "amem-json-cwd-"));
    // Doctor also reads native setup state, even when the memory home has no receipts.
    const fixtureEnv = {
      HOME: realPath(cwd), AMEM_HOME: home, AGENTHUB_HOME: join(realPath(cwd), "unused-agenthub"),
      CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, KIMI_CODE_HOME: undefined, PI_CODING_AGENT_DIR: undefined,
      QWEN_HOME: undefined, JCODE_HOME: undefined, XDG_CONFIG_HOME: undefined, GEMINI_CLI_HOME: undefined,
    };
    const prior = Object.keys(fixtureEnv).map(key => [key, process.env[key]] as const);
    for (const [key, value] of Object.entries(fixtureEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    let text: string;
    try { text = normalize(await runCli([command, "--json"], { cwd, env: { ...process.env }, stdinTTY: false }), home, cwd); }
    finally {
      for (const [key, value] of prior) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (command === "doctor") {
      const report = JSON.parse(text);
      expect(report.sections.sessionCoverage).toEqual({ since: "<time>", windowDays: 30, status: "ok", bySource: [] });
      delete report.sections.sessionCoverage;
      text = JSON.stringify(report, null, 2);
    }
    const file = join(GOLDEN, `${command}.json`);
    if (process.env.AMEM_WRITE_JSON_GOLDEN === "1" || !existsSync(file)) { if (process.env.AMEM_WRITE_JSON_GOLDEN !== "1") throw Error(`missing golden ${file}`); writeFileSync(file, text); }
    expect(text).toBe(readFileSync(file, "utf8"));
  }, 60_000);
}
