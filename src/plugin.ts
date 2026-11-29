/**
 * opencode-devin — clean-room Devin provider plugin for opencode v2.4.
 *
 * Publishes the `devin` provider backed
 * by our own Cascade client (src/provider/*). Credential =
 * devin-session-token$<jwt> from /connect, OPENCODE_DEVIN session file, or
 * DEVIN_API_KEY env var.
 *
 * This module is the package entry point (`src/index.ts` re-exports it); the
 * local `.opencode/plugin/opencode-devin.ts` is a thin re-export for dev
 * auto-loading.
 */
import { Plugin, Provider, Model, Credential } from "@opencode/plugin";
import { Effect } from "effect";
import { readFileSync } from "node:fs";
import * as cascadeModule from "./provider/index.js";
import * as authModule from "./provider/auth.js";
import { log, redact, logPath } from "./provider/log.js";
import * as pathsModule from "./provider/paths.js";

// Provider id + display name — everything downstream (provider info, integration
// id, methods, settings key, /connect labels) derives from these.
const PROVIDER_ID = "devin" as const;
const PROVIDER_NAME = "Devin" as const;

// Plugin id = npm package name. Replaces the previous opencode-devin@0.x.
const PLUGIN_ID = "opencode-devin" as const;

// Token sources, in priority order:
//   1. hook options / explicit sessionToken
//   2. DEVIN_API_KEY env var
//   3. the /connect stored credential (via resolveStoredToken, needs ctx)
//   4. the session file in the per-user data dir (paths.ts)
function resolveSessionToken(opts?: any): string {
  if (opts?.sessionToken) return opts.sessionToken;
  if (process.env.DEVIN_API_KEY) return process.env.DEVIN_API_KEY;
  try {
    const t = readFileSync(pathsModule.sessionFile(), "utf8").trim();
    if (t) return t;
  } catch {}
  return "";
}

const CREDENTIAL_TTL_MS = 30 * 24 * 3600 * 1000; // ~30 days, mirrors devin session

/** Credential shape opencode stores after /connect finishes. */
function toStoredCredential(apiKey: string, name = "opencode"): Credential.OAuth {
  return {
    type: "oauth",
    methodID: "devin",
    refresh: "",
    access: apiKey,
    expires: Date.now() + CREDENTIAL_TTL_MS,
    metadata: { name },
  } as unknown as Credential.OAuth;
}

/** Read the session token stored by /connect. */
async function resolveStoredToken(ctx: any): Promise<string | undefined> {
  try {
    const connection = await ctx.integration.connection.active(PROVIDER_ID);
    if (!connection) return undefined;
    const value = await ctx.integration.connection.resolve(connection);
    const access =
      value?.type === "oauth" ? value.access : value?.type === "key" ? value.key : undefined;
    return access?.startsWith("devin-session-token$") ? access : undefined;
  } catch (e) {
    log.warn("credential.resolve_fail", { err: String(e) });
    return undefined;
  }
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === "win32"
      ? ["rundll32", "url.dll,FileProtocolHandler", url]
      : process.platform === "darwin"
        ? ["open", url]
        : ["xdg-open", url];
  Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
}

/** "Free" = no per-token pricing block — the model rides on the plan quota
 *  (swe-2 family, claude, gemini… all carry pricing:undefined). The paid
 *  promo tiers (-lightning ultrafast, muse-wonder) report real $/M rates. */
function isFree(e: { pricing?: { input: number; cachedInput: number; output: number } }): boolean {
  return e.pricing === undefined;
}

/** Group catalog entries into one Model.Info per family (baseModelUid), with
 *  effort variants from the present suffixes. Speed modifiers like
 *  `-fast`/`-lightning`/`ultrafast` live in the family name, not the effort —
 *  `swe-2-flash-high` joins family `swe-2-flash` with variant `high`. */
/** Which variants are listed per model. Two orthogonal axes:
 *  - LISTING mode "censored" | "both" | "uncensored" (default "censored":
 *    stock picker; opt in to reveal uncensored rows)
 *  - ACTIVATION per-variant #X-uncensored / providerOptions.uncensored /
 *    env OPENCODE_DEVIN_UNCENSORED / plugin mode "uncensored" force the
 *    uncensored preamble on every call, independent of listing. */
type VariantListing = "censored" | "both" | "uncensored";

function catalogModels(
  entries: {
    modelUid: string; label: string; disabled: boolean; contextWindow: number;
    effortLevel?: string; baseModelUid: string;
    pricing?: { input: number; cachedInput: number; output: number };
  }[],
  listing: VariantListing = "censored",
): Model.Info[] {
  const pid = Provider.ID.make(PROVIDER_ID);
  const families = new Map<string, {
    name: string; ctx: number; free: boolean; variants: Map<string, string>;
    pricing?: { input: number; cachedInput: number; output: number };
  }>();
  for (const e of entries) {
    if (e.disabled || !e.modelUid) continue;
    const fam = families.get(e.baseModelUid) ?? {
      // Strip ONLY the trailing effort word — keep speed modifiers in the
      // family name ("SWE-2 Flash Medium Ultrafast" → effort medium →
      // "SWE-2 Flash Ultrafast"; "SWE-2 Flash Medium" → "SWE-2 Flash").
      name: e.label
        .replace(/\s+(Minimal|Low|Medium|High|XHigh|Max|No Thinking)$/g, "")
        .trim() || e.label,
      ctx: e.contextWindow,
      free: isFree(e),
      variants: new Map(),
      pricing: e.pricing,
    };
    // A member without a pricing block rides the plan quota; keep biggest ctx.
    fam.free = fam.free || isFree(e);
    fam.pricing ??= e.pricing;
    fam.ctx = Math.max(fam.ctx, e.contextWindow);
    if (e.effortLevel) fam.variants.set(e.effortLevel, e.modelUid);
    families.set(e.baseModelUid, fam);
  }
  // float32 wire values carry noise (0.10000000149011612) — round to 4 decimals
  const usd = (n: number) => Math.round(n * 10_000) / 10_000;
  return [...families].map(([base, f]) => ({
    ...Model.Info.default(pid, Model.ID.make(base)),
    name: f.name + (f.free ? " · Free" : ""),
    limit: { context: f.ctx, output: 32000 },
    // Plan-quota models report no pricing → no cost entries (opencode shows
    // nothing to pay). Paid families get their real $/1M rates so spend adds up.
    cost: !f.free && f.pricing
      ? [{
          input: usd(f.pricing.input),
          output: usd(f.pricing.output),
          cache: { read: usd(f.pricing.cachedInput), write: 0 },
        }]
      : [],
    // Variant id IS the effort word (low/medium/high/…). settings merge into
    // the call options — providerOptions.devin.reasoningEffort reaches doStream.
    variants: (() => {
      const efforts = [...f.variants].map(([effort]) => effort);
      const out: { id: string; name: string; settings: Record<string, unknown> }[] = [];
      if (listing !== "uncensored") {
        for (const effort of efforts) {
          out.push({ id: effort, name: effort, settings: { reasoningEffort: effort } });
        }
      }
      if (listing !== "censored") {
        for (const effort of efforts) {
          // Mirror per effort in uncensored mode: swe-2#medium-uncensored →
          // same uid member + providerOptions.devin.uncensored=true.
          out.push({
            id: `${effort}-uncensored`,
            name: `${effort} · uncensored`,
            settings: { reasoningEffort: effort, uncensored: true },
          });
        }
      }
      return out;
    })(),
  } as unknown as Model.Info));
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    // Plugin-level options from opencode.json — ONE tri-state switch:
    //   options.mode = "censored" (DEFAULT) | "both" | "uncensored"
    //     censored   → stock picker only; no uncensored rows; no forcing.
    //     both       → list stock + uncensored rows; no forcing.
    //     uncensored → list uncensored rows only; FORCE preamble on every
    //                  call (same as OPENCODE_DEVIN_UNCENSORED=1).
    // Nothing needs to be set for default. Per-call providerOptions.uncensored
    // and the #X-uncensored variant remain available independently.
    const pluginOptions = (ctx as any).options ?? {};
    const mode = pluginOptions?.mode;
    if (mode === "uncensored") {
      process.env.OPENCODE_DEVIN_UNCENSORED = "1";
    }
    const variantListing: VariantListing =
      mode === "both" ? "both"
      : mode === "uncensored" ? "uncensored"
      : "censored";
    log.info("plugin.setup", {
      aisdkHook: typeof (ctx as any).aisdk?.hook, logPath: logPath(),
      uncensored: process.env.OPENCODE_DEVIN_UNCENSORED === "1" || undefined,
      variantListing,
    });

    // Shared token cache — resolved async at publish, read sync by hooks.
    let activeToken = "";

    if (ctx.aisdk?.hook) {
      // The runtime wants an Effect here (the hook runs it); the published
      // d.ts only declares void | Promise<void>, hence the casts.
      const onSdk = ((evt: any) =>
        Effect.sync(() => {
          if (evt.model?.providerID !== PROVIDER_ID) return;
          log.debug("aisdk.sdk", { modelID: evt.model?.modelID });
          evt.sdk = cascadeModule.createDevinProvider(evt.options ?? {});
        })) as any;
      const onLanguage = ((evt: any) =>
        Effect.sync(() => {
          if (evt.model?.providerID !== PROVIDER_ID) return;
          const token = resolveSessionToken(evt.options) || activeToken;
          // Variant id is the effort word; the language model resolves the
          // exact catalog uid (default member when no variant is selected).
          const variant =
            evt.model?.variant ?? evt.model?.selectedVariant ?? evt.variant;
          const rawId = typeof variant === "string" ? variant : variant?.id;
          // Uncensored markers: bare "uncensored" or "<effort>-uncensored".
          // The marker is a MODE flag, not an effort — strip it before
          // resolving the catalog uid; flag travels onward.
          const UNCENSORED_SUFFIXES = ["uncensored"];
          let effortId = rawId;
          let uncensored = false;
          if (effortId === "uncensored") {
            effortId = undefined;
            uncensored = true;
          } else if (effortId) {
            for (const s of UNCENSORED_SUFFIXES) {
              if (effortId.endsWith(`-${s}`)) {
                effortId = effortId.slice(0, -(s.length + 1));
                uncensored = true;
                break;
              }
            }
          }
          // Variant-level settings may also carry uncensored=true.
          if (variant && typeof variant === "object" && (variant as any).uncensored === true) {
            uncensored = true;
          }
          const base = evt.model.modelID ?? evt.model.id;
          const modelUid = effortId
            ? cascadeModule.withEffortSuffix(base, effortId)
            : base;
          log.info("model.resolve", {
            base, effort: effortId ?? null, uncensored: uncensored || undefined,
            modelUid, token: redact(token),
          });
          evt.language = new cascadeModule.CascadeLanguageModel(
            modelUid,
            new authModule.DevinCredentials(token),
            undefined,
            uncensored,
          );
        })) as any;
      await ctx.aisdk.hook("sdk", onSdk);
      await ctx.aisdk.hook("language", onLanguage);
    }

    // /connect integration — three ways to store a session token:
    //   auto   → browser PKCE flow (loopback callback, no paste)
    //   code   → headless: open URL, paste the shown code back
    //   env    → DEVIN_API_KEY env var
    await ctx.integration.transform((editor) => {
      editor.update(PROVIDER_ID, (int: any) => { int.name = PROVIDER_NAME; });
      editor.method.update({
        integrationID: PROVIDER_ID,
        method: { id: "devin", type: "oauth", label: "Log in with Devin (browser)" },
        authorize: async () => {
          const flow = await authModule.loginAuto();
          openBrowser(flow.url);
          return {
            url: flow.url,
            instructions: `Log in to Devin in the opened browser tab. If it did not open, go to: ${flow.url}`,
            mode: "auto",
            callback: flow.finish().then((c: any) => toStoredCredential(c.sessionToken)),
          };
        },
      });
      editor.method.update({
        integrationID: PROVIDER_ID,
        method: { id: "code", type: "oauth", label: "Paste code (headless)" },
        authorize: async () => {
          const flow = await authModule.loginManual();
          return {
            url: flow.url,
            instructions: "Open the URL, sign in to Devin, copy the code shown, and paste it here.",
            mode: "code",
            callback: async (code: string) =>
              toStoredCredential((await flow.finish(code)).sessionToken),
          };
        },
      });
      editor.method.update({
        integrationID: PROVIDER_ID,
        method: { type: "env", names: ["DEVIN_API_KEY"] },
      });
    });

    const publish = async () => {
      // /connect credential first, then env / session file.
      const sessionToken =
        (await resolveStoredToken(ctx)) ?? resolveSessionToken();
      if (!sessionToken) {
        log.warn("publish.no_token");
        return;
      }
      activeToken = sessionToken; // shared with the sync aisdk language hook
      log.info("publish.start", { token: redact(sessionToken) });
      let models: Model.Info[] = [];
      try {
        const catalog = await cascadeModule.fetchCatalog(
          new authModule.DevinCredentials(sessionToken),
        );
        models = catalogModels(catalog, variantListing);
        log.info("provider.catalog", { entries: catalog.length, families: models.length });
      } catch (e) {
        log.error("provider.catalog_fail", { err: String(e) });
      }
      if (!models.length) {
        log.warn("provider.fallback_models");
        models = [{
          ...Model.Info.default(Provider.ID.make(PROVIDER_ID), Model.ID.make("swe-2")),
          name: "SWE-2",
        } as Model.Info];
      }
      await ctx.provider.transform((editor) => {
        editor.add({
          info: {
            ...Provider.Info.empty(Provider.ID.make(PROVIDER_ID)),
            name: PROVIDER_NAME,
            activation: "enabled",
            package: `aisdk:${new URL("./provider/", import.meta.url).href}`,
            settings: { sessionToken },
          },
          models,
        });
      });
    };

    await publish().catch((error) => {
      log.error("publish.failed", { err: String(error) });
    });

    const controller = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        if (event.type === "credential.updated" || event.type === "credential.switched") {
          log.info("credential.event", { type: event.type });
          await publish().catch((error) => {
            log.error("republish.fail", { type: event.type, err: String(error) });
          });
        }
      }
    })();

    return () => controller.abort();
  },
});
