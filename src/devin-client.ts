import { randomUUID } from "node:crypto";
import { getDevinConfig, type DevinConfig } from "./config.js";
import { decodeMessage, fMessage, fString, fVarint, getString } from "./provider/proto.js";
import { log, redact, scrubSecrets } from "./provider/log.js";

export interface SelfInfo {
  principalType?: string;
  userId?: string;
  userName?: string;
  serviceUserId?: string;
  serviceUserName?: string;
  orgId?: string | null;
  raw: Record<string, unknown>;
}

export class DevinApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
  ) {
    super(message);
    this.name = "DevinApiError";
  }
}

export function bearerHeaders(token: string, extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  headers.set("authorization", `Bearer ${token}`);
  return headers;
}

export async function validateToken(token: string, options: {
  config?: DevinConfig;
  fetchImpl?: typeof fetch;
} = {}): Promise<SelfInfo> {
  const config = options.config ?? getDevinConfig();
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(`${config.apiUrl}/v3/self`, {
    headers: bearerHeaders(token, { accept: "application/json" }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    const action = response.status === 401 || response.status === 403
      ? "Check that the token is complete, current, and authorized for Devin."
      : "The Devin API could not validate the token right now.";
    throw new DevinApiError(`Devin token validation failed (${response.status}). ${action}`, response.status, body);
  }
  const raw = await response.json() as Record<string, unknown>;
  return {
    principalType: typeof raw.principal_type === "string" ? raw.principal_type : undefined,
    userId: typeof raw.user_id === "string" ? raw.user_id : undefined,
    userName: typeof raw.user_name === "string" ? raw.user_name : undefined,
    serviceUserId: typeof raw.service_user_id === "string" ? raw.service_user_id : undefined,
    serviceUserName: typeof raw.service_user_name === "string" ? raw.service_user_name : undefined,
    orgId: typeof raw.org_id === "string" ? raw.org_id : null,
    raw,
  };
}

export function looksLikeDevinCredential(value: string): boolean {
  const v = value.trim();
  return v.startsWith("cog_") || v.startsWith("apk_") || v.startsWith("apk_user_") ||
    v.startsWith("sk-ws-") || v.startsWith("gsk-ws-") ||
    v.startsWith("devin-session-token$") || v.split(".").length === 3;
}

export async function refreshOAuthToken(refreshToken: string, options: {
  config?: DevinConfig;
  fetchImpl?: typeof fetch;
} = {}): Promise<{ access: string; refresh: string; expires: number }> {
  const config = options.config ?? getDevinConfig();
  if (!config.clientId) throw new DevinApiError("Token refresh requires DEVIN_CLIENT_ID to be configured");
  const response = await (options.fetchImpl ?? fetch)(`${config.apiUrl}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: config.clientId,
      refresh_token: refreshToken,
    }),
  });
  if (!response.ok) {
    throw new DevinApiError(`Devin token refresh failed (${response.status})`, response.status, await response.text().catch(() => ""));
  }
  const body = await response.json() as Record<string, unknown>;
  if (typeof body.access_token !== "string") throw new DevinApiError("Devin token refresh returned no access token");
  return {
    access: body.access_token,
    refresh: typeof body.refresh_token === "string" ? body.refresh_token : refreshToken,
    expires: Date.now() + (typeof body.expires_in === "number" ? body.expires_in : 3600) * 1000,
  };
}

/** Fetch wrapper used by OpenCode-style providers: bearer injection plus one refresh-and-retry. */
export function createAuthenticatedFetch(options: {
  getAccessToken: () => Promise<string> | string;
  refresh?: () => Promise<void>;
  fetchImpl?: typeof fetch;
}): typeof fetch {
  const base = options.fetchImpl ?? fetch;
  const wrapped = async (input: RequestInfo | URL, init?: RequestInit) => {
    const send = async () => {
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${await options.getAccessToken()}`);
      return base(input, { ...init, headers });
    };
    let response = await send();
    if ((response.status === 401 || response.status === 403) && options.refresh) {
      await options.refresh();
      response = await send();
    }
    return response;
  };
  return Object.assign(wrapped, { preconnect: (base as any).preconnect?.bind(base) }) as typeof fetch;
}

// ---------- Devin/Cascade session-token machinery ----------
// OpenCode needs an LLM-style streaming model. Cognition's public v3 API is an
// agent-session control plane rather than a chat-completions inference API, so
// inference uses the same Cascade endpoint as the first-party Devin CLI. The
// long-lived browser credential mints a short-lived user JWT here; rotation is
// automatic before expiry and after authentication failures.

export interface UserJwt {
  jwt: string;
  cascadeHost: string;
  expiresAt: number;
}

const JWT_TTL_MS = 12 * 60 * 1000;
const JWT_SKEW_MS = 90 * 1000;

function expiryFromJwt(jwt: string): number {
  try {
    const part = jwt.split(".")[1];
    if (!part) return Date.now() + JWT_TTL_MS;
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { exp?: unknown };
    if (typeof payload.exp === "number" && payload.exp * 1000 > Date.now() + JWT_SKEW_MS) {
      return payload.exp * 1000 - JWT_SKEW_MS;
    }
  } catch {}
  return Date.now() + JWT_TTL_MS;
}

function osName(): string {
  switch (process.platform) {
    case "darwin": return "darwin";
    case "linux": return "linux";
    case "win32": return "windows";
    default: return process.platform;
  }
}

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

export function concatProto(parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

export function encodeMetadata(input: MetadataInput): Uint8Array {
  const version = "2.0.0";
  const parts: Uint8Array[] = [
    fString(1, "windsurf"),
    fString(2, version),
    fString(3, input.apiKey),
    fString(4, "en"),
    fString(5, osName()),
    fString(7, version),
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

export function sanitizeCascadeHost(customHost: string | undefined, fallback: string): string {
  if (!customHost) return fallback;
  let raw = customHost.trim().replace(/^https:\/\//i, "");
  if (raw.includes("/") || raw.includes("?") || raw.includes("#") || raw.includes("@")) return fallback;
  if (raw.includes("://") || raw.includes("\\")) return fallback;
  const [hostname, port] = raw.split(":", 2);
  if (!hostname || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(hostname)) return fallback;
  if (hostname.includes("..") || /^[0-9.]+$/.test(hostname)) return fallback;
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return fallback;
  if (port && !/^\d{1,5}$/.test(port)) return fallback;
  let fallbackHost = "";
  try { fallbackHost = new URL(fallback).hostname; } catch { fallbackHost = fallback; }
  const roots = new Set(["codeium.com", "devin.ai", "cognition.ai"]);
  const parts = fallbackHost.split(".");
  if (parts.length >= 2) roots.add(parts.slice(-2).join("."));
  const host = hostname.toLowerCase();
  if (![...roots].some((root) => host === root || host.endsWith(`.${root}`))) return fallback;
  return `https://${host}${port ? `:${port}` : ""}`;
}

export async function mintUserJwt(sessionToken: string, host = getDevinConfig().cascadeUrl): Promise<UserJwt> {
  const started = Date.now();
  log.info("auth.mint.start", { host, token: redact(sessionToken) });
  const body = fMessage(1, encodeMetadata({
    apiKey: sessionToken,
    sessionId: randomUUID(),
    requestId: BigInt(Date.now()),
    triggerId: randomUUID(),
  }));
  const response = await fetch(`${host}/exa.auth_pb.AuthService/GetUserJwt`, {
    method: "POST",
    headers: { "content-type": "application/proto", "connect-protocol-version": "1" },
    body: body as unknown as BodyInit,
  });
  if (!response.ok) {
    const text = await response.text();
    log.error("auth.mint.failed", { status: response.status, body: scrubSecrets(text.slice(0, 300)), ms: Date.now() - started });
    throw new DevinApiError(`Devin session validation failed (${response.status})`, response.status, text);
  }
  const message = decodeMessage(new Uint8Array(await response.arrayBuffer()));
  const jwt = getString(message, 1);
  if (!jwt) throw new DevinApiError("Devin session validation returned no user token");
  const cascadeHost = sanitizeCascadeHost(getString(message, 2), host);
  log.info("auth.mint.ok", { host, cascadeHost, jwt: redact(jwt) });
  return { jwt, cascadeHost, expiresAt: expiryFromJwt(jwt) };
}

export class DevinCredentials {
  private cached?: UserJwt;

  constructor(readonly sessionToken: string, private host = getDevinConfig().cascadeUrl) {}

  get key(): string {
    return this.sessionToken;
  }

  async jwt(): Promise<UserJwt> {
    if (!this.cached || this.cached.expiresAt - Date.now() < 30_000) {
      this.cached = await mintUserJwt(this.sessionToken, this.host);
    }
    return this.cached;
  }

  invalidate(): void {
    this.cached = undefined;
  }
}

// ---------- OpenAI/OpenCode compatibility helpers ----------

export interface NormalizedUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
}

export function normalizeUsage(usage: any): NormalizedUsage {
  const input = usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.inputTokens ?? 0;
  const output = usage?.completion_tokens ?? usage?.output_tokens ?? usage?.outputTokens ?? 0;
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: usage?.total_tokens ?? usage?.totalTokens ?? input + output,
    reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? usage?.reasoning_tokens ?? usage?.reasoningTokens,
    cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens ?? usage?.cached_input_tokens ?? usage?.cachedInputTokens,
  };
}

/** Normalize a non-streaming OpenAI-compatible/devin completion into the shape expected by OpenCode clients. */
export function normalizeChatCompletion(body: any, fallbackModel = "devin") {
  const choice = Array.isArray(body?.choices) ? body.choices[0] : undefined;
  const message = choice?.message ?? {};
  return {
    id: typeof body?.id === "string" ? body.id : `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: typeof body?.created === "number" ? body.created : Math.floor(Date.now() / 1000),
    model: typeof body?.model === "string" ? body.model : fallbackModel,
    choices: [{
      index: choice?.index ?? 0,
      finish_reason: choice?.finish_reason ?? choice?.finishReason ?? "stop",
      message: {
        role: message.role ?? "assistant",
        content: message.content ?? "",
        ...(message.reasoning_content || message.reasoning ? { reasoning_content: message.reasoning_content ?? message.reasoning } : {}),
        ...(Array.isArray(message.tool_calls) ? { tool_calls: message.tool_calls } : {}),
      },
    }],
    usage: normalizeUsage(body?.usage),
  };
}

/** Parse one SSE data payload and normalize common delta spellings, including reasoning and tool-call deltas. */
export function normalizeStreamChunk(data: string, fallbackModel = "devin") {
  if (data.trim() === "[DONE]") return { done: true as const };
  const raw = JSON.parse(data);
  const choice = Array.isArray(raw?.choices) ? raw.choices[0] : undefined;
  const delta = choice?.delta ?? {};
  return {
    done: false as const,
    chunk: {
      id: typeof raw?.id === "string" ? raw.id : `chatcmpl-${randomUUID()}`,
      object: "chat.completion.chunk",
      created: typeof raw?.created === "number" ? raw.created : Math.floor(Date.now() / 1000),
      model: typeof raw?.model === "string" ? raw.model : fallbackModel,
      choices: [{
        index: choice?.index ?? 0,
        finish_reason: choice?.finish_reason ?? choice?.finishReason ?? null,
        delta: {
          ...(delta.role ? { role: delta.role } : {}),
          ...(delta.content ? { content: delta.content } : {}),
          ...(delta.reasoning_content || delta.reasoning ? { reasoning_content: delta.reasoning_content ?? delta.reasoning } : {}),
          ...(Array.isArray(delta.tool_calls) ? { tool_calls: delta.tool_calls } : {}),
        },
      }],
      ...(raw.usage ? { usage: normalizeUsage(raw.usage) } : {}),
    },
  };
}
