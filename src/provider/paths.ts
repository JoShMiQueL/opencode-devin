/**
 * Fixed per-user data dir for the opencode-devin plugin.
 *
 * Namespaced `opencode-devin` on purpose: the reference/official Devin tooling
 * may own anything called `devin`, so we never write there. Dev phase, no
 * migration — only this dir is read.
 *
 * Resolution:  OPENCODE_DEVIN_DIR → %APPDATA%/opencode-devin → ~/.config/opencode-devin
 * Individual files: OPENCODE_DEVIN_LOG, OPENCODE_DEVIN_SESSION.
 */
import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const DIR_NAME = "opencode-devin";

export function dataDir(): string {
  const dir =
    process.env.OPENCODE_DEVIN_DIR ??
    (process.env.APPDATA
      ? join(process.env.APPDATA, DIR_NAME)                       // Windows
      : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), DIR_NAME));
  try { mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

export function logFile(): string {
  return process.env.OPENCODE_DEVIN_LOG ?? join(dataDir(), "opencode-devin.log");
}

export function sessionFile(): string {
  return process.env.OPENCODE_DEVIN_SESSION ?? join(dataDir(), "session");
}
