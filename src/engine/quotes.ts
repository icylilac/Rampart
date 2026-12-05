import type { Prisma, Provider, RampSession } from "@prisma/client";
import { createHmac } from "node:crypto";
import { anchorDomains, config } from "../config";
import { canonicalAmount, fiatAssetId, stellarAssetId, type NormalizedQuote, type QuoteProvider, type QuoteType } from "../domain/quote";
import { hmacHex, safeEqual } from "../lib/crypto";
import { ApiError, badRequest } from "../lib/errors";
import { anchorProvider } from "../providers/registry";
import { sandboxQuote } from "../providers/sandbox-quotes";
import { resolveAsset, type AssetRef } from "../stellar/network";
import { getSession, type Caller } from "./sessions";

/**
 * Quotes: Rampart asks the providers (SEP-38 anchors, or the sandbox in test
 * mode), signs each answer for the project that asked, and later binds the
 * one the project selects to a session. See docs/reference.md, "Quotes".
 */

/** How long an indicative quote may be selected after Rampart gave it out. */
export const INDICATIVE_SELECT_SECONDS = 5 * 60;

/** A quote as the API returns it: the normalized quote, plus who it was given to and Rampart's signature. */
export type SignedQuote = NormalizedQuote & {
  object: "quote";
  /** Rampart's id for this quote, derived from its signature. */
  id: string;
  livemode: boolean;
  project_id: string;
  /** The session it was asked for, if any: it can only be selected for that session. */
  session_id: string | null;
  issued_at: string;
  /** After this it can't be selected: expires_at for a firm quote, a few minutes for an indicative one. */
  selectable_until: string;
  /** HMAC-SHA256 over every field but `raw`. */
  signature: string;
};

export type QuoteContext = { projectId: string; livemode: boolean; sessionId: string | null };

/** JSON with object keys sorted, so the same quote always signs the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** A key for quote signatures only, derived from ENCRYPTION_KEY. */
export function quoteKey(purpose: "quote" | "binding" = "quote"): Buffer {
  return createHmac("sha256", Buffer.from(config().ENCRYPTION_KEY, "base64")).update(`rampart ${purpose} signing v1`).digest();
}

/** The fields a quote's signature covers: everything but the provider's raw response and the signature itself. */
function signedFields(q: Omit<SignedQuote, "signature" | "id" | "raw" | "object">) {
  return {
    provider: q.provider,
    anchor_domain: q.anchor_domain,
    type: q.type,
    direction: q.direction,
    sell_asset: q.sell_asset,
    buy_asset: q.buy_asset,
    sell_amount: q.sell_amount,
    buy_amount: q.buy_amount,
    price: q.price,
    total_price: q.total_price,
    fee: q.fee,
    expires_at: q.expires_at,
    provider_quote_id: q.provider_quote_id,
    livemode: q.livemode,
    project_id: q.project_id,
    session_id: q.session_id,
    issued_at: q.issued_at,
    selectable_until: q.selectable_until,
  };
}

const signatureOf = (q: Omit<SignedQuote, "signature" | "id" | "raw" | "object">) => hmacHex(quoteKey(), canonicalJson(signedFields(q)));

export function signQuote(q: NormalizedQuote, ctx: QuoteContext, now: Date): SignedQuote {
  const selectableUntil = q.expires_at ?? new Date(now.getTime() + INDICATIVE_SELECT_SECONDS * 1000).toISOString();
  const unsigned = {
    ...q,
    livemode: ctx.livemode,
    project_id: ctx.projectId,
    session_id: ctx.sessionId,
    issued_at: now.toISOString(),
    selectable_until: selectableUntil,
  };
  const signature = signatureOf(unsigned);
  return { object: "quote", id: `rq_${signature.slice(0, 32)}`, ...unsigned, signature };
}

// ------------------------------------------------------------------ asking for quotes

export type QuoteRequest = {
  direction?: "ON" | "OFF";
  asset?: string;
  fiatCurrency?: string;
  /** At most one of the two; with a session, both come from it. */
  fiatAmount?: string;
  cryptoAmount?: string;
  provider?: Provider;
  anchorDomain?: string;
  type: QuoteType;
  /** Quote for this session: the trade comes from it, and only it can select the quote. */
  sessionId?: string;
};

export type QuoteError = { provider: QuoteProvider; anchor_domain: string | null; code: string; message: string };

/** The trade to quote, in SEP-38 terms. */
export type Trade = {
  direction: "ON" | "OFF";
  asset: AssetRef;
  fiatCurrency: string;
  sellAsset: string;
  buyAsset: string;
  /** Exactly one is set: the side whose amount is fixed. */
  sellAmount?: string;
  buyAmount?: string;
};

/**
 * The fixed side of a trade. An on-ramp sells fiat, an off-ramp sells the
 * Stellar asset; when both amounts are known, the amount sold is fixed.
 */
export function tradeOf(t: { direction: "ON" | "OFF"; asset: AssetRef; fiatCurrency: string; fiatAmount?: string | null; cryptoAmount?: string | null }): Trade {
  const fiat = fiatAssetId(t.fiatCurrency);
  const crypto = stellarAssetId(t.asset);
  const [sellAsset, buyAsset] = t.direction === "ON" ? [fiat, crypto] : [crypto, fiat];
  const [sold, bought] = t.direction === "ON" ? [t.fiatAmount, t.cryptoAmount] : [t.cryptoAmount, t.fiatAmount];
  const base = { direction: t.direction, asset: t.asset, fiatCurrency: t.fiatCurrency.toUpperCase(), sellAsset, buyAsset };
  if (sold) return { ...base, sellAmount: canonicalAmount(sold) ?? sold };
  if (bought) return { ...base, buyAmount: canonicalAmount(bought) ?? bought };
  throw badRequest("amount_required", "Give fiat_amount or crypto_amount.");
}

const dec = (v: Prisma.Decimal | null) => (v === null ? null : v.toString());

/** The trade a session is for. Sessions without a fiat currency are quoted in USD. */
export function sessionTrade(s: RampSession): Trade {
  return tradeOf({
    direction: s.direction,
    asset: { code: s.assetCode, issuer: s.assetIssuer },
    fiatCurrency: s.fiatCurrency ?? "USD",
    fiatAmount: dec(s.fiatAmount),
    cryptoAmount: dec(s.cryptoAmount),
  });
}

/**
 * Quotes for a trade, signed for the caller. Live keys ask every allowed
 * anchor that publishes a SEP-38 quote server; test keys get the sandbox's.
 * An anchor that can't quote is listed under `errors`, not thrown, so one
 * anchor being down doesn't hide the others' quotes.
 */
export async function listQuotes(caller: Caller, req: QuoteRequest, now = new Date()): Promise<{ data: SignedQuote[]; errors: QuoteError[] }> {
  let trade: Trade;
  let session: RampSession | null = null;
  if (req.sessionId) {
    if (req.direction || req.asset || req.fiatCurrency || req.fiatAmount || req.cryptoAmount) {
      throw badRequest("quote_session_overrides", "With session_id, the trade comes from the session: leave out direction, asset, fiat_currency and the amounts.");
    }
    session = await getSession(caller, req.sessionId);
    trade = sessionTrade(session);
  } else {
    if (!req.direction) throw badRequest("direction_required", "direction is required (ON or OFF).");
    if (req.fiatAmount && req.cryptoAmount) throw badRequest("one_amount", "Give fiat_amount or crypto_amount, not both.");
    let asset: AssetRef;
    try {
      asset = resolveAsset(req.asset ?? "USDC");
    } catch {
      throw badRequest("unsupported_asset", `Asset ${req.asset} is not supported. Use USDC or XLM.`);
    }
    trade = tradeOf({ direction: req.direction, asset, fiatCurrency: req.fiatCurrency ?? "USD", fiatAmount: req.fiatAmount, cryptoAmount: req.cryptoAmount });
  }
  const ctx: QuoteContext = { projectId: caller.project.id, livemode: caller.livemode, sessionId: session?.id ?? null };
  const provider = session?.provider ?? req.provider;

  if (!caller.livemode) {
    if (!config().SANDBOX_ENABLED) throw new ApiError(403, "test_mode_disabled", "Test mode is disabled on this deployment.");
    const q = sandboxQuote({ direction: trade.direction, asset: trade.asset, fiatCurrency: trade.fiatCurrency, sellAmount: trade.sellAmount, buyAmount: trade.buyAmount, type: req.type }, now);
    return { data: [signQuote(q, ctx, now)], errors: [] };
  }

  if (provider && provider !== "ANCHOR") {
    throw badRequest("provider_has_no_quotes", `${provider} prices inside its own checkout; only SEP-38 anchors (ANCHOR) give quotes.`);
  }
  if (req.type === "firm") {
    throw badRequest(
      "firm_quote_needs_wallet",
      "Anchors give firm quotes only to a signed-in wallet. Select an indicative quote for the session; Rampart asks the anchor for a firm one when the wallet signs in.",
    );
  }
  const domains = session ? [session.anchorDomain ?? ""] : req.anchorDomain ? [req.anchorDomain.trim().toLowerCase()] : anchorDomains();
  const data: SignedQuote[] = [];
  const errors: QuoteError[] = [];
  for (const domain of domains) {
    try {
      const q = await anchorProvider().indicativeQuote(domain, trade);
      data.push(signQuote(q, ctx, now));
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      errors.push({ provider: "ANCHOR", anchor_domain: domain || null, code: e.code, message: e.message });
    }
  }
  return { data, errors };
}

/** Whether every signed field, and the id, are as Rampart gave them out. */
export function quoteSignatureValid(q: SignedQuote): boolean {
  if (typeof q.signature !== "string" || typeof q.id !== "string") return false;
  const expected = signatureOf(q);
  return safeEqual(q.signature, expected) && q.id === `rq_${expected.slice(0, 32)}`;
}
