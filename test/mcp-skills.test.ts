import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installSkills } from "../src/skills-install.ts";

const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const request = (id: number, method: string, params = {}) => JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: meta } }) + "\n";
const list = request(1, "server/discover") + request(2, "skills/list");
function run(root: string, input: string, ...flags: string[]) {
  const result = Bun.spawnSync([process.execPath, "--smol", join(import.meta.dir, "../bin/amem.js"), "mcp", ...flags], {
    cwd: root, env: { ...process.env, HOME: root, AMEM_HOME: join(root, "memory") }, stdin: Buffer.from(input), stderr: "pipe",
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trimEnd().split("\n").map(line => JSON.parse(line));
}

test("MCP skills opt in and serve exactly the setup-installed paths and bytes", () => {
  const root = mkdtempSync(join(tmpdir(), "amem-mcp-skills-"));
  try {
    expect(run(root, list)[1].error.code).toBe(-32601);
    const installed = join(root, "installed");
    installSkills(installed, "apply");
    const expected = new Map<string, Buffer>();
    const names = ["amem-ops", "amem-recall", "amem-remember", "amem-review", "amem-status"];
    expect(readdirSync(installed).sort()).toEqual(names);
    for (const name of names) {
      const dir = join(installed, name);
      for (const file of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (!file.isFile()) continue;
        const path = join(file.parentPath, file.name), relative = path.slice(dir.length + 1);
        if (relative !== ".amem-skill.json") expected.set(`skill://${name}/${relative}`, readFileSync(path));
      }
    }
    const uris = [...expected.keys()].sort();
    const [discover, listing, ...reads] = run(root, list + uris.map((uri, i) => request(i + 3, "resources/read", { uri })).join(""), "--skills");
    expect(discover.result.capabilities.extensions).toEqual({ "io.modelcontextprotocol/skills": {} });
    const entries = listing.result.skills as { uri: string; resources: { uri: string; size: number; digest: string }[] }[];
    expect(entries.map(entry => entry.uri)).toEqual(names.map(name => `skill://${name}/SKILL.md`));
    expect(entries.flatMap(entry => entry.resources.map(resource => resource.uri)).sort()).toEqual(uris);
    for (const entry of entries) {
      const prefix = entry.uri.slice(0, -"SKILL.md".length);
      expect(entry.resources.map(resource => resource.uri).sort()).toEqual(uris.filter(uri => uri.startsWith(prefix)));
      for (const resource of entry.resources) {
        const bytes = expected.get(resource.uri)!;
        expect(resource.size).toBe(bytes.length);
        expect(resource.digest).toBe("sha256:" + createHash("sha256").update(bytes).digest("hex"));
      }
    }
    expect(reads).toHaveLength(uris.length);
    for (const [i, uri] of uris.entries()) {
      const [content] = reads[i].result.contents;
      expect(content.uri).toBe(uri);
      expect(content.text === undefined ? Buffer.from(content.blob, "base64") : Buffer.from(content.text)).toEqual(expected.get(uri)!);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
