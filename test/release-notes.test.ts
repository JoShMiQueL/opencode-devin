import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const compactNotesModulePath: string = "../scripts/compact-changelog-notes.mjs";
const runnerModulePath: string = "../scripts/release-please-runner.mjs";
const {
  CompactChangelogNotes,
  registerCompactChangelogNotes,
  renderCompactNotes,
} = await import(compactNotesModulePath);
const { outputReleases, writeGitHubOutput } = await import(runnerModulePath);
const { PullRequestBody } = await import("release-please/build/src/util/pull-request-body.js");
const { getChangelogTypes } = await import("release-please");

const sha53 = "5b3e9e526abbb58d4c04329b739f803015685f90";
const sha54 = "2f9431715c5d9685e2d891040b126360dc5e7e09";
const sha61 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function commit(overrides: Record<string, unknown>) {
  return {
    message: "",
    type: "fix",
    scope: null,
    bareMessage: "",
    notes: [],
    references: [],
    breaking: false,
    ...overrides,
  };
}

function githubWithAuthors(authorsBySha: Record<string, string[]>) {
  return {
    graphql: async ({ query }: { query: string }) => {
      const repository: Record<string, unknown> = {};
      for (const match of query.matchAll(/c(\d+): object\(expression: "([0-9a-f]{40})"\)/gi)) {
        const [, index, sha] = match;
        repository[`c${index}`] = {
          authors: {
            nodes: (authorsBySha[sha.toLowerCase()] || []).map((login) => ({
              name: login,
              email: `${login}@example.invalid`,
              user: { login },
            })),
          },
        };
      }
      return { repository };
    },
  };
}


function readGitHubOutputs(path: string) {
  const written = readFileSync(path, "utf8");
  const values: Record<string, string> = {};
  for (const match of written.matchAll(/^([^\n]+)<<([^\n]+)\n([\s\S]*?)\n\2\n/gm)) {
    values[match[1]] = match[3];
  }
  return values;
}

const noteOptions = {
  owner: "JoShMiQueL",
  repository: "opencode-devin",
  version: "3.0.1",
  previousTag: "v3.0.0",
  currentTag: "v3.0.1",
  date: "2026-12-15",
};

describe("compact changelog notes", () => {
  test("registers the custom changelog type used by the release-please config", () => {
    registerCompactChangelogNotes();
    expect(getChangelogTypes()).toContain("compact");
  });

  test("renders compact PR links and native mentions for authors and coauthors", async () => {
    const notes = new CompactChangelogNotes({
      github: githubWithAuthors({
        [sha53]: ["JoShMiQueL", "Nasus20202"],
        [sha54]: ["JoShMiQueL"],
      }),
    });

    const body = await notes.buildNotes([
      commit({
        sha: sha54,
        message: "fix: resolve effort variants through the catalog",
        bareMessage: "resolve effort variants through the catalog",
        pullRequest: { number: 54 },
        author: { username: "JoShMiQueL" },
      }),
      commit({
        sha: sha53,
        message: "fix: join tool-call argument fragments to their call",
        bareMessage: "join tool-call argument fragments to their call",
        pullRequest: { number: 53 },
        author: { username: "JoShMiQueL" },
      }),
    ], noteOptions);

    expect(body).toBe(`## [3.0.1](https://github.com/JoShMiQueL/opencode-devin/compare/v3.0.0...v3.0.1) (2026-12-15)

### Bug Fixes

* join tool-call argument fragments to their call by @JoShMiQueL and @Nasus20202 in [#53](https://github.com/JoShMiQueL/opencode-devin/pull/53)
* resolve effort variants through the catalog by @JoShMiQueL in [#54](https://github.com/JoShMiQueL/opencode-devin/pull/54)`);
    expect(body).not.toContain("/commit/");
    expect(body).not.toContain(sha53.slice(0, 7));
    expect(body).not.toContain("[@JoShMiQueL]");
    expect(body).not.toContain("[@Nasus20202]");
  });

  test("reproduces the published v3.0.1 release body byte-for-byte", () => {
    // The v3.0.1 GitHub Release was published by the stock release-please
    // action. The compact generator must reproduce that exact body so a
    // future release created through the custom runner stays consistent
    // with the already-published one.
    const body = renderCompactNotes([
      commit({
        sha: sha53,
        type: "fix",
        bareMessage: "join tool-call argument fragments to their call",
        pullRequest: { number: 53 },
        author: { username: "JoShMiQueL" },
      }),
      commit({
        sha: sha54,
        type: "fix",
        bareMessage: "resolve effort variants through the catalog",
        pullRequest: { number: 54 },
        author: { username: "JoShMiQueL" },
      }),
    ], noteOptions, new Map([
      [sha53, ["JoShMiQueL", "Nasus20202"]],
      [sha54, ["JoShMiQueL"]],
    ]));

    expect(body).toBe(`## [3.0.1](https://github.com/JoShMiQueL/opencode-devin/compare/v3.0.0...v3.0.1) (2026-12-15)

### Bug Fixes

* join tool-call argument fragments to their call by @JoShMiQueL and @Nasus20202 in [#53](https://github.com/JoShMiQueL/opencode-devin/pull/53)
* resolve effort variants through the catalog by @JoShMiQueL in [#54](https://github.com/JoShMiQueL/opencode-devin/pull/54)`);
  });

  test("release-please can parse compact notes back out of a release pull request body", () => {
    const notes = renderCompactNotes([
      commit({
        sha: sha53,
        type: "fix",
        bareMessage: "join tool-call argument fragments to their call",
        pullRequest: { number: 53 },
      }),
    ], noteOptions, new Map([[sha53, ["JoShMiQueL", "Nasus20202"]]]));
    const pullRequestBody = `:robot: I have created a release *beep* *boop*
---


${notes}

---
This PR was generated with [Release Please](https://github.com/googleapis/release-please).`;

    const parsed = PullRequestBody.parse(pullRequestBody);

    expect(parsed?.releaseData).toHaveLength(1);
    expect(parsed?.releaseData[0]?.version?.toString()).toBe("3.0.1");
    expect(parsed?.releaseData[0]?.notes).toBe(notes);
  });

  test("uses pull request metadata even when the squash subject has no parenthesized number", () => {
    const body = renderCompactNotes([
      commit({
        sha: sha53,
        type: "fix",
        bareMessage: "join tool-call argument fragments to their call",
        pullRequest: { number: 53 },
      }),
    ], noteOptions, new Map([[sha53, ["JoShMiQueL"]]]));

    expect(body).toContain("in [#53](https://github.com/JoShMiQueL/opencode-devin/pull/53)");
  });

  test("strips a terminal parenthesized PR number and uses the canonical pull URL", () => {
    const body = renderCompactNotes([
      commit({
        sha: sha53,
        type: "fix",
        bareMessage: "join tool-call argument fragments to their call (#53)",
      }),
    ], noteOptions, new Map([[sha53, ["JoShMiQueL"]]]));

    expect(body).toContain("call by @JoShMiQueL in [#53](https://github.com/JoShMiQueL/opencode-devin/pull/53)");
    expect(body).not.toContain("call (#53)");
    expect(body).not.toContain("/issues/53");
  });

  test("renders scopes, breaking changes, visible types, and omits hidden types", () => {
    const body = renderCompactNotes([
      commit({
        sha: sha61,
        type: "feat",
        scope: "provider",
        bareMessage: "require explicit catalog capability mapping (#61)",
        notes: [{ title: "BREAKING CHANGE", text: "accounts without a Cascade catalog must use the fallback model family" }],
        breaking: true,
        pullRequest: { number: 61 },
      }),
      commit({
        sha: sha54,
        type: "perf",
        scope: "streaming",
        bareMessage: "reduce duplicate protobuf frame copies",
        pullRequest: { number: 54 },
      }),
      commit({
        sha: sha53,
        type: "chore",
        bareMessage: "update release automation",
        pullRequest: { number: 53 },
      }),
    ], { ...noteOptions, version: "4.0.0", currentTag: "v4.0.0" }, new Map([
      [sha61, ["JoShMiQueL"]],
      [sha54, ["JoShMiQueL"]],
      [sha53, ["JoShMiQueL"]],
    ]));

    expect(body).toContain("### ⚠ BREAKING CHANGES\n\n* **provider:** accounts without a Cascade catalog must use the fallback model family by @JoShMiQueL in [#61]");
    expect(body).toContain("### Features\n\n* **provider:** require explicit catalog capability mapping by @JoShMiQueL in [#61]");
    expect(body).toContain("### Performance Improvements\n\n* **streaming:** reduce duplicate protobuf frame copies by @JoShMiQueL in [#54]");
    expect(body).not.toContain("update release automation");
  });

  test("falls back to the primary commit author when coauthor lookup is unavailable", async () => {
    const notes = new CompactChangelogNotes({
      github: {
        graphql: async () => {
          throw new Error("GraphQL unavailable");
        },
      },
    });

    const body = await notes.buildNotes([
      commit({
        sha: sha53,
        bareMessage: "join tool-call argument fragments to their call",
        pullRequest: { number: 53 },
        author: { username: "JoShMiQueL" },
      }),
    ], noteOptions);

    expect(body).toContain("by @JoShMiQueL in [#53]");
  });

  test("renders direct commits without a commit hash or a fabricated PR link", () => {
    const body = renderCompactNotes([
      commit({
        sha: sha61,
        type: "feat",
        bareMessage: "rewrite Devin provider for OpenCode V2",
      }),
    ], { ...noteOptions, version: "3.0.0", previousTag: "v2.0.3", currentTag: "v3.0.0" }, new Map([[sha61, ["JoShMiQueL"]]]));

    expect(body).toContain("* rewrite Devin provider for OpenCode V2 by @JoShMiQueL");
    expect(body).not.toContain("/commit/");
    expect(body).not.toContain("in [#");
  });
});

describe("release-please runner outputs", () => {
  const originalOutput = process.env.GITHUB_OUTPUT;

  afterEach(() => {
    if (originalOutput === undefined) delete process.env.GITHUB_OUTPUT;
    else process.env.GITHUB_OUTPUT = originalOutput;
  });

  test("writes multiline GitHub outputs using a delimiter", () => {
    const directory = mkdtempSync(join(tmpdir(), "release-output-test-"));
    const outputPath = join(directory, "github-output");
    try {
      process.env.GITHUB_OUTPUT = outputPath;
      writeGitHubOutput("body", "line one\nline two");
      const written = readFileSync(outputPath, "utf8");
      expect(written).toMatch(/^body<<release-please-.+\nline one\nline two\nrelease-please-.+\n$/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("maps release fields to the stock action output names", () => {
    const directory = mkdtempSync(join(tmpdir(), "release-output-test-"));
    const outputPath = join(directory, "github-output");
    try {
      process.env.GITHUB_OUTPUT = outputPath;
      outputReleases([{
        path: ".",
        tagName: "v3.0.2",
        notes: "compact body",
        url: "https://github.com/JoShMiQueL/opencode-devin/releases/tag/v3.0.2",
        uploadUrl: "https://uploads.github.com/example",
        version: "3.0.2",
      }]);
      const outputs = readGitHubOutputs(outputPath);
      expect(outputs.releases_created).toBe("true");
      expect(outputs.release_created).toBe("true");
      expect(outputs.tag_name).toBe("v3.0.2");
      expect(outputs.body).toBe("compact body");
      expect(outputs.html_url).toBe("https://github.com/JoShMiQueL/opencode-devin/releases/tag/v3.0.2");
      expect(outputs.upload_url).toBe("https://uploads.github.com/example");
      expect(outputs.paths_released).toBe('["."]');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("release workflow", () => {
  test("uses the custom release-please runner and compact changelog type", () => {
    const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
    const config = JSON.parse(readFileSync(new URL("../release-please-config.json", import.meta.url), "utf8"));

    expect(config.packages["."]["changelog-type"]).toBe("compact");
    expect(workflow).toContain("node scripts/release-please-runner.mjs");
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).toContain("--ignore-scripts");
    expect(workflow).toContain("RELEASE_PLEASE_DRY_RUN");
    expect(workflow).toContain("inputs['dry-run']");
    expect(workflow).not.toContain("RELEASE_PLEASE_LOCAL_CONFIG");
    expect(workflow).not.toContain("release-drafter");
    expect(workflow).not.toContain("apply-release-notes");
  });

  test("backfills v3 changelog entries without commit hashes", () => {
    const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");

    expect(changelog).toContain("## [3.0.1](https://github.com/JoShMiQueL/opencode-devin/compare/v3.0.0...v3.0.1)");
    expect(changelog).toContain("## [3.0.0](https://github.com/JoShMiQueL/opencode-devin/compare/v2.0.3...v3.0.0)");
    expect(changelog).toContain("by @JoShMiQueL and @Nasus20202 in [#53](https://github.com/JoShMiQueL/opencode-devin/pull/53)");
    expect(changelog).not.toContain("/commit/");
    expect(changelog).not.toContain("[@JoShMiQueL]");
  });
});
