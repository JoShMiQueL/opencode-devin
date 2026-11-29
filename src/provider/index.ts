/**
 * Provider package entrypoint loaded via the `aisdk:` specifier.
 * opencode imports this module, calls the first `create*` export with the
 * provider settings, and uses `sdk.languageModel(modelID)` as LanguageModelV3.
 *
 * Clean-room Cascade implementation — no third-party devin libs.
 */
import { DevinCredentials } from "./auth.js";
import { streamChat, fetchCatalog, type ChatMessage, type UsageBlock } from "./cascade.js";
import { log } from "./log.js";
import type {
  LanguageModelV3StreamPart,
  LanguageModelV3GenerateResult,
} from "@ai-sdk/provider";

export { fetchCatalog };

/** Usage reported to opencode; missing metrics are estimated locally. */
type Usage = UsageBlock;

/** chars/4 heuristic — same one we put in the prompt's token-est field. */
function estimateTokens(chars: number): number {
  return Math.max(1, Math.round(chars / 4));
}

interface ProviderSettings {
  apiKey?: string;
  sessionToken?: string; // devin-session-token$<jwt> — full credential
}

/** AI-SDK v3 unified finish reason. */
export type V3UnifiedFinish =
  | "stop" | "length" | "content-filter" | "tool-calls" | "error" | "other";
export type V3FinishReason = { unified: V3UnifiedFinish; raw: string | undefined };

export function createDevinProvider(options: ProviderSettings = {}) {
  const token = options.sessionToken ?? options.apiKey ?? process.env.DEVIN_API_KEY ?? "";
  const creds = new DevinCredentials(token);
  return {
    languageModel: (modelID: string) => new CascadeLanguageModel(modelID, creds),
  };
}

// Loader takes the module (or default export) as the SDK object itself —
// it must carry .languageModel(modelID) directly.
const sdk = createDevinProvider();
export const languageModel = sdk.languageModel;
export default sdk;

// Native package contract: model(modelID, settings) → LanguageModelV4.
export function model(modelID: string, settings: ProviderSettings = {}) {
  return createDevinProvider(settings).languageModel(modelID);
}

/**
 * LanguageModelV3 over the Cascade Connect-RPC stream.
 * AI-SDK V3 contract: { specificationVersion, provider, modelId,
 *   doGenerate(), doStream() } — returns stream of model parts.
 */
const EFFORT_LEVELS = ["none","minimal","low","medium","high","xhigh","max"] as const;

/** v3 LanguageModelV3FilePart → Cascade ImageData {base64, mimeType}.
 *  `data` = Uint8Array | base64-string | data:URL. Non-image media returns
 *  undefined (Cascade image wire is image-only here); http(s) URLs can't be
 *  inlined without fetch (supportedUrls={} so opencode pre-downloads). */
function toCascadeImage(p: any): { base64: string; mimeType: string } | undefined {
  const mediaType: string = p.mediaType ?? p.mimeType ?? "application/octet-stream";
  if (!/^image\//i.test(mediaType)) return undefined;
  let data = p.data ?? p.content ?? p.value;
  let base64: string | undefined;
  if (data instanceof Uint8Array) base64 = Buffer.from(data).toString("base64");
  else if (typeof data === "string") {
    if (data.startsWith("data:")) {
      const comma = data.indexOf(",");
      const meta = data.slice(5, comma);
      const payload = comma >= 0 ? data.slice(comma + 1) : "";
      base64 = meta.includes(";base64") ? payload : Buffer.from(decodeURIComponent(payload)).toString("base64");
      const mt = meta.split(";")[0]; return { base64, mimeType: mt || mediaType };
    }
    if (/^https?:\/\//i.test(data)) return undefined; // URL not pre-downloaded
    base64 = data; // assume already base64
  }
  if (!base64) return undefined;
  return { base64, mimeType: mediaType };
}

/** tool-result output → plain string for the `tool` prompt (field 3).
 *  Full v3 LanguageModelV3ToolResultOutput coverage:
 *   text→value, json→JSON, error-text→value, error-json→JSON,
 *   execution-denied→reason/note, content→flatten parts (text/image),
 *   string passthrough. */
function outputText(o: any): string {
  if (o == null) return "";
  if (typeof o === "string") return o;
  if (Array.isArray(o)) return o.map(outputText).join("\n");
  const t = o.type;
  if (t === "execution-denied") return `[execution denied${o.reason ? `: ${o.reason}` : ""}]`;
  if (t === "content") return (o.value ?? []).map((p: any) =>
    p?.type === "text" ? p.text : p?.type === "image" ? "[image]" : outputText(p)).join("\n");
  if (t === "image" || t === "image-data") return "[image]";
  if (t === "file" || t === "file-data" || t === "media") return `[file${o.mediaType ? ` ${o.mediaType}` : ""}]`;
  if (o.value !== undefined) return typeof o.value === "string" ? o.value : JSON.stringify(o.value);
  return JSON.stringify(o);
}
/** Is this tool-result output an error variant? (v3 error-text/error-json/denied) */
function outputIsError(o: any): boolean {
  if (o == null) return false;
  const t = o.type;
  return t === "error-text" || t === "error-json" || t === "execution-denied";
}

function effortIndex(segs: string[]): number {
  for (let i = segs.length - 1; i > 0; i--) {
    if ((EFFORT_LEVELS as readonly string[]).includes(segs[i])) return i;
  }
  return -1;
}

/** Replace the effort segment in a model uid (or append it if absent). */
export function withEffortSuffix(modelUid: string, effort: string): string {
  const segs = modelUid.split("-");
  const i = effortIndex(segs);
  if (i === -1) return `${modelUid}-${effort}`;
  segs[i] = effort;
  return segs.join("-");
}

/** Catalog cache keyed by credential — one fetch per process per account. */
const catalogCache = new Map<string, Awaited<ReturnType<typeof fetchCatalog>>>();

async function catalogFor(creds: DevinCredentials) {
  const hit = catalogCache.get(creds.key);
  if (hit) return hit;
  const entries = await fetchCatalog(creds);
  catalogCache.set(creds.key, entries);
  return entries;
}

/**
 * Default catalog uid for a family when no effort was selected (e.g. the TUI
 * picker sends `swe-2` with no variant). Mirrors the reference `defaultMember`:
 * bare uid if the family has one, else medium, else high, else first.
 */
async function defaultUidFor(family: string, creds: DevinCredentials): Promise<string> {
  const entries = await catalogFor(creds);
  const members = entries.filter((e) => !e.disabled && e.baseModelUid === family);
  if (!members.length) return family;
  return (
    members.find((e) => e.modelUid === family) ??
    members.find((e) => e.effortLevel === "medium") ??
    members.find((e) => e.effortLevel === "high") ??
    members[0]
  ).modelUid;
}

export class CascadeLanguageModel {
  readonly specificationVersion = "v3";
  readonly provider = "devin";
  readonly supportedUrls = {};

  constructor(
    readonly modelId: string,
    private creds: DevinCredentials,
    private effort?: string,
    private uncensoredFlag?: boolean,
  ) {}

  private toCascadeMessages(prompt: unknown[]): { system?: string; messages: ChatMessage[] } {
    // tool-result output → plain string for the `tool` prompt (field 3).
    let system: string | undefined;
    const messages: ChatMessage[] = [];
    for (const m of prompt as any[]) {
      if (m.role === "system") {
        const text =
          typeof m.content === "string"
            ? m.content
            : (m.content ?? []).map((p: any) => p.text ?? "").join("");
        system = (system ? system + "\n\n" : "") + text;
        continue;
      }
      // AI-SDK v3 `tool` message: content is tool-result part(s) (or raw
      // string). Emit ONE role:"tool" per result WITH toolCallId matching a
      // preceding assistant tool-call — an orphan tool msg = server
      // invalid_argument. Never push an extra empty parent.
      if (m.role === "tool") {
        const contentArr = Array.isArray(m.content) ? m.content : [];
        const results = contentArr.filter((p: any) => p?.type === "tool-result");
        if (results.length === 0) {
          messages.push({
            role: "tool",
            toolCallId: m.toolCallId ?? m.tool_call_id,
            content: typeof m.content === "string" ? m.content : outputText(m.content ?? ""),
            isError: !!m.isError,
          });
        } else {
          for (const p of results) {
            messages.push({
              role: "tool",
              toolCallId: p.toolCallId ?? p.tool_call_id ?? m.toolCallId ?? m.tool_call_id,
              content: outputText(p.output ?? p.result ?? p.content ?? ""),
              isError: outputIsError(p.output ?? p.result),
            });
          }
        }
        // v3 tool-approval-response parts — recorded as tool results.
        for (const p of contentArr.filter((x: any) => x?.type === "tool-approval-response")) {
          messages.push({
            role: "tool",
            toolCallId: p.toolCallId ?? p.approvalId,
            content: p.approved ? "[approved]" : `[denied${p.reason ? `: ${p.reason}` : ""}]`,
            isError: p.approved !== true,
          });
        }
        continue;
      }
      const role = m.role === "assistant" ? "assistant" : "user";
      const parts: string[] = [];
      const toolCalls: { id: string; name: string; args: string }[] = [];
      const images: { base64: string; mimeType: string }[] = [];
      if (typeof m.content === "string") parts.push(m.content);
      const contentArr = Array.isArray(m.content) ? m.content : [];
      for (const p of contentArr) {
        if (p.type === "text") parts.push(p.text ?? "");
        // v3 LanguageModelV3FilePart — image/data → Cascade field-10 images.
        // (assistant role accepted by server; works on user + tool too.)
        else if (p.type === "file") {
          const img = toCascadeImage(p);
          if (img) images.push(img);
          else if (typeof p.filename === "string" || p.mediaType) {
            parts.push(`[file${p.filename ? ` ${p.filename}` : p.mediaType ? ` ${p.mediaType}` : ""}]`);
          }
        }
        else if (p.type === "tool-call") {
          toolCalls.push({
            id: p.toolCallId ?? p.tool_call_id ?? crypto.randomUUID(),
            name: p.toolName ?? p.tool_name ?? p.name,
            args: typeof p.args === "string" ? p.args : JSON.stringify(p.input ?? p.args ?? {}),
          });
        } else if (p.type === "tool-result") {
          // tool-result nested inside another message — hoist to role:"tool".
          messages.push({
            role: "tool",
            toolCallId: p.toolCallId ?? p.tool_call_id,
            content: outputText(p.output ?? p.result ?? p.content ?? ""),
            isError: outputIsError(p.output ?? p.result),
          });
        }
      }
      messages.push({
        role,
        content: parts.join(""),
        toolCalls: toolCalls.length ? toolCalls : undefined,
        images: images.length ? images : undefined,
      });
    }
    return { system, messages };
  }

  async doGenerate(options: any): Promise<LanguageModelV3GenerateResult> {
    // Non-streaming: accumulate full v3 content + reuse streamParts' finish.
    let text = "";
    let reasoning = "";
    // v3 LanguageModelV3ToolCall.input is a *stringified* JSON object.
    const toolCalls: { type: "tool-call"; toolCallId: string; toolName: string; input: string }[] = [];
    let finishReason: V3FinishReason = { unified: "stop", raw: undefined };
    let usage: any;
    for await (const part of this.streamParts(options)) {
      switch (part.type) {
        case "text-delta": text += part.delta; break;
        case "reasoning-delta": reasoning += part.delta; break;
        case "tool-call": toolCalls.push({ type: "tool-call", toolCallId: part.toolCallId, toolName: part.toolName, input: part.input }); break;
        case "finish": finishReason = part.finishReason; usage = part.usage; break;
      }
    }
    const content: any[] = [];
    if (reasoning) content.push({ type: "reasoning", text: reasoning });
    if (text) content.push({ type: "text", text });
    content.push(...toolCalls);
    return {
      content,
      finishReason,
      usage: usage ?? {
        inputTokens: { total: 0, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 0, reasoning: undefined },
      },
      warnings: [],
    };
  }

  private async *streamParts(options: any): AsyncGenerator<LanguageModelV3StreamPart> {
    log.debug("model.doStream", {
      modelId: this.modelId, optKeys: Object.keys(options),
      providerOptionKeys: Object.keys(options.providerOptions ?? {}),
      ctorEffort: this.effort ?? null,
    });
    const { system, messages } = this.toCascadeMessages(options.prompt ?? []);
    // v3 toolChoice: 'none'→no tools; {type:'tool',toolName}→only that tool;
    // 'auto'/'required'→all tools (can't force server-side choice; see docs).
    // provider-defined tools (LanguageModelV3ProviderTool) can't execute
    // server-side → only type:'function' tools are passed.
    const toolChoice = options.toolChoice;
    let tools = (options.tools ?? [])
      .filter((t: any) => t.type === "function")
      .map((t: any) => ({
        name: t.name,
        description: t.description ?? "",
        parameters: JSON.stringify(t.inputSchema ?? {}),
      }));
    if (toolChoice?.type === "none") tools = [];
    else if (toolChoice?.type === "tool" && toolChoice.toolName) {
      tools = tools.filter((t: any) => t.name === toolChoice.toolName);
    }
    // v3 stopSequences — applied client-side to generated text (Cascade has no
    // server stop-list field we can verify).
    const stopSequences: string[] = Array.isArray(options.stopSequences)
      ? options.stopSequences.filter((s: any) => typeof s === "string" && s.length > 0)
      : [];

    // Effort resolution order: providerOptions (opencode sets
    // devin.reasoningEffort from the #variant) then constructor effort.
    // Variant effort travels in providerOptions.<provider>.reasoningEffort
    // (opencode injects it from the model's #variant). Try provider ids.
    const effort =
      options.reasoningEffort ??
      options.providerOptions?.devin?.reasoningEffort ??
      options.providerOptions?.devin?.providerOptions?.devin?.reasoningEffort ??
      // legacy provider-id namespace (harmless if opencode keys it differently)
      options.providerOptions?.poc?.reasoningEffort ??
      this.effort;
    // Uncensored mode: env flag, constructor flag, variant settings, or
    // providerOptions.devin.uncensored. A "-uncensored" suffix riding on the
    // effort word also counts (and is stripped from it).
    let uncensoredEffortSuffix = false;
    let effortClean = effort;
    if (typeof effortClean === "string") {
      for (const s of ["uncensored"]) {
        if (effortClean === s) { effortClean = undefined; uncensoredEffortSuffix = true; break; }
        if (effortClean.endsWith(`-${s}`)) {
          effortClean = effortClean.slice(0, -(s.length + 1));
          uncensoredEffortSuffix = true;
          break;
        }
      }
    }
    const effortNorm = effortClean;
    const uncensored =
      process.env.OPENCODE_DEVIN_UNCENSORED === "1" ||
      uncensoredEffortSuffix ||
      this.uncensoredFlag === true ||
      options.uncensored === true ||
      options.providerOptions?.devin?.uncensored === true ||
      options.providerOptions?.devin?.providerOptions?.devin?.uncensored === true;
    let modelUid: string;
    if (effortNorm) {
      modelUid = withEffortSuffix(this.modelId, effortNorm);
    } else if (effortIndex(this.modelId.split("-")) !== -1) {
      // Already an exact catalog uid (e.g. swe-2-high via -m).
      modelUid = this.modelId;
    } else {
      // Bare family from the picker — resolve its default member.
      try {
        modelUid = await defaultUidFor(this.modelId, this.creds);
      } catch (e) {
        log.warn("model.default_uid_fail", { family: this.modelId, err: String(e) });
        modelUid = this.modelId;
      }
    }
    log.info("model.call", { modelId: this.modelId, effort: effortNorm ?? null, modelUid });
    // Prompt size for the usage estimate when the API reports no token metrics.
    const promptChars =
      (system?.length ?? 0) +
      messages.reduce((n: number, m: ChatMessage) => n + m.content.length, 0) +
      tools.reduce(
        (n: number, t: { name: string; description: string; parameters: string }) =>
          n + t.name.length + t.description.length + t.parameters.length,
        0,
      );
    const stream = streamChat(
      {
        modelUid,
        messages,
        system,
        tools: tools.length ? tools : undefined,
        temperature: options.temperature,
        maxTokens: options.maxOutputTokens,
        topP: options.topP,
        topK: options.topK,
        uncensored,
        signal: options.abortSignal,
        headers: options.headers,
      },
      this.creds,
    );

    yield { type: "stream-start", warnings: [] };
    yield { type: "response-metadata", id: crypto.randomUUID(), modelId: this.modelId };

    // v3 finish part shape: {finishReason:{unified,raw}, usage:{inputTokens:{total,noCache,cacheRead,cacheWrite},outputTokens:{total,reasoning}}}
    // v3 finish part shape: {finishReason:{unified,raw}, usage:{inputTokens:{total,noCache,cacheRead,cacheWrite},outputTokens:{total,reasoning}}}
    // Cascade's local-agent path reports no token metrics (only display stats
    // like agent_messages/model), so fall back to a chars/4 estimate — the same
    // heuristic we send in the prompt's token-est field — to keep opencode's
    // context accounting and auto-compaction working.
    const mkUsage = (u: Usage) => ({
      inputTokens: {
        total: u.input ?? 0,
        noCache: u.input !== undefined ? Math.max(0, u.input - (u.cachedInput ?? 0) - (u.cacheCreation ?? 0)) : undefined,
        cacheRead: u.cachedInput,
        cacheWrite: u.cacheCreation,
      },
      outputTokens: {
        total: u.output ?? 0,
        text: Math.max(0, (u.output ?? 0) - (u.reasoning ?? 0)),
        reasoning: u.reasoning,
      },
    });
    // Cascade reason → AI-SDK v3 `unified`:
    //   stop→stop, length→length, tool_calls→tool-calls,
    //   content_filter→content-filter, error→error, else→other. raw keeps raw.
    const V3_FINISH: Record<string, V3UnifiedFinish> = {
      stop: "stop", length: "length", "tool-calls": "tool-calls", "tool_calls": "tool-calls",
      "content-filter": "content-filter", "content_filter": "content-filter",
      error: "error", other: "other",
    };
    const mkFinish = (reason: string, u: Usage) => ({
      type: "finish" as const,
      finishReason: { unified: V3_FINISH[reason] ?? "other", raw: reason } satisfies V3FinishReason,
      usage: mkUsage(u),
    });

    let textId: string | undefined;
    let finishReason = "stop";
    let reported: Usage = {};
    let producedChars = 0;
    // AI-SDK v3 tool streaming order per tool call:
    //   tool-input-start → tool-input-delta* → tool-input-end → tool-call
    // Cascade `tool_call` frames carry id + name + argsDelta; track pending
    // calls, emit start first, accumulate args, close at stream end.
    const pendingTools = new Map<string, { id: string; name: string; args: string }>();
    let reasoningStarted = false;
    // close reasoning block once, BEFORE starting any other block
    const closeReasoning = function* (): Generator<any> {
      if (reasoningStarted) { reasoningStarted = false; yield { type: "reasoning-end", id: "r1" }; }
    };
    // client-side stopSequences with holdback so a seq split across chunks
    // still matches; output before it is emitted, seq + after are dropped.
    const stopMaxLen = stopSequences.reduce((mx, s) => Math.max(mx, s.length), 0);
    let stopHit = false;
    let stopBuf = "";
    const emitText = function* (s: string): Generator<any> {
      if (!s) return;
      if (!textId) { textId = "t1"; yield { type: "text-start", id: textId }; }
      yield { type: "text-delta", id: textId, delta: s };
    };
    for await (const d of stream) {
      if (stopHit && d.type !== "usage" && d.type !== "finish") continue;
      switch (d.type) {
        case "thinking":
          producedChars += d.text.length;
          // v3: ONE reasoning-start per id; closed with reasoning-end.
          if (!reasoningStarted) { reasoningStarted = true; yield { type: "reasoning-start", id: "r1" }; }
          yield { type: "reasoning-delta", id: "r1", delta: d.text };
          break;
        case "text": {
          producedChars += d.text.length;
          if (!textId) yield* closeReasoning();
          if (stopSequences.length === 0) { yield* emitText(d.text); break; }
          stopBuf += d.text;
          // earliest stop match in buffer
          let earliest = -1;
          for (const s of stopSequences) {
            const i = stopBuf.indexOf(s);
            if (i >= 0 && (earliest < 0 || i < earliest)) earliest = i;
          }
          if (earliest >= 0) {
            yield* emitText(stopBuf.slice(0, earliest));
            stopHit = true; stopBuf = "";
            break;
          }
          const keep = stopMaxLen > 0 ? stopMaxLen - 1 : 0;
          const safeLen = Math.max(0, stopBuf.length - keep);
          yield* emitText(stopBuf.slice(0, safeLen));
          stopBuf = stopBuf.slice(safeLen);
          break;
        }
        case "tool_call": {
          producedChars += (d.argsDelta ?? "").length;
          const cur = pendingTools.get(d.id) ?? { id: d.id, name: "", args: "" };
          if (d.name) cur.name = d.name;
          if (!pendingTools.has(d.id)) {
            // start BEFORE any delta — v3 requires it; close reasoning first
            yield* closeReasoning();
            yield { type: "tool-input-start", id: d.id, toolName: cur.name };
          }
          if (d.argsDelta) {
            cur.args += d.argsDelta;
            yield { type: "tool-input-delta", id: d.id, delta: d.argsDelta };
          }
          pendingTools.set(d.id, cur);
          break;
        }
        case "finish":
          finishReason = d.reason;
          break;
        case "usage":
          reported = { ...reported, ...d.usage };
          break;
        case "error":
          yield { type: "error", error: new Error(d.message) };
          break;
      }
    }
    // flush any held-back text not part of a stop sequence
    if (!stopHit && stopBuf) yield* emitText(stopBuf);
    if (stopHit) finishReason = "stop";
    if (textId) yield { type: "text-end", id: textId };
    yield* closeReasoning();
    // Close every started tool call in arrival order.
    for (const t of pendingTools.values()) {
      yield { type: "tool-input-end", id: t.id };
      yield {
        type: "tool-call",
        toolCallId: t.id,
        toolName: t.name,
        input: t.args.trim() || "{}",
      };
    }
    const usage: Usage = {
      ...reported,
      input: reported.input ?? estimateTokens(promptChars),
      output: reported.output ?? estimateTokens(producedChars),
    };
    log.debug("model.usage", {
      modelUid, reported: reported.input !== undefined || reported.output !== undefined,
      input: usage.input, output: usage.output,
    });
    yield mkFinish(finishReason, usage);
  }

  async doStream(options: any) {
    const parts = this.streamParts(options);
    return {
      stream: new ReadableStream({
        async start(ctrl) {
          try {
            for await (const p of parts) ctrl.enqueue(p);
            ctrl.close();
          } catch (e) {
            ctrl.enqueue({ type: "error", error: e });
            ctrl.close();
          }
        },
      }),
    };
  }
}
