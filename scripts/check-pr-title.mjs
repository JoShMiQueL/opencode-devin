const title = process.argv[2] ?? "";
const pattern = /^(build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)(\([a-z0-9][a-z0-9._/-]*\))?!?: \S.*$/;

if (!pattern.test(title)) {
  console.error(`Invalid PR title: ${title || "<empty>"}`);
  console.error("Use Conventional Commits, for example: fix: handle fragmented tool calls");
  process.exit(1);
}

console.log(`PR title is valid: ${title}`);
