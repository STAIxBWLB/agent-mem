import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryGitArgv, memoryGitEnv } from "./platform.ts";
import type { PlacementGitObjects } from "./sync-placement-git.ts";

const unavailable = (): never => {
  throw new Error("Remote purge Git transport is unavailable; reconcile the remote and run amem purge remote --out with a fresh plan file.");
};

export function ordinaryPurgeGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const safe = memoryGitEnv(env, { repositoryIsolation: true });
  delete safe.GH_TOKEN;
  delete safe.GITHUB_TOKEN;
  for (const name of Object.keys(safe)) {
    if (name.startsWith("GIT_TRACE") || name === "GIT_CURL_VERBOSE" || name === "GH_DEBUG") delete safe[name];
  }
  // Credentials go through the normal helper. Ambient Git endpoint/header overrides are not inherited.
  delete safe.GIT_CONFIG;
  delete safe.GIT_CONFIG_GLOBAL;
  delete safe.GIT_CONFIG_SYSTEM;
  return safe;
}

export function purgeRemoteGit(remote: string, env = process.env, fixture = false) {
  const git = (dir: string, args: string[], input?: Buffer): string => {
    const command = memoryGitArgv(["-C", dir, "-c", "http.followRedirects=false", "-c", "remote.pushDefault=",
      ...(fixture ? ["-c", "protocol.file.allow=always"] : []), ...args], { credentials: true });
    const result = spawnSync(command[0]!, command.slice(1), { env: ordinaryPurgeGitEnv(env), input, encoding: "utf8",
      timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 256 * 1024 });
    if (result.status !== 0 || result.error) return unavailable();
    return result.stdout.trim();
  };
  const heads = (patterns: string[]) => {
    if (git(tmpdir(), ["ls-remote", "--get-url", "--", remote]) !== remote) return unavailable();
    const output = git(tmpdir(), ["ls-remote", "--refs", "--", remote, ...patterns]), refs = new Map<string, string>();
    for (const line of output ? output.split("\n") : []) {
      const row = /^([a-f0-9]{40})\t(refs\/heads\/[A-Za-z0-9._/-]+)$/.exec(line);
      if (!row || refs.has(row[2]!)) return unavailable();
      refs.set(row[2]!, row[1]!);
    }
    return refs;
  };
  return {
    async peerAdvertisement() {
      return heads(["refs/heads/amem/u", "refs/heads/amem/p/*", "refs/heads/amem-purge/*", "refs/heads/amem-next/*"]);
    },
    async fetchPeerObjects<T>(ids: readonly string[], read: (dir: string) => Promise<T>): Promise<T> {
      if (!ids.length || ids.length > 528 || ids.some(id => !/^[a-f0-9]{40}$/.test(id))) return unavailable();
      const dir = mkdtempSync(join(tmpdir(), "amem-peer-proof-"));
      try {
        git(dir, ["init", "--bare", "--object-format=sha1", "--template="]);
        if (git(dir, ["ls-remote", "--get-url", "--", remote]) !== remote) return unavailable();
        git(dir, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--refmap=", "--", remote, ...ids]);
        return await read(dir);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
    async predecessorHeads(generation?: string) {
      if (generation !== undefined && !/^[a-f0-9]{32}$/.test(generation)) return unavailable();
      const result = heads(generation
        ? [`refs/heads/amem-next/${generation}/u`, `refs/heads/amem-next/${generation}/p/*`]
        : ["refs/heads/amem/u", "refs/heads/amem/p/*"]);
      const prefix = generation ? `refs/heads/amem-next/${generation}/` : "refs/heads/amem/";
      if ([...result.keys()].some(ref => generation
        ? !new RegExp(`^refs/heads/amem-next/${generation}/(?:u|p/[a-f0-9]{64})$`).test(ref)
        : ref !== "refs/heads/amem/u" && !/^refs\/heads\/amem\/p\/[a-f0-9]{16}$/.test(ref))) return unavailable();
      if (!generation && [...result.keys()].some(ref => !ref.startsWith(prefix))) return unavailable();
      return result;
    },
    async readRef(ref: string) {
      const result = heads([ref]);
      if ([...result.keys()].some(key => key !== ref)) return unavailable();
      return result.get(ref);
    },
    async publish(ref: string, root: PlacementGitObjects) {
      if (!/^refs\/heads\/(?:amem-next|amem-purge)\/[a-z0-9/]+$/.test(ref)) return unavailable();
      const dir = mkdtempSync(join(tmpdir(), "amem-remote-purge-"));
      try {
        git(dir, ["init", "--bare", "--object-format=sha1", "--template="]);
        git(dir, ["remote", "add", "origin", remote]);
        if (git(dir, ["remote", "get-url", "--push", "--all", "origin"]) !== remote) return unavailable();
        for (const entry of root.objects) {
          const oid = git(dir, ["hash-object", "-w", "-t", entry.type, "--stdin"], entry.bytes);
          if (oid !== entry.oid) return unavailable();
        }
        git(dir, ["push", "--no-verify", "--no-follow-tags", "origin", `${root.commit}:${ref}`]);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  };
}

/** The only App-authenticated Git operation. Credentials never enter argv or disk. */
export async function deleteExactPurgeHeads(remote: string, token: string, heads: readonly { ref: string; oid: string }[], fixture = false, predecessorGeneration?: string): Promise<void> {
  const allowed = predecessorGeneration === undefined
    ? (ref: string) => /^refs\/heads\/amem\/(?:u|p\/[a-f0-9]{16})$/.test(ref)
    : (ref: string) => /^[a-f0-9]{32}$/.test(predecessorGeneration)
      && ref.startsWith(`refs/heads/amem-next/${predecessorGeneration}/`)
      && new RegExp(`^refs/heads/amem-next/${predecessorGeneration}/(?:u|p/[a-f0-9]{64})$`).test(ref);
  if (!heads.length || heads.length > 256 || !heads.every(({ ref, oid }) =>
    allowed(ref) && /^[a-f0-9]{40}$/.test(oid))
    || new Set(heads.map(head => head.ref)).size !== heads.length
    || !/^[A-Za-z0-9_=-]{20,512}$/.test(token)
    || !(fixture || /^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+\.git$/.test(remote))) return unavailable();
  const dir = mkdtempSync(join(tmpdir(), "amem-purge-delete-"));
  try {
    const env = memoryGitEnv({ PATH: process.env.PATH }, { repositoryIsolation: true, readOnlyDiagnostic: true });
    const git = (args: string[], commandEnv = env) => {
      const command = memoryGitArgv(["-C", dir, ...(fixture ? ["-c", "protocol.file.allow=always"] : []), ...args]);
      const result = spawnSync(command[0]!, command.slice(1), { env: commandEnv, stdio: "ignore", timeout: 30_000, killSignal: "SIGKILL" });
      if (result.status !== 0 || result.error) return unavailable();
    };
    git(["init", "--bare", "--object-format=sha1", "--template="]);
    const authorization = Buffer.from(`x-access-token:${token}`).toString("base64");
    git(["-c", "http.followRedirects=false", "-c", "credential.helper=", "push", "--atomic", "--no-verify", "--no-follow-tags",
      ...heads.map(head => `--force-with-lease=${head.ref}:${head.oid}`), "--", remote, ...heads.map(head => `:${head.ref}`)], fixture ? env : {
      ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${remote}.extraHeader`, GIT_CONFIG_VALUE_0: `Authorization: Basic ${authorization}`,
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
