import { createPrivateKey, sign } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { realPath } from "./platform.ts";
import { remotePurgeRefusal as refuse } from "./purge-remote-refusal.ts";

export interface DeletionAppDescriptor { appId: number; installationId: number; pem: string }
export interface DeletionRepository { repository: string; repositoryId: number }
export type DeletionAppHttp = (url: string, options: { method: "GET" | "POST" | "DELETE"; headers: Record<string, string>; body?: string }) => Promise<unknown>;
const invalid = (): never => { throw refuse("deletion descriptor"); };
const validId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const contentsOnly = (value: Record<string, unknown>) => value.contents === "write"
  && (value.metadata === undefined || value.metadata === "read")
  && Object.keys(value).every(name => name === "metadata" || name === "contents");
const tokenPattern = /^[A-Za-z0-9_=-]{20,512}$/;

function privateFile(file: string, home: string, limit?: number): Buffer | undefined {
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(file) || resolve(file) !== file || realPath(file) !== file) return invalid();
  const inside = relative(home, file);
  if (!inside || (!inside.startsWith(".." + sep) && inside !== ".." && !isAbsolute(inside))) return invalid();
  const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  for (let dir = dirname(file);; dir = dirname(dir)) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== uid) || ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && (stat.mode & 0o1000) !== 0))
      || (dir === dirname(file) && (stat.uid !== uid || (stat.mode & 0o077) !== 0))
      || present(resolve(dir, ".git")) || (present(resolve(dir, "HEAD")) && present(resolve(dir, "objects")))) return invalid();
    if (dirname(dir) === dir) break;
  }
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile() || before.uid !== BigInt(uid) || before.nlink !== 1n || (before.mode & 0o077n) !== 0n) return invalid();
  if (limit === undefined) return;
  if (before.size < 1n || before.size > BigInt(limit)) return invalid();
  const stamp = (stat: typeof before) => [stat.dev, stat.ino, stat.uid, stat.nlink, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (stamp(fstatSync(fd, { bigint: true })) !== stamp(before)) return invalid();
    const bytes = Buffer.alloc(Number(before.size));
    for (let at = 0; at < bytes.length;) {
      const count = readSync(fd, bytes, at, bytes.length - at, at);
      if (!count) return invalid();
      at += count;
    }
    if (stamp(fstatSync(fd, { bigint: true })) !== stamp(before) || stamp(lstatSync(file, { bigint: true })) !== stamp(before)) return invalid();
    return bytes;
  } finally { closeSync(fd); }
}

export function readPurgeDeletionDescriptor(file: string, home: string): DeletionAppDescriptor {
  try {
    const bytes = privateFile(file, home, 4096)!;
    const row = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    if (Object.keys(row).sort().join(",") !== "appId,installationId,pem" || !validId(row.appId)
      || !validId(row.installationId) || typeof row.pem !== "string") return invalid();
    privateFile(row.pem, home);
    return { appId: row.appId, installationId: row.installationId, pem: row.pem };
  } catch { return invalid(); }
}

export async function withPurgeDeletionToken<T>(descriptor: DeletionAppDescriptor, home: string, repository: DeletionRepository,
  http: DeletionAppHttp, run: (token: string) => Promise<T>): Promise<T> {
  const api = async (path: string, token: string, method: "GET" | "POST" | "DELETE" = "GET", body?: string) => {
    return http(`https://api.github.com${path}`, { method, headers: {
      Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json",
    }, ...(body === undefined ? {} : { body }) });
  };
  let token: string | undefined;
  try {
    try {
      const bytes = privateFile(descriptor.pem, home, 16 * 1024)!;
      let jwt: string;
      try {
        const key = createPrivateKey(bytes);
        if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) return invalid();
        const now = Math.floor(Date.now() / 1000), payload = { iat: now - 60, exp: now + 540, iss: String(descriptor.appId) };
        const input = `${Buffer.from('{"alg":"RS256","typ":"JWT"}').toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
        jwt = `${input}.${sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")}`;
      } finally { bytes.fill(0); }
      const app = object(await api("/app", jwt));
      const installationPath = `/app/installations/${descriptor.installationId}`;
      const installation = object(await api(installationPath, jwt));
      const permissions = object(installation.permissions);
      if (app.id !== descriptor.appId || app.public !== false || installation.id !== descriptor.installationId
        || installation.app_id !== descriptor.appId || installation.suspended_at !== null || installation.repository_selection !== "selected"
        || !contentsOnly(permissions)
        || !Array.isArray(installation.events) || installation.events.length !== 0) throw refuse("deletion credential");
      const minted = object(await api(`${installationPath}/access_tokens`, jwt, "POST", JSON.stringify({
        repository_ids: [repository.repositoryId], permissions: { contents: "write" },
      })));
      if (typeof minted.token !== "string" || !tokenPattern.test(minted.token)) throw refuse("deletion credential");
      token = minted.token;
      const expires = typeof minted.expires_at === "string" ? Date.parse(minted.expires_at) : NaN;
      if (!Number.isFinite(expires) || expires <= Date.now() || expires > Date.now() + 61 * 60_000) throw refuse("deletion credential");
      const scope = object(await api("/installation/repositories?per_page=2", token));
      const repos = Array.isArray(scope.repositories) ? scope.repositories : [];
      const repo = object(repos[0]), access = object(minted.permissions);
      if (scope.total_count !== 1 || repos.length !== 1 || repo.private !== true || repo.id !== repository.repositoryId
        || typeof repo.full_name !== "string" || repo.full_name.toLowerCase() !== repository.repository
        || !contentsOnly(access)) throw refuse("deletion credential");
    } catch { throw refuse("deletion credential"); }
    return await run(token);
  } finally {
    if (token) {
      try { await api("/installation/token", token, "DELETE"); }
      catch { throw refuse("deletion revoke"); }
    }
  }
}
