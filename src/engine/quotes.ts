import type { Prisma, Provider, RampSession, SessionQuote } from "@prisma/client";
import { createHmac } from "node:crypto";
import { anchorDomains, config } from "../config";
import {
  canonicalAmount,
  fiatAssetId,
  rankQuotes,
  sameAmount,
  stellarAssetId,
  type NormalizedQuote,
  type QuoteFee,
  type QuotePair,
  type QuoteProvider,
  type QuoteType,
} from "../domain/quote";
import { hmacHex, safeEqual } from "../lib/crypto";
import { db } from "../lib/db";
import { ApiError, badRequest, notFound } from "../lib/errors";
import { anchorProvider, quotingProviders } from "../providers/registry";
import type { NextAction, QuoteIntent, QuoteOutcome } from "../providers/types";
import { sandboxQuote, sandboxQuotePairs } from "../providers/sandbox-quotes";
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

/** Where a quote stands among the others for the same trade. */
export type QuoteRanking = { quote_id: string; provider: QuoteProvider; anchor_domain: string | null; rank: number; shortfall: string; shortfall_asset: string };

export type QuoteList = { data: SignedQuote[]; errors: QuoteError[]; best_quote_id: string | null; ranking: QuoteRanking[] };

/** Orders quotes best first for the trade's fixed side, and says by how much each one trails the best. */
export function compareQuotes(quotes: SignedQuote[], trade: Trade): Pick<QuoteList, "data" | "best_quote_id" | "ranking"> {
  const ranked = rankQuotes(quotes, trade.sellAmount !== undefined ? "sell" : "buy");
  return {
    data: ranked.map((r) => r.quote),
    best_quote_id: ranked[0]?.quote.id ?? null,
    ranking: ranked.map((r) => ({
      quote_id: r.quote.id,
      provider: r.quote.provider,
      anchor_domain: r.quote.anchor_domain,
      rank: r.rank,
      shortfall: r.shortfall,
      shortfall_asset: r.shortfall_asset,
    })),
  };
}

const errorOf = (provider: QuoteProvider, anchorDomain: string | null, e: unknown): QuoteError => {
  if (!(e instanceof ApiError)) throw e;
  return { provider, anchor_domain: anchorDomain, code: e.code, message: e.message };
};

/**
 * Quotes for a trade, signed for the caller, best first. Live keys ask every
 * allowed anchor that publishes a SEP-38 quote server and every configured
 * card provider that prices the trade (Stripe, MoonPay, Transak), all at
 * once; test keys get the sandbox's. A provider that can't quote is listed
 * under `errors`, not thrown, so one being down doesn't hide the others.
 * `provider` (or the session's) narrows it to one.
 */
export async function listQuotes(caller: Caller, req: QuoteRequest, now = new Date()): Promise<QuoteList> {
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
    return { ...compareQuotes([signQuote(q, ctx, now)], trade), errors: [] };
  }

  if (req.type === "firm") {
    throw badRequest(
      "firm_quote_needs_wallet",
      provider && provider !== "ANCHOR"
        ? `${provider} prices again at checkout, so it gives no firm quotes. Ask for indicative ones.`
        : "Anchors give firm quotes only to a signed-in wallet. Select an indicative quote for the session; Rampart asks the anchor for a firm one when the wallet signs in.",
    );
  }
  if (provider === "SANDBOX") throw badRequest("sandbox_requires_test_key", "The SANDBOX provider is only available with an rk_test_ key.");

  const asks: Promise<SignedQuote | QuoteError>[] = [];
  if (!provider || provider === "ANCHOR") {
    const domains = session ? [session.anchorDomain ?? ""] : req.anchorDomain ? [req.anchorDomain.trim().toLowerCase()] : anchorDomains();
    for (const domain of domains) {
      asks.push(
        anchorProvider()
          .indicativeQuote(domain, trade)
          .then((q) => signQuote(q, ctx, now))
          .catch((e: unknown) => errorOf("ANCHOR", domain || null, e)),
      );
    }
  }
  if (provider !== "ANCHOR" && !req.anchorDomain) {
    for (const p of quotingProviders()) {
      if (provider && p.id !== provider) continue;
      if (!p.quotes(trade)) {
        // Only worth saying when this provider was asked for by name.
        if (provider) asks.push(Promise.resolve(errorOf(p.id, null, badRequest("provider_cannot_quote", `${p.id} doesn't price this trade on this deployment.`))));
        continue;
      }
      asks.push(
        p
          .indicativeQuote(trade)
          .then((q) => signQuote(q, ctx, now))
          .catch((e: unknown) => errorOf(p.id, null, e)),
      );
    }
  }
  const settled = await Promise.all(asks);
  const data = settled.filter((r): r is SignedQuote => "signature" in r);
  const errors = settled.filter((r): r is QuoteError => !("signature" in r));
  return { ...compareQuotes(data, trade), errors };
}

/**
 * A card provider's pairs, from what it ramps: each asset against each fiat
 * currency, in each direction it supports. Their quotes compare routes but
 * never carry into the checkout, which prices again.
 */
export function cardQuotePairs(): QuotePair[] {
  const pairs: QuotePair[] = [];
  for (const p of quotingProviders()) {
    const caps = p.capabilities();
    if (!caps.enabled) continue;
    for (const code of caps.assets) {
      let crypto: string;
      try {
        crypto = stellarAssetId(resolveAsset(code));
      } catch {
        continue;
      }
      for (const currency of caps.fiat) {
        for (const direction of caps.directions) {
          const fiat = fiatAssetId(currency);
          const [sell_asset, buy_asset] = direction === "ON" ? [fiat, crypto] : [crypto, fiat];
          const fixedCrypto = direction === "OFF" && p.id === "MOONPAY" ? " MoonPay prices sells for a fixed crypto amount only." : "";
          pairs.push({
            provider: p.id as QuoteProvider,
            anchor_domain: null,
            direction,
            asset: code,
            fiat_currency: currency,
            sell_asset,
            buy_asset,
            quote_id_supported: false,
            note: `${p.id} prices again at checkout: its quote is for comparing routes.${fixedCrypto}`,
          });
        }
      }
    }
  }
  return pairs;
}

/**
 * The pairs the caller can get quotes for: the sandbox's with a test key,
 * otherwise those of every allowed anchor (or just `anchorDomain`) with a
 * SEP-38 quote server, then every configured card provider's (unless an
 * anchor is named). Anchors that can't say are listed under `errors`.
 */
export async function listQuotePairs(caller: Caller, req: { anchorDomain?: string } = {}): Promise<{ data: (QuotePair & { object: "quote_pair" })[]; errors: QuoteError[] }> {
  const tag = (p: QuotePair) => ({ object: "quote_pair" as const, ...p });
  if (!caller.livemode) {
    if (!config().SANDBOX_ENABLED) throw new ApiError(403, "test_mode_disabled", "Test mode is disabled on this deployment.");
    return { data: sandboxQuotePairs().map(tag), errors: [] };
  }
  const domains = req.anchorDomain ? [req.anchorDomain.trim().toLowerCase()] : anchorDomains();
  const data: (QuotePair & { object: "quote_pair" })[] = [];
  const errors: QuoteError[] = [];
  for (const domain of domains) {
    try {
      data.push(...(await anchorProvider().quotePairs(domain)).map(tag));
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      errors.push({ provider: "ANCHOR", anchor_domain: domain, code: e.code, message: e.message });
    }
  }
  if (!req.anchorDomain) data.push(...cardQuotePairs().map(tag));
  return { data, errors };
}

/** Whether every signed field, and the id, are as Rampart gave them out. */
export function quoteSignatureValid(q: SignedQuote): boolean {
  if (typeof q.signature !== "string" || typeof q.id !== "string") return false;
  const expected = signatureOf(q);
  return safeEqual(q.signature, expected) && q.id === `rq_${expected.slice(0, 32)}`;
}

// ------------------------------------------------------------------ binding a quote to a session

/** What a binding holds the session to. Its digest covers exactly these. */
type Bound = {
  projectId: string;
  livemode: boolean;
  sessionId: string;
  quoteId: string;
  provider: Provider;
  anchorDomain: string | null;
  direction: "ON" | "OFF";
  type: QuoteType;
  sellAsset: string;
  buyAsset: string;
  sellAmount: string;
  buyAmount: string;
  expiresAt: string | null;
  providerQuoteId: string | null;
};

export function bindingDigest(b: Bound): string {
  return hmacHex(
    quoteKey("binding"),
    canonicalJson({ ...b, sellAmount: canonicalAmount(b.sellAmount) ?? b.sellAmount, buyAmount: canonicalAmount(b.buyAmount) ?? b.buyAmount }),
  );
}

function boundOf(row: SessionQuote): Bound {
  return {
    projectId: row.projectId,
    livemode: row.livemode,
    sessionId: row.sessionId,
    quoteId: row.quoteId,
    provider: row.provider,
    anchorDomain: row.anchorDomain,
    direction: row.direction,
    type: row.type === "FIRM" ? "firm" : "indicative",
    sellAsset: row.sellAsset,
    buyAsset: row.buyAsset,
    sellAmount: row.sellAmount.toString(),
    buyAmount: row.buyAmount.toString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    providerQuoteId: row.providerQuoteId,
  };
}

const quoteError = (status: number, code: string, message: string, details?: unknown) => new ApiError(status, code, message, details);

/**
 * Does the quote fit the session: same provider (and anchor), same assets,
 * the same amounts wherever the session has one? Throws the first mismatch.
 */
export function assertQuoteFitsSession(
  q: { provider: string; anchorDomain: string | null; direction: string; sellAsset: string; buyAsset: string; sellAmount: string; buyAmount: string },
  session: RampSession,
): void {
  if (q.provider !== session.provider || (session.provider === "ANCHOR" && q.anchorDomain !== session.anchorDomain)) {
    throw quoteError(422, "quote_provider_mismatch", `The quote is from ${q.anchorDomain ?? q.provider}; the session uses ${session.anchorDomain ?? session.provider}.`);
  }
  const trade = sessionTrade(session);
  if (q.direction !== session.direction || q.sellAsset !== trade.sellAsset || q.buyAsset !== trade.buyAsset) {
    throw quoteError(422, "quote_asset_mismatch", `The quote trades ${q.sellAsset} for ${q.buyAsset}; the session trades ${trade.sellAsset} for ${trade.buyAsset}.`);
  }
  const [fiat, crypto] = session.direction === "ON" ? [q.sellAmount, q.buyAmount] : [q.buyAmount, q.sellAmount];
  const checks = [
    { field: "fiat_amount", session: dec(session.fiatAmount), quote: fiat },
    { field: "crypto_amount", session: dec(session.cryptoAmount), quote: crypto },
  ];
  for (const c of checks) {
    if (c.session !== null && !sameAmount(c.session, c.quote)) {
      throw quoteError(422, "quote_amount_mismatch", `The session's ${c.field} is ${c.session}; the quote has ${c.quote}.`, {
        field: c.field,
        session: c.session,
        quote: c.quote,
      });
    }
  }
}

/** Before the provider's flow starts: for anchors, until the wallet signs in. */
function selectable(session: RampSession): boolean {
  if (session.status !== "CREATED" && session.status !== "AWAITING_USER") return false;
  if (session.provider === "ANCHOR") return (session.nextAction as NextAction | null)?.type === "sign_sep10_challenge";
  return true;
}

/**
 * Selects a quote for a session and binds it there. Refused when the quote
 * was altered, was given to another project or session, has expired, or
 * doesn't fit the session's provider, assets or amounts. Selecting again
 * replaces the quote, until it has been used.
 */
export async function selectQuote(caller: Caller, sessionId: string, quote: SignedQuote, now = new Date()): Promise<SessionQuote> {
  if (!quoteSignatureValid(quote)) {
    throw quoteError(400, "quote_altered", "The quote is not as Rampart gave it out: its signature does not match its fields.");
  }
  if (quote.project_id !== caller.project.id) {
    throw quoteError(403, "quote_wrong_project", "The quote was given to another project.");
  }
  if (quote.livemode !== caller.livemode) {
    throw quoteError(422, "quote_wrong_mode", `The quote is a ${quote.livemode ? "live" : "test-mode"} quote; use it with the same kind of key.`);
  }
  const session = await getSession(caller, sessionId);
  if (quote.session_id !== null && quote.session_id !== session.id) {
    throw quoteError(422, "quote_wrong_session", "The quote was asked for another session.");
  }
  if (Date.parse(quote.selectable_until) <= now.getTime() || (quote.expires_at !== null && Date.parse(quote.expires_at) <= now.getTime())) {
    throw quoteError(409, "quote_expired", `The quote could be selected until ${quote.selectable_until}. Ask for a new one.`);
  }
  if (!selectable(session)) {
    throw quoteError(409, "quote_too_late", "The session's provider flow has already started; a quote can only be selected before it does.");
  }
  assertQuoteFitsSession(
    {
      provider: quote.provider,
      anchorDomain: quote.anchor_domain,
      direction: quote.direction,
      sellAsset: quote.sell_asset,
      buyAsset: quote.buy_asset,
      sellAmount: quote.sell_amount,
      buyAmount: quote.buy_amount,
    },
    session,
  );

  const bound: Bound = {
    projectId: caller.project.id,
    livemode: caller.livemode,
    sessionId: session.id,
    quoteId: quote.id,
    provider: session.provider,
    anchorDomain: quote.anchor_domain,
    direction: quote.direction,
    type: quote.type,
    sellAsset: quote.sell_asset,
    buyAsset: quote.buy_asset,
    sellAmount: quote.sell_amount,
    buyAmount: quote.buy_amount,
    expiresAt: quote.expires_at,
    providerQuoteId: quote.provider_quote_id,
  };
  const data = {
    quoteId: quote.id,
    provider: session.provider,
    anchorDomain: quote.anchor_domain,
    direction: quote.direction,
    type: quote.type === "firm" ? ("FIRM" as const) : ("INDICATIVE" as const),
    sellAsset: quote.sell_asset,
    buyAsset: quote.buy_asset,
    sellAmount: quote.sell_amount,
    buyAmount: quote.buy_amount,
    price: quote.price,
    totalPrice: quote.total_price,
    fee: (quote.fee ?? undefined) as Prisma.InputJsonValue | undefined,
    expiresAt: quote.expires_at ? new Date(quote.expires_at) : null,
    providerQuoteId: quote.provider_quote_id,
    selected: JSON.parse(JSON.stringify(quote)) as Prisma.InputJsonValue,
    raw: (quote.raw ?? undefined) as Prisma.InputJsonValue | undefined,
    digest: bindingDigest(bound),
  };

  return db().$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM ramp_sessions WHERE id = ${session.id} FOR UPDATE`;
    const elsewhere = await tx.sessionQuote.findUnique({ where: { projectId_quoteId: { projectId: caller.project.id, quoteId: quote.id } } });
    if (elsewhere && elsewhere.sessionId !== session.id) {
      throw quoteError(409, "quote_already_bound", "The quote is already bound to another session.");
    }
    const current = await tx.sessionQuote.findUnique({ where: { sessionId: session.id } });
    if (current?.status === "USED") {
      throw quoteError(409, "quote_already_used", "The session's quote has already been used; it can't be replaced.");
    }
    return tx.sessionQuote.upsert({
      where: { sessionId: session.id },
      create: { projectId: caller.project.id, sessionId: session.id, livemode: caller.livemode, ...data, createdAt: now },
      update: { ...data, status: "SELECTED", sep24QuoteId: null, sep24Note: null, usedAt: null },
    });
  });
}

/**
 * The session's bound quote, checked again just before it is used: its
 * digest must still match (nothing in the row was changed), a firm quote
 * must not have expired, and it must still fit the session. Null when the
 * session has no quote.
 */
export async function quoteForUse(session: RampSession, now = new Date()): Promise<SessionQuote | null> {
  const row = await db().sessionQuote.findUnique({ where: { sessionId: session.id } });
  if (!row) return null;
  if (row.status === "USED") throw quoteError(409, "quote_already_used", "The session's quote has already been used.");
  if (!safeEqual(row.digest, bindingDigest(boundOf(row)))) {
    throw quoteError(409, "quote_altered", "The session's quote was changed after it was selected. Select a quote again.");
  }
  if (row.projectId !== session.projectId || row.livemode !== session.livemode) {
    throw quoteError(403, "quote_wrong_project", "The quote bound to this session belongs to another project.");
  }
  if (row.type === "FIRM" && row.expiresAt && row.expiresAt <= now) {
    throw quoteError(409, "quote_expired", `The session's firm quote expired at ${row.expiresAt.toISOString()}. Select a new one.`);
  }
  assertQuoteFitsSession(
    {
      provider: row.provider,
      anchorDomain: row.anchorDomain,
      direction: row.direction,
      sellAsset: row.sellAsset,
      buyAsset: row.buyAsset,
      sellAmount: row.sellAmount.toString(),
      buyAmount: row.buyAmount.toString(),
    },
    session,
  );
  return row;
}

/** The bound quote as the provider needs it, with the check any firm quote it gives must pass. */
export function quoteIntent(row: SessionQuote, session: RampSession): QuoteIntent {
  const trade = sessionTrade(session);
  return {
    type: row.type === "FIRM" ? "firm" : "indicative",
    sellAsset: row.sellAsset,
    buyAsset: row.buyAsset,
    // Ask for the same fixed side the session has, with the amount bound.
    sellAmount: trade.sellAmount !== undefined ? canonicalAmount(row.sellAmount.toString())! : undefined,
    buyAmount: trade.sellAmount === undefined ? canonicalAmount(row.buyAmount.toString())! : undefined,
    quotedSellAmount: canonicalAmount(row.sellAmount.toString())!,
    providerQuoteId: row.providerQuoteId,
    accept(firm) {
      if (firm.expires_at && Date.parse(firm.expires_at) <= Date.now()) {
        throw quoteError(409, "quote_expired", "The firm quote had already expired.");
      }
      assertQuoteFitsSession(
        {
          provider: firm.provider,
          anchorDomain: firm.anchor_domain,
          direction: firm.direction,
          sellAsset: firm.sell_asset,
          buyAsset: firm.buy_asset,
          sellAmount: firm.sell_amount,
          buyAmount: firm.buy_amount,
        },
        session,
      );
      // The side the session fixed must not move between the quote selected and the firm one.
      const moved = trade.sellAmount !== undefined ? !sameAmount(firm.sell_amount, row.sellAmount.toString()) : !sameAmount(firm.buy_amount, row.buyAmount.toString());
      if (moved) throw quoteError(422, "quote_amount_mismatch", "The firm quote's amount differs from the quote selected.");
    },
  };
}

/**
 * Records that the bound quote was used to start the provider's flow. A firm
 * quote the provider gave replaces the indicative one, with a new digest;
 * the quote as selected stays in `selected`.
 */
export async function markQuoteUsed(row: SessionQuote, outcome: QuoteOutcome | undefined, now = new Date()): Promise<SessionQuote> {
  const firm = outcome?.firm ?? null;
  const data: Prisma.SessionQuoteUpdateManyMutationInput = {
    status: "USED",
    usedAt: now,
    sep24QuoteId: outcome?.quoteId ?? null,
    sep24Note: outcome ? outcome.note : null,
  };
  if (firm) {
    Object.assign(data, {
      type: "FIRM",
      sellAmount: firm.sell_amount,
      buyAmount: firm.buy_amount,
      price: firm.price,
      totalPrice: firm.total_price,
      fee: (firm.fee ?? undefined) as Prisma.InputJsonValue | undefined,
      expiresAt: firm.expires_at ? new Date(firm.expires_at) : null,
      providerQuoteId: firm.provider_quote_id,
      raw: firm.raw as Prisma.InputJsonValue,
      digest: bindingDigest({
        ...boundOf(row),
        type: "firm",
        sellAmount: firm.sell_amount,
        buyAmount: firm.buy_amount,
        expiresAt: firm.expires_at,
        providerQuoteId: firm.provider_quote_id,
      }),
    });
  }
  const claimed = await db().sessionQuote.updateMany({ where: { id: row.id, status: "SELECTED" }, data });
  if (claimed.count === 0) throw quoteError(409, "quote_already_used", "The session's quote has already been used.");
  return db().sessionQuote.findUniqueOrThrow({ where: { id: row.id } });
}

/** What session responses say about the quote: whether its id went to the provider, and if not, why. */
export function sessionQuoteSummary(q: SessionQuote) {
  return { id: q.id, quote_id: q.quoteId, type: q.type === "FIRM" ? "firm" : "indicative", status: q.status, sep24_quote_id: q.sep24QuoteId, note: q.sep24Note };
}

export async function getSessionQuote(caller: Caller, sessionId: string): Promise<SessionQuote> {
  const session = await getSession(caller, sessionId);
  const row = await db().sessionQuote.findUnique({ where: { sessionId: session.id } });
  if (!row) throw notFound("Quote");
  return row;
}

export function serializeSessionQuote(q: SessionQuote) {
  return {
    object: "session_quote" as const,
    id: q.id,
    session_id: q.sessionId,
    status: q.status,
    quote_id: q.quoteId,
    provider: q.provider,
    anchor_domain: q.anchorDomain,
    type: q.type === "FIRM" ? ("firm" as const) : ("indicative" as const),
    direction: q.direction,
    sell_asset: q.sellAsset,
    buy_asset: q.buyAsset,
    sell_amount: canonicalAmount(q.sellAmount.toString()),
    buy_amount: canonicalAmount(q.buyAmount.toString()),
    price: q.price,
    total_price: q.totalPrice,
    fee: (q.fee ?? null) as QuoteFee | null,
    expires_at: q.expiresAt?.toISOString() ?? null,
    provider_quote_id: q.providerQuoteId,
    sep24: { quote_id: q.sep24QuoteId, note: q.sep24Note },
    used_at: q.usedAt?.toISOString() ?? null,
    created_at: q.createdAt.toISOString(),
    raw: q.raw ?? null,
  };
}
