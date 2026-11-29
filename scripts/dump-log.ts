/**
 * dump-log — print the tail of devin.log for bug reports.
 *
 * Usage:  bun run scripts/dump-log.ts [lines]
 * A user runs this, copies the output, and hands it to us. Tokens are already
 * redacted at write time — the dump is safe to paste anywhere.
 */
import { readFileSync } from "node:fs";

import { logFile } from "../src/provider/paths.js";

const N = Number(process.argv[2] ?? 120);
const path = logFile();

try {
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  console.log(lines.slice(-N).join("\n"));
  console.error(`\n[dump-log] ${Math.min(N, lines.length)} of ${lines.length} lines from ${path}`);
} catch {
  console.error(`[dump-log] no log file at ${path}`);
  process.exit(1);
}
