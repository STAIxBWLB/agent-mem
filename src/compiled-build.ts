declare const AMEM_JIT_WORKER: string[];

/** Bun's executable filesystem and the setup-built hook image share compiled code. */
export function compiledBuild(): boolean {
  return import.meta.dir.startsWith("/$bunfs/") || typeof AMEM_JIT_WORKER !== "undefined";
}

declare const AMEM_VERSION: string;
const npmPackage = typeof AMEM_VERSION === "string" ? `@staix/agent-mem@${AMEM_VERSION}` : "@staix/agent-mem";
export function npmRemedy(command: string): string {
  return `Install ${npmPackage} and use its npm entry to run ${command} with the same arguments.`;
}
export const RELEASE_NPM_REMEDY = npmRemedy("amem");
