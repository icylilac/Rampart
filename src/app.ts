import rateLimit from "@fastify/rate-limit";
import type { Provider } from "@prisma/client";
import { StrKey } from "@stellar/stellar-sdk";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z, ZodError } from "zod";
import { anchorDomains, config } from "./config";
import { ingestEvent } from "./engine/inbound";
import { serializeSession, serializeTransition } from "./engine/serialize";
import {
  advanceSandbox,
  createSession,
  getSession,
  listSessions,
  refreshSession,
  sessionEvents,
  submitAnchorAuth,
  submitCustomerInfo,
  submitParties,
  submitTransaction,
} from "./engine/sessions";
import { requireApiKey, requireClientSecret } from "./http/auth";
import { dashboardRoutes } from "./http/dashboard";
import { sandboxCheckoutPage } from "./http/sandbox-page";
import { projectMetrics, toPrometheus } from "./engine/metrics";
import { reconcileOnce } from "./engine/reconciler";
import { listWalletReceipts } from "./engine/receipts";
import { safeEqual } from "./lib/crypto";
import { ApiError, badRequest } from "./lib/errors";
import { allProviders, anchorProvider, provider as providerFor, sandbox } from "./providers/registry";
import type { PayoutCorridor } from "./providers/anchor";
import { SCENARIO_DESCRIPTIONS, SCENARIOS } from "./providers/sandbox";
import { WebhookSignatureError } from "./providers/types";
import { HorizonClient } from "./stellar/horizon";
import { resolveAsset, usdc } from "./stellar/network";
import { preflight } from "./stellar/preflight";
import { getSponsorship, prepareSponsorship, serializeSponsorship, submitSponsorship } from "./engine/sponsorship";
import { getSessionQuote, listQuotePairs, listQuotes, selectQuote, serializeSessionQuote, type SignedQuote } from "./engine/quotes";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

// ------------------------------------------------------------------ request schemas

/**
 * Where the provider sends the user back after checkout: https only (http just
 * for localhost while developing), so it can't be a javascript: or data: URL.
 */
const returnUrl = z
  .string()
  .url()
  .refine((v) => {
    const u = new URL(v);
    return u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname));
  }, "Must be an https URL (http is allowed for localhost only).");

const amount = z.union([z.number(), z.string().regex(/^\d+(\.\d+)?$/)]).transform(Number).pipe(z.number().positive());

const createSessionBody = z
  .object({
    direction: z.enum(["ON", "OFF"]),
    provider: z.enum(["STRIPE", "MOONPAY", "TRANSAK", "ANCHOR", "SANDBOX"]).optional(),
    wallet_address: z.string().trim(),
    asset: z.string().trim().default("USDC"),
    fiat_currency: z.string().trim().length(3).optional(),
    fiat_amount: amount.optional(),
    crypto_amount: amount.optional(),
    external_reference: z.string().trim().min(1).max(200).optional(),
    anchor_domain: z.string().trim().optional(),
    /** ANCHOR only: "sep24" (interactive, default), "sep6" (non-interactive) or "sep31" (a cross-border payout). */
    anchor_flow: z.enum(["sep24", "sep6", "sep31"]).optional(),
    /** SEP-31: SEP-12 customer ids the anchor already knows, from an earlier payout. */
    sender_id: z.string().trim().min(1).max(200).optional(),
    receiver_id: z.string().trim().min(1).max(200).optional(),
    redirect_url: returnUrl.optional(),
    customer_ip: z.string().ip().optional(),
    lang: z.string().trim().max(10).optional(),
    sandbox_scenario: z.string().trim().optional(),
    skip_preflight: z.boolean().optional(),
    sponsored_onboarding: z.boolean().optional(),
  })
  .strict()
  .refine((b) => b.fiat_amount !== undefined || b.crypto_amount !== undefined, {
    message: "Provide fiat_amount or crypto_amount.",
  });

const preflightBody = z
  .object({
    wallet_address: z.string().trim(),
    asset: z.string().trim().default("USDC"),
    direction: z.enum(["ON", "OFF"]).default("ON"),
    crypto_amount: amount.optional(),
    /**
     * Prepare a sponsored onboarding (account + USDC trustline) for this
     * session's wallet, paid for by the project's sponsor account.
     */
    sponsor: z
      .object({
        session_id: z.string().uuid(),
        /** The end user's IP, for the per-IP limit. Defaults to the caller's. */
        customer_ip: z.string().ip().optional(),
        /** Total fee for the transaction; at most the project's ceiling. */
        fee_stroops: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const listQuery = z.object({
  status: z.enum(["CREATED", "AWAITING_USER", "AWAITING_PAYMENT", "PROCESSING", "COMPLETED", "FAILED", "EXPIRED", "REFUNDED"]).optional(),
  provider: z.enum(["STRIPE", "MOONPAY", "TRANSAK", "ANCHOR", "SANDBOX"]).optional(),
  wallet_address: z.string().optional(),
  external_reference: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  starting_after: z.string().uuid().optional(),
});

/** A decimal amount as SEP-38 writes it: a string, at most 7 decimal places. */
const quoteAmount = z
  .union([z.number().positive().transform((n) => String(n)), z.string().trim()])
  .pipe(z.string().regex(/^\d+(\.\d{1,7})?$/, "Must be a positive decimal with at most 7 decimal places."));

const quotesQuery = z
  .object({
    session_id: z.string().uuid().optional(),
    direction: z.enum(["ON", "OFF"]).optional(),
    asset: z.string().trim().optional(),
    fiat_currency: z.string().trim().length(3).optional(),
    fiat_amount: quoteAmount.optional(),
    crypto_amount: quoteAmount.optional(),
    provider: z.enum(["STRIPE", "MOONPAY", "TRANSAK", "ANCHOR", "SANDBOX"]).optional(),
    anchor_domain: z.string().trim().optional(),
    type: z.enum(["indicative", "firm"]).default("indicative"),
  })
  .strict();

const quotePairsQuery = z.object({ anchor_domain: z.string().trim().min(1).optional() }).strict();
const corridorsQuery = quotePairsQuery;

/** The quote exactly as GET /v1/quotes returned it; its signature decides whether it was altered. */
const selectQuoteBody = z
  .object({
    quote: z
      .object({
        id: z.string(),
        signature: z.string(),
        provider: z.string(),
        type: z.enum(["indicative", "firm"]),
        direction: z.enum(["ON", "OFF"]),
        sell_asset: z.string(),
        buy_asset: z.string(),
        sell_amount: z.string(),
        buy_amount: z.string(),
        project_id: z.string(),
        livemode: z.boolean(),
        session_id: z.string().nullable(),
        selectable_until: z.string(),
        expires_at: z.string().nullable(),
      })
      .passthrough(),
  })
  .strict();

/** GET /v1/receipts: one wallet's on-chain receipts. Public, so a Stellar account and nothing else. */
const receiptsQuery = z
  .object({
    wallet: z.string().trim().refine((v) => StrKey.isValidEd25519PublicKey(v), "Must be a Stellar account (G...)."),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

const signedXdrBody = z.object({ signed_xdr: z.string().min(1) }).strict();

/** SEP-9 customer fields for a SEP-6 anchor: passed through to its SEP-12 server, never stored. */
const customerInfoBody = z
  .object({
    fields: z
      .record(z.string().regex(/^[a-z0-9_.]{1,64}$/, "SEP-9 field names are lower case, like first_name or bank_account_number."), z.string().max(1000))
      .refine((f) => Object.keys(f).length > 0 && Object.keys(f).length <= 50, "Give between 1 and 50 fields."),
  })
  .strict();
/** SEP-31: the sender's and/or receiver's SEP-9 fields, passed to the anchor's SEP-12 server, never stored. */
const sep9Fields = customerInfoBody.shape.fields;
const partiesBody = z
  .object({ sender: sep9Fields.optional(), receiver: sep9Fields.optional() })
  .strict()
  .refine((b) => b.sender !== undefined || b.receiver !== undefined, "Give sender, receiver or both.");
const idParams = z.object({ id: z.string().uuid() });

// ------------------------------------------------------------------ server

/**
 * Routes a browser calls directly: a session's client secret (/v1/client),
 * the dashboard (/v1/auth, /v1/dashboard, /v1/account) and the public receipts
 * explorer (/v1/receipts). They take bearer tokens or nothing, never cookies,
 * so any origin may call them.
 */
const BROWSER_ROUTES = ["/v1/client/", "/v1/auth/", "/v1/dashboard/", "/v1/account/", "/v1/receipts"];
const isBrowserRoute = (url: string) => BROWSER_ROUTES.some((p) => url.startsWith(p));

function cors(reply: FastifyReply) {
  reply.header("Access-Control-Allow-Origin", "*");
  reply.header("Access-Control-Allow-Headers", "Authorization, Content-Type");
  reply.header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  reply.header("Access-Control-Max-Age", "600");
}

/**
 * Rate-limit bucket: the caller's IP. Not the bearer token: the limit runs
 * before the token is checked, so keying on it would let anyone get a fresh
 * bucket per request by sending made-up tokens.
 */
function rateLimitKey(request: FastifyRequest): string {
  return `ip:${request.ip}`;
}

export function buildServer(): FastifyInstance {
  const cfg = config();
  const hops = cfg.TRUST_PROXY;
  // A hop count trusts only that many proxies, nearest first.
  const trustProxy = typeof hops === "number" ? (_address: string, hop: number) => hop < hops : hops;
  const app = Fastify({ logger: cfg.NODE_ENV !== "test", bodyLimit: 256 * 1024, trustProxy });

  if (cfg.RATE_LIMIT_PER_MINUTE > 0 || cfg.AUTH_RATE_LIMIT_PER_MINUTE > 0) {
    void app.register(rateLimit, {
      // With the general limit off, only routes with their own limit (sign-in) are limited.
      global: cfg.RATE_LIMIT_PER_MINUTE > 0,
      max: cfg.RATE_LIMIT_PER_MINUTE || 1,
      timeWindow: "1 minute",
      keyGenerator: rateLimitKey,
      // Providers retry webhooks we refuse; health checks come from the platform.
      allowList: (request) => request.url === "/health" || request.url.startsWith("/webhooks/"),
    });
  }

  app.addHook("onSend", async (request, reply) => {
    // Here rather than per route, so errors and 429s carry it too.
    if (isBrowserRoute(request.url)) cors(reply);
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("X-Frame-Options", "DENY");
  });

  // Keep the raw body: webhook signatures are computed over the exact bytes.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    const raw = body as string;
    request.rawBody = raw;
    if (raw.length === 0) return done(null, {});
    try {
      done(null, JSON.parse(raw));
    } catch {
      done(badRequest("invalid_json", "The request body is not valid JSON."), undefined);
    }
  });

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof ApiError) {
      return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: { code: "validation_error", message: "The request is invalid.", details: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) },
      });
    }
    if (err instanceof WebhookSignatureError) {
      return reply.status(400).send({ error: { code: "invalid_signature", message: err.message } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 429) {
      return reply.status(429).send({ error: { code: "rate_limited", message: "Too many requests. Try again shortly." } });
    }
    if (status && status < 500) {
      return reply.status(status).send({ error: { code: "bad_request", message: (err as Error).message } });
    }
    request.log.error(err);
    return reply.status(500).send({ error: { code: "internal_error", message: "Something went wrong." } });
  });

  // Routes go in their own plugin so they load after the rate limiter, which
  // only applies itself to routes declared once it has loaded.
  void app.register(async (app) => {
    // ---------------------------------------------------------------- public
    app.get("/health", async () => ({ status: "ok", network: config().STELLAR_NETWORK }));

    // One worker pass, for hosts with no long-running worker (Vercel): a
    // scheduler calls it every minute with CRON_SECRET. Passes may overlap;
    // the worker is safe to run more than once at a time.
    app.post("/internal/reconcile", async (request, reply) => {
      const secret = config().CRON_SECRET;
      const given = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
      if (!secret || !given || !safeEqual(given, secret)) return reply.status(404).send({ error: { code: "not_found", message: "Not found." } });
      const started = Date.now();
      await reconcileOnce();
      return { ok: true, ms: Date.now() - started };
    });

    app.get("/v1/providers", async () => ({
      network: config().STELLAR_NETWORK,
      usdc: usdc(),
      providers: allProviders().map((p) => p.capabilities()),
      test_mode: {
        ...sandbox.capabilities(),
        scenarios: SCENARIOS.map((id) => ({ id, description: SCENARIO_DESCRIPTIONS[id] })),
      },
    }));

    // A wallet's on-chain receipts, for the receipts explorer. No key: receipts
    // are public on-chain anyway, and the explorer checks each one there. The
    // general per-IP rate limit applies.
    app.get("/v1/receipts", async (request) => {
      const q = receiptsQuery.parse(request.query);
      const { contractId, rows, hasMore } = await listWalletReceipts(q.wallet, q.limit);
      return { object: "list", network: config().STELLAR_NETWORK, contract_id: contractId, data: rows, has_more: hasMore };
    });

    // ---------------------------------------------------------------- project API (API key)
    app.post("/v1/preflight", async (request) => {
      const caller = await requireApiKey(request);
      const body = preflightBody.parse(request.body);
      if (body.sponsor) {
        if (body.asset.toUpperCase() !== "USDC" || body.direction !== "ON") {
          throw badRequest("sponsorship_not_supported", "Sponsored onboarding is only for USDC on-ramps.");
        }
        const { preflight: pf, sponsorship } = await prepareSponsorship(caller, {
          sessionId: body.sponsor.session_id,
          wallet: body.wallet_address,
          ip: body.sponsor.customer_ip ?? request.ip,
          feeStroops: body.sponsor.fee_stroops,
        });
        return { ...pf, sponsorship: sponsorship ? serializeSponsorship(sponsorship) : null };
      }
      let asset;
      try {
        asset = resolveAsset(body.asset);
      } catch {
        throw badRequest("unsupported_asset", `Asset ${body.asset} is not supported. Use USDC or XLM.`);
      }
      return preflight(new HorizonClient(), {
        wallet: body.wallet_address,
        asset,
        direction: body.direction,
        cryptoAmount: body.crypto_amount,
      });
    });

    app.post("/v1/sessions", async (request, reply) => {
      const caller = await requireApiKey(request);
      const b = createSessionBody.parse(request.body);
      const { session, clientSecret, created } = await createSession(caller, {
        direction: b.direction,
        provider: b.provider as Provider | undefined,
        walletAddress: b.wallet_address,
        asset: b.asset,
        fiatCurrency: b.fiat_currency,
        fiatAmount: b.fiat_amount,
        cryptoAmount: b.crypto_amount,
        externalReference: b.external_reference,
        anchorDomain: b.anchor_domain,
        anchorFlow: b.anchor_flow,
        senderId: b.sender_id,
        receiverId: b.receiver_id,
        redirectUrl: b.redirect_url,
        customerIp: b.customer_ip ?? request.ip,
        lang: b.lang,
        sandboxScenario: b.sandbox_scenario,
        skipPreflight: b.skip_preflight,
        sponsoredOnboarding: b.sponsored_onboarding,
      });
      return reply.status(created ? 201 : 200).send(serializeSession(session, { clientSecret }));
    });

    // Counters for the API key's project and mode. Prometheus text by default,
    // JSON with ?format=json or Accept: application/json.
    app.get("/v1/metrics", async (request, reply) => {
      const caller = await requireApiKey(request);
      const metrics = await projectMetrics({ projectId: caller.project.id, livemode: caller.livemode });
      const q = z.object({ format: z.enum(["prometheus", "json"]).optional() }).parse(request.query);
      const json = q.format === "json" || (!q.format && /application\/json/.test(request.headers.accept ?? ""));
      reply.header("Cache-Control", "no-store");
      if (json) return { object: "metrics", livemode: caller.livemode, generated_at: new Date().toISOString(), metrics };
      return reply.type("text/plain; version=0.0.4; charset=utf-8").send(toPrometheus(metrics));
    });

    app.get("/v1/sessions", async (request) => {
      const caller = await requireApiKey(request);
      const q = listQuery.parse(request.query);
      const { rows, hasMore } = await listSessions(caller, {
        status: q.status,
        provider: q.provider as Provider | undefined,
        walletAddress: q.wallet_address,
        externalReference: q.external_reference,
        limit: q.limit,
        startingAfter: q.starting_after,
      });
      return { object: "list", data: rows.map((s) => serializeSession(s)), has_more: hasMore };
    });

    app.get("/v1/sessions/:id", async (request) => {
      const caller = await requireApiKey(request);
      const { id } = idParams.parse(request.params);
      return serializeSession(await getSession(caller, id));
    });

    app.get("/v1/sessions/:id/events", async (request) => {
      const caller = await requireApiKey(request);
      const { id } = idParams.parse(request.params);
      const { transitions, events } = await sessionEvents(await getSession(caller, id));
      return {
        object: "list",
        status_changes: transitions.map(serializeTransition),
        provider_events: events.map((e) => ({ object: "provider_event", id: e.eventId, type: e.type, received_at: e.receivedAt.toISOString() })),
      };
    });

    app.post("/v1/sessions/:id/refresh", async (request) => {
      const caller = await requireApiKey(request);
      const { id } = idParams.parse(request.params);
      return serializeSession(await refreshSession(await getSession(caller, id)));
    });

    app.post("/v1/sessions/:id/anchor/auth", async (request) => {
      const caller = await requireApiKey(request);
      const { id } = idParams.parse(request.params);
      const { signed_xdr } = signedXdrBody.parse(request.body);
      return serializeSession(await submitAnchorAuth(await getSession(caller, id), signed_xdr));
    });

    app.post("/v1/sessions/:id/anchor/customer", async (request) => {
      const caller = await requireApiKey(request);
      const { id } = idParams.parse(request.params);
      const { fields } = customerInfoBody.parse(request.body);
      return serializeSession(await submitCustomerInfo(await getSession(caller, id), fields));
    });

    app.post("/v1/sessions/:id/anchor/parties", async (request) => {
      const caller = await requireApiKey(request);
      const { id } = idParams.parse(request.params);
      const parties = partiesBody.parse(request.body);
      return serializeSession(await submitParties(await getSession(caller, id), parties));
    });

    app.post("/v1/sessions/:id/transactions", async (request) => {
      const caller = await requireApiKey(request);
      const { id } = idParams.parse(request.params);
      const { signed_xdr } = signedXdrBody.parse(request.body);
      return serializeSession(await submitTransaction(await getSession(caller, id), signed_xdr));
    });

    // Indicative (or, from the sandbox, firm) quotes for a trade or a session, signed for this project.
    app.get("/v1/quotes", async (request) => {
      const caller = await requireApiKey(request);
      const q = quotesQuery.parse(request.query);
      const { data, errors, best_quote_id, ranking } = await listQuotes(caller, {
        sessionId: q.session_id,
        direction: q.direction,
        asset: q.asset,
        fiatCurrency: q.fiat_currency,
        fiatAmount: q.fiat_amount,
        cryptoAmount: q.crypto_amount,
        provider: q.provider as Provider | undefined,
        anchorDomain: q.anchor_domain,
        type: q.type,
      });
      return { object: "list", data, errors, best_quote_id, ranking };
    });

    // What can be quoted: the sandbox's pairs (test keys) or each allowed anchor's, and whether a quote's id reaches the flow.
    app.get("/v1/quotes/pairs", async (request) => {
      const caller = await requireApiKey(request);
      const q = quotePairsQuery.parse(request.query);
      const { data, errors } = await listQuotePairs(caller, { anchorDomain: q.anchor_domain });
      return { object: "list", data, errors };
    });

    // SEP-31: what each allowed anchor pays out, so a project can offer only payouts that will open.
    app.get("/v1/payouts/corridors", async (request) => {
      await requireApiKey(request);
      const q = corridorsQuery.parse(request.query);
      const domains = q.anchor_domain ? [q.anchor_domain.trim().toLowerCase()] : anchorDomains();
      const data: (PayoutCorridor & { object: "payout_corridor" })[] = [];
      const errors: { anchor_domain: string; code: string; message: string }[] = [];
      for (const domain of domains) {
        try {
          data.push(...(await anchorProvider().payoutCorridors(domain)).map((c) => ({ object: "payout_corridor" as const, ...c })));
        } catch (e) {
          if (!(e instanceof ApiError)) throw e;
          errors.push({ anchor_domain: domain, code: e.code, message: e.message });
        }
      }
      return { object: "list", data, errors };
    });

    // Select a quote from GET /v1/quotes for the session: checked, then bound to it.
    app.post("/v1/sessions/:id/quote", async (request) => {
      const caller = await requireApiKey(request);
      const { id } = idParams.parse(request.params);
      const { quote } = selectQuoteBody.parse(request.body);
      return serializeSessionQuote(await selectQuote(caller, id, quote as unknown as SignedQuote));
    });

    app.get("/v1/sessions/:id/quote", async (request) => {
      const caller = await requireApiKey(request);
      const { id } = idParams.parse(request.params);
      return serializeSessionQuote(await getSessionQuote(caller, id));
    });

    app.get("/v1/sponsorships/:id", async (request) => {
      const caller = await requireApiKey(request);
      const { id } = idParams.parse(request.params);
      return serializeSponsorship(await getSponsorship(caller, id));
    });

    // The onboarding signed by the wallet and the sponsor: checked again, then sent to Stellar.
    app.post("/v1/sponsorships/:id/submit", async (request) => {
      const caller = await requireApiKey(request);
      const { id } = idParams.parse(request.params);
      const { signed_xdr } = signedXdrBody.parse(request.body);
      return serializeSponsorship(await submitSponsorship(caller, id, signed_xdr));
    });

    app.post("/v1/sandbox/sessions/:id/advance", async (request) => {
      const caller = await requireApiKey(request);
      if (caller.livemode) throw badRequest("test_key_required", "Use an rk_test_ key to advance sandbox sessions.");
      const { id } = idParams.parse(request.params);
      const { session, advanced, reason } = await advanceSandbox(await getSession(caller, id));
      return { advanced, reason: reason ?? null, session: serializeSession(session) };
    });

    // ---------------------------------------------------------------- browser API (client secret, dashboard)
    for (const prefix of BROWSER_ROUTES) app.options(`${prefix}*`, async (_request, reply) => reply.status(204).send());

    const clientRoute = (handler: (request: FastifyRequest) => Promise<unknown>) => async (request: FastifyRequest) => handler(request);

    app.get(
      "/v1/client/sessions/:id",
      clientRoute(async (request) => {
        const { id } = idParams.parse(request.params);
        return serializeSession(await requireClientSecret(request, id));
      }),
    );

    app.post(
      "/v1/client/sessions/:id/anchor/auth",
      clientRoute(async (request) => {
        const { id } = idParams.parse(request.params);
        const { signed_xdr } = signedXdrBody.parse(request.body);
        return serializeSession(await submitAnchorAuth(await requireClientSecret(request, id), signed_xdr));
      }),
    );

    app.post(
      "/v1/client/sessions/:id/anchor/customer",
      clientRoute(async (request) => {
        const { id } = idParams.parse(request.params);
        const { fields } = customerInfoBody.parse(request.body);
        return serializeSession(await submitCustomerInfo(await requireClientSecret(request, id), fields));
      }),
    );

    app.post(
      "/v1/client/sessions/:id/anchor/parties",
      clientRoute(async (request) => {
        const { id } = idParams.parse(request.params);
        const parties = partiesBody.parse(request.body);
        return serializeSession(await submitParties(await requireClientSecret(request, id), parties));
      }),
    );

    app.post(
      "/v1/client/sessions/:id/transactions",
      clientRoute(async (request) => {
        const { id } = idParams.parse(request.params);
        const { signed_xdr } = signedXdrBody.parse(request.body);
        return serializeSession(await submitTransaction(await requireClientSecret(request, id), signed_xdr));
      }),
    );

    dashboardRoutes(app);

    // ---------------------------------------------------------------- provider webhooks
    const webhookRoute = (id: "STRIPE" | "MOONPAY" | "TRANSAK") => async (request: FastifyRequest, reply: FastifyReply) => {
      const p = providerFor(id);
      if (!p.parseWebhook || request.rawBody === undefined) throw badRequest("invalid_webhook", "Expected a JSON webhook body.");
      const parsed = await p.parseWebhook(request.rawBody, request.headers);
      if (!parsed) return reply.status(200).send({ received: true });
      const result = await ingestEvent(id, parsed, request.body);
      return reply.status(200).send({ received: true, outcome: result.outcome });
    };
    app.post("/webhooks/stripe", webhookRoute("STRIPE"));
    app.post("/webhooks/moonpay", webhookRoute("MOONPAY"));
    app.post("/webhooks/transak", webhookRoute("TRANSAK"));

    // ---------------------------------------------------------------- sandbox checkout page
    app.get("/sandbox/checkout/:id", async (request, reply) => {
      const { id } = idParams.parse(request.params);
      return reply
        .type("text/html; charset=utf-8")
        .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        .send(sandboxCheckoutPage(id));
    });
  });

  return app;
}
