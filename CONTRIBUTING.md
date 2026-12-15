# Contributing to opencode-devin

Thanks for contributing to `opencode-devin`.

This repository uses a protected `main` branch, squash merges, Conventional
Commit pull request titles, GitHub Actions validation, and release-please for
versions, changelogs, tags, and GitHub releases.

Because pull requests are squash-merged, **the pull request title normally
becomes the commit subject on `main`**. Treat it as release metadata.

## Contents

- [Before you start](#before-you-start)
- [Development setup](#development-setup)
- [Repository layout](#repository-layout)
- [Branch workflow](#branch-workflow)
- [Coding expectations](#coding-expectations)
- [Local validation](#local-validation)
- [Commit and pull request titles](#commit-and-pull-request-titles)
- [Opening a pull request](#opening-a-pull-request)
- [Required checks](#required-checks)
- [Squash merging](#squash-merging)
- [Updating a pull request after main moves](#updating-a-pull-request-after-main-moves)
- [Contributor credit and AI-assisted work](#contributor-credit-and-ai-assisted-work)
- [Releases](#releases)
- [Publishing to npm](#publishing-to-npm)
- [Branch cleanup](#branch-cleanup)
- [Security notes](#security-notes)

## Before you start

Search existing issues and pull requests before starting substantial work.
For large features or changes to authentication, streaming, or model behavior,
open an issue first so the design can be discussed before implementation.

Small, focused bug fixes may go directly to a pull request with a regression
test.

## Development setup

Requirements:

- Bun 1.4 or newer
- OpenCode 2.x for manual integration testing

Install dependencies and validate the checkout:

```bash
bun install
bun run typecheck
bun test
bun run build
```

The package is published with only `README.md`, `LICENSE`, and the generated
`dist/` directory. `dist/` is generated and intentionally ignored by git.

## Repository layout

```text
src/index.ts          OpenCode V2 package entrypoint
src/plugin.ts         integration, credential, provider, catalog, and model registration
src/oauth-server.ts   loopback callback server, PKCE, browser opening, token exchange
src/devin-client.ts   validation, refresh, authenticated fetch, Cascade credential rotation
src/config.ts         centralized endpoints and environment overrides
src/provider/         Connect-RPC/protobuf catalog and streaming implementation
src/credentials.ts    shared credential-shape and JWT helpers
test/                 Bun test suite
scripts/              build and repository validation scripts
.github/workflows/    CI, PR-title validation, and release automation
```

## Branch workflow

Always create a focused topic branch from current `main`:

```bash
git checkout main
git pull --ff-only origin main
git checkout -b fix/short-description
```

Useful branch-name examples:

```text
fix/tool-call-argument-fragments
fix/effort-variant-modeluid
feat/streaming-cancellation
docs/contribution-workflow
ci/workflow-updates
```

Keep unrelated changes in separate branches and separate pull requests. Do not
stack one pull request on another unless the dependency is intentional and
clearly explained.

## Coding expectations

This rewrite is native-behavior-first. Changes must not intentionally alter
what a selected Devin model would normally do.

In particular:

- Do not inject hidden instructions or preambles.
- Do not override user or system prompts.
- Do not alter safety, refusal, or reasoning behavior.
- Do not expose behavior-changing model variants in the default provider path.
- Keep user-facing plugin text in English.
- Prefer small, focused, DRY changes that follow the existing architecture.
- Keep endpoint configuration centralized rather than spreading literals
  through the implementation.
- Add or update tests for behavior changes.

A separate explicit design would be required before implementing any optional
behavior-altering mode. It must never affect the default native provider path.

## Local validation

Before opening or updating a pull request, run the same core validation as CI:

```bash
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
npm pack --dry-run
```

For bug fixes, prefer this sequence:

1. Add or update a failing regression test.
2. Confirm that it fails for the expected reason.
3. Implement the fix.
4. Confirm that the regression test and the full suite pass.

## Commit and pull request titles

Use Conventional Commits:

```text
<type>[optional scope][!]: <description>
```

Types accepted by the PR-title workflow are:

```text
build, chore, ci, docs, feat, fix, perf, refactor, revert, style, test
```

Good examples:

```text
fix: join tool-call argument fragments to their call
fix: resolve effort variants through the catalog
feat: support streamed reasoning cancellation
docs: document the pull request workflow
ci: update release automation
chore(main): release 3.0.2
```

Avoid vague titles such as:

```text
fixed bug
updates
misc changes
WIP
```

The pull request title is validated because squash merging turns it into
release metadata.

## Opening a pull request

A useful pull request body structure is:

```markdown
## Summary

- Describe the behavioral change.
- Mention important implementation details.
- Link related issues or pull requests.

Fixes #123

#### Test plan

- [x] `bun run typecheck`
- [x] `bun test`
- [x] `bun run build`
- [x] `npm pack --dry-run`
```

Keep the diff small and readable. If the change contains independent fixes or
features, split it into multiple pull requests.

## Required checks

The protected check contexts are currently:

```text
ci / verify
ci / test (ubuntu-24.04)
ci / test (windows-2022)
pr-title / conventional-title
release / release-please
```

Do not merge while a required check is pending or failing.

Review workflow annotations in addition to statuses. New workflow runs should
finish with zero annotations whenever possible, including action deprecation
warnings.

GitHub Actions should use current supported major versions. The pinned Bun
version should not be upgraded casually; validate it especially on the Windows
runner because Bun releases can behave differently there.

## Squash merging

Always squash-merge feature, fix, documentation, and release pull requests.

The final commit subject on `main` must include the pull request number:

```text
fix: join tool-call argument fragments to their call (#53)
```

Correct CLI example:

```bash
gh pr merge 53 --squash --subject "fix: join tool-call argument fragments to their call (#53)"
```

Incorrect example:

```bash
gh pr merge 53 --squash --subject "fix: join tool-call argument fragments to their call"
```

The second form is valid Conventional Commits syntax, but it loses the pull
request reference. The compact changelog generator can usually recover the
source pull request from GitHub metadata, but the explicit `(#53)` suffix keeps
the git history unambiguous and provides a fallback when metadata is incomplete.

When supplying a custom squash-merge body, preserve important trailers such
as:

```text
Fixes #51

Co-authored-by: Contributor Name <contributor@example.com>
```

## Updating a pull request after main moves

Branch protection requires pull requests to be up to date with `main`.

After merging one pull request, update the next one before merging it:

```bash
git fetch origin main
git checkout fix/example-branch
git rebase origin/main
bun run typecheck
bun test
bun run build
git push --force-with-lease origin fix/example-branch
```

Resolve conflicts carefully and rerun validation. Do not use plain
`git push --force`; use `--force-with-lease` so unexpected remote updates are
not overwritten silently.

## Contributor credit and AI-assisted work

When adapting or porting another person's work, credit them in the pull
request body and preserve the final commit trailer:

```text
Co-authored-by: Contributor Name <contributor@example.com>
```

Use the contributor's GitHub-provided no-reply address when their public email
is not available:

```text
Co-authored-by: username <12345678+username@users.noreply.github.com>
```

GitHub exposes coauthors in commit metadata. The compact release changelog
uses that metadata to credit all GitHub-linked authors and coauthors as native
`@user` mentions, so accurate trailers matter.

AI-assisted contributions are acceptable only when the contributor understands
the change, has reviewed the complete diff, and has run the relevant
validation. Do not submit generated code that you cannot explain or maintain.

## Releases

Normal releases are generated by release-please.

The expected flow is:

1. Squash-merge one or more user-visible `fix` or `feat` pull requests into
   `main`.
2. The release workflow runs on `main`.
3. release-please opens or updates a release pull request.
4. Review the generated version bump and `CHANGELOG.md`.
5. Wait for all required checks.
6. Squash-merge the release pull request while preserving its pull request
   number:

   ```text
   chore(main): release 3.0.2 (#58)
   ```

7. release-please creates the git tag and GitHub release.

The release workflow does not use the stock `release-please-action` directly.
It runs `scripts/release-please-runner.mjs`, which uses the release-please
library API and registers this repository's custom `compact` changelog type.
This is necessary because release-please only exposes its built-in `default`
and `github` changelog types through the stock action. Editors may flag the
`compact` value because the upstream JSON schema only knows the built-in values;
that warning is cosmetic once the custom type is registered by the runner.

The compact format is generated once by release-please and is therefore shared
by the release pull request body, `CHANGELOG.md`, and the final GitHub Release
body. It intentionally omits commit hashes. Entries link the source pull
request as `#NN` and credit all GitHub-linked commit authors and coauthors as
native `@user` mentions, not Markdown profile links.

The leading `## [version](compare-link) (date)` heading is load-bearing:
release-please parses the notes back out of the merged release pull request
when creating the GitHub Release. Do not remove or reorder that heading in
`scripts/compact-changelog-notes.mjs`; without it the release pull request can
look correct while the published release body is empty.

This library-mode runner is the same extension point used by other downstream
release-please integrations. Keeping it in this repository is currently simpler
than publishing a separate action or npm package for a single workflow. If
upstream release-please eventually supports compact pull-request attribution
natively, this custom type can be retired in favor of the upstream option.

Do not manually bump `package.json` or manually write generated changelog
sections for a normal release. The `v3.0.0` and `v3.0.1` sections were
normalized once as a migration; future sections must be generated by
release-please.

To preview what release-please would do without creating or updating anything
on GitHub, install dependencies and run:

```bash
GITHUB_TOKEN="$(gh auth token)" GITHUB_REPOSITORY="JoShMiQueL/opencode-devin" node scripts/release-please-runner.mjs --dry-run --local-config
```

The `release` workflow also has a manual `dry-run` input for `workflow_dispatch`.
It calculates and logs the candidate release/release PR plus a `CHANGELOG.md`
preview without writing tags, releases, or pull requests.

When upgrading the pinned `release-please` devDependency, run the release notes
tests and a real dry-run before relying on the workflow. The runner mirrors the
stock action's release-then-pull-request order and output names, but upstream
changes can still affect parsing or output details.

### Missing checks on release-please pull requests

Release pull requests created with the default `GITHUB_TOKEN` may not trigger
subsequent GitHub Actions runs. This is a GitHub Actions recursion prevention
mechanism.

The preferred long-term solution is a dedicated fine-grained PAT stored as the
`RELEASE_PLEASE_TOKEN` repository secret, with only the permissions required
for release-please. Do not reuse or upload a broad personal access token.

Until that secret exists, a maintainer can close and reopen the unchanged
release pull request. Because that action is performed by a user rather than
`GITHUB_TOKEN`, the pull request checks are triggered.

## Publishing to npm

Publishing to npm is intentionally manual because the npm account requires
interactive 2FA/WebAuthn.

After the GitHub release exists:

```bash
git checkout main
git pull --ff-only origin main
bun run typecheck
bun test
bun run build
npm pack --dry-run
npm publish --json
```

If npm requests an OTP or opens a browser verification, complete the approval
interactively and retry according to npm's output. Do not attempt to bypass or
script away the account's authentication policy.

After publishing, verify the registry state:

```bash
npm view opencode-devin version
npm view opencode-devin dist-tags.latest
npm view opencode-devin@<version> dist.integrity dist.shasum
```

## Branch cleanup

After a branch is merged or intentionally abandoned, clean it up:

```bash
git push origin --delete branch-name
git branch -D branch-name
```

Only delete branches after confirming that they are merged or intentionally
superseded. `main` should normally be the only long-lived branch.

## Security notes

- Never commit tokens, credentials, cookies, private keys, or private user
  data.
- Do not place tokens in project configuration, logs, tests, pull requests,
  issues, or documentation.
- Use OpenCode's credential store and environment variables for credentials.
- Keep token-like values redacted in structured logs.
- Do not modify branch protection, repository secrets, or security settings
  without explicit maintainer approval.
