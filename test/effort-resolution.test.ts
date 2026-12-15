import { describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OPENCODE_DEVIN_DIR = mkdtempSync(join(tmpdir(), "opencode-devin-test-"));

const { CascadeLanguageModel } = await import("../src/provider/index.js");
const { concat, decodeMessage, fMessage, fString, fVarint, getString } = await import("../src/provider/proto.js");

function frame(payload: Uint8Array, flags = 0): Uint8Array {
  const head = new Uint8Array(5);
  head[0] = flags;
  new DataView(head.buffer).setUint32(1, payload.length);
  return concat(head, payload);
}

function decodeRequestFrame(body: BodyInit | null | undefined) {
  const bytes = body instanceof Uint8Array ? body : new Uint8Array(body as ArrayBuffer);
  const flags = bytes[0];
  const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(1);
  let payload = bytes.subarray(5, 5 + length);
  if (flags & 0x01) payload = gunzipSync(payload);
  return decodeMessage(payload);
}

function catalogResponse() {
  const entry = concat(
    fString(1, "SWE-2.1 Medium Lightning"),
    fVarint(4, 0),
    fVarint(18, 200_000),
    fString(22, "swe-2-1-medium-lightning"),
  );
  return new Response(fMessage(1, entry) as unknown as BodyInit, { status: 200 });
}

function chatResponse() {
  return new Response(frame(new TextEncoder().encode("{}"), 0x02) as unknown as BodyInit, {
    status: 200,
    headers: { "content-type": "application/connect+proto" },
  });
}

async function captureModelUid(modelID: string, providerOptions?: Record<string, any>) {
  const realFetch = globalThis.fetch;
  const modelUids: string[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    const target = String(url);
    if (target.includes("GetCliModelConfigs") || target.includes("GetCascadeModelConfigs")) return catalogResponse();
    if (target.includes("GetChatMessage")) {
      modelUids.push(getString(decodeRequestFrame(init?.body), 21) ?? "");
      return chatResponse();
    }
    throw new Error(`unexpected fetch ${target}`);
  }) as unknown as typeof fetch;
  try {
    const creds = {
      sessionToken: "test-session-token",
      jwt: async () => ({ jwt: "test-jwt", cascadeHost: "https://cascade.test", expiresAt: Date.now() + 60_000 }),
      invalidate() {},
    };
    const language = new CascadeLanguageModel(modelID, creds as any);
    for await (const _part of (language as any).streamParts({
      prompt: [{ role: "user", content: "hi" }],
      providerOptions,
    })) {
      // consume the stream
    }
    return modelUids;
  } finally {
    globalThis.fetch = realFetch;
  }
}

describe("effort variant model UID resolution", () => {
  test("preserves the catalog position of efforts inside lightning model UIDs", async () => {
    const modelUids = await captureModelUid("swe-2-1-lightning", {
      devin: { reasoningEffort: "medium" },
    });

    expect(modelUids).toEqual(["swe-2-1-medium-lightning"]);
  });
});
