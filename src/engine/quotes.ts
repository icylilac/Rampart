import { createHmac } from "node:crypto";
import { config } from "../config";
import type { NormalizedQuote } from "../domain/quote";
import { hmacHex, safeEqual } from "../lib/crypto";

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

/** Whether every signed field, and the id, are as Rampart gave them out. */
export function quoteSignatureValid(q: SignedQuote): boolean {
  if (typeof q.signature !== "string" || typeof q.id !== "string") return false;
  const expected = signatureOf(q);
  return safeEqual(q.signature, expected) && q.id === `rq_${expected.slice(0, 32)}`;
}
