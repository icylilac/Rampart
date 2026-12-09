import { config, transakUrls } from "../config";
import { fromTransak } from "../domain/status";
import { canonicalAmount, fromUnits, toUnits, type NormalizedQuote } from "../domain/quote";
import { createHmac } from "node:crypto";
import { safeEqual } from "../lib/crypto";
import { badRequest, upstream } from "../lib/errors";
import type { FetchLike } from "../stellar/horizon";
import { WebhookSignatureError, type Capabilities, type CreateInput, type CreateResult, type ParsedWebhook, type QuoteAsk, type QuotingProvider, type RampProvider, type SessionContext, type StatusUpdate } from "./types";

/** A Transak order, as its webhooks and order API give it. */
export type TransakOrder = {
  id: string;
  partnerOrderId?: string | null;
  status: string;
  statusReason?: string | null;
  isBuyOrSell?: "BUY" | "SELL";
  fiatAmount?: number | null;
  cryptoAmount?: number | null;
  transactionHash?: string | null;
  walletAddress?: string | null;
  updatedAt?: string;
};

/** Refresh the access token this long before Transak says it expires. */
const TOKEN_MARGIN_MS = 5 * 60_000;

/**
 * Transak's partner access token, from POST /partners/api/v2/refresh-token
 * with the API secret. It authorizes order reads and signs webhooks, so it
 * is kept in memory and shared, and fetched again a little before expiry or
 * when Transak refuses it.
 */
export class TransakTokens {
  private cached: { token: string; expiresAt: number; apiKey: string } | null = null;
  private pending: Promise<string> | null = null;

  constructor(private readonly fetchImpl: FetchLike) {}

  async get(opts: { fresh?: boolean; now?: number } = {}): Promise<string> {
    const cfg = config();
    if (!cfg.TRANSAK_API_KEY || !cfg.TRANSAK_API_SECRET) throw badRequest("provider_disabled", "Transak is not configured.");
    const now = opts.now ?? Date.now();
    const c = this.cached;
    if (!opts.fresh && c && c.apiKey === cfg.TRANSAK_API_KEY && c.expiresAt - TOKEN_MARGIN_MS > now) return c.token;
    // One refresh at a time: concurrent callers share it.
    this.pending ??= this.refresh(cfg.TRANSAK_API_KEY, cfg.TRANSAK_API_SECRET, now).finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  /** The token Rampart already holds, if any, without asking Transak. */
  peek(): string | null {
    return this.cached?.token ?? null;
  }

  private async refresh(apiKey: string, secret: string, now: number): Promise<string> {
    const res = await this.fetchImpl(`${transakUrls().api}/partners/api/v2/refresh-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", accept: "application/json", "api-secret": secret },
      body: JSON.stringify({ apiKey }),
    });
    const body = (await res.json().catch(() => ({}))) as { data?: { accessToken?: string; expiresAt?: number }; error?: { message?: string } };
    if (!res.ok || !body.data?.accessToken) {
      throw upstream("transak_auth_failed", body.error?.message ?? `Transak refused the API secret (HTTP ${res.status}).`);
    }
    // expiresAt is in seconds; without one, assume Transak's usual 7 days.
    const expiresAt = body.data.expiresAt ? body.data.expiresAt * 1000 : now + 7 * 86_400_000;
    this.cached = { token: body.data.accessToken, expiresAt, apiKey };
    return body.data.accessToken;
  }
}

/**
 * Transak widget: buy (on-ramp) and sell (off-ramp) of USDC and XLM on
 * Stellar. The session id goes in as `partnerOrderId`, so webhooks map
 * straight back to it, and the wallet address is locked in the widget.
 */
export class TransakProvider implements RampProvider, QuotingProvider {
  readonly id = "TRANSAK" as const;

  // Looked up on each call, so tests can stand in for the API with a stubbed global fetch.
  readonly tokens: TransakTokens;

  constructor(protected readonly fetchImpl: FetchLike = (url, init) => fetch(url, init)) {
    this.tokens = new TransakTokens(fetchImpl);
  }

  capabilities(): Capabilities {
    const cfg = config();
    return {
      provider: "TRANSAK",
      enabled: !!(cfg.TRANSAK_API_KEY && cfg.TRANSAK_API_SECRET),
      directions: ["ON", "OFF"],
      assets: ["USDC", "XLM"],
      fiat: ["USD", "EUR", "GBP"],
      notes: "Sell orders show the Stellar deposit address and memo inside the widget. Countries and payment methods depend on the Transak account.",
    };
  }

  quotes(ask: QuoteAsk): boolean {
    const caps = this.capabilities();
    return caps.enabled && caps.directions.includes(ask.direction) && caps.assets.includes(ask.asset.code) && caps.fiat.includes(ask.fiatCurrency.toUpperCase());
  }

  /**
   * An indicative price from Transak's public pricing API (GET
   * /api/v1/pricing/public/quotes). Buying, the fiat amount includes
   * Transak's fees; selling, the fiat amount is what is paid out after them.
   * Card payment is assumed for buys, as the widget defaults to it.
   */
  async indicativeQuote(ask: QuoteAsk): Promise<NormalizedQuote> {
    const cfg = config();
    if (!this.quotes(ask)) throw badRequest("provider_cannot_quote", `Transak doesn't quote ${ask.direction === "ON" ? "buying" : "selling"} ${ask.asset.code} with ${ask.fiatCurrency}.`);
    const on = ask.direction === "ON";
    const q = new URLSearchParams({
      partnerApiKey: cfg.TRANSAK_API_KEY!,
      fiatCurrency: ask.fiatCurrency.toUpperCase(),
      cryptoCurrency: ask.asset.code.toUpperCase(),
      isBuyOrSell: on ? "BUY" : "SELL",
      network: cfg.TRANSAK_NETWORK,
    });
    if (on) q.set("paymentMethod", "credit_debit_card");
    // The side that is fixed: on a buy the fiat sold or crypto bought; on a sell the crypto sold or fiat bought.
    const fiatFixed = on ? ask.sellAmount !== undefined : ask.buyAmount !== undefined;
    if (fiatFixed) q.set("fiatAmount", (on ? ask.sellAmount : ask.buyAmount)!);
    else q.set("cryptoAmount", (on ? ask.buyAmount : ask.sellAmount)!);
    const res = await this.fetchImpl(`${transakUrls().api}/api/v1/pricing/public/quotes?${q}`, { headers: { accept: "application/json" } });
    const body = (await res.json().catch(() => ({}))) as { response?: TransakQuote; error?: { message?: string; statusCode?: number } };
    if (!res.ok || !body.response) throw upstream("transak_quote_failed", body.error?.message ?? `Transak returned HTTP ${res.status} for a quote.`);
    return fromTransakQuote(body.response, ask);
  }

  async create(input: CreateInput): Promise<CreateResult> {
    const cfg = config();
    if (!cfg.TRANSAK_API_KEY || !cfg.TRANSAK_API_SECRET) throw badRequest("provider_disabled", "Transak is not configured.");
    const params = new URLSearchParams({
      apiKey: cfg.TRANSAK_API_KEY,
      productsAvailed: input.direction === "ON" ? "BUY" : "SELL",
      cryptoCurrencyCode: input.asset.code.toUpperCase(),
      network: cfg.TRANSAK_NETWORK,
      partnerOrderId: input.sessionId,
      walletAddress: input.wallet,
      disableWalletAddressForm: "true",
      fiatCurrency: (input.fiatCurrency ?? "USD").toUpperCase(),
    });
    if (input.direction === "ON" && input.fiatAmount !== undefined) params.set("fiatAmount", String(input.fiatAmount));
    else if (input.cryptoAmount !== undefined) params.set("cryptoAmount", String(input.cryptoAmount));
    if (input.redirectUrl) params.set("redirectURL", input.redirectUrl);
    return {
      status: "AWAITING_USER",
      providerStatus: "widget_created",
      nextAction: { type: "open_url", url: `${transakUrls().widget}?${params}` },
    };
  }

  /**
   * The order's current state (GET /partners/api/v2/order/:id). Transak
   * names the order only once the user starts it, in its first webhook;
   * until then there is nothing to look up.
   */
  async poll(session: SessionContext): Promise<StatusUpdate | null> {
    if (!session.providerRef || !this.capabilities().enabled) return null;
    const order = await this.order(session.providerRef);
    return order ? transakUpdate(order) : null;
  }

  /**
   * Transak webhooks are `{"data": "<JWT>"}`, signed HS256 with the partner
   * access token. A token Rampart holds is tried first; if it doesn't verify
   * (Transak may have rotated it), a fresh one is fetched and tried once.
   */
  async parseWebhook(rawBody: string): Promise<ParsedWebhook | null> {
    let jwt: unknown;
    try {
      jwt = (JSON.parse(rawBody) as { data?: unknown }).data;
    } catch {
      throw new WebhookSignatureError("Transak webhook body is not JSON");
    }
    if (typeof jwt !== "string") throw new WebhookSignatureError("Transak webhook has no signed data");
    let payload: TransakWebhook | null = null;
    const held = this.tokens.peek();
    if (held) payload = verifyHs256<TransakWebhook>(jwt, held);
    if (!payload) payload = verifyHs256<TransakWebhook>(jwt, await this.tokens.get({ fresh: true }).catch(() => ""));
    if (!payload) throw new WebhookSignatureError("Transak signature mismatch");

    const order = payload.webhookData;
    const type = payload.eventID ?? "unknown";
    if (!order?.id) return { eventId: `${type}:unknown:${payload.createdAt ?? ""}`, type };
    return {
      // One event per order change: Transak sends no event id of its own.
      eventId: `${type}:${order.id}:${order.updatedAt ?? order.status}`,
      type,
      sessionId: order.partnerOrderId ?? undefined,
      providerRef: order.id,
      update: transakUpdate(order),
    };
  }

  async order(orderId: string): Promise<TransakOrder | null> {
    const read = async (token: string) =>
      this.fetchImpl(`${transakUrls().api}/partners/api/v2/order/${encodeURIComponent(orderId)}`, { headers: { accept: "application/json", "access-token": token } });
    let res = await read(await this.tokens.get());
    // A token Transak no longer takes (rotated, or revoked): fetch a new one once.
    if (res.status === 401) res = await read(await this.tokens.get({ fresh: true }));
    if (res.status === 404) return null;
    if (!res.ok) throw upstream("transak_error", `Transak returned HTTP ${res.status} for order ${orderId}.`);
    const body = (await res.json()) as { data?: TransakOrder };
    return body.data ?? null;
  }
}

type TransakQuote = {
  quoteId?: string;
  conversionPrice?: number;
  fiatAmount: number | string;
  cryptoAmount: number | string;
  totalFee?: number | string;
  feeBreakdown?: { name: string; value: number | string }[];
};

const dec = (v: number | string | null | undefined) => (v === null || v === undefined ? null : canonicalAmount(typeof v === "number" ? v.toFixed(7) : v));
const perUnit = (a: string, b: string) => (toUnits(b) > 0n ? fromUnits((toUnits(a) * 10n ** 7n) / toUnits(b)) : null);

/**
 * Transak's quote, normalized. Buying: fiatAmount (fees included) for
 * cryptoAmount. Selling: cryptoAmount for fiatAmount, fees already out of
 * it. Fees are in fiat both ways.
 */
export function fromTransakQuote(r: TransakQuote, ask: QuoteAsk): NormalizedQuote {
  const on = ask.direction === "ON";
  const fiat = dec(r.fiatAmount);
  const crypto = dec(r.cryptoAmount);
  if (!fiat || !crypto) throw upstream("transak_bad_quote", "Transak's quote has amounts Rampart can't read.");
  const fee = dec(r.totalFee) ?? "0";
  const [sell, buy] = on ? [fiat, crypto] : [crypto, fiat];
  const price = on ? perUnit(fromUnits(toUnits(fiat) - toUnits(fee)), crypto) : perUnit(crypto, fromUnits(toUnits(fiat) + toUnits(fee)));
  return {
    provider: "TRANSAK",
    anchor_domain: null,
    type: "indicative",
    direction: ask.direction,
    sell_asset: ask.sellAsset,
    buy_asset: ask.buyAsset,
    sell_amount: sell,
    buy_amount: buy,
    price,
    total_price: perUnit(sell, buy),
    fee: {
      total: fee,
      asset: on ? ask.sellAsset : ask.buyAsset,
      details: (r.feeBreakdown ?? []).map((f) => ({ name: f.name, description: null, amount: dec(f.value) ?? "0" })),
    },
    expires_at: null,
    provider_quote_id: null,
    raw: r,
  };
}

type TransakWebhook = { webhookData?: TransakOrder; eventID?: string; createdAt?: string };

const b64url = (b: Buffer) => b.toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** The payload of an HS256 JWT signed with `key`, or null when the signature, algorithm or form is wrong. */
export function verifyHs256<T>(jwt: string, key: string): T | null {
  if (!key) return null;
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  const [head, body, sig] = parts;
  let header: { alg?: string };
  try {
    header = JSON.parse(Buffer.from(head, "base64url").toString("utf8")) as { alg?: string };
  } catch {
    return null;
  }
  if (header.alg !== "HS256") return null;
  const expected = b64url(createHmac("sha256", key).update(`${head}.${body}`).digest());
  if (!safeEqual(sig, expected)) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

/** A Transak order as a session update. */
export function transakUpdate(order: TransakOrder): StatusUpdate {
  const status = fromTransak(order.status) ?? "AWAITING_USER";
  return {
    status,
    providerStatus: order.status,
    providerRef: order.id,
    stellarTxHash: order.transactionHash ?? undefined,
    fiatAmount: order.fiatAmount ?? undefined,
    cryptoAmount: order.cryptoAmount ?? undefined,
    failureReason: status === "FAILED" ? (order.statusReason ?? `Transak reported ${order.status}.`) : undefined,
    nextAction: status === "AWAITING_USER" || status === "AWAITING_PAYMENT" ? undefined : { type: "none" },
  };
}
