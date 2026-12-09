import { config } from "../config";
import { hmacBase64, hmacHex, parseSignatureHeader, safeEqual } from "../lib/crypto";
import { badRequest, upstream } from "../lib/errors";
import { fromMoonpay } from "../domain/status";
import { canonicalAmount, fromUnits, toUnits, type NormalizedQuote } from "../domain/quote";
import type { FetchLike } from "../stellar/horizon";
import {
  WebhookSignatureError,
  type Capabilities,
  type CreateInput,
  type CreateResult,
  type ParsedWebhook,
  type QuoteAsk,
  type QuotingProvider,
  type RampProvider,
  type SessionContext,
  type StatusUpdate,
} from "./types";

const TOLERANCE_SECONDS = 300;

type MoonpayTx = {
  id: string;
  status: string;
  externalTransactionId?: string | null;
  // buy
  cryptoTransactionId?: string | null;
  // sell
  depositHash?: string | null;
  baseCurrencyAmount?: number | null;
  quoteCurrencyAmount?: number | null;
  failureReason?: string | null;
  updatedAt?: string;
};

/**
 * MoonPay widget: buy (on-ramp) and sell (off-ramp) for USDC/XLM on Stellar.
 * Widget URLs are signed with the secret key; the session id is passed as
 * `externalTransactionId` so webhooks and lookups map straight back to it.
 */
export class MoonpayProvider implements RampProvider, QuotingProvider {
  readonly id = "MOONPAY" as const;

  // Looked up on each call, so tests can stand in for the API with a stubbed global fetch.
  constructor(private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init)) {}

  capabilities(): Capabilities {
    const cfg = config();
    return {
      provider: "MOONPAY",
      enabled: !!(cfg.MOONPAY_PUBLISHABLE_KEY && cfg.MOONPAY_SECRET_KEY),
      directions: ["ON", "OFF"],
      assets: ["USDC", "XLM"],
      fiat: ["USD", "EUR", "GBP"],
      notes: "Sell deposits on Stellar require the memo MoonPay shows in the widget.",
    };
  }

  private currencyCode(assetCode: string): string {
    const cfg = config();
    return assetCode.toUpperCase() === "XLM" ? cfg.MOONPAY_CURRENCY_XLM : cfg.MOONPAY_CURRENCY_USDC;
  }

  quotes(ask: QuoteAsk): boolean {
    const caps = this.capabilities();
    // MoonPay's sell quote fixes the crypto sold; it can't price a fiat amount to receive.
    if (ask.direction === "OFF" && ask.sellAmount === undefined) return false;
    return caps.enabled && caps.directions.includes(ask.direction) && caps.assets.includes(ask.asset.code) && caps.fiat.includes(ask.fiatCurrency.toUpperCase());
  }

  /**
   * An indicative price from MoonPay's public quote endpoints: buy_quote
   * (fees included in the fiat paid) for an on-ramp, sell_quote (fees taken
   * from the fiat received) for an off-ramp.
   */
  async indicativeQuote(ask: QuoteAsk): Promise<NormalizedQuote> {
    const cfg = config();
    if (!this.quotes(ask)) {
      throw badRequest("provider_cannot_quote", `MoonPay doesn't quote ${ask.direction === "ON" ? "buying" : "selling"} ${ask.asset.code} with ${ask.fiatCurrency}${ask.direction === "OFF" && ask.sellAmount === undefined ? " for a fixed fiat amount" : ""}.`);
    }
    const code = this.currencyCode(ask.asset.code);
    const fiat = ask.fiatCurrency.toLowerCase();
    const q = new URLSearchParams({ apiKey: cfg.MOONPAY_PUBLISHABLE_KEY! });
    let path: string;
    if (ask.direction === "ON") {
      path = `/v3/currencies/${encodeURIComponent(code)}/buy_quote`;
      q.set("baseCurrencyCode", fiat);
      q.set("areFeesIncluded", "true");
      if (ask.sellAmount !== undefined) q.set("baseCurrencyAmount", ask.sellAmount);
      else q.set("quoteCurrencyAmount", ask.buyAmount!);
    } else {
      path = `/v3/currencies/${encodeURIComponent(code)}/sell_quote`;
      q.set("quoteCurrencyCode", fiat);
      q.set("baseCurrencyAmount", ask.sellAmount!);
    }
    const res = await this.fetchImpl(`${cfg.MOONPAY_API_URL}${path}?${q}`);
    const body = (await res.json().catch(() => ({}))) as MoonpayQuote & { message?: string; type?: string };
    if (!res.ok) throw upstream(body.type ?? "moonpay_quote_failed", body.message ?? `MoonPay returned HTTP ${res.status} for a quote.`);
    return fromMoonpayQuote(body, ask);
  }

  async create(input: CreateInput): Promise<CreateResult> {
    const cfg = config();
    if (!cfg.MOONPAY_PUBLISHABLE_KEY || !cfg.MOONPAY_SECRET_KEY) {
      throw badRequest("provider_disabled", "MoonPay is not configured.");
    }
    const crypto = this.currencyCode(input.asset.code);
    const fiat = (input.fiatCurrency ?? "usd").toLowerCase();
    const params = new URLSearchParams({ apiKey: cfg.MOONPAY_PUBLISHABLE_KEY, externalTransactionId: input.sessionId });

    let base: string;
    if (input.direction === "ON") {
      base = cfg.MOONPAY_BUY_URL;
      params.set("currencyCode", crypto);
      params.set("walletAddress", input.wallet);
      params.set("baseCurrencyCode", fiat);
      if (input.fiatAmount !== undefined) params.set("baseCurrencyAmount", String(input.fiatAmount));
      else if (input.cryptoAmount !== undefined) params.set("quoteCurrencyAmount", String(input.cryptoAmount));
    } else {
      base = cfg.MOONPAY_SELL_URL;
      params.set("baseCurrencyCode", crypto);
      params.set("quoteCurrencyCode", fiat);
      params.set("refundWalletAddress", input.wallet);
      if (input.cryptoAmount !== undefined) params.set("baseCurrencyAmount", String(input.cryptoAmount));
    }
    if (input.redirectUrl) params.set("redirectURL", input.redirectUrl);

    return {
      status: "AWAITING_USER",
      providerStatus: "widget_created",
      nextAction: { type: "open_url", url: signMoonpayUrl(base, params, cfg.MOONPAY_SECRET_KEY) },
    };
  }

  async poll(session: SessionContext): Promise<StatusUpdate | null> {
    const cfg = config();
    if (!cfg.MOONPAY_PUBLISHABLE_KEY) return null;
    const path =
      session.direction === "ON"
        ? `/v1/transactions/ext/${encodeURIComponent(session.id)}`
        : `/v3/sell_transactions/ext/${encodeURIComponent(session.id)}`;
    const res = await this.fetchImpl(`${cfg.MOONPAY_API_URL}${path}?apiKey=${encodeURIComponent(cfg.MOONPAY_PUBLISHABLE_KEY)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw upstream("moonpay_error", `MoonPay returned HTTP ${res.status}`);
    // External ids aren't guaranteed unique on MoonPay's side, so this is a list.
    const list = (await res.json()) as MoonpayTx[];
    const latest = [...list].sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))[0];
    return latest ? toUpdate(latest, session.direction) : null;
  }

  parseWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>): ParsedWebhook | null {
    const key = config().MOONPAY_WEBHOOK_KEY;
    if (!key) throw new WebhookSignatureError("MoonPay webhook key is not configured");
    verifyMoonpaySignature(rawBody, String(headers["moonpay-signature-v2"] ?? ""), key);

    const event = JSON.parse(rawBody) as { type: string; data?: MoonpayTx };
    const tx = event.data;
    if (!tx) return { eventId: `${event.type}:unknown:${Date.now()}`, type: event.type };
    const direction = event.type.startsWith("sell_") ? "OFF" : "ON";
    return {
      // MoonPay payloads carry no event id; (type, transaction, updatedAt) is unique per change.
      eventId: `${event.type}:${tx.id}:${tx.updatedAt ?? ""}`,
      type: event.type,
      sessionId: tx.externalTransactionId ?? undefined,
      providerRef: tx.id,
      update: toUpdate(tx, direction),
    };
  }
}

type MoonpayQuote = {
  baseCurrencyAmount?: number | string;
  quoteCurrencyAmount?: number | string;
  quoteCurrencyPrice?: number | string;
  feeAmount?: number | string | null;
  extraFeeAmount?: number | string | null;
  networkFeeAmount?: number | string | null;
  totalAmount?: number | string;
};

const amt = (v: number | string | null | undefined) => (v === null || v === undefined ? null : canonicalAmount(typeof v === "number" ? v.toFixed(7) : v));
const sum = (...v: (number | string | null | undefined)[]) => fromUnits(v.reduce<bigint>((s, x) => s + toUnits(amt(x) ?? "0"), 0n));
const per = (a: string, b: string) => (toUnits(b) > 0n ? fromUnits((toUnits(a) * 10n ** 7n) / toUnits(b)) : null);

/**
 * MoonPay's quote, normalized. Buying: the fiat paid (totalAmount, fees
 * included) for quoteCurrencyAmount of crypto. Selling: baseCurrencyAmount of
 * crypto for quoteCurrencyAmount of fiat, fees already taken out of it.
 */
export function fromMoonpayQuote(body: MoonpayQuote, ask: QuoteAsk): NormalizedQuote {
  const on = ask.direction === "ON";
  const sell = on ? amt(body.totalAmount ?? body.baseCurrencyAmount) : amt(body.baseCurrencyAmount);
  const buy = amt(body.quoteCurrencyAmount);
  if (!sell || !buy) throw upstream("moonpay_bad_quote", "MoonPay's quote has amounts Rampart can't read.");
  const fee = sum(body.feeAmount, body.extraFeeAmount, body.networkFeeAmount);
  // Fees are in fiat both ways: paid on top when buying, taken from the proceeds when selling.
  const feeAsset = on ? ask.sellAsset : ask.buyAsset;
  const price = on ? per(fromUnits(toUnits(sell) - toUnits(fee)), buy) : per(sell, sum(buy, fee));
  return {
    provider: "MOONPAY",
    anchor_domain: null,
    type: "indicative",
    direction: ask.direction,
    sell_asset: ask.sellAsset,
    buy_asset: ask.buyAsset,
    sell_amount: sell,
    buy_amount: buy,
    price,
    total_price: per(sell, buy),
    fee: {
      total: fee,
      asset: feeAsset,
      details: [
        { name: "MoonPay fee", description: null, amount: sum(body.feeAmount) },
        { name: "Partner fee", description: null, amount: sum(body.extraFeeAmount) },
        { name: "Network fee", description: null, amount: sum(body.networkFeeAmount) },
      ],
    },
    expires_at: null,
    provider_quote_id: null,
    raw: body,
  };
}

function toUpdate(tx: MoonpayTx, direction: "ON" | "OFF"): StatusUpdate {
  const status = fromMoonpay(tx.status) ?? "AWAITING_USER";
  // Buy: base = fiat, quote = crypto. Sell: base = crypto, quote = fiat.
  const fiat = direction === "ON" ? tx.baseCurrencyAmount : tx.quoteCurrencyAmount;
  const crypto = direction === "ON" ? tx.quoteCurrencyAmount : tx.baseCurrencyAmount;
  return {
    status,
    providerStatus: tx.status,
    providerRef: tx.id,
    stellarTxHash: (direction === "ON" ? tx.cryptoTransactionId : tx.depositHash) ?? undefined,
    fiatAmount: fiat ?? undefined,
    cryptoAmount: crypto ?? undefined,
    failureReason: tx.status === "failed" ? tx.failureReason ?? "Failed at MoonPay." : undefined,
    nextAction: status === "AWAITING_USER" || status === "AWAITING_PAYMENT" ? undefined : { type: "none" },
  };
}

/** Appends `signature` = base64(HMAC-SHA256(secret, "?query")). */
export function signMoonpayUrl(base: string, params: URLSearchParams, secretKey: string): string {
  const url = new URL(base);
  url.search = params.toString();
  const signature = hmacBase64(secretKey, url.search);
  url.searchParams.set("signature", signature);
  return url.toString();
}

/** `Moonpay-Signature-V2: t=<unix>,s=<hex hmac(webhookKey, "t.body")>` */
export function verifyMoonpaySignature(rawBody: string, header: string, key: string, now = Date.now()): void {
  const parts = parseSignatureHeader(header);
  const t = parts.get("t")?.[0];
  const s = parts.get("s")?.[0];
  if (!t || !s) throw new WebhookSignatureError("Missing MoonPay signature");
  if (Math.abs(now / 1000 - Number(t)) > TOLERANCE_SECONDS) throw new WebhookSignatureError("MoonPay signature timestamp outside tolerance");
  if (!safeEqual(s, hmacHex(key, `${t}.${rawBody}`))) throw new WebhookSignatureError("MoonPay signature mismatch");
}
