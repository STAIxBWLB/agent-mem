import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { hookGitBinary } from "./hook-git.ts";
import { hookCaptureScope } from "./hook-spool.ts";
import { canonicalPath, realPath } from "./memory/platform.ts";

/** One-invocation parent/child transport, not an authentication token or a reusable cache. */
export interface HookProjectReceipt { cwd: string; base: string; scope: string; validity?: string; binary: string; project: string }
export interface HookProjectBindingOptions { cwd: string; base: string; scope?: string; timeRemaining: () => number; env?: NodeJS.ProcessEnv }

/** Bind both the resolver and the receipt to the same filesystem and Git identity. */
export function prepareHookProjectBinding(options: HookProjectBindingOptions) {
  const checkDeadline = () => {
    const remaining = options.timeRemaining();
    if (!Number.isFinite(remaining) || remaining <= 0) throw new Error("project deadline");
  };
  checkDeadline();
  const cwd = realPath(options.cwd), base = canonicalPath(options.base), binary = hookGitBinary(options.env);
  const scope = options.scope;
  if (scope !== undefined && (!scope || hookCaptureScope(cwd, base) !== scope)) throw new Error("project scope changed");
  const cwdStat = lstatSync(cwd);
  const prefixConfig = join(dirname(dirname(binary.file)), "etc", "gitconfig");
  // Unknown semantic scope cannot certify a reusable identity, but native Git can still
  // resolve the current project for a read-only brief. Never read or publish cache in this case.
  const validity = scope === undefined ? undefined : hookCaptureScope(cwd, base, true, prefixConfig);
  const verifyBinary = () => {
    checkDeadline();
    const currentBinary = hookGitBinary(options.env);
    if (currentBinary.file !== binary.file || currentBinary.revision !== binary.revision) throw new Error("project binary changed");
    checkDeadline();
  };
  const verify = () => {
    verifyBinary();
    // A known strong binding includes every semantic field. Only the uncached,
    // unknown-validity case also needs its independent semantic scope check.
    if (scope === undefined) {
      const currentCwd = lstatSync(cwd);
      if (realPath(options.cwd) !== cwd || currentCwd.dev !== cwdStat.dev || currentCwd.ino !== cwdStat.ino) throw new Error("project cwd changed");
    } else {
      const currentValidity = hookCaptureScope(cwd, base, true, prefixConfig);
      if (currentValidity !== validity || !validity && hookCaptureScope(cwd, base) !== scope) throw new Error("project scope changed");
    }
    checkDeadline();
  };
  return { cwd, base, binary, scope, validity, checkDeadline, verifyBinary, verify };
}

/** Revalidate a fresh result delivered by our parent, without launching a native child. */
export function acceptHookProjectReceipt(value: unknown, options: HookProjectBindingOptions): string {
  const { cwd, base, binary, scope, validity, verify } = prepareHookProjectBinding(options);
  // Preserve the resolver's refusal if the derived cache namespace cannot be inspected.
  lstatSync(join(base, "hook-project"), { throwIfNoEntry: false });
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("project receipt unavailable");
  const receipt = value as HookProjectReceipt;
  if (Object.keys(receipt).some(key => !["cwd", "base", "scope", "validity", "binary", "project"].includes(key))
    || receipt.cwd !== cwd || receipt.base !== base || receipt.scope !== scope || scope === undefined
    || receipt.validity !== validity || receipt.binary !== binary.revision || typeof receipt.project !== "string"
    || !receipt.project || Buffer.byteLength(receipt.project) > 64 * 1024) throw new Error("project receipt changed");
  verify(); return receipt.project;
}
