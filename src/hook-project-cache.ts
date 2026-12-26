import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { basename, join } from "node:path";
import { readHookProjectBinding, unchangedCacheEntry } from "./hook-project.ts";

const CACHE_CWDS = 128;
const TEMP_NAME = /^\.[a-f0-9]{64}-[a-f0-9]{24}$/;
function sameDirectory(dir: string, before: Stats): boolean {
  const current = lstatSync(dir);
  return current.isDirectory() && current.dev === before.dev && current.ino === before.ino
    && current.uid === process.getuid?.() && !(current.mode & 0o077);
}

// Count every occupied slot, including an in-flight publisher. Doctor never requests cleanup.
function cacheNames(dir: string, hasTime: () => boolean, cleanup?: Stats): string[] | undefined {
  const scan = opendirSync(dir), names: string[] = [];
  try {
    for (let i = 0; i < CACHE_CWDS * 2; i++) {
      if (!hasTime()) return undefined;
      const entry = scan.readSync();
      if (!entry) return names;
      if (cleanup && TEMP_NAME.test(entry.name)) {
        const file = join(dir, entry.name), stat = lstatSync(file, { throwIfNoEntry: false });
        if (stat?.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && Date.now() - stat.mtimeMs >= 60_000
          && sameDirectory(dir, cleanup) && unchangedCacheEntry(file, stat) && hasTime()) {
          unlinkSync(file);
          continue;
        }
      }
      names.push(entry.name);
    }
    return cleanup ? undefined : names;
  } finally { scan.closeSync(); }
}

// A non-maintaining miss and the post-reservation check only need a count.
function fits(dir: string, limit: number, hasTime: () => boolean): boolean {
  const scan = opendirSync(dir);
  try {
    for (let i = 0; i <= limit && hasTime(); i++) if (!scan.readSync()) return true;
    return false;
  } finally { scan.closeSync(); }
}

function inspectBindings(dir: string, names: string[], hasTime: () => boolean) {
  let victim: { file: string; stat: Stats; missing: boolean } | undefined;
  let missingCwds = 0, complete = names.length <= CACHE_CWDS;
  for (const name of names.slice(0, CACHE_CWDS)) {
    if (!hasTime()) return { complete: false, missingCwds };
    if (TEMP_NAME.test(name)) continue;
    const file = join(dir, name);
    const binding = /^[a-f0-9]{64}\.json$/.test(name) && readHookProjectBinding(file);
    if (!binding) { complete = false; continue; }
    if (!hasTime()) return { complete: false, missingCwds };
    let missing = false;
    try { lstatSync(binding.value.cwd); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") { complete = false; continue; }
      missing = true;
      missingCwds++;
    }
    const { stat } = binding;
    if (!victim || (missing && !victim.missing) || (missing === victim.missing &&
      (stat.mtimeMs < victim.stat.mtimeMs || (stat.mtimeMs === victim.stat.mtimeMs && file < victim.file)))) {
      victim = { file, stat, missing };
    }
  }
  return { complete, missingCwds, victim };
}

/** Undefined means absent. Null means the directory cannot be inspected safely. */
export function readHookProjectCacheStatus(base: string) {
  const dir = join(base, "hook-project"), stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!sameDirectory(dir, stat)) return null;
  const names = cacheNames(dir, () => true);
  if (!names) return null;
  const { missingCwds, complete } = inspectBindings(dir, names, () => true);
  return { entries: names.length, limit: CACHE_CWDS, atCapacity: names.length >= CACHE_CWDS, missingCwds,
    complete: complete && unchangedCacheEntry(dir, stat) };
}

/** #1232: true only when time alone stopped publication. Every other refusal returns false or throws. */
export function publish(dir: string, file: string, text: string, maintain: boolean, timeRemaining: () => number): boolean {
  // Leave the worker time for handoff even when every slot needs inspection.
  let late = false;
  store(dir, file, text, maintain, () => !(late ||= !(timeRemaining() > 5)));
  return late;
}

function store(dir: string, file: string, text: string, maintain: boolean, hasTime: () => boolean): void {
  if (!hasTime()) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) return;
  if (stat.mode & 0o077) chmodSync(dir, 0o700);
  const prior = lstatSync(file, { throwIfNoEntry: false });
  // A refresh also replaces a name. Never overwrite a link or an unrelated file.
  if (prior && !readHookProjectBinding(file)) return;
  if (maintain) {
    const names = cacheNames(dir, hasTime, stat);
    if (!names) return;
    if (!prior && names.length >= CACHE_CWDS) {
      if (names.length !== CACHE_CWDS) return;
      const { complete, victim } = inspectBindings(dir, names, hasTime);
      if (!complete || !victim || !hasTime() || !sameDirectory(dir, stat)
        || !unchangedCacheEntry(victim.file, victim.stat) || !hasTime()) return;
      unlinkSync(victim.file);
    }
  } else if (!prior && !fits(dir, CACHE_CWDS - 1, hasTime)) return;
  if (!hasTime() || !sameDirectory(dir, stat)) return;
  const temporary = join(dir, `.${basename(file, ".json")}-${randomBytes(12).toString("hex")}`);
  const fd = openSync(temporary, "wx", 0o600);
  let published = false;
  try {
    writeFileSync(fd, text);
    // Recount after reserving our slot. A competing writer can have taken the vacancy.
    if (!prior && !fits(dir, CACHE_CWDS, hasTime)) return;
    if (!hasTime() || !sameDirectory(dir, stat) || !unchangedCacheEntry(temporary, fstatSync(fd))) return;
    if (prior ? !unchangedCacheEntry(file, prior) : lstatSync(file, { throwIfNoEntry: false })) return;
    renameSync(temporary, file);
    published = true;
  } finally {
    try {
      if (!published && sameDirectory(dir, stat) && unchangedCacheEntry(temporary, fstatSync(fd))) unlinkSync(temporary);
    } finally { closeSync(fd); }
  }
}
