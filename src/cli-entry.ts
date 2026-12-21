import { compiledPackageVersion } from "./memory/formats.ts";

const args = process.argv.slice(2);
const version = compiledPackageVersion();

function refuse(reason: string): never {
  console.error("amem: " + reason);
  process.exit(1);
}

if (!version) refuse("This executable has no valid package version. Install the matching release executable.");
// The suite runs --version while staging, before the receipt exists.
if (args[0] !== "--version" && args[0] !== "mcp") {
  const { resolveCompiledPair } = await import("./compiled-pair.ts");
  const pair = resolveCompiledPair(process.execPath, version);
  if (pair.kind === "invalid") refuse(`Suite pair check failed (${pair.check}). Run amem doctor.`);
  if (pair.kind === "paired") {
    if (!process.execve) refuse("Cannot start the paired npm entry (execve unavailable). Run amem doctor.");
    try {
      process.execve(pair.entry, [pair.entry, ...args], process.env);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const cause = code && /^E[A-Z0-9]+$/.test(code) ? code : "execve failed";
      refuse(`Cannot start the paired npm entry (${cause}). Run amem doctor.`);
    }
    refuse("The paired npm entry did not start. Run amem doctor.");
  }
}
const { main } = await import("./cli.ts");
await main(args);
