#!/usr/bin/env node

import { appendFileSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { GitHub, Manifest, VERSION } from "release-please";
import { registerCompactChangelogNotes } from "./compact-changelog-notes.mjs";

const DEFAULT_CONFIG_FILE = "release-please-config.json";
const DEFAULT_MANIFEST_FILE = ".release-please-manifest.json";

function usage() {
  return `Usage: node scripts/release-please-runner.mjs [--dry-run] [--local-config] [--target-branch <branch>] [--config-file <path>] [--manifest-file <path>]

Runs release-please through its library API with the repository's compact
changelog generator registered. In normal mode it mirrors the stock
release-please GitHub Action: create due releases first, then refresh release
pull requests. --dry-run only calculates and prints the candidate release(s),
release pull request body, and CHANGELOG.md preview; it does not write to
GitHub. --local-config reads release-please-config.json and the manifest from
the local checkout instead of fetching them from the target branch.

Required environment:
  GITHUB_TOKEN or GH_TOKEN
  GITHUB_REPOSITORY (owner/repo)`;
}

function optionValue(name) {
  const inline = process.argv.find((argument) => argument.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function booleanEnv(name) {
  const value = process.env[name];
  if (value === undefined || value === "") return undefined;
  return /^(1|true|yes)$/i.test(value);
}

function requiredEnvironment(name, alternatives = []) {
  for (const key of [name, ...alternatives]) {
    if (process.env[key]) return process.env[key];
  }
  throw new Error(`Missing required environment variable: ${name}`);
}

function outputValue(value) {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function writeGitHubOutput(key, value) {
  const serializedValue = outputValue(value);
  const outputFile = process.env.GITHUB_OUTPUT;
  if (!outputFile) {
    const printable = serializedValue.length > 160 ? `${serializedValue.slice(0, 157)}...` : serializedValue;
    console.log(`[output] ${key}=${printable}`);
    return;
  }

  const delimiter = `release-please-${randomUUID()}`;
  appendFileSync(outputFile, `${key}<<${delimiter}\n${serializedValue}\n${delimiter}\n`);
}

function setPathOutput(path, key, value) {
  writeGitHubOutput(path === "." ? key : `${path}--${key}`, value);
}

export function outputReleases(releases) {
  const created = releases.filter((release) => Boolean(release));
  const pathsReleased = [];
  writeGitHubOutput("releases_created", created.length > 0);

  for (const release of created) {
    const path = release.path || ".";
    pathsReleased.push(path);
    setPathOutput(path, "release_created", true);

    for (const [rawKey, value] of Object.entries(release)) {
      if (value === undefined) continue;
      let key = rawKey;
      if (key === "tagName") key = "tag_name";
      if (key === "uploadUrl") key = "upload_url";
      if (key === "notes") key = "body";
      if (key === "url") key = "html_url";
      setPathOutput(path, key, value);
    }
  }

  writeGitHubOutput("paths_released", JSON.stringify(pathsReleased));
}

export function outputPullRequests(pullRequests) {
  const created = pullRequests.filter((pullRequest) => Boolean(pullRequest));
  writeGitHubOutput("prs_created", created.length > 0);
  if (created.length) {
    writeGitHubOutput("pr", created[0]);
    writeGitHubOutput("prs", JSON.stringify(created));
  }
}


function normalizeManifestPath(path) {
  return path.replace(/^\.\//, "");
}

function useLocalManifestFiles(github, configFile, manifestFile) {
  const localFiles = new Map([
    [normalizeManifestPath(configFile), configFile],
    [normalizeManifestPath(manifestFile), manifestFile],
  ]);
  const original = github.getFileContentsOnBranch.bind(github);
  github.getFileContentsOnBranch = async (path, branch) => {
    const localPath = localFiles.get(normalizeManifestPath(path));
    if (!localPath) return original(path, branch);
    const parsedContent = readFileSync(localPath, "utf8");
    return {
      content: Buffer.from(parsedContent, "utf8").toString("base64"),
      parsedContent,
      sha: "local",
      mode: "100644",
    };
  };
}

function printSection(title) {
  console.log(`\n--- ${title} ---`);
}

async function dryRun(loadManifest, github, branch) {
  const releaseManifest = await loadManifest();
  const releases = await releaseManifest.buildReleases();
  console.log(`[dry-run] ${releases.length} release(s) would be created`);
  for (const release of releases) {
    printSection(`release ${release.tag?.toString?.() || release.name || ""}`);
    console.log(`name: ${release.name}`);
    console.log(`sha: ${release.sha}`);
    console.log(release.notes || "");
  }

  const pullRequestManifest = await loadManifest();
  const candidates = await pullRequestManifest.buildPullRequests();
  console.log(`\n[dry-run] ${candidates.length} release pull request(s) would be created or updated`);
  for (const pullRequest of candidates) {
    printSection("release pull request");
    console.log(`title: ${pullRequest.title.toString()}`);
    console.log(pullRequest.body.toString());
    printSection("updated files");
    const updates = pullRequest.updates || [];
    const changes = updates.length ? await github.buildChangeSet(updates, branch) : new Map();
    for (const update of updates) {
      console.log(update.path);
    }

    const changelog = changes.get("CHANGELOG.md")?.content;
    if (changelog) {
      printSection("CHANGELOG.md preview");
      const previewLines = changelog.split("\n");
      console.log(previewLines.slice(0, 120).join("\n"));
      if (previewLines.length > 120) {
        console.log(`... (${previewLines.length - 120} more lines)`);
      }
    }
  }
}

export async function main() {
  if (process.argv.includes("--help")) {
    console.log(usage());
    return;
  }

  const token = requiredEnvironment("GITHUB_TOKEN", ["GH_TOKEN"]);
  const repository = requiredEnvironment("GITHUB_REPOSITORY");
  const [owner, repo] = repository.split("/");
  if (!owner || !repo) {
    throw new Error(`GITHUB_REPOSITORY must be owner/repo, got: ${repository}`);
  }

  const configFile =
    optionValue("--config-file") || process.env.RELEASE_PLEASE_CONFIG_FILE || DEFAULT_CONFIG_FILE;
  const manifestFile =
    optionValue("--manifest-file") || process.env.RELEASE_PLEASE_MANIFEST_FILE || DEFAULT_MANIFEST_FILE;
  const targetBranch = optionValue("--target-branch") || process.env.RELEASE_PLEASE_TARGET_BRANCH;
  const skipGitHubRelease =
    process.argv.includes("--skip-github-release") || booleanEnv("SKIP_GITHUB_RELEASE") === true;
  const skipGitHubPullRequest =
    process.argv.includes("--skip-github-pull-request") || booleanEnv("SKIP_GITHUB_PULL_REQUEST") === true;

  console.log(`Running release-please version: ${VERSION}`);
  registerCompactChangelogNotes();

  const github = await GitHub.create({
    owner,
    repo,
    token,
    defaultBranch: targetBranch,
  });
  const branch = github.repository.defaultBranch;
  const manifestOverrides = {};
  const fork = booleanEnv("RELEASE_PLEASE_FORK");
  const skipLabeling = booleanEnv("RELEASE_PLEASE_SKIP_LABELING");
  if (fork !== undefined) manifestOverrides.fork = fork;
  if (skipLabeling !== undefined) manifestOverrides.skipLabeling = skipLabeling;

  if (process.argv.includes("--local-config") || booleanEnv("RELEASE_PLEASE_LOCAL_CONFIG") === true) {
    useLocalManifestFiles(github, configFile, manifestFile);
  }

  const loadManifest = () =>
    Manifest.fromManifest(github, branch, configFile, manifestFile, manifestOverrides);

  if (process.argv.includes("--dry-run") || booleanEnv("RELEASE_PLEASE_DRY_RUN") === true) {
    await dryRun(loadManifest, github, branch);
    return;
  }

  if (!skipGitHubRelease) {
    const releaseManifest = await loadManifest();
    console.log("Creating releases");
    outputReleases(await releaseManifest.createReleases());
  }

  if (!skipGitHubPullRequest) {
    const pullRequestManifest = await loadManifest();
    console.log("Creating pull requests");
    outputPullRequests(await pullRequestManifest.createPullRequests());
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exitCode = 1;
  });
}
