/**
 * Standalone Devin PKCE login.
 *   bun run scripts/login.ts
 *
 * Opens the browser on app.devin.ai/auth/cli/continue, catches the loopback
 * callback, exchanges the code, verifies the token by minting a user_jwt,
 * then persists the session token to the per-user data dir (gitignored by
 * location — never inside a repo).
 */
import { writeFileSync } from "node:fs";
import { loginAuto, mintUserJwt, SESSION_PREFIX } from "../src/provider/auth.js";
import { sessionFile } from "../src/provider/paths.js";

// Fixed per-user location (%APPDATA%/opencode-devin/session or
// ~/.config/opencode-devin/session) — the plugin reads it from anywhere.
const TOKEN_FILE = sessionFile();

const flow = await loginAuto();
console.log("\nOpening Devin login in your browser…");
console.log("If it doesn't open, paste this URL manually:\n\n  " + flow.url + "\n");

// cmd `start` splits on & — use rundll32 url.dll,FileProtocolHandler instead
const openCmd =
  process.platform === "win32"
    ? ["rundll32", "url.dll,FileProtocolHandler", flow.url]
    : process.platform === "darwin"
      ? ["open", flow.url]
      : ["xdg-open", flow.url];
Bun.spawn(openCmd, { stdout: "ignore", stderr: "ignore" });

console.log("Waiting for the login callback on 127.0.0.1…");
const cred = await flow.finish();
console.log("Got session token (redacted).");

if (!cred.sessionToken.startsWith(SESSION_PREFIX))
  throw new Error("unexpected token format");

// verify it end-to-end: mint a user_jwt against the cascade host
console.log("Verifying: minting user_jwt via GetUserJwt…");
const uj = await mintUserJwt(cred.sessionToken);
console.log("user_jwt OK — cascade host:", uj.cascadeHost);

writeFileSync(TOKEN_FILE, cred.sessionToken + "\n", { mode: 0o600 });
console.log(`\nSaved to ${TOKEN_FILE}\n`);
console.log("Run a test:");
console.log('  opencode run --standalone -m devin/swe-2 "say OK"');
