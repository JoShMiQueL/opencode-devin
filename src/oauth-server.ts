import { createHash, randomBytes } from "node:crypto";
import { getDevinConfig, type DevinConfig } from "./config.js";
import { decodeMessage, fString, getString } from "./provider/proto.js";

export interface PkcePair {
  verifier: string;
  challenge: string;
  state: string;
}

export interface TokenExchangeResult {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  accountId?: string;
  enterpriseUrl?: string;
  raw: Record<string, unknown>;
}

function base64url(input: Uint8Array): string {
  return Buffer.from(input).toString("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generatePkce(): PkcePair {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge, state: base64url(randomBytes(32)) };
}

export function buildAuthorizationUrl(options: {
  challenge: string;
  state: string;
  redirectUri?: string;
  manual?: boolean;
  config?: DevinConfig;
}): string {
  const config = options.config ?? getDevinConfig();
  const standardOAuth = Boolean(config.clientId);
  const url = new URL(standardOAuth ? `${config.authUrl}/oauth/authorize` : `${config.authUrl}/auth/cli/continue`);
  if (options.redirectUri) url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("state", options.state);
  url.searchParams.set("prompt", "select_account");
  url.searchParams.set("code_challenge", options.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (standardOAuth) {
    url.searchParams.set("client_id", config.clientId!);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "devin");
  }
  url.searchParams.set("cli_pkce_marker", "1");
  return url.toString();
}

function jwtExpiry(token: string): number | undefined {
  try {
    const part = token.split(".")[1];
    if (!part) return undefined;
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof payload.exp === "number" ? payload.exp * 1000 - 5 * 60_000 : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeSessionToken(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) return trimmed;
  if (
    trimmed.startsWith("devin-session-token$") ||
    trimmed.startsWith("cog_") ||
    trimmed.startsWith("apk_") ||
    trimmed.startsWith("apk_user_") ||
    trimmed.startsWith("sk-ws-") ||
    trimmed.startsWith("gsk-ws-")
  ) return trimmed;
  return `devin-session-token$${trimmed}`;
}

async function readError(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  return `${response.status}${text ? ` ${text.slice(0, 500)}` : ""}`;
}

function parseTokenBody(data: Record<string, unknown>, config: DevinConfig): TokenExchangeResult {
  const access =
    typeof data.access_token === "string" ? data.access_token :
    typeof data.token === "string" ? data.token :
    typeof data.api_key === "string" ? data.api_key :
    typeof data.session_token === "string" ? data.session_token : undefined;
  if (!access) throw new Error("Devin token exchange succeeded but returned no access token");
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : undefined;
  const credential = typeof data.token === "string" || typeof data.session_token === "string"
    ? normalizeSessionToken(access)
    : normalizeWindsurfKey(access);
  return {
    accessToken: credential,
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
    expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : jwtExpiry(access) ?? Date.now() + 30 * 24 * 3600 * 1000,
    accountId: typeof data.account_id === "string" ? data.account_id : undefined,
    enterpriseUrl: typeof data.devin_webapp_host === "string" ? data.devin_webapp_host : config.authUrl,
    raw: data,
  };
}


function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function normalizeWindsurfKey(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith("gsk-") ? `sk-${trimmed.slice(4)}` : trimmed;
}

async function exchangeWindsurfCode(options: {
  code: string;
  verifier: string;
  config: DevinConfig;
  fetchImpl: typeof fetch;
}): Promise<TokenExchangeResult> {
  const body = concatBytes([fString(1, options.code), fString(2, options.verifier)]);
  const response = await options.fetchImpl(`${options.config.cascadeUrl}/exa.seat_management_pb.SeatManagementService/ExchangePKCEAuthorizationCode`, {
    method: "POST",
    headers: {
      "content-type": "application/proto",
      "connect-protocol-version": "1",
      accept: "*/*",
    },
    body: body as unknown as BodyInit,
  });
  if (!response.ok) {
    throw new Error(`Windsurf PKCE exchange failed: ${await readError(response)}`);
  }
  const message = decodeMessage(new Uint8Array(await response.arrayBuffer()));
  const apiKey = normalizeWindsurfKey(getString(message, 1) ?? "");
  if (!apiKey) throw new Error("Windsurf PKCE exchange returned no API key");
  return {
    accessToken: apiKey,
    expiresAt: Date.now() + 365 * 24 * 3600 * 1000,
    enterpriseUrl: getString(message, 4) ?? options.config.authUrl,
    raw: {
      api_key: apiKey,
      name: getString(message, 2),
      api_server_url: getString(message, 3),
      devin_webapp_host: getString(message, 4),
      devin_api_url: getString(message, 5),
    },
  };
}

export async function exchangeAuthorizationCode(options: {
  code: string;
  verifier: string;
  redirectUri?: string;
  config?: DevinConfig;
  fetchImpl?: typeof fetch;
}): Promise<TokenExchangeResult> {
  const config = options.config ?? getDevinConfig();
  const fetchImpl = options.fetchImpl ?? fetch;
  if (options.code.startsWith("wspkce$")) {
    return exchangeWindsurfCode({
      code: options.code.slice("wspkce$".length),
      verifier: options.verifier,
      config,
      fetchImpl,
    });
  }
  const body = {
    code: options.code,
    code_verifier: options.verifier,
    ...(options.redirectUri ? { redirect_uri: options.redirectUri } : {}),
  };
  const headers = { accept: "application/json", "content-type": "application/json" };

  if (config.clientId) {
    const response = await fetchImpl(`${config.apiUrl}/oauth/token`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: config.clientId,
        ...body,
      }),
    });
    if (!response.ok) throw new Error(`Devin OAuth token exchange failed: ${await readError(response)}`);
    return parseTokenBody(await response.json() as Record<string, unknown>, config);
  }

  const cli = await fetchImpl(`${config.apiUrl}/auth/cli/token`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (cli.ok) return parseTokenBody(await cli.json() as Record<string, unknown>, config);

  // Newer Cognition deployments expose the same exchange as Connect-RPC. Keep
  // this as a compatibility fallback while retaining the widely deployed CLI endpoint.
  if ([404, 405, 501].includes(cli.status)) {
    const rpc = await fetchImpl(`${config.apiUrl}/exa.seat_management_pb.SeatManagementService/ExchangePKCEAuthorizationCode`, {
      method: "POST",
      headers: { ...headers, "connect-protocol-version": "1" },
      body: JSON.stringify(body),
    });
    if (rpc.ok) return parseTokenBody(await rpc.json() as Record<string, unknown>, config);
    throw new Error(`Devin token exchange failed: ${await readError(rpc)}`);
  }
  throw new Error(`Devin token exchange failed: ${await readError(cli)}`);
}

export const AUTH_SUCCESS_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Devin authentication</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d12;color:#eef2ff;font-family:Inter,system-ui,-apple-system,Segoe UI,sans-serif}.card{max-width:420px;padding:40px;border:1px solid #263145;border-radius:16px;background:#111622;text-align:center;box-shadow:0 20px 60px #0008}.badge{width:44px;height:44px;margin:0 auto 18px;border-radius:50%;display:grid;place-items:center;background:#123d2b;color:#4ade80;font-size:24px}h1{font-size:20px;margin:0 0 10px}p{color:#aab4c8;line-height:1.5;margin:0}</style></head>
<body><main class="card"><div class="badge">&#10003;</div><h1>Authentication successful</h1><p>You can close this tab and return to OpenCode.</p></main><script>setTimeout(()=>window.close(),2500)</script></body></html>`;

const AUTH_ERROR_HTML = (message: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Devin authentication failed</title></head><body style="font-family:system-ui;padding:2rem"><h1>Authentication failed</h1><p>${message}</p><p>Return to OpenCode and try again.</p></body></html>`;

export interface BrowserAuthFlow {
  url: string;
  redirectUri: string;
  verifier: string;
  state: string;
  wait(): Promise<{ code: string }>;
  submit?(redirect: string): Promise<void>;
  close(): void;
}

export async function createBrowserAuthFlow(options: {
  config?: DevinConfig;
  timeoutMs?: number;
  signal?: AbortSignal;
  openBrowser?: boolean;
} = {}): Promise<BrowserAuthFlow> {
  const config = options.config ?? getDevinConfig();
  const pkce = generatePkce();
  let resolveCallback!: (value: { code: string }) => void;
  let rejectCallback!: (error: Error) => void;
  let settled = false;
  const callbackPromise = new Promise<{ code: string }>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  // Late listeners are normal in OpenCode auth flows; prevent a rejection that
  // happens before callback() is invoked from becoming an unhandled rejection.
  callbackPromise.catch(() => {});

  const finish = (error?: Error, value?: { code: string }) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    setTimeout(() => server.stop(true), 10);
    if (error) rejectCallback(error);
    else resolveCallback(value!);
  };

  const html = (body: string, status = 200) => new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== config.callbackPath) return new Response("Not found", { status: 404 });
      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (error) {
        finish(new Error(`Devin authorization failed: ${error}`));
        return html(AUTH_ERROR_HTML("The authorization request was denied or cancelled."), 400);
      }
      if (!code || !state) {
        finish(new Error("Devin callback did not include an authorization code and state"));
        return html(AUTH_ERROR_HTML("The callback was missing required parameters."), 400);
      }
      if (state !== pkce.state) {
        finish(new Error("Devin callback state mismatch; the request may have been forged or replayed"));
        return html(AUTH_ERROR_HTML("The security state did not match."), 403);
      }
      finish(undefined, { code });
      return html(AUTH_SUCCESS_HTML);
    },
  });

  const timeoutMs = options.timeoutMs ?? config.authTimeoutMs;
  const timer = setTimeout(() => finish(new Error(`Timed out waiting for Devin authorization after ${Math.round(timeoutMs / 1000)} seconds`)), timeoutMs);
  const onAbort = () => finish(new Error("Devin authorization was cancelled"));
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener("abort", onAbort, { once: true });

  const redirectUri = `http://127.0.0.1:${server.port}${config.callbackPath}`;
  const url = buildAuthorizationUrl({
    challenge: pkce.challenge,
    state: pkce.state,
    redirectUri,
    config,
  });
  const flow: BrowserAuthFlow = {
    url,
    redirectUri,
    verifier: pkce.verifier,
    state: pkce.state,
    wait: () => callbackPromise,
    submit: async (redirect: string) => {
      const url = new URL(redirect);
      const state = url.searchParams.get("state");
      const code = url.searchParams.get("code");
      if (state !== pkce.state) throw new Error("The pasted redirect URL does not match this authorization attempt");
      if (!code) throw new Error("The pasted redirect URL does not contain an authorization code");
      finish(undefined, { code });
    },
    close: () => finish(new Error("Devin authorization was cancelled")),
  };
  if (options.openBrowser !== false) openBrowser(url);
  return flow;
}

export function createManualAuthFlow(options: { config?: DevinConfig } = {}) {
  const config = options.config ?? getDevinConfig();
  const pkce = generatePkce();
  return {
    verifier: pkce.verifier,
    state: pkce.state,
    url: buildAuthorizationUrl({
      challenge: pkce.challenge,
      state: pkce.state,
      manual: true,
      config,
    }),
  };
}

export function openBrowser(url: string): void {
  const command = process.platform === "win32"
    ? ["cmd", "/c", "start", "", url]
    : process.platform === "darwin"
      ? ["open", url]
      : ["xdg-open", url];
  Bun.spawn(command, { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
}
