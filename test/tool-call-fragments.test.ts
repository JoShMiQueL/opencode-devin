import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OPENCODE_DEVIN_DIR = mkdtempSync(join(tmpdir(), "opencode-devin-test-"));

const { streamChat } = await import("../src/provider/cascade.js");
const { concat, fMessage, fString, fVarint } = await import("../src/provider/proto.js");

function frame(payload: Uint8Array, flags = 0): Uint8Array {
  const head = new Uint8Array(5);
  head[0] = flags;
  new DataView(head.buffer).setUint32(1, payload.length);
  return concat(head, payload);
}

const toolFrame = (parts: Uint8Array[]) => frame(fMessage(6, concat(...parts)));
const stopFrame = () => frame(fVarint(5, 10));
const eosFrame = () => frame(new TextEncoder().encode("{}"), 0x02);

async function runStream(frames: Uint8Array[]) {
  const body = concat(...frames);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body as unknown as BodyInit, {
    status: 200,
    headers: { "content-type": "application/connect+proto" },
  })) as unknown as typeof fetch;
  try {
    const creds = {
      sessionToken: "test-session-token",
      jwt: async () => ({ jwt: "test-jwt", cascadeHost: "https://cascade.test", expiresAt: Date.now() + 60_000 }),
      invalidate() {},
    };
    const out: any[] = [];
    for await (const delta of streamChat({
      modelUid: "test-model",
      messages: [{ role: "user", content: "hi" }],
    }, creds as any)) {
      out.push(delta);
    }
    return out;
  } finally {
    globalThis.fetch = realFetch;
  }
}

function assembleCalls(deltas: any[]) {
  const calls = new Map<string, { name: string; args: string }>();
  for (const delta of deltas) {
    if (delta.type !== "tool_call") continue;
    const current = calls.get(delta.id) ?? { name: "", args: "" };
    if (delta.name) current.name = delta.name;
    current.args += delta.argsDelta ?? "";
    calls.set(delta.id, current);
  }
  return [...calls.values()];
}

describe("streamChat tool-call argument fragments", () => {
  test("argument fragments without an id join the call that named them", async () => {
    const deltas = await runStream([
      toolFrame([fString(1, "toolu_A"), fString(2, "read")]),
      toolFrame([fString(3, '{"path":"/x')]),
      toolFrame([fString(3, '/spec.md"}')]),
      stopFrame(),
      eosFrame(),
    ]);

    expect(assembleCalls(deltas)).toEqual([
      { name: "read", args: '{"path":"/x/spec.md"}' },
    ]);
  });

  test("consecutive calls stay separate and keep their own arguments", async () => {
    const deltas = await runStream([
      toolFrame([fString(1, "toolu_A"), fString(2, "read")]),
      toolFrame([fString(3, '{"path":"a"}')]),
      toolFrame([fString(1, "toolu_B"), fString(2, "shell")]),
      toolFrame([fString(3, '{"command":"ls"}')]),
      stopFrame(),
      eosFrame(),
    ]);

    expect(assembleCalls(deltas)).toEqual([
      { name: "read", args: '{"path":"a"}' },
      { name: "shell", args: '{"command":"ls"}' },
    ]);
  });
});
