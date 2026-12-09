import { RampartError } from "./errors.js";
import type { Asset, Quote, QuoteList, QuoteType, RampSession, SessionQuote } from "./types.js";

/**
 * Helpers for choosing a quote before you select it. Rampart checks again
 * when you select (and once more when the quote is used); these let you
 * catch a quote that can't work, and pick the best one, before you ask.
 *
 *   import { pickQuote, quoteProblems } from "@rampart/sdk";
 *
 *   const { data } = await ramp.quotes.list({ session_id: session.id });
 *   const best = pickQuote(data, { session });
 *   if (best) await ramp.sessions.selectQuote(session.id, best);
 */

/** The SEP-38 identifier of a Stellar asset: "stellar:CODE:ISSUER", or "stellar:native" for XLM. */
export const stellarAssetId = (asset: Asset) => (asset.issuer ? `stellar:${asset.code}:${asset.issuer}` : "stellar:native");

/** The SEP-38 identifier of a fiat currency: "iso4217:USD". */
export const fiatAssetId = (currency: string) => `iso4217:${currency.toUpperCase()}`;

/** "10.50" → "10.5", so equal amounts compare equal as strings. Null if it isn't a plain decimal. */
export function canonicalAmount(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const s = typeof value === "number" ? value.toFixed(7) : value.trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const whole = m[1].replace(/^0+(?=\d)/, "");
  const frac = (m[2] ?? "").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

export type QuoteExpectation = {
  /** The session the quote is for: its provider, assets and amounts must match. */
  session?: Pick<RampSession, "id" | "provider" | "anchor_domain" | "direction" | "asset" | "fiat_currency" | "fiat_amount" | "crypto_amount">;
  /** Only quotes of this type. */
  type?: QuoteType;
  /** Refuse quotes that can be selected for less than this long. Default 10 seconds. */
  minSecondsLeft?: number;
  now?: Date;
};

/**
 * Everything that would make Rampart refuse this quote for the session, in
 * words; empty when there's nothing. It can't check the signature (only
 * Rampart can), so an altered quote passes here and is refused on selection.
 */
export function quoteProblems(quote: Quote, expected: QuoteExpectation = {}): string[] {
  const problems: string[] = [];
  const now = (expected.now ?? new Date()).getTime();
  const left = (Date.parse(quote.selectable_until) - now) / 1000;
  if (!(left > (expected.minSecondsLeft ?? 10))) problems.push(left > 0 ? `it can only be selected for ${Math.floor(left)}s more` : "it has expired");
  if (quote.expires_at && Date.parse(quote.expires_at) <= now) problems.push("the provider's firm quote has expired");
  if (expected.type && quote.type !== expected.type) problems.push(`it is ${quote.type}, not ${expected.type}`);

  const s = expected.session;
  if (s) {
    if (quote.session_id && quote.session_id !== s.id) problems.push("it was asked for another session");
    if (quote.provider !== s.provider || (s.provider === "ANCHOR" && quote.anchor_domain !== s.anchor_domain)) {
      problems.push(`it is from ${quote.anchor_domain ?? quote.provider}, the session uses ${s.anchor_domain ?? s.provider}`);
    }
    const fiat = fiatAssetId(s.fiat_currency ?? "USD");
    const crypto = stellarAssetId(s.asset);
    const [sell, buy] = s.direction === "ON" ? [fiat, crypto] : [crypto, fiat];
    if (quote.direction !== s.direction || quote.sell_asset !== sell || quote.buy_asset !== buy) {
      problems.push(`it trades ${quote.sell_asset} for ${quote.buy_asset}, the session ${sell} for ${buy}`);
    }
    const [fiatAmount, cryptoAmount] = s.direction === "ON" ? [quote.sell_amount, quote.buy_amount] : [quote.buy_amount, quote.sell_amount];
    if (s.fiat_amount !== null && canonicalAmount(s.fiat_amount) !== canonicalAmount(fiatAmount)) {
      problems.push(`its fiat amount is ${fiatAmount}, the session's ${s.fiat_amount}`);
    }
    if (s.crypto_amount !== null && canonicalAmount(s.crypto_amount) !== canonicalAmount(cryptoAmount)) {
      problems.push(`its crypto amount is ${cryptoAmount}, the session's ${s.crypto_amount}`);
    }
  }
  return problems;
}

/** Amount received per unit sold, for comparing quotes of the same pair. */
const yieldOf = (q: Quote) => Number(q.buy_amount) / Number(q.sell_amount);

/**
 * The best quote that passes `quoteProblems`: the most bought per unit sold,
 * firm quotes first when `preferFirm` is set. Null when none passes.
 */
export function pickQuote(quotes: Quote[], expected: QuoteExpectation & { preferFirm?: boolean } = {}): Quote | null {
  const usable = quotes.filter((q) => quoteProblems(q, expected).length === 0);
  usable.sort((a, b) => {
    if (expected.preferFirm && a.type !== b.type) return a.type === "firm" ? -1 : 1;
    return yieldOf(b) - yieldOf(a);
  });
  return usable[0] ?? null;
}

/**
 * The route Rampart ranked best in a `quotes.list` answer, or null when there
 * were no quotes. Rampart compares exactly, by what each unit sold buys; use
 * `pickQuote` instead to skip quotes that don't fit a session.
 */
export function bestQuote(list: Pick<QuoteList, "data" | "best_quote_id">): Quote | null {
  return list.data.find((q) => q.id === list.best_quote_id) ?? null;
}

/** The quotes from one provider (and, for anchors, one domain) in a list, best first. */
export function quotesFrom(list: Pick<QuoteList, "data">, provider: Quote["provider"], anchorDomain?: string): Quote[] {
  return list.data.filter((q) => q.provider === provider && (anchorDomain === undefined || q.anchor_domain === anchorDomain));
}

type QuoteClient = {
  quotes: { list(params: { session_id: string; type?: QuoteType }): Promise<QuoteList> };
  sessions: { selectQuote(id: string, quote: Quote): Promise<SessionQuote> };
};

/**
 * Asks for the session's quotes, picks the best one that fits it, and
 * selects it. Throws `no_usable_quote` (with each quote's problems in
 * `details`) when none fits.
 */
export async function selectBestQuote(
  ramp: QuoteClient,
  session: NonNullable<QuoteExpectation["session"]>,
  options: Omit<QuoteExpectation, "session"> & { preferFirm?: boolean } = {},
): Promise<{ quote: Quote; selected: SessionQuote }> {
  const list = await ramp.quotes.list({ session_id: session.id, ...(options.type ? { type: options.type } : {}) });
  const quote = pickQuote(list.data, { ...options, session });
  if (!quote) {
    const details = { quotes: list.data.map((q) => ({ id: q.id, problems: quoteProblems(q, { ...options, session }) })), errors: list.errors };
    throw new RampartError("No quote fits the session.", "no_usable_quote", 0, details);
  }
  return { quote, selected: await ramp.sessions.selectQuote(session.id, quote) };
}
