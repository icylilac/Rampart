import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetConfig } from "../src/config";
import { fiatAssetId, stellarAssetId } from "../src/domain/quote";
import { MoonpayProvider } from "../src/providers/moonpay";
import { StripeProvider } from "../src/providers/stripe";
import type { QuoteAsk } from "../src/providers/types";
import { usdc } from "../src/stellar/network";

/**
 * Indicative quotes from the card providers, with their APIs stubbed: the
 * request each one is sent, and how its answer is normalized.
 */

const USDC = stellarAssetId(usdc());
const USD = fiatAssetId("USD");
const buyUsdc = (over: Partial<QuoteAsk> = {}): QuoteAsk => ({ direction: "ON", asset: usdc(), fiatCurrency: "USD", sellAsset: USD, buyAsset: USDC, sellAmount: "100", ...over });

type Call = { url: string; init?: RequestInit };
function stub(answer: (url: URL) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const a = answer(new URL(url));
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return { calls, fetchImpl };
}

const ENV = { STRIPE_SECRET_KEY: "sk_test_quotes", MOONPAY_PUBLISHABLE_KEY: "pk_test_quotes", MOONPAY_SECRET_KEY: "sk_test_moonpay" };

beforeAll(() => {
  Object.assign(process.env, ENV);
  resetConfig();
});
afterAll(() => {
  for (const k of Object.keys(ENV)) delete process.env[k];
  resetConfig();
});

describe("Stripe quotes", () => {
  const answer = {
    id: "cs_quote_1",
    source_currency: "usd",
    source_amount: "100.00",
    destination_network_quotes: {
      stellar: [
        {
          id: "q_xlm",
          destination_currency: "xlm",
          destination_amount: "390.1",
          destination_network: "stellar",
          fees: { network_fee_monetary: "0.01", transaction_fee_monetary: "3.20" },
          source_total_amount: "103.21",
        },
        {
          id: "q_usdc",
          destination_currency: "usdc",
          destination_amount: "100.00",
          destination_network: "stellar",
          fees: { network_fee_monetary: "0.01", transaction_fee_monetary: "3.79" },
          source_total_amount: "103.80",
        },
      ],
    },
  };

  it("asks the Onramp Quotes API for Stellar and reads the line for the asset", async () => {
    const { calls, fetchImpl } = stub(() => ({ body: answer }));
    const q = await new StripeProvider(fetchImpl).indicativeQuote(buyUsdc());
    const url = new URL(calls[0].url);
    expect(url.pathname).toBe("/v1/crypto/onramp/quotes");
    expect(url.searchParams.get("source_amount")).toBe("100");
    expect(url.searchParams.get("destination_networks[]")).toBe("stellar");
    expect(url.searchParams.get("destination_currencies[]")).toBe("usdc");
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer sk_test_quotes");
    expect(q).toMatchObject({
      provider: "STRIPE",
      type: "indicative",
      direction: "ON",
      sell_asset: USD,
      buy_asset: USDC,
      sell_amount: "103.8",
      buy_amount: "100",
      price: "1",
      total_price: "1.038",
      fee: { total: "3.8", asset: USD },
      expires_at: null,
      provider_quote_id: null,
    });
  });

  it("asks for a fixed crypto amount as destination_amount", async () => {
    const { calls, fetchImpl } = stub(() => ({ body: answer }));
    await new StripeProvider(fetchImpl).indicativeQuote(buyUsdc({ sellAmount: undefined, buyAmount: "100" }));
    const url = new URL(calls[0].url);
    expect(url.searchParams.get("destination_amount")).toBe("100");
    expect(url.searchParams.has("source_amount")).toBe(false);
  });

  it("says so when Stripe has no line for the asset on Stellar", async () => {
    const { fetchImpl } = stub(() => ({ body: { destination_network_quotes: { stellar: [] } } }));
    await expect(new StripeProvider(fetchImpl).indicativeQuote(buyUsdc())).rejects.toMatchObject({ code: "stripe_no_quote" });
  });

  it("passes Stripe's own error through", async () => {
    const { fetchImpl } = stub(() => ({ status: 400, body: { error: { code: "amount_too_small", message: "Amount must be at least $1." } } }));
    await expect(new StripeProvider(fetchImpl).indicativeQuote(buyUsdc())).rejects.toMatchObject({ code: "amount_too_small" });
  });

  it("only quotes what it ramps: on-ramps, in USD or EUR", () => {
    const p = new StripeProvider();
    expect(p.quotes(buyUsdc())).toBe(true);
    expect(p.quotes(buyUsdc({ direction: "OFF" }))).toBe(false);
    expect(p.quotes(buyUsdc({ fiatCurrency: "GBP" }))).toBe(false);
  });
});

describe("MoonPay quotes", () => {
  it("buys with fees included in the fiat paid", async () => {
    const { calls, fetchImpl } = stub(() => ({
      body: { baseCurrencyAmount: 95.51, quoteCurrencyAmount: 95.44, quoteCurrencyPrice: 1.0007, feeAmount: 3.99, extraFeeAmount: 0.5, networkFeeAmount: 0, totalAmount: 100 },
    }));
    const q = await new MoonpayProvider(fetchImpl).indicativeQuote(buyUsdc());
    const url = new URL(calls[0].url);
    expect(url.pathname).toBe("/v3/currencies/usdc_xlm/buy_quote");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ apiKey: "pk_test_quotes", baseCurrencyCode: "usd", baseCurrencyAmount: "100", areFeesIncluded: "true" });
    expect(q).toMatchObject({ provider: "MOONPAY", direction: "ON", sell_amount: "100", buy_amount: "95.44", fee: { total: "4.49", asset: USD }, total_price: "1.0477787" });
  });

  it("sells with fees taken from the fiat received", async () => {
    const { calls, fetchImpl } = stub(() => ({ body: { baseCurrencyAmount: 100, quoteCurrencyAmount: 96.2, feeAmount: 3.8, extraFeeAmount: 0 } }));
    const q = await new MoonpayProvider(fetchImpl).indicativeQuote({ direction: "OFF", asset: usdc(), fiatCurrency: "USD", sellAsset: USDC, buyAsset: USD, sellAmount: "100" });
    const url = new URL(calls[0].url);
    expect(url.pathname).toBe("/v3/currencies/usdc_xlm/sell_quote");
    expect(url.searchParams.get("quoteCurrencyCode")).toBe("usd");
    expect(q).toMatchObject({ direction: "OFF", sell_asset: USDC, buy_asset: USD, sell_amount: "100", buy_amount: "96.2", fee: { total: "3.8", asset: USD }, price: "1" });
  });

  it("can't price a fixed fiat amount to receive", () => {
    expect(new MoonpayProvider().quotes({ direction: "OFF", asset: usdc(), fiatCurrency: "USD", sellAsset: USDC, buyAsset: USD, buyAmount: "50" })).toBe(false);
  });

  it("passes MoonPay's error through", async () => {
    const { fetchImpl } = stub(() => ({ status: 400, body: { type: "BadRequestError", message: "Invalid amount" } }));
    await expect(new MoonpayProvider(fetchImpl).indicativeQuote(buyUsdc())).rejects.toMatchObject({ code: "BadRequestError", message: "Invalid amount" });
  });
});
