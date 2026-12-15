import type { AuthHook, Plugin } from "@opencode-ai/plugin";
import { getDevinConfig } from "./config.js";
import {
  createBrowserAuthFlow,
  createManualAuthFlow,
  exchangeAuthorizationCode,
  normalizeSessionToken,
} from "./oauth-server.js";
import {
  createAuthenticatedFetch,
  looksLikeDevinCredential,
  validateToken,
} from "./devin-client.js";

const PROVIDER = "devin";

function modelShape(providerID: string, id: string, name: string) {
  return {
    id,
    providerID,
    family: "swe",
    name,
    api: { type: "aisdk", package: "opencode-devin/provider" },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: { field: "reasoning_content" },
    },
    request: { headers: {}, body: {} },
    variants: ["low", "medium", "high"].map((effort) => ({
      id: effort,
      headers: {},
      body: { reasoningEffort: effort },
    })),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: 200_000, output: 32_000 },
  } as any;
}

async function validateManualCredential(value: string) {
  const input = value.trim();
  if (!input) return { type: "failed" as const };
  if (!looksLikeDevinCredential(input)) return { type: "failed" as const };
  const key = normalizeSessionToken(input);
  try {
    const info = await validateToken(key);
    return {
      type: "success" as const,
      key,
      metadata: {
        principal: info.userName ?? info.serviceUserName ?? info.principalType ?? "Devin account",
      },
    };
  } catch {
    return { type: "failed" as const };
  }
}

/** Classic OpenCode 1.x plugin entrypoint. The package root targets OpenCode 2.x. */
export const LegacyDevinPlugin: Plugin = async () => ({
  auth: {
    provider: PROVIDER,
    loader: async (getAuth) => {
      const auth = await getAuth();
      const token = auth.type === "oauth" ? auth.access : auth.type === "api" || auth.type === "wellknown" ? auth.key : "";
      if (!token) return {};
      return {
        apiKey: token,
        baseURL: getDevinConfig().apiUrl,
        fetch: createAuthenticatedFetch({ getAccessToken: () => token }),
      };
    },
    methods: [
      {
        type: "oauth",
        label: "Connect with browser (recommended)",
        async authorize() {
          const flow = await createBrowserAuthFlow();
          return {
            url: flow.url,
            instructions: "Sign in to Devin in the browser tab that just opened. If it did not open, use the URL shown here.",
            method: "auto",
            async callback() {
              try {
                const { code } = await flow.wait();
                const exchange = await exchangeAuthorizationCode({ code, verifier: flow.verifier, redirectUri: flow.redirectUri });
                await validateToken(exchange.accessToken);
                return {
                  type: "success",
                  access: exchange.accessToken,
                  refresh: exchange.refreshToken ?? exchange.accessToken,
                  expires: exchange.expiresAt,
                  enterpriseUrl: exchange.enterpriseUrl,
                };
              } catch {
                return { type: "failed" };
              }
            },
          };
        },
      },
      {
        type: "oauth",
        label: "Connect manually with authorization code",
        async authorize() {
          const flow = createManualAuthFlow();
          return {
            url: flow.url,
            instructions: `Open the URL, sign in to Devin, copy the authorization code, and paste it here. API keys can be created at ${getDevinConfig().authUrl}/settings/api-keys and used with the next method.`,
            method: "code",
            async callback(code) {
              try {
                const exchange = await exchangeAuthorizationCode({ code: code.trim(), verifier: flow.verifier });
                await validateToken(exchange.accessToken);
                return {
                  type: "success",
                  access: exchange.accessToken,
                  refresh: exchange.refreshToken ?? exchange.accessToken,
                  expires: exchange.expiresAt,
                  enterpriseUrl: exchange.enterpriseUrl,
                };
              } catch {
                return { type: "failed" };
              }
            },
          };
        },
      },
      {
        type: "api",
        label: "Connect manually with an API key",
        prompts: [{
          type: "text",
          key: "api_key",
          message: `Paste a Devin Personal Access Token or service user API key from ${getDevinConfig().authUrl}/settings/api-keys`,
          placeholder: "cog_...",
          validate: (value) => looksLikeDevinCredential(value) ? undefined : "Enter a Devin credential starting with cog_ or a browser session token",
        }],
        async authorize(inputs) {
          return validateManualCredential(inputs?.api_key ?? "");
        },
      },
    ],
  } satisfies AuthHook,
  provider: {
    id: PROVIDER,
    async models() {
      return {
        "swe-2.1": modelShape(PROVIDER, "swe-2.1", "SWE-2.1"),
        "swe-2": modelShape(PROVIDER, "swe-2", "SWE-2"),
      };
    },
  },
});

export default LegacyDevinPlugin;
