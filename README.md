# opencode-devin

`opencode-devin` is an OpenCode provider plugin for Devin by Cognition AI. It registers a native `devin` provider, adds Devin to OpenCode's `/connect` flow, discovers the models available to the authenticated account, and streams text, reasoning, tool calls, images, finish reasons, and token-usage metadata through OpenCode's model interface.

All user-facing text in the plugin is in English.

This rewrite is native-behavior-first: it does not inject hidden instructions, override system prompts, alter model safety behavior, or expose behavior-changing model variants. Authentication, catalog discovery, reasoning effort selection, and streaming are adapted to OpenCode without intentionally changing what the selected Devin model would normally do.

## Requirements

- Bun 1.4 or newer for development and tests
- OpenCode 2.x
- A Devin account with permission to use Devin CLI/chat models

The package targets only the current OpenCode V2 plugin API (`@opencode/plugin`). It is a clean rewrite rather than a compatibility layer for the previous plugin implementation.

## Installation

### From npm

Add the plugin to `~/.config/opencode/opencode.json` or `opencode.jsonc`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-devin"]
}
```

Restart OpenCode after editing the configuration. When developing from a local checkout, rerun `bun run build` after changing `src/` and then restart OpenCode.

### From a local checkout

Install dependencies and build the distributable entrypoints once in this repository:

```bash
bun install
bun run build
```

Then point OpenCode at the repository directory. Relative paths resolve from the configuration file that contains them; absolute `file://` URLs also work.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "file:///C:/Users/you/Downloads/opencode-devin",
      "options": {}
    }
  ]
}
```

On macOS or Linux use a path such as `file:///home/you/opencode-devin`. Do not load the npm package and the local checkout at the same time.

## Connecting an account

Open OpenCode's TUI and run:

```text
/connect
```

Choose **Devin**. The plugin provides these methods:

1. **Connect with browser (recommended)** — starts a temporary loopback server on `127.0.0.1`, opens the Devin PKCE authorization page, verifies the returned `state`, exchanges the authorization code, validates the resulting credential, and stores it in OpenCode's credential store. The server shuts down immediately after the callback, cancellation, or timeout.
2. **Connect manually with authorization code or API key** — prints the Devin authorization URL for headless systems. You can paste either the authorization code shown after sign-in or a Devin credential such as a Personal Access Token/service-user key (`cog_...`). The credential is checked against `GET /v3/self` before it is saved.
3. **`DEVIN_API_KEY` environment variable** — useful for containers, CI, SSH sessions, and controlled deployments.

The browser callback page displays: “Authentication successful. You can close this tab and return to OpenCode.”

### Enterprise and Windsurf compatibility

Current Devin CLI sign-in can return either a plain Devin authorization code or a legacy Windsurf `wspkce$` code. Both are supported:

- Plain codes are exchanged at `https://api.devin.ai/auth/cli/token`.
- `wspkce$` codes are exchanged with the Connect-RPC PKCE endpoint used by the first-party Devin CLI, including `gsk-` to `sk-` key normalization.

If Cognition is slow to redirect or the browser cannot reach the machine, use the manual method instead.

## Models

After authentication, the plugin fetches the account-specific model catalog exposed to Devin CLI and groups catalog entries into OpenCode model families. Reasoning-effort lanes are exposed as variants, so the model selector can represent entries such as `swe-2.1#high` where the account provides them.

If the catalog cannot be fetched, the plugin publishes conservative `swe-2.1` and `swe-2` fallback entries instead of leaving the provider empty.

## Future exploration, not current scope

An optional "uncensored" or otherwise behavior-altering mode is deliberately **not implemented** in this rewrite. Such a mode would require a separate explicit design and user opt-in because changing instructions or refusal behavior can substantially alter normal API/model behavior. If it is ever explored, it must be isolated from the native provider path and must not affect the default models.

## Configuration

The defaults work for the production Devin service. These environment variables can override the centralized endpoints and behavior:

| Variable | Default | Purpose |
| --- | --- | --- |
| `DEVIN_API_URL` | `https://api.devin.ai` | Devin REST/API base URL |
| `DEVIN_AUTH_URL` | `https://app.devin.ai` | Devin web authorization base URL |
| `DEVIN_CLIENT_ID` | unset | Enables the standards-shaped `/oauth/authorize` and `/oauth/token` flow for a custom OAuth client |
| `DEVIN_CASCADE_URL` | `https://server.codeium.com` | First-party Devin CLI inference/catalog endpoint |
| `DEVIN_CALLBACK_PATH` | `/callback` | Loopback OAuth callback path |
| `DEVIN_AUTH_TIMEOUT_MS` | `180000` | Browser authorization timeout in milliseconds |
| `DEVIN_API_KEY` | unset | Credential used without running `/connect` |
| `OPENCODE_DEVIN_DIR` | per-user config directory | Plugin data directory |
| `OPENCODE_DEVIN_LOG` | `<data dir>/opencode-devin.log` | Structured log location |

Do not commit tokens or place them in project configuration. OpenCode's credential store is the preferred storage mechanism.

## Architecture

```text
src/index.ts          OpenCode V2 package entrypoint
src/plugin.ts         integration, credential, provider, model-catalog, and AI-SDK hook registration
src/oauth-server.ts   Bun.serve loopback callback server, PKCE, state validation, browser opening, token exchange
src/devin-client.ts   token validation/refresh helpers, authenticated fetch, Cascade credential rotation, normalization helpers
src/config.ts         centralized endpoints and environment overrides
src/provider/         Connect-RPC/protobuf catalog and streaming language-model implementation
src/credentials.ts    shared credential-shape and JWT helpers
```

### Important API note

Cognition's public Devin API v3 is an agent-session control plane: it validates credentials and manages cloud Devin sessions, knowledge, playbooks, attachments, and organizations. It is not a general low-level OpenAI-style chat-completions inference API. OpenCode, however, expects an LLM-style streaming model interface.

For that reason, this plugin uses the same first-party Devin CLI/Cascade inference endpoint for catalog and chat streaming, while using the public `GET /v3/self` endpoint to validate manually entered API credentials. This distinction is intentional and documented so users do not confuse OpenCode model inference with creating cloud Devin agent sessions through `/v3/organizations/{org}/sessions`.

The compatibility layer maps streamed Cascade events into AI SDK/OpenCode parts: text deltas, reasoning deltas, tool-input/tool-call parts, finish reasons, images, and usage accounting. `src/devin-client.ts` additionally contains OpenAI-shaped response and SSE normalization helpers used by the test suite and by consumers that need a neutral representation.

### Authentication security

- PKCE uses a high-entropy verifier and SHA-256 challenge.
- Loopback redirects are bound to `127.0.0.1` and a dynamically allocated port.
- `state` is required and compared exactly.
- The ephemeral server has a strict timeout and abort cleanup.
- Short-lived inference JWTs are minted lazily and rotated before expiry or after authentication rejection.
- Token-like values are redacted from structured logs.

## Development

```bash
bun install
bun run typecheck
bun test
bun run build
```

The test suite covers:

- successful loopback OAuth callbacks
- invalid `state` rejection
- callback timeout and server cleanup
- Devin CLI and Windsurf PKCE token exchange shapes
- manual API-key validation
- bearer injection and refresh retry
- streaming and non-streaming response normalization

## Troubleshooting

- **The browser did not open**: copy the URL printed in `/connect`, or use the manual method.
- **The callback timed out**: run `/connect` again. The temporary server is removed automatically.
- **`401` or `403` during validation**: confirm that the credential is complete and current, and that the account has the required Devin CLI/model permissions.
- **Models do not appear**: inspect the structured log at `%APPDATA%/opencode-devin/opencode-devin.log` on Windows or `~/.config/opencode-devin/opencode-devin.log` on macOS/Linux.
- **Enterprise deployment**: set `DEVIN_API_URL`, `DEVIN_AUTH_URL`, and `DEVIN_CASCADE_URL` to the deployment-specific endpoints supplied by Cognition.

## License

MIT
