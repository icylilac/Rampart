import { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/app";
import { resetConfig } from "../src/config";
import { encrypt } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { newApiKey } from "../src/lib/keys";
import { ANCHOR_DOMAIN, fakeAnchor } from "./fake-anchor";

/**
 * Comparing routes through GET /v1/quotes: an anchor (faked), Stripe and
 * MoonPay (stubbed) asked at once, ranked best first, and one provider
 * failing without hiding the others.
 */

const anchor = fakeAnchor();
const ENV = { STRIPE_SECRET_KEY: "sk_test_compare", MOONPAY_PUBLISHABLE_KEY: "pk_test_compare", MOONPAY_SECRET_KEY: "sk_test_compare_mp" };
const TRANSAK = { TRANSAK_API_KEY: "tk_compare", TRANSAK_API_SECRET: "tk_compare_secret" };
const state = { stripeDown: false };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function routedFetch(input: string | URL | Request, init?: RequestInit) {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
  if (url.hostname === "api.stripe.com") {
    if (state.stripeDown) return json(500, { error: { code: "api_error", message: "Stripe is down" } });
    return json(200, {
      source_currency: "usd",
      destination_network_quotes: {
        stellar: [
          { destination_currency: "usdc", destination_amount: "100.00", destination_network: "stellar", fees: { network_fee_monetary: "0.01", transaction_fee_monetary: "3.79" }, source_total_amount: "103.80" },
        ],
      },
    });
  }
  if (url.hostname === "api.moonpay.com") {
    return json(200, { baseCurrencyAmount: 95.51, quoteCurrencyAmount: 95.44, feeAmount: 3.99, extraFeeAmount: 0.5, networkFeeAmount: 0, totalAmount: 100 });
  }
  if (url.hostname === "api-stg.transak.com") {
    return json(200, { response: { fiatAmount: 100, cryptoAmount: 96.12, totalFee: 3.88 } });
  }
  return anchor.fetch(input, init);
}

let app: FastifyInstance;
let liveKey: string;

beforeAll(async () => {
  Object.assign(process.env, ENV);
  resetConfig();
  vi.stubGlobal("fetch", routedFetch);
  app = buildServer();
  const live = newApiKey("LIVE");
  await db().project.create({
    data: { name: "Comparing project", webhookSecretEnc: encrypt("whsec_compare"), apiKeys: { create: [{ mode: "LIVE", keyHash: live.hash, prefix: live.prefix }] } },
  });
  liveKey = live.key;
});

afterAll(async () => {
  for (const k of Object.keys(ENV)) delete process.env[k];
  resetConfig();
  vi.unstubAllGlobals();
  await app.close();
});

type Listed = {
  data: { id: string; provider: string; anchor_domain: string | null; sell_amount: string; buy_amount: string }[];
  errors: { provider: string; code: string }[];
  best_quote_id: string | null;
  ranking: { quote_id: string; provider: string; rank: number; shortfall: string; shortfall_asset: string }[];
};

async function list(query: Record<string, string>) {
  const res = await app.inject({ method: "GET", url: `/v1/quotes?${new URLSearchParams(query)}`, headers: { authorization: `Bearer ${liveKey}` } });
  return { status: res.statusCode, body: res.json() as Listed };
}

describe("comparing routes", () => {
  it("asks the anchor, Stripe and MoonPay, and ranks them best first", async () => {
    const { status, body } = await list({ direction: "ON", asset: "USDC", fiat_currency: "USD", fiat_amount: "100" });
    expect(status).toBe(200);
    expect(body.errors).toEqual([]);
    expect(body.data.map((q) => q.provider)).toEqual(["ANCHOR", "STRIPE", "MOONPAY"]);
    expect(body.best_quote_id).toBe(body.data[0].id);
    expect(body.ranking.map((r) => [r.provider, r.rank])).toEqual([
      ["ANCHOR", 1],
      ["STRIPE", 2],
      ["MOONPAY", 3],
    ]);
    // At USD 100: the anchor buys 97.0588, Stripe's rate 96.3391136 and MoonPay 95.44.
    expect(body.ranking.map((r) => r.shortfall)).toEqual(["0", "0.7196864", "1.6188"]);
    expect(body.ranking[0].shortfall_asset).toMatch(/^stellar:USDC:/);
    expect(body.data[0].anchor_domain).toBe(ANCHOR_DOMAIN);
  });

  it("narrows to one provider when asked", async () => {
    const { body } = await list({ direction: "ON", fiat_amount: "100", provider: "MOONPAY" });
    expect(body.data.map((q) => q.provider)).toEqual(["MOONPAY"]);
    expect(body.best_quote_id).toBe(body.data[0].id);
  });

  it("leaves out the card providers when an anchor is named", async () => {
    const { body } = await list({ direction: "ON", fiat_amount: "100", anchor_domain: ANCHOR_DOMAIN });
    expect(body.data.map((q) => q.provider)).toEqual(["ANCHOR"]);
  });

  it("keeps the other quotes when one provider fails", async () => {
    state.stripeDown = true;
    try {
      const { status, body } = await list({ direction: "ON", fiat_amount: "100" });
      expect(status).toBe(200);
      expect(body.data.map((q) => q.provider)).toEqual(["ANCHOR", "MOONPAY"]);
      expect(body.errors).toEqual([expect.objectContaining({ provider: "STRIPE", code: "api_error" })]);
    } finally {
      state.stripeDown = false;
    }
  });

  it("only asks the providers that ramp the direction", async () => {
    const { body } = await list({ direction: "OFF", crypto_amount: "100" });
    expect(body.data.map((q) => q.provider).sort()).toEqual(["ANCHOR", "MOONPAY"]);
  });

  it("refuses a card provider's quote for an anchor session", async () => {
    const { body } = await list({ direction: "ON", fiat_amount: "100", provider: "STRIPE" });
    const session = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { authorization: `Bearer ${liveKey}` },
      payload: { direction: "ON", provider: "ANCHOR", anchor_domain: ANCHOR_DOMAIN, wallet_address: Keypair.random().publicKey(), fiat_currency: "USD", fiat_amount: 100, skip_preflight: true },
    });
    expect(session.statusCode).toBe(201);
    const res = await app.inject({ method: "POST", url: `/v1/sessions/${session.json().id}/quote`, headers: { authorization: `Bearer ${liveKey}` }, payload: { quote: body.data[0] } });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("quote_provider_mismatch");
  });

  it("lists the card providers' pairs, which never carry a quote id", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/quotes/pairs", headers: { authorization: `Bearer ${liveKey}` } });
    const pairs = res.json().data as { provider: string; direction: string; asset: string; fiat_currency: string; quote_id_supported: boolean; note: string | null }[];
    const stripe = pairs.filter((p) => p.provider === "STRIPE");
    expect(stripe.every((p) => p.direction === "ON" && !p.quote_id_supported)).toBe(true);
    expect(stripe.map((p) => `${p.asset}/${p.fiat_currency}`).sort()).toEqual(["USDC/EUR", "USDC/USD", "XLM/EUR", "XLM/USD"]);
    const moonpaySell = pairs.find((p) => p.provider === "MOONPAY" && p.direction === "OFF");
    expect(moonpaySell?.note).toMatch(/fixed crypto amount/);
    expect(pairs.some((p) => p.provider === "ANCHOR")).toBe(true);
  });
});

describe("with Transak configured", () => {
  beforeAll(() => {
    Object.assign(process.env, TRANSAK);
    resetConfig();
  });
  afterAll(() => {
    for (const k of Object.keys(TRANSAK)) delete process.env[k];
    resetConfig();
  });

  it("ranks it alongside the others", async () => {
    const { body } = await list({ direction: "ON", asset: "USDC", fiat_currency: "USD", fiat_amount: "100" });
    expect(body.data.map((q) => q.provider)).toEqual(["ANCHOR", "STRIPE", "TRANSAK", "MOONPAY"]);
    expect(body.errors).toEqual([]);
  });

  it("asks only Transak when named", async () => {
    const { body } = await list({ direction: "ON", fiat_amount: "100", provider: "TRANSAK" });
    expect(body.data.map((q) => [q.provider, q.buy_amount])).toEqual([["TRANSAK", "96.12"]]);
  });
});
