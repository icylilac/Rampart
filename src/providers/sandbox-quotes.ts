import { createHash } from "node:crypto";
import {
  decimalsOf,
  divUnits,
  fiatAssetId,
  fromUnits,
  mulUnits,
  roundUnits,
  stellarAssetId,
  toUnits,
  type NormalizedQuote,
  type QuotePair,
  type QuoteType,
} from "../domain/quote";
import { badRequest } from "../lib/errors";
import { resolveAsset, type AssetRef } from "../stellar/network";

/**
 * Rampart's sandbox quotes, for test mode: fixed rates and a fixed fee, so
 * the same request always gets the same answer. A firm quote's id and
 * expiry come from its inputs and the (injected) clock, never from
 * randomness, so tests and demos can be replayed exactly.
 *
 *   rates (USD):  USDC 1, XLM 0.25, EUR 1.10
 *   fee:          1% of the amount sold, plus the equivalent of USD 0.50,
 *                 taken in the asset sold
 *   firm quotes:  valid until 15 minutes after the start of the 5-minute
 *                 window they were asked in (10 to 15 minutes)
 */

/** USD value of one unit, by asset code (Stellar) or currency (fiat). */
export const SANDBOX_USD_RATES: Readonly<Record<string, string>> = { USDC: "1", XLM: "0.25", USD: "1", EUR: "1.1" };
export const SANDBOX_FEE_RATE = "0.01";
export const SANDBOX_FLAT_FEE_USD = "0.5";
export const SANDBOX_FIRM_WINDOW_MS = 5 * 60_000;
export const SANDBOX_FIRM_TTL_MS = 15 * 60_000;

export type SandboxQuoteRequest = {
  direction: "ON" | "OFF";
  asset: AssetRef;
  fiatCurrency: string;
  /** Exactly one of the two. */
  sellAmount?: string;
  buyAmount?: string;
  type: QuoteType;
};

function usdRate(key: string): bigint {
  const rate = SANDBOX_USD_RATES[key];
  if (!rate) throw badRequest("unsupported_quote_pair", `The sandbox doesn't quote ${key}. It quotes USDC and XLM against USD and EUR.`);
  return toUnits(rate);
}

export const SANDBOX_QUOTE_ASSETS = ["USDC", "XLM"] as const;
export const SANDBOX_QUOTE_FIAT = ["USD", "EUR"] as const;

/** Every pair the sandbox quotes: USDC and XLM against USD and EUR, both ways. Its bound quotes are always used. */
export function sandboxQuotePairs(): QuotePair[] {
  const pairs: QuotePair[] = [];
  for (const code of SANDBOX_QUOTE_ASSETS) {
    const crypto = stellarAssetId(resolveAsset(code));
    for (const currency of SANDBOX_QUOTE_FIAT) {
      const fiat = fiatAssetId(currency);
      for (const direction of ["ON", "OFF"] as const) {
        const [sell_asset, buy_asset] = direction === "ON" ? [fiat, crypto] : [crypto, fiat];
        pairs.push({ provider: "SANDBOX", anchor_domain: null, direction, asset: code, fiat_currency: currency, sell_asset, buy_asset, quote_id_supported: true, note: null });
      }
    }
  }
  return pairs;
}

/** When a firm quote asked for at `now` expires: the same for every request in one 5-minute window. */
export function sandboxFirmExpiry(now: Date): Date {
  const windowStart = Math.floor(now.getTime() / SANDBOX_FIRM_WINDOW_MS) * SANDBOX_FIRM_WINDOW_MS;
  return new Date(windowStart + SANDBOX_FIRM_TTL_MS);
}

function amountUnits(value: string, what: string): bigint {
  let units: bigint;
  try {
    units = toUnits(value);
  } catch {
    throw badRequest("invalid_amount", `${what} must be a decimal amount with at most 7 decimal places.`);
  }
  if (units <= 0n) throw badRequest("invalid_amount", `${what} must be more than zero.`);
  return units;
}

export function sandboxQuote(req: SandboxQuoteRequest, now: Date): NormalizedQuote {
  if ((req.sellAmount === undefined) === (req.buyAmount === undefined)) {
    throw badRequest("invalid_amount", "Give exactly one of the amount to sell and the amount to buy.");
  }
  const fiat = req.fiatCurrency.toUpperCase();
  const fiatId = fiatAssetId(fiat);
  const cryptoId = stellarAssetId(req.asset);
  const [sellAsset, buyAsset] = req.direction === "ON" ? [fiatId, cryptoId] : [cryptoId, fiatId];
  const sellUsd = req.direction === "ON" ? usdRate(fiat) : usdRate(req.asset.code);
  const buyUsd = req.direction === "ON" ? usdRate(req.asset.code) : usdRate(fiat);
  const sellDecimals = decimalsOf(sellAsset);
  const buyDecimals = decimalsOf(buyAsset);

  // Sell-asset units per unit of the buy asset, before the fee.
  const price = divUnits(buyUsd, sellUsd);
  const flat = roundUnits(divUnits(toUnits(SANDBOX_FLAT_FEE_USD), sellUsd), sellDecimals, "up");
  const feeRate = toUnits(SANDBOX_FEE_RATE);

  let sell: bigint;
  let buy: bigint;
  let fee: bigint;
  if (req.sellAmount !== undefined) {
    sell = roundUnits(amountUnits(req.sellAmount, "The amount to sell"), sellDecimals, "down");
    fee = roundUnits(mulUnits(sell, feeRate) + flat, sellDecimals, "up");
    buy = roundUnits(divUnits(sell - fee, price), buyDecimals, "down");
  } else {
    buy = roundUnits(amountUnits(req.buyAmount!, "The amount to buy"), buyDecimals, "down");
    const net = roundUnits(mulUnits(buy, price), sellDecimals, "up");
    sell = roundUnits(divUnits(net + flat, toUnits("1") - feeRate), sellDecimals, "up");
    fee = sell - net;
  }
  if (buy <= 0n || sell <= fee) {
    throw badRequest("amount_too_small", "The amount doesn't cover the sandbox's fee.", { fee: fromUnits(fee), fee_asset: sellAsset });
  }

  const firm = req.type === "firm";
  const expiresAt = firm ? sandboxFirmExpiry(now) : null;
  const fixed = req.sellAmount !== undefined ? { sell_amount: fromUnits(sell) } : { buy_amount: fromUnits(buy) };
  const providerQuoteId = expiresAt
    ? `sbxq_${createHash("sha256")
        .update(JSON.stringify([req.direction, sellAsset, buyAsset, fixed, expiresAt.toISOString()]))
        .digest("hex")
        .slice(0, 32)}`
    : null;

  return {
    provider: "SANDBOX",
    anchor_domain: null,
    type: req.type,
    direction: req.direction,
    sell_asset: sellAsset,
    buy_asset: buyAsset,
    sell_amount: fromUnits(sell),
    buy_amount: fromUnits(buy),
    price: fromUnits(price),
    total_price: fromUnits(divUnits(sell, buy)),
    fee: {
      total: fromUnits(fee),
      asset: sellAsset,
      details: [
        { name: "Sandbox fee", description: `${Number(SANDBOX_FEE_RATE) * 100}% of the amount sold`, amount: fromUnits(fee - flat) },
        { name: "Sandbox flat fee", description: `USD ${SANDBOX_FLAT_FEE_USD} in the asset sold`, amount: fromUnits(flat) },
      ],
    },
    expires_at: expiresAt?.toISOString() ?? null,
    provider_quote_id: providerQuoteId,
    raw: { source: "rampart-sandbox", usd_rates: SANDBOX_USD_RATES, fee_rate: SANDBOX_FEE_RATE, flat_fee_usd: SANDBOX_FLAT_FEE_USD },
  };
}
