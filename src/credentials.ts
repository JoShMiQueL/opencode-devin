/** Credential-shape normalization shared by browser, manual, and inference auth paths. */

export function normalizeWindsurfKey(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith("gsk-") ? `sk-${trimmed.slice(4)}` : trimmed;
}

export function normalizeSessionToken(token: string): string {
  const trimmed = normalizeWindsurfKey(token);
  if (!trimmed) return trimmed;
  if (
    trimmed.startsWith("devin-session-token$") ||
    trimmed.startsWith("cog_") ||
    trimmed.startsWith("apk_") ||
    trimmed.startsWith("apk_user_") ||
    trimmed.startsWith("sk-ws-")
  ) return trimmed;
  return `devin-session-token$${trimmed}`;
}

export function looksLikeDevinCredential(value: string): boolean {
  const v = value.trim();
  return v.startsWith("cog_") || v.startsWith("apk_") || v.startsWith("apk_user_") ||
    v.startsWith("sk-ws-") || v.startsWith("gsk-ws-") ||
    v.startsWith("devin-session-token$") || v.split(".").length === 3;
}

/** Decode a JWT exp claim as milliseconds, returning undefined for opaque/invalid tokens. */
export function jwtExpiryMs(token: string, skewMs = 0): number | undefined {
  try {
    const part = token.split(".")[1];
    if (!part) return undefined;
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof payload.exp === "number" ? payload.exp * 1000 - skewMs : undefined;
  } catch {
    return undefined;
  }
}
