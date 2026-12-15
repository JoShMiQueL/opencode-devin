export interface DevinConfig {
  apiUrl: string;
  authUrl: string;
  clientId?: string;
  cascadeUrl: string;
  callbackPath: string;
  authTimeoutMs: number;
}

const trimSlash = (value: string) => value.replace(/\/+$/, "");

export function getDevinConfig(env: NodeJS.ProcessEnv = process.env): DevinConfig {
  return {
    apiUrl: trimSlash(env.DEVIN_API_URL || "https://api.devin.ai"),
    authUrl: trimSlash(env.DEVIN_AUTH_URL || "https://app.devin.ai"),
    clientId: env.DEVIN_CLIENT_ID || undefined,
    cascadeUrl: trimSlash(env.DEVIN_CASCADE_URL || "https://server.codeium.com"),
    callbackPath: env.DEVIN_CALLBACK_PATH || "/callback",
    authTimeoutMs: Number(env.DEVIN_AUTH_TIMEOUT_MS || 180_000),
  };
}

export function resolveConfig(config?: DevinConfig): DevinConfig {
  return config ?? getDevinConfig();
}

export function resolveFetch(fetchImpl?: typeof fetch): typeof fetch {
  return fetchImpl ?? fetch;
}
