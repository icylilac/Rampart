import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetConfig } from "../src/config";
import { fromTransak } from "../src/domain/status";
import { TransakProvider, transakUpdate } from "../src/providers/transak";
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
