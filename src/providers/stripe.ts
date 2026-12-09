import { config } from "../config";
import { hmacHex, parseSignatureHeader, safeEqual } from "../lib/crypto";
import { badRequest, upstream } from "../lib/errors";
import { fromStripe } from "../domain/status";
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

const API = "https://api.stripe.com/v1";
const TOLERANCE_SECONDS = 300;

type OnrampSession = {
  id: string;
  client_secret: string;
  status: string;
  transaction_details?: {
    destination_amount?: string | null;
    destination_currency?: string | null;
    destination_network?: string | null;
    source_amount?: string | null;
    transaction_id?: string | null;
    wallet_address?: string | null;
  };
};

/**
 * Stripe Crypto Onramp (fiat → USDC/XLM on Stellar). On-ramp only.
 * The Onramp API is in public preview and not in Stripe's SDKs, so it is
 * called over HTTP; webhooks are verified per Stripe's signing scheme.
 */
export class StripeProvider implements RampProvider, QuotingProvider {
  readonly id = "STRIPE" as const;

  // Looked up on each call, so tests can stand in for the API with a stubbed global fetch.
  constructor(private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init)) {}

  capabilities(): Capabilities {
    return {
      provider: "STRIPE",
      enabled: !!config().STRIPE_SECRET_KEY,
      directions: ["ON"],
      assets: ["USDC", "XLM"],
      fiat: ["USD", "EUR"],
      notes: "US (excluding Hawaii) and EU customers. Requires Stripe onramp approval.",
    };
  }

  private async call(method: "GET" | "POST", path: string, form?: URLSearchParams): Promise<OnrampSession> {
    const key = config().STRIPE_SECRET_KEY;
    if (!key) throw badRequest("provider_disabled", "Stripe is not configured.");
    const res = await this.fetchImpl(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      body: form?.toString(),
    });
    const body = (await res.json()) as OnrampSession & { error?: { code?: string; message?: string } };
    if (!res.ok) {
      throw upstream(body.error?.code ?? "stripe_error", body.error?.message ?? `Stripe returned HTTP ${res.status}`);
    }
    return body;
  }

  quotes(ask: QuoteAsk): boolean {
    const caps = this.capabilities();
    return caps.enabled && caps.directions.includes(ask.direction) && caps.assets.includes(ask.asset.code) && caps.fiat.includes(ask.fiatCurrency.toUpperCase());
  }

  /**
   * An indicative price from Stripe's Onramp Quotes API (GET
   * /v1/crypto/onramp/quotes) for delivery on Stellar. Stripe adds its fees
   * on top of source_amount, so the quote sells source_total_amount: what the
   * user actually pays. A fixed crypto amount is asked as destination_amount.
   */
  async indicativeQuote(ask: QuoteAsk): Promise<NormalizedQuote> {
    if (!this.quotes(ask)) throw badRequest("provider_cannot_quote", `Stripe doesn't quote ${ask.direction === "ON" ? "buying" : "selling"} ${ask.asset.code} with ${ask.fiatCurrency}.`);
    const currency = ask.asset.code.toLowerCase();
    const q = new URLSearchParams({
      source_currency: ask.fiatCurrency.toLowerCase(),
      "destination_networks[]": "stellar",
      "destination_currencies[]": currency,
    });
    if (ask.sellAmount !== undefined) q.set("source_amount", ask.sellAmount);
    else q.set("destination_amount", ask.buyAmount!);
    const body = (await this.call("GET", `/crypto/onramp/quotes?${q}`)) as unknown as StripeQuotes;
    return fromStripeQuote(body, ask);
  }

  async create(input: CreateInput): Promise<CreateResult> {
    if (input.direction !== "ON") throw badRequest("unsupported_direction", "Stripe supports on-ramp only.");
    const currency = input.asset.code.toLowerCase();
    const form = new URLSearchParams({
      "wallet_addresses[stellar]": input.wallet,
      lock_wallet_address: "true",
      "destination_networks[]": "stellar",
      "destination_currencies[]": currency,
      destination_network: "stellar",
      destination_currency: currency,
    });
    if (input.fiatCurrency) form.set("source_currency", input.fiatCurrency.toLowerCase());
    if (input.fiatAmount !== undefined) form.set("source_amount", input.fiatAmount.toFixed(2));
    else if (input.cryptoAmount !== undefined) form.set("destination_amount", String(input.cryptoAmount));
    if (input.customerIp) form.set("customer_ip_address", input.customerIp);
    form.set("metadata[rampart_session_id]", input.sessionId);

    const session = await this.call("POST", "/crypto/onramp_sessions", form);
    return {
      ...toUpdate(session),
      nextAction: { type: "stripe_onramp", client_secret: session.client_secret, stripe_session_id: session.id },
    };
  }

  async poll(session: SessionContext): Promise<StatusUpdate | null> {
    if (!session.providerRef) return null;
    return toUpdate(await this.call("GET", `/crypto/onramp_sessions/${session.providerRef}`));
  }

  parseWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>): ParsedWebhook | null {
    const secret = config().STRIPE_WEBHOOK_SECRET;
    if (!secret) throw new WebhookSignatureError("Stripe webhook secret is not configured");
    verifyStripeSignature(rawBody, String(headers["stripe-signature"] ?? ""), secret);

    const event = JSON.parse(rawBody) as { id: string; type: string; data?: { object?: OnrampSession } };
    if (event.type !== "crypto.onramp_session.updated" || !event.data?.object) {
      return { eventId: event.id, type: event.type };
    }
    const session = event.data.object;
    return { eventId: event.id, type: event.type, providerRef: session.id, update: toUpdate(session) };
  }
}

type StripeQuotes = {
  id?: string;
  source_amount?: string | null;
  source_currency?: string;
  rate_fetched_at?: number;
  destination_network_quotes?: Record<
    string,
    {
      id?: string;
      destination_currency: string;
      destination_amount: string;
      destination_network: string;
      fees?: { network_fee_monetary?: string | null; transaction_fee_monetary?: string | null };
      source_total_amount: string;
    }[]
  >;
};

const add = (...v: (string | null | undefined)[]) => fromUnits(v.reduce((sum, x) => sum + (canonicalAmount(x ?? "0") ? toUnits(canonicalAmount(x ?? "0")!) : 0n), 0n));
const ratio = (a: string, b: string) => {
  const den = toUnits(b);
  return den > 0n ? fromUnits((toUnits(a) * 10n ** 7n) / den) : null;
};

/** Stripe's quote for the asset on Stellar, normalized: it sells source_total_amount (fees included) for destination_amount. */
export function fromStripeQuote(body: StripeQuotes, ask: QuoteAsk): NormalizedQuote {
  const currency = ask.asset.code.toLowerCase();
  const line = body.destination_network_quotes?.stellar?.find((l) => l.destination_currency === currency);
  if (!line) throw upstream("stripe_no_quote", `Stripe returned no ${ask.asset.code} quote on Stellar.`);
  const buy = canonicalAmount(line.destination_amount);
  const total = canonicalAmount(line.source_total_amount);
  if (!buy || !total) throw upstream("stripe_bad_quote", "Stripe's quote has amounts Rampart can't read.");
  const fee = add(line.fees?.network_fee_monetary, line.fees?.transaction_fee_monetary);
  const net = fromUnits(toUnits(total) - toUnits(fee));
  return {
    provider: "STRIPE",
    anchor_domain: null,
    type: "indicative",
    direction: "ON",
    sell_asset: ask.sellAsset,
    buy_asset: ask.buyAsset,
    sell_amount: total,
    buy_amount: buy,
    price: ratio(net, buy),
    total_price: ratio(total, buy),
    fee: {
      total: fee,
      asset: ask.sellAsset,
      details: [
        { name: "Stripe network fee", description: null, amount: add(line.fees?.network_fee_monetary) },
        { name: "Stripe transaction fee", description: null, amount: add(line.fees?.transaction_fee_monetary) },
      ],
    },
    expires_at: null,
    provider_quote_id: null,
    raw: body,
  };
}

function toUpdate(session: OnrampSession): StatusUpdate {
  const status = fromStripe(session.status);
  const td = session.transaction_details ?? {};
  return {
    status: status ?? "AWAITING_USER",
    providerStatus: session.status,
    providerRef: session.id,
    stellarTxHash: td.transaction_id ?? undefined,
    fiatAmount: td.source_amount ? Number(td.source_amount) : undefined,
    cryptoAmount: td.destination_amount ? Number(td.destination_amount) : undefined,
    failureReason: session.status === "rejected" ? "Rejected by Stripe (KYC, sanctions or fraud checks)." : undefined,
  };
}

/** `Stripe-Signature: t=<unix>,v1=<hex hmac(secret, "t.body")>` */
export function verifyStripeSignature(rawBody: string, header: string, secret: string, now = Date.now()): void {
  const parts = parseSignatureHeader(header);
  const t = parts.get("t")?.[0];
  const signatures = parts.get("v1") ?? [];
  if (!t || signatures.length === 0) throw new WebhookSignatureError("Missing Stripe signature");
  if (Math.abs(now / 1000 - Number(t)) > TOLERANCE_SECONDS) throw new WebhookSignatureError("Stripe signature timestamp outside tolerance");
  const expected = hmacHex(secret, `${t}.${rawBody}`);
  if (!signatures.some((s) => safeEqual(s, expected))) throw new WebhookSignatureError("Stripe signature mismatch");
}
