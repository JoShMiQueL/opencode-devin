/**
 * Lightweight structured logger — file-backed, no deps.
 *
 * Every model action (auth mint, catalog fetch, chat request, each streamed
 * delta, tool call) gets one JSON line on disk so a user can hand us
 * `opencode-devin.log` when something fails. A capped ring buffer keeps the most
 * recent lines in memory for `recentLines()` — what a bug-report dumps.
 *
 * Destinations:  OPENCODE_DEVIN_LOG → <dataDir>/opencode-devin.log
 * (dataDir = OPENCODE_DEVIN_DIR → %APPDATA%/opencode-devin or ~/.config/opencode-devin)
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { logFile } from "./paths.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

const MAX_RING = 2000;   // lines kept for recentLines()
const FILE_MAX = 5 * 1024 * 1024; // rotate above ~5MB
// logs can contain scrubbed-but-still-sensitive context; owner-only (0600).
const LOG_MODE = 0o600;

function resolvePath(): string {
  // Fixed per-user location — cwd varies per project, which would scatter
  // logs across every repo the user touches. paths.logFile() honours
  // OPENCODE_DEVIN_LOG → dataDir().
  return logFile();
}

const LOG_PATH = resolvePath();
const ring: string[] = [];
let fileSize = 0;

function ensureDir(p: string) {
  try { mkdirSync(dirname(p), { recursive: true }); } catch {}
}
ensureDir(LOG_PATH);

function line(level: LogLevel, event: string, data?: Record<string, unknown>): string {
  return JSON.stringify({
    t: new Date().toISOString(),
    lvl: level,
    ev: event,
    ...(data ? { d: data } : {}),
  });
}

export function write(level: LogLevel, event: string, data?: Record<string, unknown>): void {
  const l = line(level, event, data);
  ring.push(l);
  if (ring.length > MAX_RING) ring.splice(0, ring.length - MAX_RING);
  try {
    // rotate before appending when the cap is exceeded (keep one .1 backup)
    if (fileSize === 0) {
      try { fileSize = statSync(LOG_PATH).size; } catch { fileSize = 0; }
    }
    if (fileSize + l.length + 1 > FILE_MAX) {
      try { renameSync(LOG_PATH, `${LOG_PATH}.1`); } catch {}
      fileSize = 0;
    }
    appendFileSync(LOG_PATH, l + "\n", { mode: LOG_MODE });
    fileSize += l.length + 1;
  } catch { /* never let logging break a request */ }
}

export const log = {
  debug: (ev: string, d?: Record<string, unknown>) => write("debug", ev, d),
  info: (ev: string, d?: Record<string, unknown>) => write("info", ev, d),
  warn: (ev: string, d?: Record<string, unknown>) => write("warn", ev, d),
  error: (ev: string, d?: Record<string, unknown>) => write("error", ev, d),
};

/** Last N log lines — what a user pastes into a bug report. */
export function recentLines(n = 100): string[] {
  return ring.slice(-n);
}

export function logPath(): string {
  return LOG_PATH;
}

/**
 * Scrub secret-looking substrings out of free-form text (server error bodies,
 * tool output we forward) before it reaches the log. The log is meant to be
 * safe to share; defense in depth on top of explicit `redact()`.
 */
export function scrubSecrets(s: string): string {
  return s
    .replace(/devin-session-token\$[A-Za-z0-9._~+\/-]+=*/g, "devin-session-token$<redacted>")
    .replace(/eyJ[A-Za-z0-9._~+\/-]{10,}=*/g, "<jwt-redacted>")            // JWTs
    .replace(/(Bearer|Authorization)\s+[A-Za-z0-9._~+\/-]+=*/gi, "$1 <redacted>")
    .replace(/("(?:api_?key|access|refresh|token|secret|password)"\s*:\s*)"[^"]*"/gi, '$1"<redacted>"');
}

/** Redact a session/JWT for logs — keep enough to correlate, not enough to use. */
export function redact(token?: string): string | undefined {
  if (!token) return token;
  return token.length > 18 ? `${token.slice(0, 14)}…${token.slice(-6)}` : "***";
}
