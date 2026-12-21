import { accessSync, constants, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { spawnSync } from "node:child_process";
import { memorySubprocessEnv, processImageIdentity, realPath } from "./memory/platform.ts";
import { inspectSuiteReceipt, readSuiteConfigImage } from "./setup-suite-wiring.ts";

type Pair = { kind: "standalone" } | { kind: "invalid"; check: string }
  | { kind: "paired"; root: string; entry: string; version: string };
const invalid = (check: string): Pair => ({ kind: "invalid", check });

function layout(image: string) {
  // ponytail: follows the suite layout on disk until agent-suite#220 publishes its versioned fixture.
  return /^(.*)\/pkgs\/amem\/([^/]+)\/compiled\/(?:[^/]+\/)*amem$/.exec(image);
}

/** Only the canonical running image selects a store, even while current is changing. */
export function resolveCompiledPair(executable: string, version: string): Pair {
  let check = "executable path";
  try {
    const image = realPath(executable);
    const match = layout(image);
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

/** D5 trusts the same private store as D2. A replacement during inspection invalidates the observation. */
export function pairedWriter(pid: number, start: string, deadline: number, identity = processImageIdentity) {
  try {
    if (!start || performance.now() >= deadline) return;
    const live = identity(pid, deadline);
    if (!live || live.start !== start) return;
    const image = realPath(live.path), version = layout(image)?.[2];
    if (!version) return;
    const stat = () => lstatSync(image, { bigint: true });
    const first = stat();
    if (!first.isFile() || first.dev !== live.dev || first.ino !== live.ino) return;
    const pair = resolveCompiledPair(image, version);
    if (pair.kind !== "paired") return;
    const unchanged = () => {
      const now = stat();
      return now.dev === first.dev && now.ino === first.ino && now.size === first.size && now.ctimeNs === first.ctimeNs;
    };
    const timeout = Math.min(500, Math.floor(deadline - performance.now()));
    if (timeout <= 0 || !unchanged()) return;
    const result = spawnSync(image, ["--version"], { env: memorySubprocessEnv(), stdio: ["ignore", "pipe", "pipe"],
      timeout, killSignal: "SIGKILL", maxBuffer: 1024, encoding: "utf8" });
    if (!unchanged() || result.error || result.status !== 0 || result.stderr || result.stdout !== "amem " + version + "\n") return;
    const after = identity(pid, deadline);
    if (after && after.start === start && after.dev === live.dev && after.ino === live.ino
      && after.path === live.path && unchanged() && performance.now() < deadline) return pair;
  } catch { /* Fail closed on a lost path, unavailable probe or unreadable image. */ }
}
