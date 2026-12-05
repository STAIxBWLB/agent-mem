import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join, parse } from "node:path";
import { userInfo } from "node:os";

export const PURGE_HANDLE_HELPER_PATH = "/usr/local/libexec/amem-purge-handles";
export const PURGE_HANDLE_HELPER_TIMEOUT_MS = 20_000;
const MAX_HELPER_BYTES = 8192;
const MAX_IDENTITIES = 64;
const IDENTITY = /^[0-9]+:[0-9]+$/;
const INVALID_HELPER_FILE = Symbol("invalid purge handle helper");

const HELPER = `#!/bin/sh
set -eu
PATH=/usr/bin:/bin
export PATH
exec 2>/dev/null
if [ "$#" -lt 1 ] || [ "$#" -gt 64 ]; then
  printf 'incomplete\\n'
  exit 0
fi
for expected do
  case "$expected" in
    *:*) left=\${expected%%:*}; right=\${expected#*:} ;;
    *) printf 'incomplete\\n'; exit 0 ;;
  esac
  case "$left" in
    ''|*[!0-9]*) printf 'incomplete\\n'; exit 0 ;;
  esac
  case "$right" in
    ''|*[!0-9]*|*:* ) printf 'incomplete\\n'; exit 0 ;;
  esac
done
expected_ids="$*"
uncertain=0
processes=0
descriptors=0
for proc in /proc/[0-9]*; do
  [ -d "$proc" ] || continue
  processes=$((processes + 1))
  if [ "$processes" -gt 16384 ]; then uncertain=1; break; fi
  # A failed stat can be an fd closing. Retry one fresh directory snapshot.
  for attempt in 1 2; do
    [ -d "$proc" ] || break
    if [ ! -r "$proc/fd" ] || [ ! -x "$proc/fd" ]; then
      if [ -d "$proc" ]; then uncertain=1; fi
      break
    fi
    set -- "$proc"/fd/*
    if [ "$#" -eq 1 ] && [ "$1" = "$proc/fd/*" ]; then
      entries=$(/usr/bin/ls -A -- "$proc/fd") || entries=unknown
      [ -z "$entries" ] && break
      [ -d "$proc" ] || break
      if [ "$attempt" -eq 2 ]; then uncertain=1; fi
      continue
    fi
    descriptors=$((descriptors + $#))
    if [ "$descriptors" -gt 65536 ]; then
      printf 'incomplete\\n'
      exit 0
    fi
    complete=1
    identities=$(/usr/bin/stat -L -c '%d:%i' -- "$@") || complete=0
    count=0
    IFS='
'
    for identity in $identities; do
      count=$((count + 1))
      case " $expected_ids " in
        *" $identity "*) printf 'match\\n'; exit 0 ;;
      esac
    done
    unset IFS
    if [ "$complete" -eq 1 ] && [ "$count" -eq "$#" ]; then break; fi
    [ -d "$proc" ] || break
    if [ "$attempt" -eq 2 ]; then
      # A live process with no complete batch still leaves an evidence gap.
      uncertain=1
    fi
  done
done
if [ "$uncertain" -eq 1 ]; then
  printf 'incomplete\\n'
else
  printf 'no-match\\n'
fi
`;
const HELPER_DIGEST = createHash("sha256").update(HELPER).digest("hex");

export type LinuxHandleHelperResult = "match" | "no-match" | "incomplete";

export interface LinuxHandleHelperTestOptions {
  /** Internal test seam for a root-owned temporary helper on CI. Production callers omit this. */
  helperPath?: string;
  sudoPath?: string;
}

function helperBytes(file: string, maximum = MAX_HELPER_BYTES): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.uid !== 0n || (before.mode & 0o022n) !== 0n || (before.mode & 0o111n) === 0n || before.nlink !== 1n || before.size < 1n || before.size > BigInt(maximum)) throw INVALID_HELPER_FILE;
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw INVALID_HELPER_FILE;
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    const named = lstatSync(file, { bigint: true });
    const stamp = (stat: typeof before) => [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
    if (stamp(before) !== stamp(after) || stamp(before) !== stamp(named)) throw INVALID_HELPER_FILE;
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function trustedPath(file: string): boolean {
  const ciFixture = process.env.CI && process.env.GITHUB_ACTIONS === "true"
    && /^\/usr\/local\/amem-purge-handles-test\.[A-Za-z0-9]+\/amem-purge-handles$/.test(file);
  if (!isAbsolute(file) || file !== PURGE_HANDLE_HELPER_PATH && !ciFixture) return false;
  const root = parse(file).root;
  const rootStat = lstatSync(root, { bigint: true });
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || rootStat.uid !== 0n || (rootStat.mode & 0o022n) !== 0n) return false;
  let current = root;
  for (const part of file.slice(root.length).split("/").filter(Boolean)) {
    current = join(current, part);
    const stat = lstatSync(current, { bigint: true });
    if (stat.isSymbolicLink() || stat.uid !== 0n || (stat.mode & 0o022n) !== 0n) return false;
    if (current === file) {
      if (!stat.isFile() || stat.nlink !== 1n || (stat.mode & 0o111n) === 0n) return false;
    } else if (!stat.isDirectory()) return false;
  }
  return true;
}

export function renderPurgeHandleHelper(): string {
  return HELPER;
}

export function renderPurgeHandleHelperInstructions(username = userInfo().username): string | undefined {
  if (!/^[a-z_][a-z0-9_-]*[$]?$/i.test(username)) return undefined;
  return HELPER + "# Sudoers entry: permits only this executable without a prompt.\n"
    + `${username} ALL=(root) NOPASSWD: ${PURGE_HANDLE_HELPER_PATH}\n`;
}

/** Check owner, modes, link count, immutable file identity and the embedded helper digest. */
export function validatePurgeHandleHelper(file = PURGE_HANDLE_HELPER_PATH): boolean {
  try {
    if (!trustedPath(file)) return false;
    return createHash("sha256").update(helperBytes(file)).digest("hex") === HELPER_DIGEST;
  } catch {
    return false;
  }
}

export function parseLinuxHandleHelperOutput(stdout: string, stderr: string, status: number | null, error?: Error): LinuxHandleHelperResult {
  if (error || status !== 0 || stderr !== "") return "incomplete";
  if (stdout === "no-match\n") return "no-match";
  if (stdout === "match\n") return "match";
  return "incomplete";
}

export function runLinuxHandleHelper(ids: ReadonlySet<string>, options: LinuxHandleHelperTestOptions = {}): LinuxHandleHelperResult {
  if (process.platform !== "linux" || ids.size < 1 || ids.size > MAX_IDENTITIES
    || [...ids].some(identity => !IDENTITY.test(identity))) return "incomplete";
  const helperPath = options.helperPath ?? PURGE_HANDLE_HELPER_PATH;
  const sudoPath = options.sudoPath ?? "/usr/bin/sudo";
  if (!isAbsolute(sudoPath) || !validatePurgeHandleHelper(helperPath)) return "incomplete";
  try {
    // Recheck the entire path and digest immediately before invoking sudo.
    if (!validatePurgeHandleHelper(helperPath)) return "incomplete";
    const result = spawnSync(sudoPath, ["-n", helperPath, ...ids], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      encoding: "utf8",
      timeout: PURGE_HANDLE_HELPER_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 4096,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parseLinuxHandleHelperOutput(result.stdout ?? "", result.stderr ?? "", result.status, result.error);
  } catch {
    return "incomplete";
  }
}

/** Exact metadata identity format shared by bigint lstat and the helper's GNU stat. */
export function purgeHandleIdentity(stat: { dev: bigint; ino: bigint }): string {
  return `${stat.dev}:${stat.ino}`;
}
