import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Only tests provision a helper. Each synthetic home gets its own executable.
export function buildRevisionHelper(home: string): string {
  const file = join(home, "amem-curated-revision-v1");
  const build = spawnSync("/usr/bin/clang", ["-std=c11", "-D_DARWIN_C_SOURCE", "-O2", "-Wall", "-Wextra", "-Werror",
    join(import.meta.dir, "../../bin/amem-curated-revision-darwin.c"), "-o", file], { encoding: "utf8" });
  if (build.status !== 0) throw build.error ?? Error(build.stderr);
  chmodSync(file, 0o500);
  // Separate the OS's first launch assessment of the freshly linked binary from
  // the reader's 100 ms deadline. Missing descriptors must fail without output.
  const invalid = spawnSync(file, ["1"], { env: {}, cwd: "/", timeout: 10000 });
  if (invalid.status !== 1 || invalid.stdout.length) throw invalid.error ?? Error("expected missing-fd refusal");
  return file;
}

// Replay one valid input with insignificant JSON whitespace. Cross 32 MiB without
// creating a large WAL, growing the metadata fold, or depending on the row limit.
export function growCuratedSegment(dir: string, machine: string): string {
  const segment = join(dir, "log", machine + ".jsonl");
  const line = readFileSync(segment, "utf8").split("\n")[0]!;
  appendFileSync(segment, (" ".repeat(65536) + line + "\n").repeat(513));
  return segment;
}
