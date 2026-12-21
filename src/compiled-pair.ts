import { accessSync, constants, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { realPath } from "./memory/platform.ts";
import { inspectSuiteReceipt, readSuiteConfigImage } from "./setup-suite-wiring.ts";

type Pair = { kind: "standalone" } | { kind: "invalid"; check: string }
  | { kind: "paired"; root: string; entry: string; version: string };
const invalid = (check: string): Pair => ({ kind: "invalid", check });

/** Only the canonical running image selects a store, even while current is changing. */
export function resolveCompiledPair(executable: string, version: string): Pair {
  let check = "executable path";
  try {
    const image = realPath(executable);
    // ponytail: follows the suite layout on disk until agent-suite#220 publishes its versioned fixture.
    const match = /^(.*)\/pkgs\/amem\/([^/]+)\/compiled\/(?:[^/]+\/)*amem$/.exec(image);
    if (!match) return { kind: "standalone" };
    if (match[2] !== version) return invalid("executable version");
    const store = match[1] || "/", install = join(store, "pkgs", "amem", version);
    const root = join(install, "node_modules", "@staix", "agent-mem");
    const result = inspectSuiteReceipt(root, version, store);
    if ("check" in result) return invalid(result.check);
    const { compiled_sha256: digest, binaries } = result.receipt;
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) return invalid("compiled_sha256");
    check = "binaries.amem";
    const path = binaries && typeof binaries === "object" && !Array.isArray(binaries)
      ? (binaries as Record<string, unknown>).amem : undefined;
    if (typeof path !== "string" || isAbsolute(path) || path.split("/").includes("..") || realPath(join(install, path)) !== image)
      return invalid(check);
    check = "package.json version";
    const pkg = readSuiteConfigImage(join(root, "package.json"), 1024 * 1024);
    if (typeof pkg === "string" || !pkg.bytes || JSON.parse(Buffer.from(pkg.bytes, "base64").toString("utf8"))?.version !== version)
      return invalid(check);
    check = "npm entry";
    const entry = join(root, "bin", "amem.js");
    if (realPath(entry) !== entry || !lstatSync(entry).isFile()) return invalid(check);
    accessSync(entry, constants.X_OK);
    return { kind: "paired", root, entry, version };
  } catch { return invalid(check); }
}
