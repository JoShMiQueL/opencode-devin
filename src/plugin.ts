import { Credential, Integration, Model, Plugin, Provider } from "@opencode/plugin";
import * as cascadeModule from "./provider/index.js";
import { log, logPath, redact } from "./provider/log.js";
import { getDevinConfig } from "./config.js";
import {
  createBrowserAuthFlow,
  createManualAuthFlow,
  exchangeAuthorizationCode,
  normalizeSessionToken,
} from "./oauth-server.js";
import {
  DevinCredentials,
  looksLikeDevinCredential,
  refreshOAuthToken,
  validateToken,
} from "./devin-client.js";

const PROVIDER_ID = "devin" as const;
const PROVIDER_NAME = "Devin" as const;
const PLUGIN_ID = "opencode-devin" as const;
const CREDENTIAL_TTL_MS = 30 * 24 * 3600 * 1000;

function resolveSessionToken(options?: any): string {
  if (options?.sessionToken) return options.sessionToken;
  if (process.env.DEVIN_API_KEY) return process.env.DEVIN_API_KEY;
  return "";
}

function toStoredCredential(input: {
  access: string;
  refresh?: string;
  expires?: number;
  methodID: string;
  principal?: string;
}): Credential.OAuth {
  return {
    type: "oauth",
    methodID: input.methodID,
    refresh: input.refresh ?? "",
    access: input.access,
    expires: input.expires ?? Date.now() + CREDENTIAL_TTL_MS,
    metadata: { name: input.principal ?? "Devin account" },
  } as unknown as Credential.OAuth;
}

async function resolveStoredToken(ctx: any): Promise<string | undefined> {
  try {
    const connection = await ctx.integration.connection.active(PROVIDER_ID);
    if (!connection) return undefined;
    const value = await ctx.integration.connection.resolve(connection);
    const token = value?.type === "oauth" ? value.access : value?.type === "key" ? value.key : undefined;
    return token || undefined;
  } catch (error) {
    log.warn("credential.resolve_fail", { err: String(error) });
    return undefined;
  }
}

function isFree(entry: { pricing?: { input: number; cachedInput: number; output: number } }): boolean {
  return entry.pricing === undefined;
}

function catalogModels(entries: {
  modelUid: string;
  label: string;
  disabled: boolean;
  contextWindow: number;
  effortLevel?: string;
  baseModelUid: string;
  pricing?: { input: number; cachedInput: number; output: number };
}[]): Model.Info[] {
  const providerID = Provider.ID.make(PROVIDER_ID);
  const families = new Map<string, {
    name: string;
    context: number;
    free: boolean;
    variants: Map<string, string>;
    pricing?: { input: number; cachedInput: number; output: number };
  }>();

  for (const entry of entries) {
    if (entry.disabled || !entry.modelUid) continue;
    const family = families.get(entry.baseModelUid) ?? {
      name: entry.label.replace(/\s+(Minimal|Low|Medium|High|XHigh|Max|No Thinking)$/g, "").trim() || entry.label,
      context: entry.contextWindow,
      free: isFree(entry),
      variants: new Map(),
      pricing: entry.pricing,
    };
    family.free = family.free || isFree(entry);
    family.pricing ??= entry.pricing;
    family.context = Math.max(family.context, entry.contextWindow);
    if (entry.effortLevel) family.variants.set(entry.effortLevel, entry.modelUid);
    families.set(entry.baseModelUid, family);
  }

  const usd = (value: number) => Math.round(value * 10_000) / 10_000;
  return [...families].map(([base, family]) => ({
    ...Model.Info.default(providerID, Model.ID.make(base)),
    name: family.name + (family.free ? " · Free" : ""),
    limit: { context: family.context, output: 32_000 },
    cost: !family.free && family.pricing
      ? [{ input: usd(family.pricing.input), output: usd(family.pricing.output), cache: { read: usd(family.pricing.cachedInput), write: 0 } }]
      : [],
    variants: [...family.variants.keys()].map((effort) => ({
      id: effort,
      name: effort,
      settings: { reasoningEffort: effort },
    })),
  } as unknown as Model.Info));
}

function fallbackModels(): Model.Info[] {
  const providerID = Provider.ID.make(PROVIDER_ID);
  return ["swe-2.1", "swe-2"].map((id) => ({
    ...Model.Info.default(providerID, Model.ID.make(id)),
    name: id === "swe-2.1" ? "SWE-2.1" : "SWE-2",
    limit: { context: 200_000, output: 32_000 },
    variants: ["low", "medium", "high"].map((effort) => ({
      id: effort,
      name: effort,
      settings: { reasoningEffort: effort },
    })),
  } as unknown as Model.Info));
}

async function credentialFromExchange(exchange: Awaited<ReturnType<typeof exchangeAuthorizationCode>>, methodID: string) {
  await validateToken(exchange.accessToken);
  return toStoredCredential({
    access: exchange.accessToken,
    refresh: exchange.refreshToken,
    expires: exchange.expiresAt,
    methodID,
  });
}

export async function manualCredential(codeOrKey: string, verifier: string, redirectUri?: string) {
  const input = codeOrKey.trim();
  if (!input) throw new Error("Enter an authorization code or a Devin API key");
  if (looksLikeDevinCredential(input)) {
    const access = normalizeSessionToken(input);
    const self = await validateToken(access);
    return toStoredCredential({
      access,
      methodID: "manual",
      principal: self.userName ?? self.serviceUserName ?? self.principalType,
    });
  }
  const exchange = await exchangeAuthorizationCode({ code: input, verifier, redirectUri });
  return credentialFromExchange(exchange, "manual");
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    log.info("plugin.setup", { logPath: logPath() });
    let activeToken = "";

    if (ctx.aisdk?.hook) {
      await ctx.aisdk.hook("sdk", (event: any) => {
        if (event.model?.providerID !== PROVIDER_ID) return;
        event.sdk = cascadeModule.createDevinProvider({ ...(event.options ?? {}), sessionToken: activeToken || resolveSessionToken(event.options) });
      });
      await ctx.aisdk.hook("language", (event: any) => {
        if (event.model?.providerID !== PROVIDER_ID) return;
        const token = resolveSessionToken(event.options) || activeToken;
        const variant = event.model?.variant ?? event.model?.selectedVariant ?? event.variant;
        const effort = (typeof variant === "string" ? variant : variant?.id) ?? event.options?.reasoningEffort;
        const base = event.model.modelID ?? event.model.id;
        const modelUid = effort ? cascadeModule.withEffortSuffix(base, effort) : base;
        log.info("model.resolve", { base, effort: effort ?? null, modelUid, token: redact(token) });
        event.language = new cascadeModule.CascadeLanguageModel(modelUid, new DevinCredentials(token));
      });
    }

    await ctx.integration.transform((editor) => {
      editor.update(PROVIDER_ID, (integration: any) => {
        integration.name = PROVIDER_NAME;
      });

      editor.method.update({
        integrationID: Integration.ID.make(PROVIDER_ID),
        method: { id: "browser", type: "oauth", label: "Connect with browser (recommended)" },
        authorize: async () => {
          const flow = await createBrowserAuthFlow();
          return {
            url: flow.url,
            instructions: "Sign in to Devin in the browser tab that just opened. If it did not open, use the URL shown here.",
            expiresAt: Date.now() + getDevinConfig().authTimeoutMs,
            mode: "auto" as const,
            callback: (async () => {
              const { code } = await flow.wait();
              const exchange = await exchangeAuthorizationCode({
                code,
                verifier: flow.verifier,
                redirectUri: flow.redirectUri,
              });
              return credentialFromExchange(exchange, "browser");
            })(),
            submit: flow.submit,
          };
        },
        refresh: async (credential) => {
          if (!credential.refresh) return credential;
          const refreshed = await refreshOAuthToken(credential.refresh);
          return {
            ...credential,
            access: normalizeSessionToken(refreshed.access),
            refresh: refreshed.refresh,
            expires: refreshed.expires,
          } as Credential.OAuth;
        },
      });

      editor.method.update({
        integrationID: Integration.ID.make(PROVIDER_ID),
        method: { id: "manual", type: "oauth", label: "Connect manually with authorization code or API key" },
        authorize: async () => {
          const flow = createManualAuthFlow();
          return {
            url: flow.url,
            instructions: `Open the URL to get an authorization code, or create an API key at ${getDevinConfig().authUrl}/settings/api-keys. Paste the code or key here. The credential is validated before it is saved.`,
            mode: "code" as const,
            callback: async (code: string) => manualCredential(code, flow.verifier),
          };
        },
      });

      editor.method.update({
        integrationID: Integration.ID.make(PROVIDER_ID),
        method: { type: "env", names: ["DEVIN_API_KEY"] },
      });
    });

    const publish = async () => {
      const sessionToken = (await resolveStoredToken(ctx)) ?? resolveSessionToken();
      if (!sessionToken) {
        log.warn("publish.no_token");
        return;
      }
      activeToken = sessionToken;
      log.info("publish.start", { token: redact(sessionToken) });

      let models: Model.Info[] = [];
      try {
        const catalog = await cascadeModule.fetchCatalog(new DevinCredentials(sessionToken));
        models = catalogModels(catalog);
        log.info("provider.catalog", { entries: catalog.length, families: models.length });
      } catch (error) {
        log.error("provider.catalog_fail", { err: String(error) });
      }
      if (!models.length) {
        log.warn("provider.fallback_models");
        models = fallbackModels();
      }

      await ctx.provider.transform((editor) => {
        editor.add({
          info: {
            ...Provider.Info.empty(Provider.ID.make(PROVIDER_ID)),
            name: PROVIDER_NAME,
            activation: "enabled",
            integrationID: Integration.ID.make(PROVIDER_ID),
            package: `aisdk:${new URL("./provider/", import.meta.url).href}`,
            settings: {},
          },
          models,
        });
      });
      await ctx.provider.reload().catch(() => {});
    };

    await publish().catch((error) => log.error("publish.failed", { err: String(error) }));

    const controller = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        if (event.type === "credential.updated" || event.type === "credential.switched") {
          log.info("credential.event", { type: event.type });
          await publish().catch((error) => log.error("republish.fail", { type: event.type, err: String(error) }));
        }
      }
    })();

    return () => controller.abort();
  },
});
