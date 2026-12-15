import { describe, expect, test } from "bun:test";
import {
  createAuthenticatedFetch,
  normalizeChatCompletion,
  normalizeStreamChunk,
  normalizeUsage,
  validateToken,
} from "../src/devin-client.js";
import { manualCredential } from "../src/plugin.js";

describe("token validation and manual fallback", () => {
  test("validates a pasted cog API key against /v3/self before returning it", async () => {
    let authorization = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: any, init: any) => {
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      return Response.json({ principal_type: "service_user", service_user_name: "CI Bot" });
    }) as typeof fetch;
    try {
      const credential = await manualCredential("cog_test_key", "unused-verifier");
      expect(credential.access).toBe("cog_test_key");
      expect(authorization).toBe("Bearer cog_test_key");
      expect(credential.metadata?.name).toBe("CI Bot");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("rejects an empty manual credential with an actionable error", async () => {
    await expect(manualCredential("", "unused-verifier")).rejects.toThrow("Enter an authorization code or a Devin API key");
  });

  test("validateToken maps authorization failures to actionable errors", async () => {
    const fetchImpl = (async () => new Response("expired", { status: 401 })) as unknown as typeof fetch;
    await expect(validateToken("bad", { fetchImpl })).rejects.toThrow("Check that the token is complete, current, and authorized");
  });
});

describe("authenticated fetch", () => {
  test("injects bearer tokens and retries once after refresh", async () => {
    const seen: string[] = [];
    let access = "old-token";
    const fetchImpl = (async (_input: any, init: any) => {
      seen.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Response("ok", { status: seen.length === 1 ? 401 : 200 });
    }) as typeof fetch;
    const authed = createAuthenticatedFetch({
      getAccessToken: () => access,
      refresh: async () => { access = "new-token"; },
      fetchImpl,
    });
    const response = await authed("https://api.devin.ai/v3/self");
    expect(response.status).toBe(200);
    expect(seen).toEqual(["Bearer old-token", "Bearer new-token"]);
  });
});

describe("OpenCode compatibility normalization", () => {
  test("normalizes usage aliases and token details", () => {
    expect(normalizeUsage({
      prompt_tokens: 10,
      completion_tokens: 4,
      completion_tokens_details: { reasoning_tokens: 3 },
      prompt_tokens_details: { cached_tokens: 2 },
    })).toEqual({
      inputTokens: 10,
      outputTokens: 4,
      totalTokens: 14,
      reasoningTokens: 3,
      cachedInputTokens: 2,
    });
  });

  test("normalizes non-streaming content, reasoning, and tool calls", () => {
    const normalized = normalizeChatCompletion({
      choices: [{
        message: {
          role: "assistant",
          content: "answer",
          reasoning_content: "thinking",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
        },
        finish_reason: "tool_calls",
      }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    }, "swe-2.1");
    expect(normalized.object).toBe("chat.completion");
    expect(normalized.model).toBe("swe-2.1");
    expect(normalized.choices[0]?.message.content).toBe("answer");
    expect((normalized.choices[0]?.message as any).reasoning_content).toBe("thinking");
    expect((normalized.choices[0]?.message as any).tool_calls).toHaveLength(1);
    expect(normalized.usage.totalTokens).toBe(5);
  });

  test("normalizes streaming SSE deltas including reasoning and completion markers", () => {
    const delta = normalizeStreamChunk(JSON.stringify({
      choices: [{ delta: { content: "hello", reasoning: "thinking" }, finish_reason: null }],
    }), "swe-2.1");
    expect(delta.done).toBe(false);
    if (!delta.done) {
      expect(delta.chunk.choices[0]?.delta.content).toBe("hello");
      expect((delta.chunk.choices[0]?.delta as any).reasoning_content).toBe("thinking");
    }
    expect(normalizeStreamChunk("[DONE]").done).toBe(true);
  });
});
