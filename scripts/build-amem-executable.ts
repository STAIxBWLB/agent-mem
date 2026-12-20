import { resolve } from "node:path";

const output = process.argv[2];
if (!output || process.argv.length !== 3) throw new Error("Usage: bun scripts/build-amem-executable.ts <output-file>");
const cwd = resolve(import.meta.dir, "..");
const { version } = await Bun.file(resolve(cwd, "package.json")).json() as { version?: unknown };
if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+].+)?$/.test(version)) throw new Error("package.json has no valid version");
const build = Bun.spawnSync([process.execPath, "compile", "src/cli-entry.ts",
  "--define", "AMEM_VERSION:" + JSON.stringify(version),
  "--asset", "skills", "--asset", "instructions",
  "--asset", "src/memory/eval-set.json", "--asset", "src/memory/eval-set-ko.json",
  "--outfile", resolve(output)], { cwd, stdout: "inherit", stderr: "inherit" });
process.exitCode = build.exitCode;
