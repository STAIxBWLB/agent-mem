# Configuration

The machine's memory home contains `amem.config.json`. A repository's `.amem/config` can narrow its privacy policy. See [setup](setup.md) for the home and policy rules.

## Capture export

The machine's `amem.config.json` can opt in up to 64 canonical project keys through `captureExportProjects`. It defaults to an empty list. Repository configuration cannot enable capture export and continues to narrow the configured privacy policy. Run the export from the opted-in project so its repository policy applies. See [the finished-session contract](contracts.md#finished-session-capture-export-772).

## Capture windows

Capture is short-term memory (#1104). Authored rows (Record, Recap, Compact) keep `retention_days` (default 45 days) and tool and other hook events keep `tool_retention_days` (default 14 days, never longer than `retention_days`). `tool_retention_days` lives only in the capture config files: a shard's machine-directory `config.json`, then the home default `capture-config.json`. The first file that sets either key decides. A file with only `retention_days`, as an older release writes it, keeps that one window for every row, and so does a machine configuration that sets `capture.retentionDays`. Without any setting the built-in 14 and 45 days apply. This version always writes both keys. It is not an `amem.config.json` key, because older amem rejects unknown `capture` keys and would refuse the whole machine configuration. An older `amem capacity apply` rewrites the file without the key, so that file then holds a single `retention_days` window.

## Record-kind shadow

Record-kind shadowing starts off. To enable it, add this machine-only setting to the configuration inside the memory home.

```json
{
  "decide": {
    "recordKind": "shadow",
    "endpoint": "http://127.0.0.1:8740"
  }
}
```

The endpoint defaults to `http://127.0.0.1:8740`. An explicit endpoint must be an HTTP origin at numeric `127.0.0.1` or `[::1]` with a port. The client connects directly and rejects redirects. Set `recordKind` to `off` to stop sending requests and labels.

When `amem consolidate` queues a new Record candidate, it may call adec 0.2.0's loopback HTTP API. Only screened public text is eligible. The request includes the text, the five choices, the original kind, and the `ko` tag if the text contains Hangul. Anchors, project and host identifiers stay local. Records over 3,000 UTF-8 bytes are skipped. A request has a 250 ms timeout. A run makes at most 8 calls in a 1,500 ms shadow window starting with the first eligible Record. The remaining eligible Records are counted as skipped once either limit is reached. A failure or abstention does not change the candidate, and there are no retries.

`amem status` shows the configured mode and the last run's sent, abstained, failed and skipped counts. In JSON, an absent `recordKindShadow` means the mode is off and no run has been recorded. After a local review decision commits, amem asks adec to label the matching decision with the original Record kind on acceptance or editing, or `rejected` on rejection. A label also has a 250 ms timeout and no retries. A failed label adds a count to the review result.
