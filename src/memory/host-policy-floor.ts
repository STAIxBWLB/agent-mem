import { policyVersionReader } from "./config.ts";
import { createStandalonePolicy, memoryPolicySnapshot, type MemoryPolicy, type StandalonePolicyOptions } from "./policy.ts";

type PolicyCause = "home-policy-unavailable" | "home-policy-changed";

export class HostPolicyFloorError extends Error {
  constructor(readonly code: PolicyCause) {
    super(code === "home-policy-unavailable"
      ? "Memory read refused [cause: home-policy-unavailable]: the configured policy could not be loaded. Run amem doctor."
      : "Memory read refused [cause: home-policy-changed]: the configured policy changed during screening. Run amem doctor before retrying.");
    this.name = "HostPolicyFloorError";
  }
}

/** Load the machine policy for the bound home before exposing any value to a caller's policy. */
export function bindHostPolicyFloor(home: string, host?: MemoryPolicy, withholdHostFailure = false) {
  const version = policyVersionReader(() => home);
  const read = (): string => {
    try { return version(); } catch { throw new HostPolicyFloorError("home-policy-unavailable"); }
  };
  const initial = read();
  let policy: ReturnType<typeof createStandalonePolicy>;
  try { policy = createStandalonePolicy(JSON.parse(initial) as StandalonePolicyOptions); }
  catch { throw new HostPolicyFloorError("home-policy-unavailable"); }
  const assertCurrent = (): void => {
    if (read() !== initial) throw new HostPolicyFloorError("home-policy-changed");
  };
  return {
    assertCurrent,
    async screen(value: unknown): Promise<boolean> {
      assertCurrent();
      if (!policy.screenStandalone(value)) return false;
      if (host === undefined) return true;
      const snapshot = memoryPolicySnapshot(value);
      if (snapshot === undefined) return false;
      try { return await host.screen(snapshot) === true; }
      catch (error) { if (!withholdHostFailure) throw error; return false; }
      finally { assertCurrent(); }
    },
  };
}
