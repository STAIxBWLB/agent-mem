import { writeSync } from "node:fs";
import { withProfileLock } from "../../src/memory/generation.ts";
import { activateSyncPlacement } from "../../src/memory/sync-placement-activation.ts";
import { applyRealmAdmission } from "../../src/memory/sync-placement-realm-admission.ts";
import { activationOwnRoot } from "./sync-placement-activation.ts";

// Only a test-created home. Leave the real lock bytes behind for a separate reader.
const [home, project, point] = process.argv.slice(2);
if (!home || !project || !point || process.env.AMEM_HOME !== home) throw Error("missing admission fixture");
function crash(): never {
  writeSync(1, point + "\n");
  process.kill(process.pid, "SIGKILL");
  throw Error("fixture did not exit");
}
if (point === "first-renewal-before-intent") {
  // Authorization runs inside the renewal fences, before even the staging file is created.
  await activateSyncPlacement({ memoryDir: home, mode: "apply", ownRoot: activationOwnRoot,
    writerRoots: [activationOwnRoot], authorize: crash });
} else if (point === "after-intent") {
  await applyRealmAdmission(home, project, { mode: "apply", checkpoint(stage) { if (stage === point) crash(); } });
} else if (point === "before-intent" || point === "after-cleanup") {
  // Reproduce the lock-only intervals before taking, or after releasing, the inner fences.
  if (point === "after-cleanup") await applyRealmAdmission(home, project, { mode: "apply" });
  await withProfileLock(home, crash, { operation: "admit" });
}
throw Error("missing admission checkpoint");
