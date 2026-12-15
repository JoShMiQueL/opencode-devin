import { afterEach, describe, expect, test } from "bun:test";
import {
  buildAuthorizationUrl,
  createBrowserAuthFlow,
  createManualAuthFlow,
  exchangeAuthorizationCode,
  generatePkce,
  normalizeSessionToken,
} from "../src/oauth-server.js";
import { getDevinConfig } from "../src/config.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe("PKCE authorization URL", () => {
  test("builds a CLI PKCE URL with state, challenge, and loopback redirect", () => {
    const pkce = generatePkce();
    const url = new URL(buildAuthorizationUrl({
      challenge: pkce.challenge,
      state: pkce.state,
      redirectUri: "http://127.0.0.1:4321/callback",
    }));
    expect(url.origin + url.pathname).toBe("https://app.devin.ai/auth/cli/continue");
    expect(url.searchParams.get("state")).toBe(pkce.state);
    expect(url.searchParams.get("code_challenge")).toBe(pkce.challenge);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:4321/callback");
  });

  test("uses standard OAuth parameters when DEVIN_CLIENT_ID is configured", () => {
    const config = getDevinConfig({ DEVIN_CLIENT_ID: "client-123" } as NodeJS.ProcessEnv);
    const url = new URL(buildAuthorizationUrl({ challenge: "challenge", state: "state", config }));
    expect(url.pathname).toBe("/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("client-123");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe("devin");
  });

  test("manual flow marks the URL for headless CLI use", () => {
    const flow = createManualAuthFlow();
    expect(new URL(flow.url).searchParams.get("cli_pkce_marker")).toBe("1");
  });
});

describe("loopback OAuth callback server", () => {
  test("captures a successful callback and returns English success HTML", async () => {
    const flow = await createBrowserAuthFlow({ openBrowser: false, timeoutMs: 2_000 });
    const response = await fetch(`${flow.redirectUri}?code=code-123&state=${flow.state}`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Authentication successful");
    expect(html).toContain("You can close this tab and return to OpenCode");
    await expect(flow.wait()).resolves.toEqual({ code: "code-123" });
  });

  test("rejects an invalid state and does not accept the code", async () => {
    const flow = await createBrowserAuthFlow({ openBrowser: false, timeoutMs: 2_000 });
    const response = await fetch(`${flow.redirectUri}?code=code-123&state=forged-state`);
    expect(response.status).toBe(403);
    await expect(flow.wait()).rejects.toThrow("state mismatch");
  });


  test("accepts a pasted redirect URL as a remote-browser fallback", async () => {
    const flow = await createBrowserAuthFlow({ openBrowser: false, timeoutMs: 2_000 });
    await expect(flow.submit!(`${flow.redirectUri}?code=pasted&state=forged`)).rejects.toThrow("does not match");
    await flow.submit!(`${flow.redirectUri}?code=pasted&state=${flow.state}`);
    await expect(flow.wait()).resolves.toEqual({ code: "pasted" });
  });

  test("times out and cleans up when the user never completes authorization", async () => {
    const flow = await createBrowserAuthFlow({ openBrowser: false, timeoutMs: 25 });
    await expect(flow.wait()).rejects.toThrow("Timed out waiting");
    await Bun.sleep(20);
    const response = await fetch(flow.redirectUri).catch(() => undefined);
    expect(response).toBeUndefined();
  });
});

describe("token exchange", () => {
  test("normalizes the CLI token response", async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ token: "header.payload.signature" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const result = await exchangeAuthorizationCode({
      code: "code",
      verifier: "verifier",
      redirectUri: "http://127.0.0.1:1/callback",
      fetchImpl,
    });
    expect(calls[0]?.url).toBe("https://api.devin.ai/auth/cli/token");
    expect(calls[0]?.body.code_verifier).toBe("verifier");
    expect(result.accessToken).toBe("devin-session-token$header.payload.signature");
  });

  test("does not prefix access_token or api_key exchange results", async () => {
    const fetchImpl = (async () => Response.json({ access_token: "oauth-access" })) as unknown as typeof fetch;
    const result = await exchangeAuthorizationCode({ code: "code", verifier: "verifier", fetchImpl });
    expect(result.accessToken).toBe("oauth-access");
  });

  test("normalizes API keys without adding a session prefix", () => {
    expect(normalizeSessionToken("cog_test")).toBe("cog_test");
    expect(normalizeSessionToken("apk_user_test")).toBe("apk_user_test");
  });
});

describe("Windsurf PKCE compatibility", () => {
  test("exchanges wspkce callback codes over Connect protobuf and normalizes gsk keys", async () => {
    const responseMessage = concatProtoForTest([
      stringField(1, "gsk-ws-01-secret"),
      stringField(2, "Example User"),
      stringField(3, "https://server.enterprise.windsurf.com"),
    ]);
    let contentType = "";
    const fetchImpl = (async (_url: any, init: any) => {
      contentType = new Headers(init?.headers).get("content-type") ?? "";
      return new Response(responseMessage as unknown as BodyInit, { status: 200 });
    }) as typeof fetch;
    const result = await exchangeAuthorizationCode({
      code: "wspkce$windsurf-code",
      verifier: "verifier",
      fetchImpl,
    });
    expect(contentType).toBe("application/proto");
    expect(result.accessToken).toBe("sk-ws-01-secret");
    expect(result.raw.api_server_url).toBe("https://server.enterprise.windsurf.com");
  });
});

function stringField(field: number, value: string): Uint8Array {
  const bytes = new TextEncoder().encode(value);
  return concatProtoForTest([
    new Uint8Array([(field << 3) | 2, bytes.length]),
    bytes,
  ]);
}

function concatProtoForTest(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
