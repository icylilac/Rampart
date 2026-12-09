import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetConfig } from "../src/config";
import { fiatAssetId, stellarAssetId } from "../src/domain/quote";
import { fromTransak } from "../src/domain/status";
import { TransakProvider, TransakTokens, transakUpdate } from "../src/providers/transak";
import type { SessionContext } from "../src/providers/types";
import { usdc } from "../src/stellar/network";

const ENV = { TRANSAK_API_KEY: "tk_test_key", TRANSAK_API_SECRET: "tk_test_secret" };
beforeAll(() => {
  Object.assign(process.env, ENV);
  resetConfig();
});
afterAll(() => {
  for (const k of Object.keys(ENV)) delete process.env[k];
  delete process.env.TRANSAK_ENV;
  resetConfig();
});

const WALLET = Keypair.random().publicKey();
const SESSION = "11111111-1111-4111-8111-111111111111";

describe("Transak statuses", () => {
  it("maps each order status onto the session lifecycle", () => {
    expect(fromTransak("AWAITING_PAYMENT_FROM_USER")).toBe("AWAITING_PAYMENT");
    for (const s of ["PAYMENT_DONE_MARKED_BY_USER", "PROCESSING", "PENDING_DELIVERY_FROM_TRANSAK", "ON_HOLD_PENDING_DELIVERY_FROM_TRANSAK"]) {
      expect(fromTransak(s)).toBe("PROCESSING");
    }
    expect(fromTransak("COMPLETED")).toBe("COMPLETED");
    expect(fromTransak("REFUNDED")).toBe("REFUNDED");
    expect(fromTransak("EXPIRED")).toBe("EXPIRED");
    expect(fromTransak("CANCELLED")).toBe("FAILED");
    expect(fromTransak("FAILED")).toBe("FAILED");
  });

  it("leaves a status it doesn't know alone", () => {
    expect(fromTransak("SOMETHING_NEW")).toBeNull();
  });
});

describe("Transak widget", () => {
  it("opens a buy with the wallet locked and the session as partnerOrderId", async () => {
    const r = await new TransakProvider().create({ sessionId: SESSION, direction: "ON", wallet: WALLET, asset: usdc(), fiatCurrency: "usd", fiatAmount: 50, redirectUrl: "https://example.com/done" });
    expect(r.status).toBe("AWAITING_USER");
    if (r.nextAction.type !== "open_url") throw new Error("expected open_url");
    const url = new URL(r.nextAction.url);
    expect(url.origin).toBe("https://global-stg.transak.com");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      apiKey: "tk_test_key",
      productsAvailed: "BUY",
      cryptoCurrencyCode: "USDC",
      network: "stellar",
      partnerOrderId: SESSION,
      walletAddress: WALLET,
      disableWalletAddressForm: "true",
      fiatCurrency: "USD",
      fiatAmount: "50",
      redirectURL: "https://example.com/done",
    });
    // The secret never goes into a URL.
    expect(r.nextAction.url).not.toContain("tk_test_secret");
  });

  it("opens a sell for a crypto amount, on production when asked", async () => {
    process.env.TRANSAK_ENV = "PRODUCTION";
    resetConfig();
    try {
      const r = await new TransakProvider().create({ sessionId: SESSION, direction: "OFF", wallet: WALLET, asset: usdc(), cryptoAmount: 25 });
      if (r.nextAction.type !== "open_url") throw new Error("expected open_url");
      const url = new URL(r.nextAction.url);
      expect(url.origin).toBe("https://global.transak.com");
      expect(url.searchParams.get("productsAvailed")).toBe("SELL");
      expect(url.searchParams.get("cryptoAmount")).toBe("25");
      expect(url.searchParams.has("fiatAmount")).toBe(false);
    } finally {
      delete process.env.TRANSAK_ENV;
      resetConfig();
    }
  });

  it("is off without both the key and the secret", async () => {
    delete process.env.TRANSAK_API_SECRET;
    delete process.env.TRANSAK_API_KEY;
    resetConfig();
    try {
      expect(new TransakProvider().capabilities().enabled).toBe(false);
      await expect(new TransakProvider().create({ sessionId: SESSION, direction: "ON", wallet: WALLET, asset: usdc(), fiatAmount: 5 })).rejects.toMatchObject({ code: "provider_disabled" });
    } finally {
      Object.assign(process.env, ENV);
      resetConfig();
    }
  });
});

describe("Transak orders as session updates", () => {
  it("carries the order id, the Stellar hash and the amounts", () => {
    expect(transakUpdate({ id: "ord_1", status: "COMPLETED", fiatAmount: 50, cryptoAmount: 47.9, transactionHash: "ab".repeat(32) })).toMatchObject({
      status: "COMPLETED",
      providerStatus: "COMPLETED",
      providerRef: "ord_1",
      stellarTxHash: "ab".repeat(32),
      fiatAmount: 50,
      cryptoAmount: 47.9,
      nextAction: { type: "none" },
    });
  });

  it("says why an order failed, and keeps the widget open while it waits", () => {
    expect(transakUpdate({ id: "o", status: "CANCELLED", statusReason: "Card declined" }).failureReason).toBe("Card declined");
    expect(transakUpdate({ id: "o", status: "AWAITING_PAYMENT_FROM_USER" }).nextAction).toBeUndefined();
  });
});

type Call = { url: string; init?: RequestInit };
function transakApi(routes: Record<string, (call: Call) => { status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    const route = routes[`${init?.method ?? "GET"} ${new URL(url).pathname}`];
    const a = route ? route(call) : { status: 404, body: { error: { message: "no route" } } };
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return { calls, fetchImpl };
}

const header = (c: Call, name: string) => (c.init?.headers as Record<string, string> | undefined)?.[name];

describe("Transak access token", () => {
  it("is fetched with the secret, kept, and fetched again near expiry", async () => {
    let n = 0;
    const api = transakApi({ "POST /partners/api/v2/refresh-token": () => ({ body: { data: { accessToken: `tok_${++n}`, expiresAt: 2_000_000 } } }) });
    const tokens = new TransakTokens(api.fetchImpl);
    expect(await tokens.get({ now: 1_000_000_000 })).toBe("tok_1");
    expect(await tokens.get({ now: 1_000_000_000 })).toBe("tok_1");
    expect(api.calls).toHaveLength(1);
    expect(header(api.calls[0], "api-secret")).toBe("tk_test_secret");
    expect(JSON.parse(String(api.calls[0].init?.body))).toEqual({ apiKey: "tk_test_key" });
    // Inside the five-minute margin before expiresAt (2,000,000 s).
    expect(await tokens.get({ now: 2_000_000_000 - 60_000 })).toBe("tok_2");
  });

  it("shares one refresh between concurrent callers", async () => {
    const api = transakApi({ "POST /partners/api/v2/refresh-token": () => ({ body: { data: { accessToken: "tok", expiresAt: 9_999_999_999 } } }) });
    const tokens = new TransakTokens(api.fetchImpl);
    await Promise.all([tokens.get(), tokens.get(), tokens.get()]);
    expect(api.calls).toHaveLength(1);
  });

  it("says so when Transak refuses the secret", async () => {
    const api = transakApi({ "POST /partners/api/v2/refresh-token": () => ({ status: 401, body: { error: { message: "Invalid api secret" } } }) });
    await expect(new TransakTokens(api.fetchImpl).get()).rejects.toMatchObject({ code: "transak_auth_failed", message: "Invalid api secret" });
  });
});

describe("polling a Transak order", () => {
  const session = (providerRef: string | null) => ({ providerRef }) as unknown as SessionContext;

  it("reads the order with the access token", async () => {
    const api = transakApi({
      "POST /partners/api/v2/refresh-token": () => ({ body: { data: { accessToken: "tok", expiresAt: 9_999_999_999 } } }),
      "GET /partners/api/v2/order/ord_7": () => ({ body: { data: { id: "ord_7", status: "PROCESSING", cryptoAmount: 10 } } }),
    });
    const update = await new TransakProvider(api.fetchImpl).poll(session("ord_7"));
    expect(update).toMatchObject({ status: "PROCESSING", providerRef: "ord_7", cryptoAmount: 10 });
    expect(header(api.calls[1], "access-token")).toBe("tok");
  });

  it("fetches a new token once when Transak refuses the one it has", async () => {
    let n = 0;
    const api = transakApi({
      "POST /partners/api/v2/refresh-token": () => ({ body: { data: { accessToken: `tok_${++n}`, expiresAt: 9_999_999_999 } } }),
      "GET /partners/api/v2/order/ord_8": (c) => (header(c, "access-token") === "tok_1" ? { status: 401, body: {} } : { body: { data: { id: "ord_8", status: "COMPLETED" } } }),
    });
    expect((await new TransakProvider(api.fetchImpl).poll(session("ord_8")))?.status).toBe("COMPLETED");
  });

  it("has nothing to read before Transak names the order", async () => {
    const api = transakApi({});
    expect(await new TransakProvider(api.fetchImpl).poll(session(null))).toBeNull();
    expect(api.calls).toHaveLength(0);
  });
});

describe("Transak quotes", () => {
  const USDC = stellarAssetId(usdc());
  const USD = fiatAssetId("USD");
  const answer = { response: { quoteId: "tq_1", conversionPrice: 0.9612, fiatAmount: 100, cryptoAmount: 96.12, totalFee: 3.88, feeBreakdown: [{ name: "Transak fee", value: 3.49 }, { name: "Network/Exchange fee", value: 0.39 }] } };

  it("asks the public pricing API for a card buy on Stellar", async () => {
    const api = transakApi({ "GET /api/v1/pricing/public/quotes": () => ({ body: answer }) });
    const q = await new TransakProvider(api.fetchImpl).indicativeQuote({ direction: "ON", asset: usdc(), fiatCurrency: "USD", sellAsset: USD, buyAsset: USDC, sellAmount: "100" });
    const url = new URL(api.calls[0].url);
    expect(url.origin).toBe("https://api-stg.transak.com");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      partnerApiKey: "tk_test_key",
      fiatCurrency: "USD",
      cryptoCurrency: "USDC",
      isBuyOrSell: "BUY",
      network: "stellar",
      paymentMethod: "credit_debit_card",
      fiatAmount: "100",
    });
    expect(q).toMatchObject({
      provider: "TRANSAK",
      sell_amount: "100",
      buy_amount: "96.12",
      fee: { total: "3.88", asset: USD, details: [{ name: "Transak fee", amount: "3.49" }, { name: "Network/Exchange fee", amount: "0.39" }] },
      price: "1",
    });
  });

  it("prices a sell for a crypto amount, with fees out of the fiat paid", async () => {
    const api = transakApi({ "GET /api/v1/pricing/public/quotes": () => ({ body: { response: { fiatAmount: 47.5, cryptoAmount: 50, totalFee: 2.5 } } }) });
    const q = await new TransakProvider(api.fetchImpl).indicativeQuote({ direction: "OFF", asset: usdc(), fiatCurrency: "USD", sellAsset: USDC, buyAsset: USD, sellAmount: "50" });
    const url = new URL(api.calls[0].url);
    expect(url.searchParams.get("isBuyOrSell")).toBe("SELL");
    expect(url.searchParams.get("cryptoAmount")).toBe("50");
    expect(url.searchParams.has("paymentMethod")).toBe(false);
    expect(q).toMatchObject({ direction: "OFF", sell_amount: "50", buy_amount: "47.5", fee: { total: "2.5", asset: USD }, price: "1" });
  });

  it("passes Transak's error through", async () => {
    const api = transakApi({ "GET /api/v1/pricing/public/quotes": () => ({ status: 400, body: { error: { message: "Minimum amount is 30 USD" } } }) });
    await expect(
      new TransakProvider(api.fetchImpl).indicativeQuote({ direction: "ON", asset: usdc(), fiatCurrency: "USD", sellAsset: USD, buyAsset: USDC, sellAmount: "5" }),
    ).rejects.toMatchObject({ code: "transak_quote_failed", message: "Minimum amount is 30 USD" });
  });
});
