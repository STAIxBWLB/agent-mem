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

/** Normalize output flags for dispatch only. A paired npm entry receives the original argv. */
export function commandFirst(argv: readonly string[]): readonly string[] {
  let offset = 0;
  while (offset < argv.length) {
    const token = argv[offset]!;
    if (token === "--ascii" || token.startsWith("--color=")) offset++;
    else if (token === "--color" && argv[offset + 1] !== undefined && !argv[offset + 1]!.startsWith("--")) offset += 2;
    else break;
  }
  const command = argv[offset];
  return offset && command !== undefined && (command === "--version" || !command.startsWith("--"))
    ? [...argv.slice(offset), ...argv.slice(0, offset)] : argv;
}
