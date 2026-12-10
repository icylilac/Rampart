import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalAmount, directionOf, fiatAssetId, parseAssetId, quoteDifferences, sameAmount, stellarAssetId, toUnits } from "../src/domain/quote";
import { ApiError } from "../src/lib/errors";
import { parseStellarToml, sep24QuoteRefusal } from "../src/providers/anchor";
import {
  fromSep38Price,
  fromSep38Quote,
  parseSep38Info,
  parseSep38Price,
  parseSep38Prices,
  parseSep38Quote,
  quotesPair,
  Sep38Client,
} from "../src/providers/sep38";

/**
 * The SEP-38 client against responses recorded from testanchor.stellar.org
 * (test/fixtures/testanchor, recorded 2026-12-05), so the parsers are
 * checked against what a real anchor sends, not what we expect it to.
 */

const dir = join(__dirname, "fixtures", "testanchor");
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(dir, name), "utf8"));
const USDC = "stellar:USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

describe("SEP-38 asset identifiers", () => {
  it("writes and reads stellar: and iso4217: identifiers", () => {
    expect(stellarAssetId({ code: "USDC", issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" })).toBe(USDC);
    expect(stellarAssetId({ code: "XLM", issuer: null })).toBe("stellar:native");
    expect(fiatAssetId("usd")).toBe("iso4217:USD");
    expect(parseAssetId(USDC)).toEqual({ scheme: "stellar", code: "USDC", issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" });
    expect(parseAssetId("stellar:native")).toEqual({ scheme: "stellar", code: "native", issuer: null });
    expect(parseAssetId("iso4217:USD")).toEqual({ scheme: "iso4217", code: "USD" });
    for (const bad of ["USDC:GBBD", "iso4217:usd", "stellar:USDC", "stellar:USDC:nope", "fiat:USD", ""]) expect(parseAssetId(bad)).toBeNull();
  });

  it("tells on-ramps from off-ramps by which side is fiat", () => {
    expect(directionOf("iso4217:USD", USDC)).toBe("ON");
    expect(directionOf(USDC, "iso4217:USD")).toBe("OFF");
    expect(directionOf(USDC, "stellar:native")).toBeNull();
  });

  it("compares amounts exactly, not as floats", () => {
    expect(canonicalAmount("10.50")).toBe("10.5");
    expect(canonicalAmount("1.00")).toBe("1");
    expect(sameAmount("10", "10.0000000")).toBe(true);
    expect(sameAmount("10", "10.0000001")).toBe(false);
    expect(sameAmount(25, "25.00")).toBe(true);
    expect(canonicalAmount("1.00000001")).toBeNull(); // more precision than Stellar holds
    expect(toUnits("0.0000001")).toBe(1n);
  });
});

describe("testanchor.stellar.org's recorded responses", () => {
  it("finds ANCHOR_QUOTE_SERVER next to the SEP-24 server in stellar.toml", () => {
    const toml = parseStellarToml(readFileSync(join(dir, "stellar.toml"), "utf8"));
    expect(toml.TRANSFER_SERVER_SEP0024).toBe("https://testanchor.stellar.org/sep24");
    expect(toml.ANCHOR_QUOTE_SERVER).toBe("https://testanchor.stellar.org/sep38");
  });

  it("finds the SEP-6 transfer server and the SEP-12 KYC server too", () => {
    const toml = parseStellarToml(readFileSync(join(dir, "stellar.toml"), "utf8"));
    expect(toml.TRANSFER_SERVER).toBe("https://testanchor.stellar.org/sep6");
    expect(toml.KYC_SERVER).toBe("https://testanchor.stellar.org/sep12");
  });

  it("finds the SEP-31 direct payment server for cross-border payouts", () => {
    const toml = parseStellarToml(readFileSync(join(dir, "stellar.toml"), "utf8"));
    expect(toml.DIRECT_PAYMENT_SERVER).toBe("https://testanchor.stellar.org/sep31");
  });

  it("parses /info: Stellar assets and fiat with delivery methods", () => {
    const info = parseSep38Info(fixture("sep38-info.json"));
    const ids = info.assets.map((a) => a.asset);
    expect(ids).toContain(USDC);
    expect(ids).toContain("stellar:native");
    expect(ids).toContain("iso4217:USD");
    expect(ids).toContain("iso4217:CAD");
    const usd = info.assets.find((a) => a.asset === "iso4217:USD")!;
    expect(usd.sell_delivery_methods?.map((m) => m.name)).toEqual(["WIRE"]);
    expect(quotesPair(info, "iso4217:USD", USDC)).toBe(true);
    expect(quotesPair(info, "iso4217:EUR", USDC)).toBe(false);
  });

  it("normalizes an indicative deposit price: no id, no expiry", () => {
    const q = fromSep38Price(parseSep38Price(fixture("sep38-price-deposit.json")), { sell_asset: "iso4217:USD", buy_asset: USDC }, "testanchor.stellar.org");
    expect(q.type).toBe("indicative");
    expect(q.direction).toBe("ON");
    expect(q.provider).toBe("ANCHOR");
    expect(q.sell_asset).toBe("iso4217:USD");
    expect(q.buy_asset).toBe(USDC);
    expect(q.sell_amount).toBe("10");
    expect(q.buy_amount).toBe("8.8235");
    expect(q.price).toBe("1.0200034");
    expect(q.total_price).toBe("1.1333371111");
    expect(q.fee).toEqual({
      total: "1",
      asset: "iso4217:USD",
      details: [{ name: "Sell fee", description: "Fee related to selling the asset.", amount: "1" }],
    });
    expect(q.expires_at).toBeNull();
    expect(q.provider_quote_id).toBeNull();
    expect(q.raw).toEqual(fixture("sep38-price-deposit.json"));
  });

  it("normalizes an indicative withdraw price, with the fee in the Stellar asset", () => {
    const q = fromSep38Price(parseSep38Price(fixture("sep38-price-withdraw.json")), { sell_asset: USDC, buy_asset: "iso4217:USD" }, "testanchor.stellar.org");
    expect(q.direction).toBe("OFF");
    expect(q.fee?.asset).toBe(USDC);
    expect(q.type).toBe("indicative");
  });

  it("normalizes a firm quote: the anchor's id and its expiry", () => {
    const raw = fixture("sep38-quote-deposit.json") as { id: string; expires_at: string };
    const q = fromSep38Quote(parseSep38Quote(raw), "testanchor.stellar.org");
    expect(q.type).toBe("firm");
    expect(q.provider_quote_id).toBe(raw.id);
    expect(q.expires_at).toBe(new Date(raw.expires_at).toISOString());
    expect(q.sell_amount).toBe("5");
    expect(q.buy_amount).toBe("3.9216");
    expect(q.direction).toBe("ON");
  });

  it("finds no difference between a firm quote and the same quote read back, however its numbers are written", () => {
    const raw = fixture("sep38-quote-deposit.json") as Record<string, unknown>;
    const q = fromSep38Quote(parseSep38Quote(raw), "testanchor.stellar.org");
    const again = fromSep38Quote(
      parseSep38Quote({ ...raw, sell_amount: "5.00", price: "1.01999184010", expires_at: "2026-12-06T12:00:00.000Z" }),
      "testanchor.stellar.org",
    );
    expect(quoteDifferences(q, again)).toEqual([]);
  });

  it("names every field where a firm quote and the anchor's copy disagree", () => {
    const raw = fixture("sep38-quote-deposit.json") as Record<string, unknown>;
    const q = fromSep38Quote(parseSep38Quote(raw), "testanchor.stellar.org");
    const changed = fromSep38Quote(
      parseSep38Quote({
        ...raw,
        id: "another",
        buy_amount: "3.9",
        total_price: "1.3",
        fee: { total: "1.10", asset: "iso4217:USD" },
        expires_at: "2026-12-06T11:59:00Z",
      }),
      "testanchor.stellar.org",
    );
    expect(quoteDifferences(q, changed)).toEqual(["provider_quote_id", "buy_amount", "total_price", "fee", "expires_at"]);
  });

  it("parses /prices", () => {
    const prices = parseSep38Prices(fixture("sep38-prices.json"));
    expect(prices.buy_assets.find((a) => a.asset === USDC)?.decimals).toBe(7);
  });

  it("echoes the quote_id on the SEP-24 transaction it was passed to", () => {
    const quote = fixture("sep38-quote-deposit.json") as { id: string; buy_amount: string };
    const { transaction } = fixture("sep24-transaction-with-quote.json") as { transaction: { quote_id: string; amount_out: string; amount_in_asset: string } };
    expect(transaction.quote_id).toBe(quote.id);
    expect(transaction.amount_out).toBe(quote.buy_amount);
    expect(transaction.amount_in_asset).toBe("iso4217:USD");
    const reused = fixture("sep24-quote-reused.json") as { status: number };
    expect(reused.status).toBe(400);
  });

  it("reads from SEP-24 /info whether a deposit or withdraw can take a quote_id", () => {
    const info = fixture("sep24-info.json") as Parameters<typeof sep24QuoteRefusal>[0];
    expect(sep24QuoteRefusal(info, "testanchor.stellar.org", "deposit", "USDC")).toBeNull();
    expect(sep24QuoteRefusal(info, "testanchor.stellar.org", "withdraw", "XLM")).toBeNull();
    expect(sep24QuoteRefusal(info, "testanchor.stellar.org", "deposit", "EURC")).toMatch(/doesn't offer EURC for deposit/);
    const refusing = { ...info, withdraw: { USDC: { enabled: true, quotes_supported: false } } };
    expect(sep24QuoteRefusal(refusing, "testanchor.stellar.org", "withdraw", "USDC")).toMatch(/USDC withdraws don't take quotes/);
    expect(sep24QuoteRefusal({ deposit: { USDC: { enabled: false } } }, "testanchor.stellar.org", "deposit", "USDC")).toMatch(/doesn't offer USDC/);
  });

  it("rejects responses that aren't what SEP-38 says", () => {
    expect(() => parseSep38Price({ price: "1", sell_amount: "ten", buy_amount: "1" })).toThrow(ApiError);
    const bad = (() => {
      try {
        parseSep38Quote({ ...(fixture("sep38-quote-deposit.json") as object), sell_asset: "USD" });
      } catch (e) {
        return e as ApiError;
      }
    })();
    expect(bad?.code).toBe("anchor_quote_invalid");
    expect(bad?.details).toEqual(["sell_asset: not a SEP-38 asset identifier"]);
    expect(() => parseSep38Quote({ ...(fixture("sep38-quote-deposit.json") as object), expires_at: "soon" })).toThrow(ApiError);
    expect(() => parseSep38Info({ assets: "all" })).toThrow(ApiError);
  });
});

describe("Sep38Client", () => {
  const recorded = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  it("asks GET /price with the pair, the amount and the context", async () => {
    const urls: string[] = [];
    const client = new Sep38Client("https://testanchor.stellar.org/sep38", async (url) => {
      urls.push(url);
      return recorded(200, fixture("sep38-price-deposit.json"));
    });
    const p = await client.price({ sell_asset: "iso4217:USD", buy_asset: USDC, sell_amount: "10", context: "sep6" });
    expect(p.buy_amount).toBe("8.8235");
    const u = new URL(urls[0]);
    expect(u.pathname).toBe("/sep38/price");
    expect(Object.fromEntries(u.searchParams)).toEqual({ sell_asset: "iso4217:USD", buy_asset: USDC, sell_amount: "10", context: "sep6" });
  });

  it("passes on the anchor's refusal", async () => {
    const client = new Sep38Client("https://a/sep38", async () => recorded(400, fixture("sep38-price-sep24-refused.json")));
    const err = (await client.price({ sell_asset: "iso4217:USD", buy_asset: USDC, sell_amount: "10", context: "sep6" }).catch((e) => e)) as ApiError;
    expect(err.code).toBe("anchor_quote_failed");
    expect(err.message).toMatch(/Unsupported context/);
  });

  it("posts a firm quote request with the SEP-10 token and reads it back by id", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const quote = fixture("sep38-quote-deposit.json") as { id: string };
    const client = new Sep38Client("https://a/sep38", async (url, init) => {
      calls.push({ url, init });
      return recorded(init?.method === "POST" ? 201 : 200, quote);
    });
    const created = await client.createQuote({ sell_asset: "iso4217:USD", buy_asset: USDC, sell_amount: "5", context: "sep24" }, "jwt");
    expect(created.id).toBe(quote.id);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ sell_asset: "iso4217:USD", buy_asset: USDC, sell_amount: "5", context: "sep24" });
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer jwt");
    expect((await client.getQuote(quote.id, "jwt")).id).toBe(quote.id);
    expect(calls[1].url).toBe(`https://a/sep38/quote/${quote.id}`);
  });

  it("refuses a request with both amounts or neither", async () => {
    const client = new Sep38Client("https://a/sep38", async () => recorded(200, {}));
    await expect(client.price({ sell_asset: "iso4217:USD", buy_asset: USDC, context: "sep6" })).rejects.toThrow(/exactly one/);
    await expect(client.createQuote({ sell_asset: "iso4217:USD", buy_asset: USDC, sell_amount: "1", buy_amount: "1", context: "sep24" }, "t")).rejects.toThrow(/exactly one/);
  });
});
