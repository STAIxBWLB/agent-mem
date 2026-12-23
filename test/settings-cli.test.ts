import { MemoryStore } from "../src/memory/store.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import * as mcp from "../src/mcp.ts";
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { settingsPath } from "../src/memory/settings.ts";

async function withHome(check: (base: string, cli: (...args: string[]) => Promise<string>) => Promise<void>) {
  const base = mkdtempSync(join(tmpdir(), "amem-config-set-")), prior = process.env.AMEM_HOME;
  process.env.AMEM_HOME = base;
  try { await check(base, (...args) => runCli(args, { cwd: base, env: {}, stdinTTY: false })); }
  finally {
    if (prior === undefined) delete process.env.AMEM_HOME;
    else process.env.AMEM_HOME = prior;
    rmSync(base, { recursive: true, force: true });
  }
}

test("config set previews without writes, then confirms only the same proposal", async () => {
  await withHome(async (base, cli) => {
    const command = ["config", "set", "decay.days"];
    const before = readdirSync(base);
    const preview = JSON.parse(await cli(...command, "60", "--json"));
    expect(preview).toMatchObject({ key: "decay.days", value: 60, current: { value: 90, source: "built-in" },
      proposed: { value: 60, source: "home" }, written: false });
    expect(readdirSync(base)).toEqual(before);
    const confirm = ["--confirm", "--fingerprint", preview.fingerprint, "--json"];
    await expect(cli(...command, "61", ...confirm)).rejects.toThrow("settings preview changed");
    expect(existsSync(settingsPath(base))).toBe(false);
    expect(JSON.parse(await cli(...command, "60", ...confirm)).written).toBe(true);
    expect(JSON.parse(readFileSync(settingsPath(base), "utf8"))).toEqual({ "decay.days": 60 });
    await expect(cli(...command, "60", ...confirm)).rejects.toThrow("settings preview changed");
  });
});

test("config set refuses invalid values and directs invalid files to the guide", async () => {
  await withHome(async (base, cli) => {
    await expect(cli("config", "set", "decay.days", "0")).rejects.toThrow(/decay.days.*from 1 to 3650/);
    await expect(cli("config", "set", "capture.tool_retention_days", "46")).rejects.toThrow("must be at most");
    expect(existsSync(settingsPath(base))).toBe(false);
    writeFileSync(settingsPath(base), "{");
    await expect(cli("config", "show")).rejects.toThrow("docs/configuration.md");
    expect(readFileSync(settingsPath(base), "utf8")).toBe("{");
  });
});

test("competing config confirmations cannot overwrite the first write", async () => {
  await withHome(async (base, cli) => {
    const command = ["config", "set", "decay.days"];
    const changes = await Promise.all(["60", "30"].map(async value => {
      const { fingerprint } = JSON.parse(await cli(...command, value, "--json"));
      return [...command, value, "--confirm", "--fingerprint", fingerprint, "--json"];
    }));
    const results = await Promise.allSettled(changes.map(args => cli(...args)));
    const accepted = results.filter(result => result.status === "fulfilled");
    expect(accepted).toHaveLength(1);
    expect(results.find(result => result.status === "rejected")?.reason.message).toContain("settings preview changed");
    expect(JSON.parse(readFileSync(settingsPath(base), "utf8"))).toEqual({ "decay.days": JSON.parse(accepted[0]!.value).value });
  });
});

test("an unset socket timer stays absent, configured zero is explicit, and the flag wins", async () => {
  await withHome(async (base, cli) => {
    const serve = spyOn(mcp, "serveMcp").mockResolvedValue(undefined);
    try {
      const listen = ["mcp", "--listen", join(base, "test.sock")];
      await cli(...listen);
      expect(serve.mock.calls[0]![0]).not.toHaveProperty("idleExitMs");
      const report = JSON.parse(await cli("config", "show", "--json"));
      expect(report.settings.find((row: { key: string }) => row.key === "mcp.idle_exit_ms")).toMatchObject({ value: null, default: null });
      writeFileSync(settingsPath(base), JSON.stringify({ "mcp.idle_exit_ms": 0 }));
      await cli(...listen);
      await cli(...listen, "--idle-exit-ms", "700");
      expect(serve.mock.calls[1]![0]).toHaveProperty("idleExitMs", 0);
      expect(serve.mock.calls[2]![0]).toHaveProperty("idleExitMs", 700);
    } finally { serve.mockRestore(); }
  });
});

test("the whole export bound is fixed and page defaults fit it", async () => {
  await withHome(async (_, cli) => {
    const report = JSON.parse(await cli("config", "show", "--json"));
    expect(report.fixed).toContainEqual(expect.objectContaining({ name: "READ_ONLY_PROJECT_EXPORT_MAX_ROWS", value: 20000 }));
    await expect(cli("config", "set", "project.export_page_limit", "20001")).rejects.toThrow("20000");
    expect(JSON.parse(await cli("config", "set", "project.export_page_limit", "20000", "--json")).value).toBe(20000);
  });
});

test("capacity settings yield to flags and window changes preserve unrelated file keys", async () => {
  await withHome(async (base, cli) => {
    writeFileSync(settingsPath(base), JSON.stringify({ "capacity.disk_share": 0.03 }));
    expect(JSON.parse(await cli("capacity", "--json")).diskShare).toBe(0.03);
    expect(JSON.parse(await cli("capacity", "--disk-share", "0.04", "--json")).diskShare).toBe(0.04);
    const file = join(base, "capture-config.json");
    const prior = { offload_hold: true, other: 9 };
    writeFileSync(file, JSON.stringify(prior));
    const args = ["capacity", "apply", "--cap-mb", "20", "--retention-days", "45", "--tool-retention-days"];
    await expect(cli(...args, "46")).rejects.toThrow("must be at most");
    await cli(...args, "7", "--json");
    await expect(cli(...args, "8", "--confirm")).rejects.toThrow("preview changed");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(prior);
    await cli(...args, "7", "--confirm");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...prior, cap_mb: 20, retention_days: 45, tool_retention_days: 7 });
  });
});

test("list and search pass the configured limit to the raw handler only when the flag is absent", async () => {
  await withHome(async (base, cli) => {
    const project = memoryProjectKey(base), store = new MemoryStore({ screen: () => "skip" });
    try {
      for (const text of ["sample apple", "sample orange"]) store.note({
        op: "note", project, scope: "project", tier: "short", kind: "contract", peer: "codex", text, about: [], source: "person",
      });
    } finally { store.close(); }
    writeFileSync(settingsPath(base), JSON.stringify({ "list.limit": 1, "search.limit": 1 }));
    for (const args of [["list"], ["search", "sample"]]) {
      expect(JSON.parse(await cli(...args, "--json"))).toHaveLength(1);
      expect(JSON.parse(await cli(...args, "--limit", "2", "--json"))).toHaveLength(2);
    }
  });
});

test("a hand edit invalidates a preview even if it only reformats the same settings", async () => {
  await withHome(async (base, cli) => {
    const file = settingsPath(base), command = ["config", "set", "decay.days", "60"];
    writeFileSync(file, "{}");
    const { fingerprint } = JSON.parse(await cli(...command, "--json"));
    writeFileSync(file, "{ }");
    await expect(cli(...command, "--confirm", "--fingerprint", fingerprint)).rejects.toThrow("settings preview changed");
    expect(readFileSync(file, "utf8")).toBe("{ }");
  });
});

test("refused proposals direct the caller to the argument, never to remove a healthy file", async () => {
  await withHome(async (base, cli) => {
    const settings = settingsPath(base), capture = join(base, "capture-config.json");
    const validSettings = '{"decay.days":60}', validCapture = '{"retention_days":45,"tool_retention_days":7}';
    const refused = async (args: string[], expected: RegExp) => {
      const message = await cli(...args).then(() => "", (error: Error) => error.message);
      expect(message).toMatch(expected);
      expect(message).not.toMatch(/fix or remove|settings\.json|capture-config\.json|docs\/configuration/);
    };
    await refused(["config", "set", "decay.days", "0"], /decay.days.*1 to 3650.*amem config set decay.days/);
    expect(existsSync(settings)).toBe(false);
    writeFileSync(settings, validSettings);
    writeFileSync(capture, validCapture);
    await refused(["config", "set", "capture.tool_retention_days", "46"], /must be at most.*amem config set capture.tool_retention_days/);
    await refused(["capacity", "apply", "--retention-days", "30"], /must be at least.*amem capacity apply.*--retention-days/);
    await refused(["capacity", "apply", "--cap-mb", "0"], /capture.cap_mb.*amem capacity apply.*--cap-mb/);
    await refused(["capacity", "apply", "--tool-retention-days", "0"], /capture.tool_retention_days.*amem capacity apply.*--tool-retention-days/);
    expect(readFileSync(settings, "utf8")).toBe(validSettings);
    expect(readFileSync(capture, "utf8")).toBe(validCapture);
    writeFileSync(settings, '{"decay.days":0}');
    await expect(cli("config", "set", "decay.days", "30")).rejects.toThrow(/settings\.json.*decay.days.*docs\/configuration/);
  });
});

test("D14 confirmation preserves unknown own properties from the validated snapshot", async () => {
  await withHome(async (base, cli) => {
    const file = settingsPath(base), command = ["config", "set", "decay.days", "60"];
    const body = '{"constructor":2,"__proto__":{"future":true},"future":"text","other":null,"nested":[false,1]}';
    writeFileSync(file, body);
    const preview = JSON.parse(await cli(...command, "--json"));
    await cli(...command, "--confirm", "--fingerprint", preview.fingerprint);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(Object.hasOwn(saved, "__proto__")).toBe(true);
    expect(Object.hasOwn(saved, "constructor")).toBe(true);
    expect(saved).toEqual({ ...JSON.parse(body), "decay.days": 60 });
    await expect(cli("config", "set", "constructor", "1")).rejects.toThrow("unknown setting");
  });
});

test("D14 refuses a write that would exceed the reader limit without replacing the file", async () => {
  await withHome(async (base, cli) => {
    const body = JSON.stringify({ later: "a".repeat(65520) }), file = settingsPath(base);
    writeFileSync(file, body);
    await expect(cli("config", "set", "decay.days", "60")).rejects.toThrow("65536");
    expect(readFileSync(file, "utf8")).toBe(body);
    const overflow = '{"future":[1e500]}';
    writeFileSync(file, overflow);
    await expect(cli("config", "set", "decay.days", "60")).rejects.toThrow("cannot be preserved");
    expect(readFileSync(file, "utf8")).toBe(overflow);
  });
});

test("D14 CLI warnings name ignored keys only for people and only on reporting commands", async () => {
  await withHome(async (base, cli) => {
    // Exercise the BMP control classes without embedding invisible characters in source.
    let controls = "";
    for (let i = 0; i <= 0xffff; i++) {
      const char = String.fromCharCode(i);
      if (char !== "\n" && /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(char)) controls += char;
    }
    writeFileSync(settingsPath(base), JSON.stringify({ ["private-key\nline" + controls]: "private-value", "decay.days": 40 }));
    for (const args of [["config", "show"], ["config", "set", "decay.days", "60"], ["status"], ["doctor"]]) {
      for (const flags of [[], ["--json"]]) {
        const text = await cli(...args, ...flags);
        expect(text).toContain("private-key");
        expect(text).not.toContain("private-key\nline");
        for (const control of controls) expect(text.includes(control)).toBe(false);
        expect(text).not.toContain("private-value");
        expect(text).not.toContain("commands that need the settings refuse");
        const marked = await runCli([...args, ...flags], { cwd: base, env: { AGENTHUB_PEER_ID: "fixture", AMEM_HOME: base } });
        expect(marked).toContain("Ignored 1 unknown");
        expect(marked).not.toContain("private-key");
        expect(marked).not.toContain("private-value");
      }
    }
    expect(await cli("list", "--json")).not.toContain("private-key");
    expect(await cli("config", "set", "ui.undo_ms", "5000")).toContain("0.66.0");
    expect(await cli("config", "set", "decay.days", "60")).not.toContain("0.66.0");
  });
});

test("D14 ignored settings count as a doctor warning without changing section states or exit code", async () => {
  await withHome(async base => {
    const exits: number[] = [];
    const doctor = (...flags: string[]) => runCli(["doctor", ...flags], {
      cwd: base, env: { HOME: base, AMEM_HOME: base }, stdinTTY: false, onExitCode: code => exits.push(code),
    });
    const states = (report: { sections: Record<string, { status: string }> }) =>
      Object.entries(report.sections).map(([key, section]) => [key, section.status]);
    const before = JSON.parse(await doctor("--json"));
    expect(before.status).not.toBe("attention");
    writeFileSync(settingsPath(base), '{"future":1,"other":2}');
    const after = JSON.parse(await doctor("--json"));
    expect(after.status).toBe("attention");
    expect(states(after)).toEqual(states(before));
    expect((await doctor()).trimEnd().split("\n").at(-1)).toContain("1 warning");
    expect(exits).toEqual([]);
  });
});

test("D14 personal config reports identify each ignored key's file without exposing it to marked callers", async () => {
  await withHome(async (base, cli) => {
    mkdirSync(join(base, ".git"));
    mkdirSync(join(base, ".amem"));
    writeFileSync(settingsPath(base), '{"home-only":1,"shared":2}');
    writeFileSync(join(base, ".amem", "settings.json"), '{"repo-only":3,"shared":4}');
    for (const command of [["config", "show"], ["config", "set", "decay.days", "60"]]) {
      for (const flags of [[], ["--json"]]) {
        const args = [...command, ...flags];
        const warning = (text: string) => flags.length ? JSON.parse(text).settingsWarning : text.split("\n").find(line => line.startsWith("Ignored"));
        const personal = warning(await cli(...args));
        expect(personal).toContain('home settings.json: "home-only", "shared"');
        expect(personal).toContain('repository .amem/settings.json: "repo-only", "shared"');
        const marked = await runCli(args, { cwd: base, env: { AMEM_HOME: base, AGENTHUB_PEER_ID: "fixture" } });
        expect(warning(marked)).toBe("Ignored 4 unknown settings.json keys. Check spelling or upgrade amem.");
        expect(marked).not.toContain("home-only");
        expect(marked).not.toContain("repo-only");
      }
    }
  });
});
