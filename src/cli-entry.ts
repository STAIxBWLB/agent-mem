import { compiledPackageVersion } from "./memory/formats.ts";

const args = process.argv.slice(2);
if (compiledPackageVersion() === undefined) {
  console.error("amem: This executable has no valid package version. Install the matching release executable or run from the npm install (bun <root>/bin/amem.js).");
  process.exitCode = 1;
} else if (args[0] === "hook") {
  console.error("amem: Hook execution uses the local hook runtime. Run from the npm install (bun <root>/bin/amem.js hook <Event>).");
  process.exitCode = 1;
} else if (args[0] === "ingest") {
  console.error("amem: Transcript ingest uses the npm entry. Run from the npm install (bun <root>/bin/amem.js ingest <host>).");
  process.exitCode = 1;
} else {
  const { main } = await import("./cli.ts");
  await main(args);
}
