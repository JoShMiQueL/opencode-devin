import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep plugin logs out of the user's real log file.
process.env.OPENCODE_DEVIN_DIR = mkdtempSync(join(tmpdir(), "opencode-devin-test-"));

const { streamChat } = await import("../src/provider/cascade.ts");
const { fMessage, fString, fVarint, concat: concatProto } = await import("../src/provider/proto.ts");

// Connect frame: flags(1B) | length(4B BE) | payload
function frame(payload: Uint8Array, flags = 0): Uint8Array {
  const head = new Uint8Array(5);
  head[0] = flags;
  new DataView(head.buffer).setUint32(1, payload.length);
  return concatProto(head, payload);
}

// A ChatMessage frame carrying one ToolCall (field 6): id=1, name=2, args=3.
const toolFrame = (parts: Uint8Array[]) => frame(fMessage(6, concatProto(...parts)));
const stopFrame = () => frame(fVarint(5, 10)); // FUNCTION_CALL -> tool_calls
const eosFrame = () => frame(new TextEncoder().encode("{}"), 0x02);

// Stream a fixed set of frames through the real streamChat().
async function run(frames: Uint8Array[]) {
  const body = concatProto(...frames);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(new Blob([body]).stream(), {
      status: 200,
      headers: { "content-type": "application/connect+proto" },
    })) as typeof fetch;
  try {
    const creds = {
      jwt: async () => ({ jwt: "test-jwt", cascadeHost: "https://cascade.test" }),
      invalidate() {},
    };
    const out: any[] = [];
    for await (const d of streamChat({ modelUid: "test", messages: [{ role: "user", content: "hi" }] } as any, creds as any)) {
      out.push(d);
    }
    return out;
  } finally {
    globalThis.fetch = realFetch;
  }
}

// Group tool_call deltas by id, the same way provider/index.ts does.
function assembleCalls(deltas: any[]) {
  const calls = new Map<string, { name: string; args: string }>();
  for (const d of deltas) {
    if (d.type !== "tool_call") continue;
    const cur = calls.get(d.id) ?? { name: "", args: "" };
    if (d.name) cur.name = d.name;
    cur.args += d.argsDelta ?? "";
    calls.set(d.id, cur);
  }
  return [...calls.values()];
}

describe("streamChat tool-call argument fragments", () => {
  test("argument fragments without an id join the call that named them", async () => {
    const deltas = await run([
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
    const deltas = await run([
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
