const tokenHelp = "run amem purge remote with a repository administration token, for example GH_TOKEN=$(gh auth token)";
const previewHelp = "reconcile the remote and run amem purge remote --out with a new plan file";
const messages = {
  "token absent": `Remote purge refused (token absent); ${tokenHelp}.`,
  "private repository unverified": `Remote purge refused (private repository unverified); ${tokenHelp}.`,
  "fence bypass evidence unavailable": `Remote purge refused (fence bypass evidence unavailable); ${tokenHelp}.`,
  "fence mismatch": `Remote purge refused (fence mismatch); ${tokenHelp} and verify the active rulesets.`,
  "coverage or policy unverified": `Remote purge refused (coverage or policy unverified); ${previewHelp}.`,
  "approved inputs changed": `Remote purge refused (approved inputs changed); ${previewHelp}.`,
  "ref changed": `Remote purge refused (ref changed); ${previewHelp}.`,
  "read-back unavailable": "Remote purge refused (read-back unavailable); rerun amem purge remote --confirm --plan with the same saved plan.",
  /* refusal-by-design: world-action the platform does not provide the required exact proof. */
  /* refusal-by-design: world-action unsupported history needs the person-directed remote move. */
  "unsupported history": "Remote purge unreached (unsupported remote history); use the manual move in docs/purge.md.",
  "unsupported remote": "Remote purge unreached (unsupported remote); leave the predecessor refs in place and use the manual move in docs/purge.md.",
  /* refusal-by-design: world-action older local receipts do not identify the predecessor. */
  "predecessor unavailable": "Remote purge refused (verified predecessor evidence unavailable); use the manual remote move in docs/purge.md.",
  "local proof unavailable": "Remote purge lacks verified local cut or retained predecessor evidence; use amem doctor and review the manual move in docs/purge.md.",
} as const;
const rendered = new WeakMap<Error, string>();

export function remotePurgeRefusal(cause: keyof typeof messages): Error {
  const message = messages[cause], error = new Error(message);
  rendered.set(error, message);
  return error;
}

/** Only minted, fixed strings may leave the marked-session administrative mask. */
export function remotePurgeRefusalForMarkedSession(error: unknown): Error | undefined {
  const message = error !== null && typeof error === "object" ? rendered.get(error as Error) : undefined;
  return message === undefined ? undefined : new Error(message);
}
