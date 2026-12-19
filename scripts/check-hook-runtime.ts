import { deepStrictEqual } from "node:assert";
import { hookFixture } from "../test/fakes/hooks-fixture.ts";
import { callOutcome, comparableRow, runArm, type Arm, type CallResult } from "./measure-hook-aot.ts";

/** #1076. A compiled omission fails even when the JIT reference also misses its deadline. */
export function assertSeededCapture(calls: readonly CallResult[]): void {
  deepStrictEqual(calls.map(call => call.run), [-1, -2, -3, 0, 1, 2], "Keep all six seeded PreToolUse attempts in order");
  const common = { project: "project@<hex8>", paths: [] };
  const seed = comparableRow({ ...common, agent: "fixture", event: "PostToolUse", excerpt: "p3 public capture fixture", status: null, tool: null });
  const failures = [];
  for (const call of calls) {
    const event = "PreToolUse", own = comparableRow({ ...common, agent: "claude", event, tool: "Bash", status: "ok", excerpt: `echo ${call.run}\naot ${call.run}` });
    if (call.arm !== "compiled" || call.event !== event || callOutcome(call, 1) !== "complete"
      || !call.rows.includes(seed) || !call.rows.includes(own) || call.masked.stdout || call.masked.stderr)
      failures.push(call.run);
  }
  if (failures.length) throw new Error(`Incomplete compiled PreToolUse attempts: ${failures.join(", ")}`);
}

/** Use the original #1068 input and a separate seeded store on every attempt. */
export async function seededPreToolUse(arm: Arm, home: string): Promise<CallResult[]> {
  const calls: CallResult[] = [];
  for (const run of [-1, -2, -3, 0, 1, 2]) {
    const fixture = hookFixture();
    try {
      await fixture.seed();
      const call = await runArm(arm, fixture, "PreToolUse", run, home);
      calls.push(call);
      console.log(JSON.stringify({ kind: "seeded", ...call }));
    } finally { fixture.close(); }
  }
  assertSeededCapture(calls);
  return calls;
}
