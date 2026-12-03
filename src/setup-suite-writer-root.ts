import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { installVersion } from "./memory/formats-raise.ts";
import { realPath } from "./memory/platform.ts";
import { jcodeHookCommands } from "./setup-jcode.ts";
import { mcpRecord, piExtensionCommand, setupCommandTokens, setupHookCommands, type ConfigImage } from "./setup-owned.ts";
import { resolveSetupPaths, type SetupEnvironment } from "./setup-paths.ts";
import { readSuiteConfigImage, suiteAmemRoot, suiteAmemShim, suiteHookEntry } from "./setup-suite-wiring.ts";
import { SETUP_CONFIG_BYTES } from "./setup-toml.ts";
import type { Receipt } from "./setup-writer-roots.ts";

const imageText = (image: ConfigImage) => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(image.bytes ?? "", "base64"));
const looksLikeAmem = (command: string) => /(?:^|[^a-z0-9])amem(?:[^a-z0-9]|$)|agent-mem/i.test(command);
const shellWord = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
const hookSignature = (event: string, args: string[]) => JSON.stringify([event, ...args.slice(3)]);

function hooksFollowSuite(receipt: Receipt, images: ConfigImage[], root: string, recordedEntry: string): boolean {
  const { target, changes } = receipt;
  if (target === "agy" || target === "opencode") return true;
  const index = target === "qwen" || target === "gemini" ? 0 : 1;
  const image = images[index]!;
  if (image.bytes === null) return false;
  const after = changes[index]?.after;
  const followsRoot = (entry: string) =>
    suiteHookEntry(entry, join(root, "bin/amem.js")) || suiteHookEntry(entry, join(root, "src/cli.ts"));
  if (target === "pi") {
    const command = piExtensionCommand(image), args = command && setupCommandTokens(command);
    const entry = args && args[2];
    const prior = after && piExtensionCommand(after), priorArgs = prior && setupCommandTokens(prior);
    const bun = args && args[0], priorBun = priorArgs && priorArgs[0];
    return !!entry && !!bun && isAbsolute(bun) && !!priorBun && !!after && followsRoot(entry)
      && imageText(image).replace(JSON.stringify(bun), JSON.stringify(priorBun))
        .replace(JSON.stringify(entry), JSON.stringify(recordedEntry)) === imageText(after);
  }
  if (target === "codex") {
    const config = Bun.TOML.parse(imageText(images[0]!)) as { hooks?: Record<string, unknown> };
    // Other hook tables are outside the setup-managed hooks.json surface.
    if (config.hooks && Object.keys(config.hooks).some(key => key !== "state")) return false;
  }
  const read = target === "jcode" ? jcodeHookCommands : (value: ConfigImage) => setupHookCommands(target, value);
  const expected = new Set<string>();
  for (const { event, command } of after ? read(after) : []) {
    if (!looksLikeAmem(command)) continue;
    const args = setupCommandTokens(command);
    if (!args || args[2] !== recordedEntry) return false;
    expected.add(hookSignature(event, args));
  }
  for (const { event, command } of read(image)) {
    if (!looksLikeAmem(command)) continue;
    const args = setupCommandTokens(command);
    if (!args || !args[0] || !isAbsolute(args[0]) || args[1] !== "--smol" || !args[2]
      || !followsRoot(args[2])
      || !["hook", "ingest"].includes(args[3] ?? "")
      || !args.slice(3).every(arg => /^[a-zA-Z0-9_-]+$/.test(arg))) return false;
    // Setup and suite emit literal shell words. Refuse interpolation or shell operators.
    const words = args.map(arg => /^[a-zA-Z0-9_./@-]+$/.test(arg) ? [arg, shellWord(arg)] : [shellWord(arg)]);
    let tail = command.trim();
    for (const spellings of words) {
      const word = spellings.find(value => tail === value || tail.startsWith(value + " "));
      if (!word) return false;
      tail = tail.slice(word.length).trimStart();
    }
    if (tail) return false;
    expected.delete(hookSignature(event, args));
  }
  return expected.size === 0;
}

/** Replace the receipt root only when every live surface (MCP and every amem hook) positively
 * resolves to the same suite root. Mixed, unreadable, unrecognized or over-budget wiring keeps the receipt required. */
export function resolveSuiteWriterRoot(receipt: Receipt, receiptName: string, recordedEntry: string, env: SetupEnvironment,
  budget: { remaining: number }): string | undefined {
  try {
    const { target, changes } = receipt;
    let workspace: string | undefined;
    if (target === "agy") {
      workspace = dirname(dirname(changes[0]!.path));
      if (realPath(workspace) !== workspace
        || receiptName !== `agy-${createHash("sha256").update(JSON.stringify(workspace)).digest("hex")}.json`) return;
    }
    const resolved = resolveSetupPaths(env, undefined, workspace), paths = resolved.paths[target];
    if (!changes.every((change, index) => change.path === paths[index])) return;
    const read = (path: string) => readSuiteConfigImage(path, SETUP_CONFIG_BYTES, budget);
    const verify = (files: string[]) => {
      const mcp = read(files[0]!);
      if (!mcp) return;
      const record = mcpRecord(target, mcp);
      const shim = suiteAmemShim(record, target);
      if (!shim || (record as { enabled?: unknown }).enabled === false) return;
      const root = suiteAmemRoot(shim, env, installVersion, true);
      if (!root || !lstatSync(join(root, "bin/amem.js"), { throwIfNoEntry: false })?.isFile()) return;
      const images = [mcp, ...files.slice(1).map(read)];
      return images.every(image => image !== undefined) && hooksFollowSuite(receipt, images, root, recordedEntry) ? root : undefined;
    };
    const root = verify(paths);
    if (root && (!resolved.redirects.some(row => row.target === target) || verify(resolved.legacyPaths[target]) === root)) return root;
  } catch { /* The receipt remains required when live wiring cannot be proven. */ }
}
