/**
 * Devin auth — clean-room implementation.
 *
 * Token ladder:
 *   PKCE (app.devin.ai/auth/cli/continue)
 *     → POST api.devin.ai/auth/cli/token        → devin-session-token$<jwt>
 *     → POST {cascade}/exa.auth_pb.AuthService/GetUserJwt → user_jwt (~24min)
 *
 * The session token is long-lived and stored by opencode's credential store;
 * user_jwt is short-lived, minted lazily and cached in memory per process.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { decodeMessage, fMessage, fString, fVarint, getBytes, getString } from "./proto.js";
import { log, redact, scrubSecrets } from "./log.js";

export const APP_ORIGIN = "https://app.devin.ai";
export const API_ORIGIN = "https://api.devin.ai";
export const DEFAULT_CASCADE_HOST = "https://server.codeium.com";
export const SESSION_PREFIX = "devin-session-token$";

export interface StoredCredential {
  sessionToken: string; // devin-session-token$<jwt>
}

export interface UserJwt {
  jwt: string;
  cascadeHost: string; // tenant override or DEFAULT_CASCADE_HOST
  expiresAt: number;   // ms epoch
}

// ---------- PKCE ----------

function b64url(buf: Uint8Array): string {
  return Buffer.from(buf).toString("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pkcePair(): { verifier: string; challenge: string; state: string } {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(32));
  return { verifier, challenge, state };
}

function authorizeUrl(challenge: string, state: string, redirectUri?: string): string {
  const u = new URL(`${APP_ORIGIN}/auth/cli/continue`);
  u.searchParams.set("state", state);
  u.searchParams.set("prompt", "select_account");
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  if (redirectUri) u.searchParams.set("redirect_uri", redirectUri);
  return u.toString();
}

async function exchangeCode(code: string, verifier: string): Promise<StoredCredential> {
  const res = await fetch(`${API_ORIGIN}/auth/cli/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier }),
  });
  if (!res.ok) throw new Error(`token exchange failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { token?: string };
  if (!body.token) throw new Error("token exchange returned no token");
  return { sessionToken: `${SESSION_PREFIX}${body.token}` };
}

const LOGIN_SUCCESS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Devin · Connected</title>
<style>
  *{margin:0;box-sizing:border-box}
  body{
    min-height:100vh;display:flex;align-items:center;justify-content:center;
    background:#0c0e12;color:#e8eaf0;
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;
  }
  .card{
    text-align:center;padding:48px 40px;border-radius:16px;
    background:#12151c;border:1px solid #23283a;
    box-shadow:0 24px 60px rgba(0,0,0,.5);max-width:360px;
  }
  .mark{
    width:56px;height:56px;margin:0 auto 20px;border-radius:14px;
    background:linear-gradient(135deg,#6c5ce7,#3ec6d8);
    display:flex;align-items:center;justify-content:center;
    font-size:28px;font-weight:700;color:#fff;
  }
  .check{
    width:40px;height:40px;margin:0 auto 14px;border-radius:50%;
    background:#1d3a2a;color:#3ddc84;display:flex;
    align-items:center;justify-content:center;font-size:20px;
  }
  h1{font-size:18px;font-weight:600;margin-bottom:8px}
  p{font-size:13px;color:#8b93a7;line-height:1.5}
  .dim{margin-top:14px;font-size:11px;color:#5a6377}
</style>
</head>
<body>
  <div class="card">
    <div class="mark">D</div>
    <div class="check">&#10003;</div>
    <h1>Connected to Devin</h1>
    <p>Your session is linked. Return to opencode — the model catalog is loading.</p>
    <p class="dim">You can close this tab.</p>
  </div>
  <script>setTimeout(()=>window.close(),2500)</script>
</body>
</html>`;

// ---------- login flows ----------

export interface LoginFlow {
  url: string;
  finish: (code?: string) => Promise<StoredCredential>;
}

/** Browser flow: loopback redirect, no paste needed. */
export async function loginAuto(): Promise<LoginFlow> {
  const { verifier, challenge, state } = pkcePair();

  const server = createServer();
  const callback = new Promise<{ code: string; state: string }>((resolve, reject) => {
    server.on("request", (req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname !== "/callback") { res.statusCode = 404; res.end(); return; }
      const code = u.searchParams.get("code");
      const st = u.searchParams.get("state");
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(LOGIN_SUCCESS_HTML);
      if (code && st) resolve({ code, state: st });
      else reject(new Error("callback missing code/state"));
    });
    server.on("error", reject);
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const url = authorizeUrl(challenge, state, `http://127.0.0.1:${port}/callback`);

  return {
    url,
    finish: async () => {
      try {
        const cb = await callback;
        if (cb.state !== state) throw new Error("state mismatch");
        return await exchangeCode(cb.code, verifier);
      } finally {
        server.close();
      }
    },
  };
}

/** Headless flow: webapp shows the code, user pastes it back. */
export async function loginManual(): Promise<LoginFlow> {
  const { verifier, challenge, state } = pkcePair();
  return {
    url: authorizeUrl(challenge, state),
    finish: async (code) => {
      if (!code) throw new Error("manual login requires the pasted code");
      return exchangeCode(code.trim(), verifier);
    },
  };
}

// ---------- user_jwt mint ----------

// The server's user_jwt expires in ~15min (observed: requests start failing
// with `unauthenticated / an internal error occurred` at ~15min), NOT 24min.
// Prefer the JWT's own `exp` with a safety margin; the fallback is shorter
// than the real TTL so we always rotate before the server rejects us.
const JWT_TTL_MS = 12 * 60 * 1000;
const JWT_SKEW_MS = 90 * 1000;

function jwtExpiry(jwt: string): number {
  try {
    const part = jwt.split(".")[1];
    if (!part) return Date.now() + JWT_TTL_MS;
    const payload = JSON.parse(
      Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
    );
    if (typeof payload.exp === "number" && payload.exp * 1000 > Date.now() + JWT_SKEW_MS) {
      return payload.exp * 1000 - JWT_SKEW_MS;
    }
  } catch {
    // malformed / non-JWT payload — fall back to the conservative TTL
  }
  return Date.now() + JWT_TTL_MS;
}

const VERSION_STRING = "2.0.0";

function osName(): string {
  switch (process.platform) {
    case "darwin": return "darwin";
    case "linux": return "linux";
    case "win32": return "windows";
    default: return process.platform;
  }
}

/** google.protobuf.Timestamp body — field 1 = seconds, field 2 = nanos. */
function encodeTimestampBody(): Uint8Array {
  const ms = Date.now();
  return concatProto([
    fVarint(1, BigInt(Math.floor(ms / 1000))),
    fVarint(2, (ms % 1000) * 1_000_000),
  ]);
}

export interface MetadataInput {
  apiKey: string;
  sessionId: string;
  requestId: bigint;
  triggerId: string;
  userJwt?: string;
}

/**
 * Full `Metadata` proto — matches the Windsurf language_server layout the
 * server validates: ideName/version/apiKey/locale/os/ideVersion/requestId/
 * sessionId/ideName/timestamp/triggerId/"Unset"/ideName (+21 userJwt).
 */
export function encodeMetadata(input: MetadataInput): Uint8Array {
  const parts: Uint8Array[] = [
    fString(1, "windsurf"),
    fString(2, VERSION_STRING),
    fString(3, input.apiKey),
    fString(4, "en"),
    fString(5, osName()),
    fString(7, VERSION_STRING),
    fVarint(9, input.requestId),
    fString(10, input.sessionId),
    fString(12, "windsurf"),
    fMessage(16, encodeTimestampBody()),
    fString(25, input.triggerId),
    fString(26, "Unset"),
    fString(28, "windsurf"),
  ];
  if (input.userJwt) parts.push(fString(21, input.userJwt));
  return concatProto(parts);
}

export function concatProto(parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

/**
 * Server-returned `customApiServerUrl` → trusted cascade host.
 *
 * The minted user_jwt AND the long-lived session token (Metadata.apiKey) are
 * sent to this host, so a hostile or compromised response must not be able to
 * point us at an arbitrary server. Accept only https URLs whose hostname is a
 * plain DNS name (no userinfo, no path/query/fragment, no IP literal) and
 * which sits under the same registrable domain as the trusted host or under
 * `codeium.com` / `devin.ai` / `cognition.ai`. Otherwise keep `fallback`.
 */
export function sanitizeCascadeHost(customHost: string | undefined, fallback: string): string {
  if (!customHost) return fallback;
  let raw = customHost.trim();
  // tolerate a bare hostname; refuse anything that already carries a scheme
  // other than https, userinfo, a path, or a query/fragment.
  raw = raw.replace(/^https:\/\//i, "");
  if (raw.includes("/") || raw.includes("?") || raw.includes("#") || raw.includes("@")) return fallback;
  if (raw.includes("://") || raw.includes("\\")) return fallback;
  const [hostname, port] = raw.split(":", 2);
  if (!hostname || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(hostname)) return fallback;
  if (hostname.includes("..")) return fallback;
  if (/^[0-9.]+$/.test(hostname)) return fallback; // IP literals
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return fallback;
  if (port && !/^\d{1,5}$/.test(port)) return fallback;
  const trustedRoots = ["codeium.com", "devin.ai", "cognition.ai"];
  let fallbackHost = "";
  try { fallbackHost = new URL(fallback).hostname; } catch { fallbackHost = fallback; }
  const allowed = (h: string, root: string) => h === root || h.endsWith(`.${root}`);
  const roots = new Set([...trustedRoots]);
  // allow subdomains of the trusted host itself (e.g. tenant.codeium.com
  // when trusted host is server.codeium.com) — never a different domain.
  const fallbackParts = fallbackHost.split(".");
  if (fallbackParts.length >= 2) roots.add(fallbackParts.slice(-2).join("."));
  const ok = [...roots].some((r) => allowed(hostname.toLowerCase(), r));
  if (!ok) return fallback;
  const portSuffix = port ? `:${port}` : "";
  return `https://${hostname.toLowerCase()}${portSuffix}`;
}

/** Mint a short-lived user_jwt from the session token. */
export async function mintUserJwt(sessionToken: string, host = DEFAULT_CASCADE_HOST): Promise<UserJwt> {
  const t0 = Date.now();
  log.info("auth.mint.start", { host, token: redact(sessionToken) });
  const body = fMessage(1, encodeMetadata({
    apiKey: sessionToken,
    sessionId: randomUUID(),
    requestId: BigInt(Date.now()),
    triggerId: randomUUID(),
  }));
  const res = await fetch(`${host}/exa.auth_pb.AuthService/GetUserJwt`, {
    method: "POST",
    headers: {
      "content-type": "application/proto",
      "connect-protocol-version": "1",
    },
    body, // unary application/proto = raw proto body, no connect frame
  });
  if (!res.ok) {
    const text = await res.text();
    log.error("auth.mint.failed", { status: res.status, body: scrubSecrets(text.slice(0, 300)), ms: Date.now() - t0 });
    throw new Error(`GetUserJwt failed: ${res.status} ${text}`);
  }

  const raw = new Uint8Array(await res.arrayBuffer());
  const msg = decodeMessage(raw); // unary response = raw proto body
  const jwt = getString(msg, 1);
  if (!jwt) {
    log.error("auth.mint.nojwt", { host, bytes: raw.length });
    throw new Error("GetUserJwt response missing jwt field");
  }
  const customHost = getString(msg, 2); // customApiServerUrl (tenant override)
  const cascadeHost = sanitizeCascadeHost(customHost, host);
  log.info("auth.mint.ok", { host, cascadeHost, customHost: customHost ?? null, jwt: redact(jwt) });
  return {
    jwt,
    cascadeHost,
    expiresAt: jwtExpiry(jwt),
  };
}

// ---------- cached credential helper ----------

export class DevinCredentials {
  private cached?: UserJwt;

  constructor(private sessionToken: string, private host = DEFAULT_CASCADE_HOST) {}

  /** Stable cache key (in-memory only — never logged). */
  get key(): string {
    return this.sessionToken;
  }

  /** Fresh user_jwt, re-minting before expiry (or when invalidated). */
  async jwt(): Promise<UserJwt> {
    if (!this.cached || this.cached.expiresAt - Date.now() < 30_000) {
      this.cached = await mintUserJwt(this.sessionToken, this.host);
    }
    return this.cached;
  }

  /** Force re-mint (call after a 401). */
  invalidate(): void {
    this.cached = undefined;
  }
}
