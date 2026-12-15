# Agent Instructions

This file contains operational rules for AI coding agents working in this
repository. The broader contributor workflow is documented in
[CONTRIBUTING.md](CONTRIBUTING.md).

## Project shape

`opencode-devin` is a TypeScript/Bun OpenCode V2 provider plugin for Devin.
The implementation is intentionally native-behavior-first:

- Do not inject hidden instructions or preambles.
- Do not override user or system prompts.
- Do not alter model safety, refusal, or reasoning behavior.
- Do not expose behavior-changing model variants as part of the normal provider.
- Keep user-facing text in English.

Generated files in `dist/` are ignored. Rebuild them with `bun run build` when
the user is testing a local OpenCode installation that points at this checkout.

## Non-negotiable boundaries

- Never push directly to `main`.
- Never modify branch protection, repository secrets, security settings, or
  compliance controls without explicit user approval.
- Never commit or print tokens, credentials, cookies, private keys, or private
  user data. Redact token-like values in logs and output.
- Do not push, open a pull request, merge, publish, or delete branches unless
  the user explicitly asks for that action.
- Do not use plain `git push --force`. When an authorized rebase requires
  updating a pushed branch, use `git push --force-with-lease`.
- Do not bypass failing checks, branch protection, commit hooks, or npm 2FA.

## Local validation

Before opening or updating a pull request, run:

```bash
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
npm pack --dry-run
```

For bug fixes, prefer a red-green regression cycle:

1. Add or update a test that reproduces the bug.
2. Verify that it fails for the expected reason.
3. Implement the smallest focused fix.
4. Verify that the regression test and the rest of the suite pass.

Keep changes focused. Preserve existing user edits and comments unless the
user asks to change them.

## Branches, commits, and pull requests

Create focused topic branches from current `main`. Keep unrelated changes in
independent branches and pull requests.

Commit and pull request titles must use Conventional Commits:

```text
fix: join tool-call argument fragments to their call
feat: support streamed reasoning cancellation
ci: update release automation
docs: document the pull request workflow
chore(main): release 3.0.2
```

Types accepted by the PR-title workflow are:

```text
build, chore, ci, docs, feat, fix, perf, refactor, revert, style, test
```

When porting or adapting another contributor's work, preserve credit in the
final commit trailer:

```text
Co-authored-by: Contributor Name <contributor@example.com>
```

Do not remove that trailer during a squash merge.

## Squash merging

This repository squash-merges pull requests. The final commit subject on
`main` must preserve the pull request number:

```text
fix: join tool-call argument fragments to their call (#53)
```

Correct CLI example:

```bash
gh pr merge 53 --squash --subject "fix: join tool-call argument fragments to their call (#53)"
```

Do not use a custom subject that omits `(#53)`. The compact changelog
generator can usually recover the source pull request from GitHub metadata,
but the explicit suffix keeps the git history unambiguous and provides a
fallback when GitHub metadata is incomplete.

Merge only when the user has authorized it, the branch is up to date, and all
required checks are green.

## Required checks and annotations

The current required check contexts are:

```text
ci / verify
ci / test (ubuntu-24.04)
ci / test (windows-2022)
pr-title / conventional-title
release / release-please
```

Review workflow annotations as well as status. New workflow runs should finish
with zero annotations whenever possible, including deprecation warnings.

Do not casually upgrade the pinned Bun version in CI. Bun upgrades must be
validated especially on the Windows runner. GitHub Actions themselves should
use current, supported major versions.

## Updating branches after `main` moves

Branch protection requires pull requests to be up to date. After another pull
request merges, update remaining branches with:

```bash
git fetch origin main
git checkout <branch-name>
git rebase origin/main
bun run typecheck
bun test
bun run build
git push --force-with-lease origin <branch-name>
```

Then wait for all required checks again.

## Releases

Releases are managed by release-please.

- Do not manually bump `package.json` for ordinary releases.
- Preserve `(#NN)` in squash-merge subjects, including release pull requests.
- Releases are driven by `scripts/release-please-runner.mjs`, which uses the
  release-please library API rather than the stock action so it can register
  the repository's custom `compact` changelog type.
- The same generated notes are used for the release pull request body,
  `CHANGELOG.md`, and the final GitHub Release body. The compact format omits
  commit hashes, links pull requests as `#NN`, and credits all GitHub-linked
  commit authors/coauthors as native `@user` mentions, not Markdown profile
  links.
- The leading `## [version](compare-link) (date)` heading is required by
  release-please's release-PR parser. Do not remove or reorder it when changing
  the compact generator.
- Do not manually edit newly generated release changelog sections. The v3
  sections were normalized once as a migration; future sections must come from
  release-please.
- After merging a release pull request, verify that release-please creates the
  expected tag and GitHub release.
- To inspect what the automation would do without writing to GitHub, run:
  `node scripts/release-please-runner.mjs --dry-run --local-config` with
  `GITHUB_TOKEN` (or `GH_TOKEN`) and `GITHUB_REPOSITORY` set.
- When upgrading the pinned `release-please` devDependency, run the release
  notes tests and a real `--dry-run` before relying on the workflow. The runner
  intentionally mirrors the stock action's release-then-pull-request order and
  output names.

Release pull requests created with the default `GITHUB_TOKEN` may not trigger
subsequent checks because GitHub prevents recursive automation. Until a
dedicated fine-grained `RELEASE_PLEASE_TOKEN` exists, a maintainer may close
and reopen the unchanged release pull request to trigger user-authored checks.
Never upload a broad personal access token without explicit approval.

Publishing to npm is manual because the account requires interactive
2FA/WebAuthn. Do not attempt to automate away that approval. After publishing,
verify `npm view opencode-devin version`, `dist-tags.latest`, integrity, and
shasum.
