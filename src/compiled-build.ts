declare const AMEM_JIT_WORKER: string[];

/** Bun's executable filesystem and the setup-built hook image share compiled code. */
export function compiledBuild(): boolean {
  return import.meta.dir.startsWith("/$bunfs/") || typeof AMEM_JIT_WORKER !== "undefined";
}

export const RELEASE_NPM_REMEDY = "Run from the npm install (bun <root>/bin/amem.js) with the same command arguments.";
