# Development and publishing

Moved from the README (#514). The [README](../README.md) keeps the overview and links.

## Development

```sh
bun install --frozen-lockfile
bun x tsc --noEmit
bun scripts/check-boundary.ts
bun scripts/readme-facts.ts     # README blocks between <!-- facts:<name> --> markers; --write regenerates them
bun run check:docs     # review stamps in docs/verified.json; stale documents are warnings
bun test
npm pack --dry-run
```

CI runs the typecheck, boundary check, README facts and documentation stamp checks and tests on Ubuntu and macOS with Bun 1.5.0. Tests use synthetic fixtures and isolated homes, not personal memory stores.

The agent rule for local checks (#502) is in `AGENTS.md`; its rationale is in [agents-background.md](agents-background.md#commands-and-verification).

## Host API fixture

The v1 host API signature fixture records the TypeScript version that generated it. When TypeScript changes, regenerate it from the repository root with:

```sh
bun test/fixtures/host-api-v1/generate.ts > test/fixtures/host-api-v1/signatures.json
```

Diff and review the result against the frozen v1 contract before committing. Removing or narrowing a member, or changing a closed enum, requires a host API version raise rather than regeneration. The signature check is conservative and may also flag compatible additions for review.

## Publishing

0.1.0 was published once by hand, because npm trusted publishing requires an existing package; the trusted publisher for repository `STAIxBWLB/agent-mem` and workflow `release.yml` was configured after it. Every later release goes through the tag workflow.

Before tagging, verify that the release tree has a successful full `check` run on `main`. A green merge check can reuse PR results and skip the test and measurement jobs. That run cannot prove a release. In that case, run `gh workflow run check.yml --ref main` and verify that both OS gates, all test shards and both measurement jobs passed on the release commit.

On the same commit, run `gh workflow run compiled-proof.yml --ref main` and verify that the release archives pass the native checks on macOS arm64 and Linux x64.

A `v*` tag checks for the full `check` proof against the identical whole Git tree. It waits up to 25 minutes for matching active CI and does not rerun the test shards. The release then runs its two-OS version, main-ancestry, CHANGELOG, manifest, typecheck, boundary, README-facts, documentation-freshness, pack and installed compiled-hook correctness gates. The tag must equal `v` plus `package.json`'s version. Only after both gates pass does the release job install npm 11.20.0 (trusted publishing needs 11.5.1 or later) and run `npm publish --access public --ignore-scripts`, authenticated through GitHub OIDC with `id-token: write`; npm adds provenance itself. The workflow uses no `NPM_TOKEN`. Release checkouts pin the proven commit. A read-only job verifies the tag object and peeled commit after both OS gates. The OIDC job checks the tag object immediately before publication and runs no repository scripts. Release edits recheck the tag again. Manual release dispatch is proof-only and cannot publish; the [release reuse contract](contracts.md#release-gate-reuse-302) states the last-read ceiling. The gates also refuse a stale documentation stamp (`bun run check:docs --require-fresh`). After the GitHub Release, a separate job sends a `repository_dispatch` to STAIxBWLB/agent-hub-site so its portal re-syncs; it is skipped without the `SITE_DISPATCH_TOKEN` secret and its failure does not fail the release.
