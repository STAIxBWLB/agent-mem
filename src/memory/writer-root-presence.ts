import { lstatSync, opendirSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { realPath } from "./platform.ts";

/**
 * A removed writer may be carried as sealed inventory evidence only when lstat of its exact canonical path returns ENOENT
 * and the nearest existing ancestor is a readable, canonical real directory. ENOTDIR, symlinks (including dangling leaf
 * links), permission failures and malformed parent chains are not absence proof.
 */
export function isProvenRemovedWriterRoot(root: string): boolean {
  if (!isAbsolute(root) || resolve(root) !== root) return false;
  try {
    lstatSync(root);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  let ancestor = dirname(root);
  for (;;) {
    let stat: ReturnType<typeof lstatSync>;
    try { stat = lstatSync(ancestor); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      const parent = dirname(ancestor);
      if (parent === ancestor) return false;
      ancestor = parent;
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    try {
      if (realPath(ancestor) !== ancestor) return false;
      const directory = opendirSync(ancestor);
      directory.closeSync();
      return true;
    } catch { return false; }
  }
}
