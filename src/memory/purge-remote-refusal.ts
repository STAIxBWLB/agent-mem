const tokenHelp = "run amem purge remote with a repository administration token, for example GH_TOKEN=$(gh auth token)";
const previewHelp = "reconcile the remote and run amem purge remote --out with a new plan file";
const messages = {
  "retired fence unverified": "Remote purge refused (earlier retired namespace fence unverified); keep the old refs fenced and use the manual move in docs/purge.md.",
  "fence capacity": "Remote purge unreached (GitHub limit of 75 repository rulesets); keep retired fences and use the manual move in docs/purge.md.",
  "qualified predecessor proof": "Remote purge refused (qualified predecessor binding could not be verified); reconcile the prior cut or use the manual move in docs/purge.md.",
  "deletion descriptor": "Remote deletion refused (App descriptor or key could not be verified); check the private App setup in docs/purge.md and retry.",
  "deletion credential": "Remote deletion refused (App identity, permissions or token scope could not be verified); check the private App installation in docs/purge.md and retry.",
  "deletion revoke": "Remote deletion token revocation could not be confirmed; uninstall the deletion App, then follow remote read-back and teardown in docs/purge.md.",
  "deletion proof": "Remote deletion refused (local receipt, binding or successor heads could not be verified); check the published heads and use the manual move in docs/purge.md if they changed.",
  "deletion changed": "Remote deletion refused (approved fence or predecessor heads changed); reconcile the remote and run amem purge remote --delete --out with a new plan file.",
  "deletion retry": "Remote deletion outcome needs read-back; rerun amem purge remote --delete --confirm --plan with the same saved plan.",
  "deletion plan": "Remote deletion refused (saved plan invalid or unreadable); run amem purge remote --delete --out with a new plan file.",
  "peer local hash differs": "Peer purge refused (local row hash differs); reconcile the row and run amem purge remote --peer --out with a fresh file.",
  "peer unannounced dependent": "Peer purge refused (unannounced local dependent); purge it first with amem purge <full-entry-id>, then preview again.",
  "peer plan changed": "Peer purge refused (local plan or announcement changed); run amem purge remote --peer --out with a new plan file.",
  "peer proof unavailable": "Peer purge refused (announcement unverified); reconcile the recorded predecessor and run amem purge remote --peer --out with a fresh file.",
  "rebind proof unavailable": "Successor rebind refused (verified binding unavailable or changed); run amem purge remote --rebind --out with a new plan file.",
  "rebind proof differs": "Successor rebind refused (local cut or successor proof differs); reconcile the cut and run amem purge remote --rebind --out with a fresh file.",
  "token absent": `Remote purge refused (token absent); ${tokenHelp}.`,
  /* refusal-by-design: world-action the published history requires a manual remote move. */
  "published history rows": "Remote purge refused (published history exceeds the 20,000-row limit). Use the manual remote move in docs/purge.md.",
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

export function remotePurgeRefusal(cause: keyof typeof messages, dependent?: string): Error {
  const message = cause === "peer unannounced dependent" && dependent && /^[a-f0-9]{32}$/.test(dependent)
    ? messages[cause].replace("<full-entry-id>", dependent) : messages[cause];
  const error = new Error(message);
  rendered.set(error, message);
  return error;
}

/** Only minted, fixed strings may leave the marked-session administrative mask. */
export function remotePurgeRefusalForMarkedSession(error: unknown): Error | undefined {
  const message = error !== null && typeof error === "object" ? rendered.get(error as Error) : undefined;
  return message === undefined ? undefined : new Error(message);
}
