import type { AssetRef } from "../stellar/network";

/**
 * SEP-38 asset identifiers (`<scheme>:<identifier>`) and exact decimal
 * arithmetic for quote amounts.
 *
 *   stellar:USDC:GBBD...LA5    a Stellar asset (SEP-11 form)
 *   stellar:native             XLM
 *   iso4217:USD                a fiat currency
 *
 * Amounts stay decimal strings end to end: anchors send strings, and
 * comparing them as floats would let 10.0000001 pass for 10.
 */

export type AssetId = string;

export type ParsedAssetId =
  | { scheme: "stellar"; code: string; issuer: string | null }
  | { scheme: "iso4217"; code: string };

export function stellarAssetId(asset: AssetRef): AssetId {
  return asset.issuer ? `stellar:${asset.code}:${asset.issuer}` : "stellar:native";
}

export function fiatAssetId(currency: string): AssetId {
  return `iso4217:${currency.toUpperCase()}`;
}

export function parseAssetId(id: string): ParsedAssetId | null {
  const parts = id.split(":");
  if (parts[0] === "iso4217" && parts.length === 2 && /^[A-Z]{3}$/.test(parts[1])) {
    return { scheme: "iso4217", code: parts[1] };
  }
  if (parts[0] === "stellar") {
    if (parts.length === 2 && parts[1] === "native") return { scheme: "stellar", code: "native", issuer: null };
    if (parts.length === 3 && /^[A-Za-z0-9]{1,12}$/.test(parts[1]) && /^G[A-Z2-7]{55}$/.test(parts[2])) {
      return { scheme: "stellar", code: parts[1], issuer: parts[2] };
    }
  }
  return null;
}

/** Whether a SEP-38 asset id names the given Stellar asset. */
export function isStellarAsset(id: AssetId, asset: AssetRef): boolean {
  return id === stellarAssetId(asset);
}

// ------------------------------------------------------------------ the normalized quote

/**
 * Indicative: a price to show, not a promise (SEP-38 GET /price).
 * Firm: the provider holds the price until `expires_at` (SEP-38 POST /quote).
 */
export type QuoteType = "indicative" | "firm";

/**
 * Providers that quote. Anchors quote over SEP-38; Stripe, MoonPay and
 * Transak publish indicative prices for their checkouts, which Rampart reads
 * so every route can be compared. Only anchor (and sandbox) quotes can be
 * carried into the provider's flow.
 */
export type QuoteProvider = "ANCHOR" | "SANDBOX" | "STRIPE" | "MOONPAY" | "TRANSAK";

export type QuoteFee = {
  total: string;
  asset: AssetId;
  details: { name: string; description: string | null; amount: string }[] | null;
};

/**
 * One quote, whoever gave it. SEP-38's price formulas hold:
 * sell_amount = total_price × buy_amount, and `price` excludes the fee.
 * Fields a provider doesn't supply are null.
 */
export type NormalizedQuote = {
  provider: QuoteProvider;
  /** The anchor's home domain, for ANCHOR quotes. */
  anchor_domain: string | null;
  type: QuoteType;
  /** ON: fiat in, Stellar asset out. OFF: the reverse. */
  direction: "ON" | "OFF";
  sell_asset: AssetId;
  buy_asset: AssetId;
  sell_amount: string;
  buy_amount: string;
  /** Units of sell_asset per unit of buy_asset, without fees. */
  price: string | null;
  /** Units of sell_asset per unit of buy_asset, fees included. */
  total_price: string | null;
  fee: QuoteFee | null;
  /** Firm quotes only: when the provider stops honouring the price. */
  expires_at: string | null;
  /** Firm quotes only: the provider's own id for it (SEP-38 quote id). */
  provider_quote_id: string | null;
  /** The provider's response as received. */
  raw: unknown;
};

/**
 * A trade a provider quotes: a Stellar asset Rampart ramps against a fiat
 * currency, in one direction. `quote_id_supported` says whether a quote
 * selected for it can be carried into the provider's flow (for anchors, as
 * SEP-24's quote_id); `note` says why not when it can't.
 */
export type QuotePair = {
  provider: QuoteProvider;
  anchor_domain: string | null;
  direction: "ON" | "OFF";
  /** The Stellar asset's code, as sessions take it (USDC, XLM). */
  asset: string;
  fiat_currency: string;
  sell_asset: AssetId;
  buy_asset: AssetId;
  quote_id_supported: boolean;
  note: string | null;
  /**
   * Anchors only: whether a quote can go to the anchor's SEP-6
   * deposit-exchange or withdraw-exchange, for sessions with anchor_flow sep6
   * (`quote_id_supported` and `note` are about SEP-24).
   */
  sep6?: { quote_id_supported: boolean; note: string | null };
};

/** ON when fiat is sold for a Stellar asset, OFF when a Stellar asset is sold for fiat; null otherwise. */
export function directionOf(sellAsset: AssetId, buyAsset: AssetId): "ON" | "OFF" | null {
  const sell = parseAssetId(sellAsset);
  const buy = parseAssetId(buyAsset);
  if (sell?.scheme === "iso4217" && buy?.scheme === "stellar") return "ON";
  if (sell?.scheme === "stellar" && buy?.scheme === "iso4217") return "OFF";
  return null;
}

/** Decimal places an amount of the asset is quoted in: 2 for fiat, 7 on Stellar. */
export const decimalsOf = (id: AssetId) => (id.startsWith("iso4217:") ? 2 : 7);

// ------------------------------------------------------------------ decimals

/** Fixed-point scale for quote arithmetic: 10^7, Stellar's precision. */
export const SCALE = 7;
const ONE = 10n ** BigInt(SCALE);

const DECIMAL = /^(\d+)(?:\.(\d+))?$/;

export const isDecimal = (v: string) => DECIMAL.test(v);

/** "12.5" → 125000000n (units of 10^-7). Throws on more than 7 decimals or anything not a plain decimal. */
export function toUnits(value: string): bigint {
  const m = DECIMAL.exec(value.trim());
  if (!m) throw new Error(`Not a decimal amount: ${value}`);
  const frac = (m[2] ?? "").replace(/0+$/, "");
  if (frac.length > SCALE) throw new Error(`More than ${SCALE} decimal places: ${value}`);
  return BigInt(m[1]) * ONE + BigInt(frac.padEnd(SCALE, "0") || "0");
}

/** 125000000n → "12.5". Trailing zeros are dropped, so equal amounts print the same. */
export function fromUnits(units: bigint): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const whole = abs / ONE;
  const frac = (abs % ONE).toString().padStart(SCALE, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** The canonical form of a decimal amount ("10.50" → "10.5"), or null if it isn't one we can hold exactly. */
export function canonicalAmount(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const s = typeof value === "number" ? value.toFixed(SCALE) : value;
  try {
    return fromUnits(toUnits(s));
  } catch {
    return null;
  }
}

/** Exact equality of two decimal amounts. */
export function sameAmount(a: string | number | null | undefined, b: string | number | null | undefined): boolean {
  const ca = canonicalAmount(a);
  return ca !== null && ca === canonicalAmount(b);
}

/** Rounds units to `decimals` places, down or up. */
export function roundUnits(units: bigint, decimals: number, mode: "down" | "up"): bigint {
  const step = 10n ** BigInt(SCALE - decimals);
  const rem = units % step;
  if (rem === 0n) return units;
  return mode === "down" ? units - rem : units - rem + step;
}

/** a × b, both in units, rounded down. */
export const mulUnits = (a: bigint, b: bigint) => (a * b) / ONE;

/** a ÷ b, both in units, rounded down. */
export const divUnits = (a: bigint, b: bigint) => (a * ONE) / b;

// ------------------------------------------------------------------ comparing two copies of a quote

/** A price as written, with trailing zeros dropped, so "1.0200" and "1.02" compare equal. Prices may carry more than 7 decimals. */
function samePrice(a: string | null, b: string | null): boolean {
  const trim = (v: string | null) => (v === null ? null : /^\d+(\.\d+)?$/.test(v) ? v.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "") : v);
  return trim(a) === trim(b);
}

const sameInstant = (a: string | null, b: string | null) => (a === null || b === null ? a === b : Date.parse(a) === Date.parse(b));

/**
 * The fields where two copies of the same quote disagree: the provider's id,
 * the assets, the amounts (exactly), the prices, the fee and the expiry.
 * Empty when they agree. Used to check a firm quote against the anchor's own
 * record of it before its id is passed on.
 */
export function quoteDifferences(a: NormalizedQuote, b: NormalizedQuote): string[] {
  const out: string[] = [];
  if (a.provider_quote_id !== b.provider_quote_id) out.push("provider_quote_id");
  if (a.type !== b.type) out.push("type");
  if (a.sell_asset !== b.sell_asset) out.push("sell_asset");
  if (a.buy_asset !== b.buy_asset) out.push("buy_asset");
  if (!sameAmount(a.sell_amount, b.sell_amount)) out.push("sell_amount");
  if (!sameAmount(a.buy_amount, b.buy_amount)) out.push("buy_amount");
  if (!samePrice(a.price, b.price)) out.push("price");
  if (!samePrice(a.total_price, b.total_price)) out.push("total_price");
  if ((a.fee === null) !== (b.fee === null) || (a.fee && b.fee && (a.fee.asset !== b.fee.asset || !sameAmount(a.fee.total, b.fee.total)))) out.push("fee");
  if (!sameInstant(a.expires_at, b.expires_at)) out.push("expires_at");
  return out;
}

// ------------------------------------------------------------------ comparing quotes for one trade

/**
 * Whether quote `a` is better for the user than quote `b`, both for the same
 * pair: negative when it is. Compared by rate, what each unit sold buys, so
 * a provider that adds its fee on top of the amount asked (and so sells a
 * little more) still compares fairly. When every quote sells the same
 * amount this is simply "more bought wins". Exact: cross-multiplied in units.
 */
export function betterQuote(a: Pick<NormalizedQuote, "sell_amount" | "buy_amount">, b: Pick<NormalizedQuote, "sell_amount" | "buy_amount">): number {
  const ra = rateOf(a);
  const rb = rateOf(b);
  if (!ra || !rb) return !ra ? (!rb ? 0 : 1) : -1;
  // a.buy / a.sell vs b.buy / b.sell: higher is better.
  const left = ra.buy * rb.sell;
  const right = rb.buy * ra.sell;
  return left > right ? -1 : left < right ? 1 : 0;
}

function rateOf(q: Pick<NormalizedQuote, "sell_amount" | "buy_amount">): { sell: bigint; buy: bigint } | null {
  try {
    const sell = toUnits(q.sell_amount);
    const buy = toUnits(q.buy_amount);
    return sell > 0n && buy > 0n ? { sell, buy } : null;
  } catch {
    return null;
  }
}

/**
 * Quotes for one trade, best first, with each one's shortfall against the
 * best at the amount asked: how much less it buys (sell fixed) or how much
 * more it costs (buy fixed), in the asset that moves. Ties keep their order.
 * Quotes whose amounts can't be read sink.
 */
export function rankQuotes<Q extends Pick<NormalizedQuote, "sell_amount" | "buy_amount" | "buy_asset" | "sell_asset">>(
  quotes: readonly Q[],
  fixed: "sell" | "buy",
): { quote: Q; rank: number; shortfall: string; shortfall_asset: AssetId }[] {
  const sorted = quotes.map((q, i) => ({ q, i })).sort((a, b) => betterQuote(a.q, b.q) || a.i - b.i);
  const best = sorted[0] ? rateOf(sorted[0].q) : null;
  return sorted.map(({ q }, i) => {
    const asset = fixed === "sell" ? q.buy_asset : q.sell_asset;
    const r = rateOf(q);
    let shortfall = 0n;
    if (best && r) {
      // At the best quote's fixed amount: what this one would buy, or what it would cost.
      shortfall = fixed === "sell" ? best.buy - (best.sell * r.buy) / r.sell : (best.buy * r.sell) / r.buy - best.sell;
    }
    return { quote: q, rank: i + 1, shortfall: fromUnits(shortfall < 0n ? 0n : shortfall), shortfall_asset: asset };
  });
}
