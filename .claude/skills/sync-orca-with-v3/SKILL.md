---
name: sync-orca-with-v3
description: Keep the orca branch of browserbase/stagehand in sync with v3, and release @browserbasehq/orca from it. Use when a fix lands on v3, when a patch must go to orca, before an orca release, or when asked whether orca is behind v3.
---

# Sync orca with v3

`orca` is a maintenance branch. It is `v3` plus the move to AI SDK 7 (`ai@7`, Node >= 22.12). The Stagehand API servers use it through the npm package `@browserbasehq/orca`. Public `@browserbasehq/stagehand` 3.x ships only from `v3`.

## Rules

- Changes flow from `v3` into `orca` only. Never merge `orca` into `v3`. That would ship ai@7 and Node 22 to public 3.x users.
- A fix that applies to both branches lands on `v3` first, then reaches `orca` through a sync. Do not cherry-pick it to `orca` by hand. A sync records the `v3` commit in `orca` history, so `git log origin/orca..origin/v3` stays a true list of what is missing. A cherry-pick makes a second commit, and that fix still shows as missing.
- A fix that only `orca` needs (ai@7 behavior) goes straight to `orca` in its own PR.
- Merge sync PRs with **Create a merge commit**. A squash loses the merge base, and then every later sync conflicts again on the same files.
- Do not add `.changeset/*.md` files on `orca`. Changesets runs only on `v3`, so they would never be used. Versions come from the `release-orca.yml` input.

## Check how far behind orca is

```bash
git fetch origin v3 orca
git log --oneline origin/orca..origin/v3   # v3 commits not yet in orca
git log --oneline origin/v3..origin/orca   # orca-only commits (expected: the ai@7 work)
```

The first list must be empty before an orca release, unless the release on purpose leaves a v3 change out.

## Sync

```bash
git fetch origin v3 orca
git switch -c sync/v3-into-orca-$(date +%Y%m%d) origin/orca
git merge --no-ff origin/v3
```

Conflicts are most likely in the files the ai@7 move changed:

- `package.json`, `packages/core/package.json`, `packages/evals/package.json`. Keep the orca side for `ai`, the `@ai-sdk/*` packages and `engines` (`>=22.12.0`). Take the v3 side for everything else, including `version`.
- `pnpm-lock.yaml`. Take the orca side, then run `pnpm install` to regenerate it. Do not bypass `minimumReleaseAge`.
- `packages/core/lib/v3/llm/*`, `packages/core/lib/v3/external_clients/aisdk.ts`, `packages/core/lib/v3/agent/tools/*`, `packages/core/lib/v3/agent/utils/*`, `packages/core/lib/v3/handlers/v3AgentHandler.ts`, `packages/core/lib/v3/types/public/{agent,model}.ts`. Keep the v3 logic change and rewrite it in the ai@7 shape. The usual shapes are nested usage (`inputTokens.total`, `outputTokens.total`), `file` parts in place of `media` parts, `specificationVersion: "v4"` for models and middleware, and `allowSystemInMessages: true` where system messages go in `messages`.

Then check the result:

```bash
pnpm install --frozen-lockfile
pnpm exec turbo run build lint
pnpm --filter @browserbasehq/stagehand run typecheck
pnpm run test:core   # unit tests
```

Push the branch and open a PR into `orca` titled `sync: merge v3 into orca`. List the v3 PRs it brings in and every conflict you resolved by hand. Never run evals on your machine. Run them on Browserbase in the cloud through the `manual-evals.yml` workflow.

## Release @browserbasehq/orca

1. Confirm `git log origin/orca..origin/v3` is empty, or that the gap is on purpose.
2. Run the **Release orca** workflow (`.github/workflows/release-orca.yml`) from the `orca` branch, with `dry_run` on first. Give an exact prerelease version, for example `3.7.6-preview.0`, and the `preview` dist-tag.
3. Read the dry run summary. Then run it again with `dry_run` off.
4. Update the `stagehand-v3` alias in `browserbase/core` `apps/stagehand-api-v3/package.json` to the new version.

The workflow refuses a stable version, the `latest` tag, a version that is already on npm, and any package name other than `@browserbasehq/orca`. It runs in the `npm-orca` GitHub environment, which only the `orca` branch can use. It publishes through npm Trusted Publishing, so `@browserbasehq/orca` on npmjs.com must list this repo, `release-orca.yml` and the `npm-orca` environment as a trusted publisher.
