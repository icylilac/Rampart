import { z } from "zod";
import { canonicalAmount, directionOf, isDecimal, parseAssetId, type NormalizedQuote, type QuoteFee } from "../domain/quote";
import { upstream } from "../lib/errors";
import type { FetchLike } from "../stellar/horizon";

/**
 * A SEP-38 (Anchor RFQ) client: the anchor's quote server, found as
 * ANCHOR_QUOTE_SERVER in its stellar.toml.
 *
 *   GET /info      the assets it quotes, with delivery methods
 *   GET /price     an indicative price for one pair
 *   GET /prices    indicative prices for everything one asset buys
 *
 * Responses are checked before anything is read from them: a quote server
 * that sends something else gets an upstream error, not a half-filled quote.
 */

const decimal = z.string().refine(isDecimal, "not a decimal string");
const assetId = z.string().refine((v) => parseAssetId(v) !== null, "not a SEP-38 asset identifier");

const deliveryMethod = z.object({ name: z.string(), description: z.string().optional() });

const infoSchema = z.object({
  assets: z.array(
    z.object({
      asset: z.string(),
      country_codes: z.array(z.string()).optional(),
      sell_delivery_methods: z.array(deliveryMethod).optional(),
      buy_delivery_methods: z.array(deliveryMethod).optional(),
    }),
  ),
});
export type Sep38Info = z.infer<typeof infoSchema>;

const feeSchema = z.object({
  total: decimal,
  asset: assetId,
  details: z.array(z.object({ name: z.string(), description: z.string().optional(), amount: decimal })).optional(),
});
export type Sep38Fee = z.infer<typeof feeSchema>;

const priceSchema = z.object({
  total_price: decimal.optional(),
  price: decimal,
  sell_amount: decimal,
  buy_amount: decimal,
  fee: feeSchema.optional(),
});
export type Sep38Price = z.infer<typeof priceSchema>;

const pricesSchema = z.object({
  buy_assets: z.array(z.object({ asset: assetId, price: decimal, decimals: z.number().int().nonnegative() })),
});
export type Sep38Prices = z.infer<typeof pricesSchema>;

function parse<T>(schema: z.ZodType<T>, body: unknown, what: string): T {
  const r = schema.safeParse(body);
  if (!r.success) {
    const issues = r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`);
    throw upstream("anchor_quote_invalid", `The anchor's SEP-38 ${what} response is not valid.`, issues);
  }
  return r.data;
}

const quoteSchema = z.object({
  id: z.string().min(1),
  expires_at: z.string().refine((v) => !Number.isNaN(Date.parse(v)), "not a date"),
  total_price: decimal.optional(),
  price: decimal,
  sell_asset: assetId,
  sell_amount: decimal,
  sell_delivery_method: z.string().optional(),
  buy_asset: assetId,
  buy_amount: decimal,
  buy_delivery_method: z.string().optional(),
  fee: feeSchema.optional(),
});
export type Sep38Quote = z.infer<typeof quoteSchema>;

export const parseSep38Quote = (body: unknown) => parse(quoteSchema, body, "quote");
export const parseSep38Info = (body: unknown) => parse(infoSchema, body, "/info");
export const parseSep38Price = (body: unknown) => parse(priceSchema, body, "/price");
export const parseSep38Prices = (body: unknown) => parse(pricesSchema, body, "/prices");

/** Whether the quote server lists both assets of a pair. */
export function quotesPair(info: Sep38Info, sellAsset: string, buyAsset: string): boolean {
  const listed = new Set(info.assets.map((a) => a.asset));
  return listed.has(sellAsset) && listed.has(buyAsset);
}

export type PriceRequest = {
  sell_asset: string;
  buy_asset: string;
  /** Exactly one of sell_amount and buy_amount. */
  sell_amount?: string;
  buy_amount?: string;
  sell_delivery_method?: string;
  buy_delivery_method?: string;
  country_code?: string;
  /**
   * GET /price only defines sep6 and sep31 (testanchor.stellar.org refuses
   * sep24 there), so indicative prices for a SEP-24 flow are asked with sep6.
   */
  context: "sep6" | "sep31";
};

export class Sep38Client {
  constructor(
    private readonly server: string,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
  ) {}

  private async get(path: string, query: Record<string, string | undefined> = {}, token?: string): Promise<{ status: number; body: unknown }> {
    const url = new URL(`${this.server}${path}`);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, v);
    let res: Response;
    try {
      res = await this.fetchImpl(url.toString(), { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    } catch {
      throw upstream("anchor_quote_unavailable", `Could not reach the anchor's quote server (${this.server}).`);
    }
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  async info(): Promise<Sep38Info> {
    const { status, body } = await this.get("/info");
    if (status !== 200) throw upstream("anchor_quote_failed", `SEP-38 /info returned HTTP ${status}.`, body);
    return parseSep38Info(body);
  }

  /** An indicative price. Optional SEP-10 token, which some anchors use to personalise it. */
  async price(req: PriceRequest, token?: string): Promise<Sep38Price> {
    if ((req.sell_amount === undefined) === (req.buy_amount === undefined)) {
      throw new Error("Give exactly one of sell_amount and buy_amount.");
    }
    const { status, body } = await this.get("/price", req, token);
    if (status !== 200) throw upstream("anchor_quote_failed", errorOf(body) ?? `SEP-38 /price returned HTTP ${status}.`, body);
    return parseSep38Price(body);
  }

  /** Indicative prices for every asset `sell_asset` can buy. */
  async prices(req: { sell_asset: string; sell_amount: string; sell_delivery_method?: string; country_code?: string; context: "sep6" | "sep31" }): Promise<Sep38Prices> {
    const { status, body } = await this.get("/prices", req);
    if (status !== 200) throw upstream("anchor_quote_failed", errorOf(body) ?? `SEP-38 /prices returned HTTP ${status}.`, body);
    return parseSep38Prices(body);
  }

  /**
   * A firm quote (POST /quote): the anchor holds the price until
   * `expires_at`. Needs the user's SEP-10 token, since the quote belongs to
   * their account.
   */
  async createQuote(req: Omit<PriceRequest, "context"> & { context: "sep6" | "sep24" | "sep31"; expire_after?: string }, token: string): Promise<Sep38Quote> {
    if ((req.sell_amount === undefined) === (req.buy_amount === undefined)) {
      throw new Error("Give exactly one of sell_amount and buy_amount.");
    }
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.server}/quote`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(req),
      });
    } catch {
      throw upstream("anchor_quote_unavailable", `Could not reach the anchor's quote server (${this.server}).`);
    }
    const body = await res.json().catch(() => null);
    if (res.status !== 200 && res.status !== 201) {
      throw upstream("anchor_quote_failed", errorOf(body) ?? `SEP-38 POST /quote returned HTTP ${res.status}.`, body);
    }
    return parseSep38Quote(body);
  }

  /** A firm quote given earlier, by id (GET /quote/:id). Anchors keep them past expiry. */
  async getQuote(id: string, token: string): Promise<Sep38Quote> {
    const { status, body } = await this.get(`/quote/${encodeURIComponent(id)}`, {}, token);
    if (status !== 200) throw upstream("anchor_quote_failed", errorOf(body) ?? `SEP-38 GET /quote returned HTTP ${status}.`, body);
    return parseSep38Quote(body);
  }
}

// ------------------------------------------------------------------ normalizing

/** Amounts in their canonical form; prices as the anchor wrote them (they may carry more than 7 decimals). */
const amount = (v: string) => canonicalAmount(v) ?? v;

function fee(f: Sep38Fee | undefined): QuoteFee | null {
  if (!f) return null;
  return {
    total: amount(f.total),
    asset: f.asset,
    details: f.details?.map((d) => ({ name: d.name, description: d.description ?? null, amount: amount(d.amount) })) ?? null,
  };
}

function directionFor(sellAsset: string, buyAsset: string) {
  const direction = directionOf(sellAsset, buyAsset);
  if (!direction) throw upstream("anchor_quote_invalid", `A quote must trade fiat for a Stellar asset or back (${sellAsset} → ${buyAsset}).`);
  return direction;
}

/** An indicative SEP-38 price as a normalized quote. GET /price doesn't echo the assets, so they come from the request. */
export function fromSep38Price(p: Sep38Price, req: Pick<PriceRequest, "sell_asset" | "buy_asset">, anchorDomain: string): NormalizedQuote {
  return {
    provider: "ANCHOR",
    anchor_domain: anchorDomain,
    type: "indicative",
    direction: directionFor(req.sell_asset, req.buy_asset),
    sell_asset: req.sell_asset,
    buy_asset: req.buy_asset,
    sell_amount: amount(p.sell_amount),
    buy_amount: amount(p.buy_amount),
    price: p.price,
    total_price: p.total_price ?? null,
    fee: fee(p.fee),
    expires_at: null,
    provider_quote_id: null,
    raw: p,
  };
}

/** A firm SEP-38 quote as a normalized quote. */
export function fromSep38Quote(q: Sep38Quote, anchorDomain: string): NormalizedQuote {
  return {
    provider: "ANCHOR",
    anchor_domain: anchorDomain,
    type: "firm",
    direction: directionFor(q.sell_asset, q.buy_asset),
    sell_asset: q.sell_asset,
    buy_asset: q.buy_asset,
    sell_amount: amount(q.sell_amount),
    buy_amount: amount(q.buy_amount),
    price: q.price,
    total_price: q.total_price ?? null,
    fee: fee(q.fee),
    expires_at: new Date(q.expires_at).toISOString(),
    provider_quote_id: q.id,
    raw: q,
  };
}

export function errorOf(body: unknown): string | undefined {
  const e = (body as { error?: unknown } | null)?.error;
  return typeof e === "string" ? `The anchor's quote server said: ${e}` : undefined;
}
