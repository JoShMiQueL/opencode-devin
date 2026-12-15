import { registerChangelogNotes } from "release-please";

export const COMPACT_CHANGELOG_TYPE = "compact";

const DEFAULT_HOST = "https://github.com";
const AUTHOR_BATCH_SIZE = 20;

export const DEFAULT_CHANGELOG_SECTIONS = [
  { type: "feat", section: "Features" },
  { type: "feature", section: "Features" },
  { type: "fix", section: "Bug Fixes" },
  { type: "perf", section: "Performance Improvements" },
  { type: "revert", section: "Reverts" },
  { type: "docs", section: "Documentation", hidden: true },
  { type: "style", section: "Styles", hidden: true },
  { type: "chore", section: "Miscellaneous Chores", hidden: true },
  { type: "refactor", section: "Code Refactoring", hidden: true },
  { type: "test", section: "Tests", hidden: true },
  { type: "build", section: "Build System", hidden: true },
  { type: "ci", section: "Continuous Integration", hidden: true },
];

function htmlEscape(message) {
  return String(message).replace(/``[^`].*[^`]``|`[^`]*`|<|>/g, (match) =>
    match.length > 1 ? match : match === "<" ? "&lt;" : "&gt;"
  );
}

function cleanMessage(message) {
  return String(message).replace(/\s*\(#\d+\)\s*$/, "").trim();
}

function compareText(left, right) {
  const insensitiveLeft = left.toLowerCase();
  const insensitiveRight = right.toLowerCase();
  if (insensitiveLeft < insensitiveRight) return -1;
  if (insensitiveLeft > insensitiveRight) return 1;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function compareCommits(left, right) {
  return (
    compareText(left.scope || "", right.scope || "") ||
    compareText(cleanMessage(left.bareMessage || ""), cleanMessage(right.bareMessage || ""))
  );
}

function unique(values) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

function joinMentions(mentions) {
  if (mentions.length <= 1) return mentions[0] || "";
  if (mentions.length === 2) return `${mentions[0]} and ${mentions[1]}`;
  return `${mentions.slice(0, -1).join(", ")} and ${mentions.at(-1)}`;
}

function isBot(login) {
  return /\[bot\]$/i.test(login) || /^(dependabot|github-actions)$/i.test(login);
}

function chunks(values, size) {
  const result = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}


function authorLogin(node) {
  if (node?.user?.login) return node.user.login;
  return node?.email?.match(/^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/i)?.[1];
}

function validSha(sha) {
  return typeof sha === "string" && /^[0-9a-f]{40}$/i.test(sha);
}

function normalizeType(type) {
  return String(type || "").toLowerCase();
}

function visibleSections(commits, sections) {
  const grouped = [];
  const bySection = new Map();

  for (const type of sections) {
    if (type.hidden) continue;
    const matching = commits.filter(
      (commit) => normalizeType(commit.type) === normalizeType(type.type)
    );
    if (!matching.length) continue;

    if (!bySection.has(type.section)) {
      const section = { title: type.section, commits: [] };
      bySection.set(type.section, section);
      grouped.push(section);
    }
    bySection.get(type.section).commits.push(...matching);
  }

  for (const section of grouped) {
    section.commits.sort(compareCommits);
  }
  return grouped;
}

function pullRequestNumber(commit) {
  const number = commit.pullRequest?.number;
  if (Number.isInteger(number) && number > 0) return String(number);
  return String(commit.bareMessage || "").match(/\(#(\d+)\)\s*$/)?.[1];
}

function formatAuthors(logins) {
  const mentions = unique(logins || [])
    .filter((login) => !isBot(login))
    .map((login) => `@${login}`);
  return mentions.length ? ` by ${joinMentions(mentions)}` : "";
}

export function renderCompactNotes(commits, options, authorMap = new Map()) {
  const host = options.host || DEFAULT_HOST;
  const repoUrl = `${host}/${options.owner}/${options.repository}`;
  const date = options.date || new Date().toISOString().slice(0, 10);
  const sortedCommits = [...commits].sort(compareCommits);
  const lines = [];

  if (options.previousTag) {
    lines.push(
      `## [${options.version}](${repoUrl}/compare/${options.previousTag}...${options.currentTag}) (${date})`
    );
  } else {
    lines.push(`## ${options.version} (${date})`);
  }

  const breaking = [];
  for (const commit of sortedCommits) {
    for (const note of commit.notes || []) {
      if (note.title === "BREAKING CHANGE") {
        breaking.push(renderCompactEntry(commit, note.text, authorMap, repoUrl));
      }
    }
  }
  if (breaking.length) {
    lines.push("", "### ⚠ BREAKING CHANGES", "", ...breaking);
  }

  const sections = visibleSections(
    sortedCommits,
    options.changelogSections || DEFAULT_CHANGELOG_SECTIONS
  );
  for (const section of sections) {
    lines.push("", `### ${section.title}`, "");
    for (const commit of section.commits) {
      lines.push(renderCompactEntry(commit, commit.bareMessage, authorMap, repoUrl));
    }
  }

  return lines.join("\n").trim();
}

export function renderCompactEntry(commit, message, authorMap, repoUrl) {
  const scope = commit.scope && commit.scope !== "*" ? `**${htmlEscape(commit.scope)}:** ` : "";
  const authorText = formatAuthors(authorMap.get(commit.sha));
  const prNumber = pullRequestNumber(commit);
  const prText = prNumber ? ` in [#${prNumber}](${repoUrl}/pull/${prNumber})` : "";
  const messageLines = htmlEscape(cleanMessage(message)).split(/\r?\n/);
  const firstLine = `* ${scope}${messageLines[0]}${authorText}${prText}`;
  if (messageLines.length === 1) return firstLine;
  return [
    firstLine,
    ...messageLines.slice(1).map((line) => (line ? `  ${line}` : "")),
  ].join("\n");
}

export class CompactChangelogNotes {
  constructor(options = {}) {
    this.github = options.github;
  }

  async buildNotes(commits, options) {
    const authorMap = await this.resolveAuthors(commits, options);
    return renderCompactNotes(commits, options, authorMap);
  }

  async resolveAuthors(commits, options) {
    const fallback = new Map();
    for (const commit of commits) {
      if (commit.sha && commit.author?.username) {
        fallback.set(commit.sha, [commit.author.username]);
      }
    }

    const shas = unique(commits.map((commit) => commit.sha).filter(validSha));
    const graphql =
      this.github?.getGitHubApi?.()?.octokitAPIs?.graphql ||
      this.github?.graphqlRequest ||
      this.github?.graphql;
    if (!graphql || !shas.length) return fallback;

    const resolved = new Map();
    try {
      for (const batch of chunks(shas, AUTHOR_BATCH_SIZE)) {
        const aliases = batch.map(
          (sha, index) =>
            `c${index}: object(expression: ${JSON.stringify(sha)}) { ... on Commit { authors(first: 20) { nodes { name email user { login } } } } }`
        );
        const response = await graphql({
          query: `query($owner:String!,$repo:String!) { repository(owner: $owner, name: $repo) { ${aliases.join("\n")} } }`,
          owner: options.owner,
          repo: options.repository,
        });
        const repository = response?.repository || response?.data?.repository;
        batch.forEach((sha, index) => {
          const logins =
            repository?.[`c${index}`]?.authors?.nodes
              ?.map(authorLogin)
              .filter(Boolean) || [];
          resolved.set(sha, logins.length ? logins : fallback.get(sha) || []);
        });
      }
      return resolved;
    } catch (error) {
      console.warn(
        `compact changelog: author lookup failed, using primary commit authors: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return fallback;
    }
  }
}

export function registerCompactChangelogNotes() {
  registerChangelogNotes(COMPACT_CHANGELOG_TYPE, (options) => new CompactChangelogNotes(options));
}
