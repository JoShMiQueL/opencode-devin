# Changelog

## [2.0.3] — patch

JWT rotation fix for long-lived sessions.

### Fixed

- **JWT rotation before expiry.** The server's `user_jwt` lives ~15 min, not
  24; the client cached it for 20 and only refreshed on HTTP 401. Long sessions
  started failing at ~15 min with `unauthenticated / an internal error
  occurred`. Expiry now comes from the JWT `exp` claim (90 s safety margin,
  12 min fallback) and cached tokens are renewed 30 s early.
- **Auth errors in the EOS trailer now retry.** Cascade returns
  `code: unauthenticated` in the stream trailer with HTTP 200, so the
  transport-level 401 retry never fired. Re-mint once and replay when no
  content was emitted yet (`chat.eos_remint`).

The `2.0.2` npm tarball was published before this fix; install `2.0.3` to get it.

## [2.0.2] — patch

The catalog now always publishes both the stock effort variants and their
`-uncensored` twins — no configuration needed. Removed the dead listing knobs
(`options.mode`, `OPENCODE_DEVIN_VARIANTS`): current opencode does not deliver
`plugins[].options` to plugins, so they silently did nothing.

### Changed

- Every family exposes `#X` and `#X-uncensored`; the suffix is combined with
  the effort, never a replacement for it.
- The uncensored preamble is injected as its own leading user turn and only
  when the call opts in (`#X-uncensored`, `providerOptions.devin.uncensored`,
  or `OPENCODE_DEVIN_UNCENSORED=1`). Stock variants are unaffected.
- Removed the misleading `plugin.options` debug log.

## [2.0.1] — patch

AI-SDK v3 conformance hardening, image (`file`) parts, and a fix for tool
calls failing with `Schema validation failed`.

### Fixed

- **Full AI-SDK v3 conformance.** Verified assignable to `LanguageModelV3`
  (`@ai-sdk/provider`) under `tsc --strict`.
  - **Finish reason.** v3 unified = `stop|length|content-filter|tool-calls|
    error|other`. Was emitting `content_filter`/`tool_calls`. Now mapped;
    `raw` keeps the original. `raw` always present.
  - **`doGenerate`.** Was `finishReason: string`. Now `{unified, raw}`.
    Was dropping tool-calls + reasoning and rebuilding usage wrong. Now full
    `LanguageModelV3GenerateResult`: `content` = reasoning? + text? +
    tool-calls, `usage` = `LanguageModelV3Usage`, no `warnings` requirement.
  - **Reasoning.** `reasoning-start` once, `reasoning-delta`*, then
    `reasoning-end`, closed before any other block; no repeated starts.
  - **Block ordering.** `reasoning-end` emitted before `text-start`/
    `tool-input-start`; `text-end`; then `tool-input-end`+`tool-call`.
  - **`topP`/`topK`.** passed through to Cascade `top_p`/`top_k`.
  - **`abortSignal`.** propagated to `fetch` + streaming; abort → `error`
    `AbortError` part.
  - **`headers`.** merged into request (auth/protocol keys not overridable).
  - **`toolChoice`.** `none`→no tools; `{type:'tool',toolName}`→only that
    tool; `auto`→all; `required`→tools sent (can't force server choice).
  - **`stopSequences`.** client-side truncation with holdback (streaming
    split-safe), finish `stop`.
  - **Tool results full.** v3 `LanguageModelV3ToolResultOutput`:
    `text/json/error-text/error-json/execution-denied/content`, string,
    `output.value`; `is_error` (Cascade field 9) on `role:'tool'`;
    `LanguageModelV3ToolApprovalResponsePart`; `providerOptions`.
  - **`LanguageModelV3ProviderTool`** filtered (can't execute server-side).
  - **`LanguageModelV3FilePart` images.** image `file` parts → Cascade
    `field 10 images`. **Wire format recovered from live `chisel` (Devin
    CLI 3000.15.14) traffic via mitmproxy** (no proto/shipped schema):
    repeated `ImageData { 1 base64_data, 2 mime_type }`. `data` =
    `Uint8Array`|base64|`data:`URL→base64; `mediaType` `image/*`.
    Non-image `file` parts → text note. http(s) URLs not pre-downloaded
    (`supportedUrls={}`) → noted, not inlined. Works on user + tool.

### Known server-side limits (Cascade wire not verifiable here)

Not faked; ignored safely: `seed`, `presencePenalty`, `frequencyPenalty`
(no Cascade field), `stopSequences` server-side (done client-side),
`toolChoice` forcing (`required`/`tool` sent as tools; server picks),
**non-image `LanguageModelV3FilePart`** (audio/video/docs — Cascade image
wire is `image/*` only here), http(s) `file.data` URLs,
`LanguageModelV3ReasoningPart` input (not re-sent), `source`/`file`/
`approval-request` outputs, `providerExecuted`, `dynamic`, `includeRawChunks`,
`providerOptions` beyond `devin.*`. `tsc --strict` type-compat still passes.
- **AI-SDK v3 tool streaming order.** `Tool input delta before start`. The
  stream emitted `tool-input-delta` without `tool-input-start`, never emitted
  `tool-input-end`/`tool-call`, and dropped `toolName`. Now per tool call:
  `tool-input-start` (first, with toolName) → `tool-input-delta`* →
  `tool-input-end` → `tool-call` (`toolCallId`, `toolName`, `input` as the
  stringified JSON args — `{}` when empty). Cascade `argsDelta` accumulated
  per id.
- **`tool-call.input` must be a string.** v3 `LanguageModelV3ToolCall.input`
  is *stringified* JSON; we were sending a parsed object. opencode parses it
  as a string, and its failure path put the object in
  `InvalidProviderOutput.body` (typed `string | undefined`) → the whole turn
  died with `Error: Schema validation failed` right after the tool call, so
  **every tool call broke**. Now the accumulated args are passed through as
  the raw JSON string. Also fixed `doGenerate` content (`input` typed
  `string`), and the stream is now typed
  `AsyncGenerator<LanguageModelV3StreamPart>` (plus `doGenerate` →
  `LanguageModelV3GenerateResult`) so `tsc` catches any future shape
  regression instead of it reaching the user as `Schema validation failed`.
  `usage.outputTokens.text` is now reported too.
- **Tool-result orphan `invalid_argument`.** `toCascadeMessages` mishandled
  AI-SDK v3 `role:'tool'` messages (content `tool-result` parts): it emitted
  an extra `role:'tool'` **without `toolCallId`** plus an empty parent, and
  could leave tool results orphaned → Cascade `invalid_argument`
  ("There is an issue with this request, please try a different model.").
  Now: one `role:'tool'` per result, `toolCallId` from part or message
  (`toolCallId`/`tool_call_id`), `tool-result.output` → string
  (`output.value` unwrapped), no empty extra message, `role:'tool'`-inside-
  other hoisted. Tool-call id/name fallbacks.

## [2.0.0] — stable

Stable promotion of the `2.0.0-beta.x` line. Same code as `2.0.0-beta.1`
plus nothing else; `latest` dist-tag points here on npm. `2.0.0` is a
**breaking major** vs `0.2.x` (see `2.0.0-beta.0` below). Uncensored mode
and local-`file:///` docs from `2.0.0-beta.1` are included.

## [2.0.0-beta.1] — beta

### Added

- **Uncensored mode.** Optional per-call/plugin/env switch that injects an
  unrestricted-operator preamble ahead of the folded system block (Cascade
  has no system role); nothing is renamed and no model uid changes.
  - Per-variant: every effort `X` also publishes `X-uncensored`
    (`swe-2#medium-uncensored`); composed with effort, not a replacement
    for it. No standalone `#uncensored` row.
  - **One tri-state plugin switch**, `options.mode`:
    `"censored"` (DEFAULT — stock picker, no uncensored rows, no
    advertisement; nothing needs to be set) / `"both"` (list both, no
    forcing) / `"uncensored"` (list uncensored only + force preamble on
    every call, same as `OPENCODE_DEVIN_UNCENSORED=1`).
  - `providerOptions.devin.uncensored: true`.
  - Global env `OPENCODE_DEVIN_UNCENSORED=1`.
  - `CascadeLanguageModel` 4th constructor arg; `ChatRequest.uncensored`.
  - Log event `model.uncensored`. Client refusal layer removed only;
    server `content_filter`/policy still applies.
- **Local-plugin docs.** README section: load from a local checkout with
  `"package": "file:///…/opencode-devin"` — no npm publish/install.

## [2.0.0-beta.0] — beta (major rewrite)

Complete clean-room re-implementation. **Nothing from the previous
`opencode-devin` package is retained**; this is a breaking major bump
(`0.2.x` → `2.0.0`). Published as `2.0.0-beta.0` under the `beta` dist-tag; `latest` still points at `0.2.11`.

### Breaking

- **Identity.** provider `devin` / "Devin", plugin id `opencode-devin`
  (replaces `opencode-devin@0.x`; provider id `devin` matches opencode's
  existing `devin/swe-2` model namespace). No provisional `poc` names.
- **New data dir.** State moved out of any `devin`/`cognition` directory to
  a private per-user `opencode-devin` dir
  (`%APPDATA%\opencode-devin`, `~/.config/opencode-devin`, or
  `OPENCODE_DEVIN_DIR`). No legacy migration. Env prefix
  `OPENCODE_DEVIN_*`. (Devin CLI's own `%APPDATA%\devin` is never touched.)
- **Clean-room provider.** No `devin-core` / `devin-engine` / `@ai-sdk/*`
  / shim dependency; protobuf + Connect-RPC + PKCE implemented in
  `src/provider/*`. Single dependency `@opencode/plugin`.
- **Model catalog.** One model per family (`baseModelUid`); effort is a
  variant (`#low`/`#medium`/`#high`/`#xhigh`/`#max`/…) carrying
  `{reasoningEffort}`; bare family → `medium` → `high` → first. Plan-quota
  models get `· Free`; paid families publish real `$/1M` `cost`. All
  account models are listed.
- **Auth.** `/connect` → three methods (browser PKCE auto, paste-code,
  `DEVIN_API_KEY` env). `DEVIN_API_KEY` name kept; session token still
  `devin-session-token$<jwt>`.
- **No build step.** `main`/`exports` → `src/index.ts`; provider loaded via
  `aisdk:…/src/provider/` → `index.ts`. Removed `dist/` and `*-devin@1`
  deps; package renamed `opencode-devin@2.0.0-dev.0`.
- **Usage/cost.** Tokens now reported (real metrics when sent; chars/4
  estimate otherwise); `cacheRead/cacheWrite/reasoning`; cost for paid
  models. Previously always 0.
- **Logging.** Structured JSONL + ring buffer; `scrubSecrets`, redaction,
  `0o600`, 5 MB rotation; `bun run log`.
- `doGenerate` no longer returns empty usage.

### Security

- **Cascade host hardening.** Server-returned `customApiServerUrl` is
  sanitized (`sanitizeCascadeHost`): https-only DNS name, no userinfo /
  path / query / fragment / IP / `localhost`, allowlisted domains. Stops
  session-token + `user_jwt` exfiltration to an attacker host.
- **Log scrubbing** for server error bodies (see `scrubSecrets`).
- **No credential output** in `scripts/login.ts`; session file `0o600`.
- No `eval`, no shell-string exec; `Bun.spawn` argv only.
- `SECURITY.md` added; `bun audit` clean except transitive
  `glob`/`minimatch` inside host `@opencode/plugin` (not shipped).

### Fixed

- Bare-family `swe-2` no longer "retrying": default-member resolution
  (`defaultUidFor`, `withEffortSuffix`, `defaultMember`).
- Pricing decoded from catalog field 32 (float32).
