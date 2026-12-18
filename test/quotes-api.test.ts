import type { Project } from "@prisma/client";
import { Keypair, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/app";
import { signQuote } from "../src/engine/quotes";
import { encrypt } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { newApiKey } from "../src/lib/keys";
import { fromSep38Quote, parseSep38Quote } from "../src/providers/sep38";
import { usdc } from "../src/stellar/network";
import { ANCHOR_DOMAIN, fakeAnchor } from "./fake-anchor";

/**
 * Quotes through the API: listing them, selecting one for a session, every
 * reason a selection is refused, and the quote_id reaching an anchor's
 * SEP-24 flow. Anchors are faked (test/fake-anchor.ts); the sandbox is real.
 */

const USDC = `stellar:USDC:${usdc().issuer}`;
const anchor = fakeAnchor();
let app: FastifyInstance;

type Fixture = { project: Project; liveKey: string; testKey: string };

async function makeProject(): Promise<Fixture> {
  const live = newApiKey("LIVE");
  const test = newApiKey("TEST");
  const project = await db().project.create({
    data: {
      name: "Quoting project",
      webhookSecretEnc: encrypt("whsec_quotes"),
      apiKeys: {
        create: [
          { mode: "LIVE", keyHash: live.hash, prefix: live.prefix },
          { mode: "TEST", keyHash: test.hash, prefix: test.prefix },
        ],
      },
    },
  });
  return { project, liveKey: live.key, testKey: test.key };
}

const auth = (key: string) => ({ authorization: `Bearer ${key}` });

type Quote = Record<string, unknown> & {
  id: string;
  type: string;
  provider: string;
  sell_amount: string;
  buy_amount: string;
  expires_at: string | null;
  provider_quote_id: string | null;
  session_id: string | null;
  selectable_until: string;
  signature: string;
};
type ErrorBody = { error: { code: string; message: string; details?: unknown } };

async function quotes(key: string, query: Record<string, string>) {
  const res = await app.inject({ method: "GET", url: `/v1/quotes?${new URLSearchParams(query)}`, headers: auth(key) });
  return { status: res.statusCode, body: res.json() as { data: Quote[]; errors: { code: string; anchor_domain: string | null }[] } & ErrorBody };
}

async function select(key: string, sessionId: string, quote: unknown) {
  const res = await app.inject({ method: "POST", url: `/v1/sessions/${sessionId}/quote`, headers: auth(key), payload: { quote } });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> & ErrorBody };
}

async function sandboxSession(f: Fixture, over: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    headers: auth(f.testKey),
    payload: { direction: "ON", wallet_address: Keypair.random().publicKey(), asset: "USDC", fiat_currency: "USD", fiat_amount: 10, ...over },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; status: string; quote: unknown };
}

beforeAll(async () => {
  vi.stubGlobal("fetch", anchor.fetch);
  app = buildServer();
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  await db().$disconnect();
});

// ------------------------------------------------------------------ listing

describe("listing quotes", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await makeProject();
  });

  it("gives test keys an indicative sandbox quote, signed for the project", async () => {
    const { status, body } = await quotes(f.testKey, { direction: "ON", asset: "USDC", fiat_currency: "USD", fiat_amount: "10" });
    expect(status).toBe(200);
    expect(body.errors).toEqual([]);
    const [q] = body.data;
    expect(q).toMatchObject({
      object: "quote",
      provider: "SANDBOX",
      type: "indicative",
      direction: "ON",
      sell_asset: "iso4217:USD",
      buy_asset: USDC,
      sell_amount: "10",
      buy_amount: "9.4",
      expires_at: null,
      provider_quote_id: null,
      livemode: false,
      project_id: f.project.id,
      session_id: null,
    });
    expect(q.id).toMatch(/^rq_[0-9a-f]{32}$/);
    expect(q.signature).toMatch(/^[0-9a-f]{64}$/);
    // Indicative quotes can be selected for five minutes.
    expect(Date.parse(q.selectable_until) - Date.now()).toBeGreaterThan(4 * 60_000);
  });

  it("gives a firm sandbox quote an expiry and the provider's id", async () => {
    const { body } = await quotes(f.testKey, { direction: "ON", fiat_amount: "10", type: "firm" });
    const [q] = body.data;
    expect(q.type).toBe("firm");
    expect(q.provider_quote_id).toMatch(/^sbxq_/);
    expect(q.expires_at).not.toBeNull();
    expect(q.selectable_until).toBe(q.expires_at);
    // Asked again in the same window: the same firm quote.
    const again = (await quotes(f.testKey, { direction: "ON", fiat_amount: "10", type: "firm" })).body.data[0];
    expect(again.provider_quote_id).toBe(q.provider_quote_id);
    expect(again.expires_at).toBe(q.expires_at);
  });

  it("quotes a session's own trade", async () => {
    const s = await sandboxSession(f, { direction: "OFF", crypto_amount: 50, fiat_amount: undefined });
    const { body } = await quotes(f.testKey, { session_id: s.id });
    expect(body.data[0]).toMatchObject({ direction: "OFF", sell_asset: USDC, buy_asset: "iso4217:USD", sell_amount: "50", session_id: s.id });
    const mixed = await quotes(f.testKey, { session_id: s.id, fiat_amount: "5" });
    expect(mixed.body.error.code).toBe("quote_session_overrides");
  });

  it("asks a live anchor's SEP-38 server for an indicative price", async () => {
    const { status, body } = await quotes(f.liveKey, { direction: "ON", asset: "USDC", fiat_amount: "10" });
    expect(status).toBe(200);
    expect(body.errors).toEqual([]);
    expect(body.data[0]).toMatchObject({
      provider: "ANCHOR",
      anchor_domain: ANCHOR_DOMAIN,
      type: "indicative",
      sell_amount: "10",
      buy_amount: "8.8235",
      expires_at: null,
      livemode: true,
    });
    expect(body.data[0].raw).toMatchObject({ price: "1.02" });
  });

  it("lists an anchor without a quote server under errors", async () => {
    anchor.state.quoteServer = false;
    try {
      const { status, body } = await quotes(f.liveKey, { direction: "ON", fiat_amount: "10" });
      expect(status).toBe(200);
      expect(body.data).toEqual([]);
      expect(body.errors).toEqual([expect.objectContaining({ code: "anchor_quotes_not_supported", anchor_domain: ANCHOR_DOMAIN })]);
    } finally {
      anchor.state.quoteServer = true;
    }
  });

  it("refuses live firm quotes outside an anchor sign-in, and says when a named provider can't quote", async () => {
    expect((await quotes(f.liveKey, { direction: "ON", fiat_amount: "10", type: "firm" })).body.error.code).toBe("firm_quote_needs_wallet");
    expect((await quotes(f.liveKey, { direction: "ON", fiat_amount: "10", type: "firm", provider: "STRIPE" })).body.error.message).toMatch(/prices again at checkout/);
    // Stripe isn't configured here: no quote, and an error saying why, not a failed request.
    const stripe = await quotes(f.liveKey, { direction: "ON", fiat_amount: "10", provider: "STRIPE" });
    expect(stripe.status).toBe(200);
    expect(stripe.body.data).toEqual([]);
    expect(stripe.body.errors).toEqual([expect.objectContaining({ provider: "STRIPE", code: "provider_cannot_quote" })]);
    expect((await quotes(f.liveKey, { direction: "ON", fiat_amount: "10", crypto_amount: "5" })).body.error.code).toBe("one_amount");
  });
});

// ------------------------------------------------------------------ pairs

describe("listing the pairs that can be quoted", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await makeProject();
  });

  type Pair = { provider: string; anchor_domain: string | null; direction: string; asset: string; fiat_currency: string; sell_asset: string; buy_asset: string; quote_id_supported: boolean; note: string | null };
  async function pairs(key: string, query: Record<string, string> = {}) {
    const res = await app.inject({ method: "GET", url: `/v1/quotes/pairs?${new URLSearchParams(query)}`, headers: auth(key) });
    return { status: res.statusCode, body: res.json() as { object: string; data: Pair[]; errors: { code: string; anchor_domain: string | null }[] } & ErrorBody };
  }

  it("gives test keys the sandbox's pairs", async () => {
    const { status, body } = await pairs(f.testKey);
    expect(status).toBe(200);
    expect(body.object).toBe("list");
    expect(body.data).toHaveLength(8);
    expect(body.data.every((p) => p.provider === "SANDBOX" && p.quote_id_supported)).toBe(true);
    expect(body.data).toContainEqual(expect.objectContaining({ direction: "ON", asset: "USDC", fiat_currency: "USD", sell_asset: "iso4217:USD", buy_asset: USDC }));
  });

  it("lists testanchor's pairs from its SEP-38 /info, each taking a quote_id in SEP-24", async () => {
    const { status, body } = await pairs(f.liveKey);
    expect(status).toBe(200);
    expect(body.errors).toEqual([]);
    // USDC and XLM (SRT isn't an asset sessions take) against USD and CAD, both ways.
    expect(body.data).toHaveLength(8);
    expect(body.data.map((p) => `${p.direction} ${p.asset}/${p.fiat_currency}`).sort()).toEqual([
      "OFF USDC/CAD",
      "OFF USDC/USD",
      "OFF XLM/CAD",
      "OFF XLM/USD",
      "ON USDC/CAD",
      "ON USDC/USD",
      "ON XLM/CAD",
      "ON XLM/USD",
    ]);
    expect(body.data).toContainEqual({
      object: "quote_pair",
      provider: "ANCHOR",
      anchor_domain: ANCHOR_DOMAIN,
      direction: "OFF",
      asset: "XLM",
      fiat_currency: "USD",
      sell_asset: "stellar:native",
      buy_asset: "iso4217:USD",
      quote_id_supported: true,
      note: null,
      sep6: { quote_id_supported: false, note: `${ANCHOR_DOMAIN}'s SEP-6 /info doesn't offer native for withdraw-exchange, so a quote can't be sent.` },
    });
    // The fake's SEP-6 /info offers USDC both ways through the exchange endpoints.
    expect(body.data.filter((p) => p.asset === "USDC").every((p) => (p as Pair & { sep6?: { quote_id_supported: boolean } }).sep6?.quote_id_supported)).toBe(true);
  });

  it("says which pairs' quotes can't reach SEP-24, and why", async () => {
    const info = anchor.state.sep24Info;
    anchor.state.sep24Info = { ...info, deposit: { USDC: { enabled: true, quotes_supported: false } } };
    try {
      const { body } = await pairs(f.liveKey);
      const onUsdc = body.data.find((p) => p.direction === "ON" && p.asset === "USDC" && p.fiat_currency === "USD")!;
      expect(onUsdc).toMatchObject({ quote_id_supported: false, note: expect.stringMatching(/USDC deposits don't take quotes/) });
      const onXlm = body.data.find((p) => p.direction === "ON" && p.asset === "XLM")!;
      expect(onXlm).toMatchObject({ quote_id_supported: false, note: expect.stringMatching(/doesn't offer native for deposit/) });
      expect(body.data.filter((p) => p.direction === "OFF").every((p) => p.quote_id_supported)).toBe(true);
    } finally {
      anchor.state.sep24Info = info;
    }
  });

  it("lists an anchor without a quote server, or one not allowed, under errors", async () => {
    anchor.state.quoteServer = false;
    try {
      const { status, body } = await pairs(f.liveKey);
      expect(status).toBe(200);
      expect(body.data).toEqual([]);
      expect(body.errors).toEqual([expect.objectContaining({ code: "anchor_quotes_not_supported", anchor_domain: ANCHOR_DOMAIN })]);
    } finally {
      anchor.state.quoteServer = true;
    }
    const other = await pairs(f.liveKey, { anchor_domain: "anchor.example.com" });
    expect(other.body.errors).toEqual([expect.objectContaining({ code: "anchor_not_allowed", anchor_domain: "anchor.example.com" })]);
  });

  it("needs an API key", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/quotes/pairs" });
    expect(res.statusCode).toBe(401);
  });
});

// ------------------------------------------------------------------ selecting

describe("selecting a quote", () => {
  let f: Fixture;
  let other: Fixture;
  beforeAll(async () => {
    f = await makeProject();
    other = await makeProject();
  });

  const quoteFor = async (key: string, query: Record<string, string>) => (await quotes(key, query)).body.data[0];

  it("binds an indicative quote to the session", async () => {
    const s = await sandboxSession(f);
    const q = await quoteFor(f.testKey, { session_id: s.id });
    const { status, body } = await select(f.testKey, s.id, q);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      object: "session_quote",
      session_id: s.id,
      status: "SELECTED",
      quote_id: q.id,
      type: "indicative",
      provider: "SANDBOX",
      sell_amount: "10",
      buy_amount: "9.4",
      expires_at: null,
      sep24: { quote_id: null, note: null },
    });
    const read = await app.inject({ method: "GET", url: `/v1/sessions/${s.id}/quote`, headers: auth(f.testKey) });
    expect(read.json()).toMatchObject({ quote_id: q.id, status: "SELECTED" });
  });

  it("binds a firm quote with its expiry", async () => {
    const s = await sandboxSession(f, { fiat_amount: 20 });
    const q = await quoteFor(f.testKey, { session_id: s.id, type: "firm" });
    const { body } = await select(f.testKey, s.id, q);
    expect(body).toMatchObject({ type: "firm", provider_quote_id: q.provider_quote_id, expires_at: q.expires_at });
  });

  it("lets a quote be replaced until it is used", async () => {
    const s = await sandboxSession(f);
    const first = await quoteFor(f.testKey, { session_id: s.id });
    const second = await quoteFor(f.testKey, { session_id: s.id, type: "firm" });
    expect((await select(f.testKey, s.id, first)).status).toBe(200);
    expect((await select(f.testKey, s.id, second)).body).toMatchObject({ quote_id: second.id, type: "firm" });
    // Selecting the same quote again is harmless.
    expect((await select(f.testKey, s.id, second)).status).toBe(200);
  });

  it("refuses an altered quote", async () => {
    const s = await sandboxSession(f);
    const q = await quoteFor(f.testKey, { session_id: s.id });
    for (const altered of [
      { ...q, buy_amount: "10" }, // a better price
      { ...q, sell_amount: "9" },
      { ...q, type: "firm" },
      { ...q, selectable_until: new Date(Date.now() + 86400_000).toISOString() },
      { ...q, signature: "0".repeat(64) },
      { ...q, id: "rq_" + "0".repeat(32) },
    ]) {
      const { status, body } = await select(f.testKey, s.id, altered);
      expect(status).toBe(400);
      expect(body.error.code).toBe("quote_altered");
    }
  });

  it("refuses an expired quote", async () => {
    const s = await sandboxSession(f);
    const indicative = await quoteFor(f.testKey, { session_id: s.id });
    const firm = await quoteFor(f.testKey, { session_id: s.id, type: "firm" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(indicative.selectable_until) + 1);
    expect((await select(f.testKey, s.id, indicative)).body.error.code).toBe("quote_expired");
    vi.setSystemTime(Date.parse(firm.expires_at!) + 1);
    const { status, body } = await select(f.testKey, s.id, firm);
    expect(status).toBe(409);
    expect(body.error.code).toBe("quote_expired");
  });

  it("refuses a quote for a different amount", async () => {
    const s = await sandboxSession(f, { fiat_amount: 10 });
    const q = await quoteFor(f.testKey, { direction: "ON", asset: "USDC", fiat_amount: "11" });
    const { status, body } = await select(f.testKey, s.id, q);
    expect(status).toBe(422);
    expect(body.error).toMatchObject({ code: "quote_amount_mismatch", details: { field: "fiat_amount", session: "10", quote: "11" } });
  });

  it("refuses a quote for a different asset, currency or direction", async () => {
    const s = await sandboxSession(f);
    for (const query of [
      { direction: "ON", asset: "XLM", fiat_amount: "10" },
      { direction: "ON", asset: "USDC", fiat_currency: "EUR", fiat_amount: "10" },
      { direction: "OFF", asset: "USDC", crypto_amount: "10" },
    ]) {
      const { status, body } = await select(f.testKey, s.id, await quoteFor(f.testKey, query));
      expect(status).toBe(422);
      expect(body.error.code).toBe("quote_asset_mismatch");
    }
  });

  it("refuses a quote from another provider", async () => {
    // A live MoonPay session can't take an anchor's quote.
    const session = await db().rampSession.create({
      data: {
        projectId: f.project.id,
        livemode: true,
        direction: "ON",
        provider: "MOONPAY",
        status: "AWAITING_USER",
        walletAddress: Keypair.random().publicKey(),
        assetCode: "USDC",
        assetIssuer: usdc().issuer,
        fiatCurrency: "USD",
        fiatAmount: 10,
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    const q = await quoteFor(f.liveKey, { direction: "ON", fiat_amount: "10" });
    const { status, body } = await select(f.liveKey, session.id, q);
    expect(status).toBe(422);
    expect(body.error.code).toBe("quote_provider_mismatch");
  });

  it("refuses another project's quote, and a test quote on a live key", async () => {
    const s = await sandboxSession(f);
    const theirs = await quoteFor(other.testKey, { direction: "ON", fiat_amount: "10" });
    const { status, body } = await select(f.testKey, s.id, theirs);
    expect(status).toBe(403);
    expect(body.error.code).toBe("quote_wrong_project");
    const testQuote = await quoteFor(f.testKey, { direction: "ON", fiat_amount: "10" });
    expect((await select(f.liveKey, s.id, testQuote)).body.error.code).toBe("quote_wrong_mode");
    // And another project's session is not found at all.
    expect((await select(other.testKey, s.id, theirs)).status).toBe(404);
  });

  it("refuses a quote asked for another session, or already bound to one", async () => {
    const a = await sandboxSession(f);
    const b = await sandboxSession(f);
    const forA = await quoteFor(f.testKey, { session_id: a.id });
    const { status, body } = await select(f.testKey, b.id, forA);
    expect(status).toBe(422);
    expect(body.error.code).toBe("quote_wrong_session");

    const unbound = await quoteFor(f.testKey, { direction: "ON", fiat_amount: "10" });
    expect((await select(f.testKey, a.id, unbound)).status).toBe(200);
    const twice = await select(f.testKey, b.id, unbound);
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe("quote_already_bound");
  });

  it("refuses a quote once the session's flow has started", async () => {
    const s = await sandboxSession(f);
    await app.inject({ method: "POST", url: `/v1/sandbox/sessions/${s.id}/advance`, headers: auth(f.testKey) });
    const q = await quoteFor(f.testKey, { session_id: s.id });
    const { status, body } = await select(f.testKey, s.id, q);
    expect(status).toBe(409);
    expect(body.error.code).toBe("quote_too_late");
  });
});

// ------------------------------------------------------------------ using

describe("using the bound quote", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await makeProject();
  });

  const advance = (key: string, id: string) => app.inject({ method: "POST", url: `/v1/sandbox/sessions/${id}/advance`, headers: auth(key) });

  it("uses a sandbox quote at the first advance", async () => {
    const s = await sandboxSession(f);
    const q = (await quotes(f.testKey, { session_id: s.id, type: "firm" })).body.data[0];
    await select(f.testKey, s.id, q);
    const res = await advance(f.testKey, s.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().session.quote).toMatchObject({ quote_id: q.id, type: "firm", status: "USED" });
    const bound = await app.inject({ method: "GET", url: `/v1/sessions/${s.id}/quote`, headers: auth(f.testKey) });
    expect(bound.json()).toMatchObject({ status: "USED" });
    expect(bound.json().used_at).not.toBeNull();
    // Used: it can't be swapped for another.
    expect((await select(f.testKey, s.id, q)).body.error.code).toBe("quote_too_late");
  });

  it("refuses to use a firm quote that expired after it was selected", async () => {
    const s = await sandboxSession(f);
    const q = (await quotes(f.testKey, { session_id: s.id, type: "firm" })).body.data[0];
    await select(f.testKey, s.id, q);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(q.expires_at!) + 1);
    const res = await advance(f.testKey, s.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("quote_expired");
  });

  it("refuses to use a bound quote whose row was changed", async () => {
    const s = await sandboxSession(f);
    await select(f.testKey, s.id, (await quotes(f.testKey, { session_id: s.id })).body.data[0]);
    await db().sessionQuote.update({ where: { sessionId: s.id }, data: { buyAmount: "1000" } });
    const res = await advance(f.testKey, s.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("quote_altered");
  });

  it("refuses to use a bound quote moved to another session", async () => {
    const a = await sandboxSession(f);
    const b = await sandboxSession(f);
    await select(f.testKey, a.id, (await quotes(f.testKey, { session_id: a.id })).body.data[0]);
    await db().sessionQuote.update({ where: { sessionId: a.id }, data: { sessionId: b.id } });
    const res = await advance(f.testKey, b.id);
    expect(res.json().error.code).toBe("quote_altered");
  });
});

// ------------------------------------------------------------------ SEP-24

describe("passing the quote to an anchor's SEP-24 flow", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await makeProject();
  });

  /** A live SEP-24 deposit with testanchor (faked), its quote selected, and the wallet signed in. */
  async function depositWithQuote(over: Record<string, unknown> = {}) {
    const wallet = Keypair.random();
    const res = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: auth(f.liveKey),
      payload: { direction: "ON", provider: "ANCHOR", anchor_domain: ANCHOR_DOMAIN, wallet_address: wallet.publicKey(), asset: "USDC", fiat_currency: "USD", fiat_amount: 10, skip_preflight: true, ...over },
    });
    expect(res.statusCode).toBe(201);
    const session = res.json() as { id: string; next_action: { xdr: string; network_passphrase: string } };
    const q = (await quotes(f.liveKey, { session_id: session.id })).body.data[0];
    expect(q.type).toBe("indicative");
    expect((await select(f.liveKey, session.id, q)).status).toBe(200);
    return { wallet, session, q };
  }

  async function signIn(wallet: Keypair, session: { id: string; next_action: { xdr: string; network_passphrase: string } }) {
    const tx = TransactionBuilder.fromXDR(session.next_action.xdr, session.next_action.network_passphrase) as Transaction;
    tx.sign(wallet);
    return app.inject({ method: "POST", url: `/v1/sessions/${session.id}/anchor/auth`, headers: auth(f.liveKey), payload: { signed_xdr: tx.toXDR() } });
  }

  it("gets a firm quote at sign-in and passes its quote_id to the interactive deposit", async () => {
    const { wallet, session, q } = await depositWithQuote();
    const before = anchor.state.interactiveRequests.length;
    const res = await signIn(wallet, session);
    expect(res.statusCode).toBe(200);

    const firmRequest = anchor.state.quoteRequests.at(-1)!;
    expect(firmRequest).toEqual({ sell_asset: "iso4217:USD", buy_asset: USDC, sell_amount: "10", context: "sep24" });
    const sent = anchor.state.interactiveRequests[before];
    expect(sent.quote_id).toMatch(/^00000000-0000-4000-8000-/);
    expect(sent).toMatchObject({ asset_code: "USDC", amount: "10", source_asset: "iso4217:USD" });
    expect(anchor.state.quoteReads.at(-1)).toBe(sent.quote_id);

    expect(res.json().quote).toMatchObject({ quote_id: q.id, type: "firm", status: "USED", sep24_quote_id: sent.quote_id, note: null });
    const bound = (await app.inject({ method: "GET", url: `/v1/sessions/${session.id}/quote`, headers: auth(f.liveKey) })).json();
    expect(bound).toMatchObject({ type: "firm", status: "USED", provider_quote_id: sent.quote_id, sell_amount: "10", buy_amount: "8.8235", sep24: { quote_id: sent.quote_id, note: null } });
    expect(bound.expires_at).not.toBeNull();
  });

  it("passes the quote_id to an interactive withdraw, with the fiat it pays out as destination_asset", async () => {
    const { wallet, session, q } = await depositWithQuote({ direction: "OFF", fiat_amount: undefined, crypto_amount: 5 });
    expect(q).toMatchObject({ direction: "OFF", sell_asset: USDC, buy_asset: "iso4217:USD", sell_amount: "5" });
    const before = anchor.state.interactiveRequests.length;
    const res = await signIn(wallet, session);
    expect(res.statusCode).toBe(200);

    expect(anchor.state.quoteRequests.at(-1)).toEqual({ sell_asset: USDC, buy_asset: "iso4217:USD", sell_amount: "5", context: "sep24" });
    const sent = anchor.state.interactiveRequests[before];
    expect(sent).toMatchObject({ asset_code: "USDC", amount: "5", destination_asset: "iso4217:USD" });
    expect(sent.quote_id).toMatch(/^00000000-0000-4000-8000-/);
    expect(sent.source_asset).toBeUndefined();
    expect(res.json().quote).toMatchObject({ type: "firm", status: "USED", sep24_quote_id: sent.quote_id });
  });

  it("passes no quote_id, and says why, when the anchor's SEP-24 asset doesn't take quotes", async () => {
    const { wallet, session } = await depositWithQuote();
    const info = anchor.state.sep24Info;
    anchor.state.sep24Info = { ...info, deposit: { USDC: { enabled: true, quotes_supported: false } } };
    try {
      const before = anchor.state.interactiveRequests.length;
      const res = await signIn(wallet, session);
      expect(res.statusCode).toBe(200);
      expect(anchor.state.interactiveRequests[before].quote_id).toBeUndefined();
      expect(res.json().quote).toMatchObject({ sep24_quote_id: null, type: "indicative", status: "USED" });
      expect(res.json().quote.note).toMatch(/don't take quotes/);
    } finally {
      anchor.state.sep24Info = info;
    }
  });

  it("passes no quote_id when the anchor's firm quote doesn't match the selection", async () => {
    const { wallet, session } = await depositWithQuote();
    anchor.state.quote = (body) => ({ status: 201, body: { ...JSON.parse(JSON.stringify(body)), id: "moved", expires_at: new Date(Date.now() + 600_000).toISOString(), price: "1.02", sell_amount: "12", buy_amount: "10" } });
    try {
      const before = anchor.state.interactiveRequests.length;
      const res = await signIn(wallet, session);
      expect(anchor.state.interactiveRequests[before].quote_id).toBeUndefined();
      expect(res.json().quote.note).toMatch(/refused.*fiat_amount is 10; the quote has 12/);
    } finally {
      anchor.state.quote = null;
    }
  });

  it("passes no quote_id when the anchor's own copy of the firm quote differs", async () => {
    const { wallet, session } = await depositWithQuote();
    anchor.state.readBack = (_id, issued) => ({ status: 200, body: { ...issued, buy_amount: "8.5" } });
    try {
      const before = anchor.state.interactiveRequests.length;
      const res = await signIn(wallet, session);
      expect(res.statusCode).toBe(200);
      expect(anchor.state.interactiveRequests[before].quote_id).toBeUndefined();
      expect(res.json().quote).toMatchObject({ sep24_quote_id: null, type: "indicative", status: "USED" });
      expect(res.json().quote.note).toMatch(/copy of its firm quote differs in buy_amount/);
    } finally {
      anchor.state.readBack = null;
    }
  });

  it("passes no quote_id when the anchor can't find the firm quote it just gave", async () => {
    const { wallet, session } = await depositWithQuote();
    anchor.state.readBack = () => ({ status: 404, body: { error: "quote not found" } });
    try {
      const before = anchor.state.interactiveRequests.length;
      const res = await signIn(wallet, session);
      expect(anchor.state.interactiveRequests[before].quote_id).toBeUndefined();
      expect(res.json().quote.note).toMatch(/couldn't confirm its firm quote.*quote not found/);
    } finally {
      anchor.state.readBack = null;
    }
  });

  it("passes no quote_id when the anchor won't give a firm quote", async () => {
    const { wallet, session } = await depositWithQuote();
    anchor.state.quote = () => ({ status: 400, body: { error: "KYC required" } });
    try {
      const before = anchor.state.interactiveRequests.length;
      const res = await signIn(wallet, session);
      expect(res.statusCode).toBe(200);
      expect(anchor.state.interactiveRequests[before].quote_id).toBeUndefined();
      expect(res.json().quote.note).toMatch(/KYC required/);
    } finally {
      anchor.state.quote = null;
    }
  });

  /** A live deposit with a firm testanchor quote bound to it, as if Rampart had been given one already. */
  async function depositWithFirmQuote(id: string) {
    const wallet = Keypair.random();
    const res = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: auth(f.liveKey),
      payload: { direction: "ON", provider: "ANCHOR", anchor_domain: ANCHOR_DOMAIN, wallet_address: wallet.publicKey(), asset: "USDC", fiat_currency: "USD", fiat_amount: 10, skip_preflight: true },
    });
    const session = res.json() as { id: string; next_action: { xdr: string; network_passphrase: string } };
    const raw = {
      id,
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      price: "1.02",
      total_price: "1.1333333",
      sell_asset: "iso4217:USD",
      sell_amount: "10",
      buy_asset: USDC,
      buy_amount: "8.8235",
      fee: { total: "1.00", asset: "iso4217:USD" },
    };
    anchor.state.issued.set(id, raw);
    const signed = signQuote(fromSep38Quote(parseSep38Quote(raw), ANCHOR_DOMAIN), { projectId: f.project.id, livemode: true, sessionId: session.id }, new Date());
    const bound = await select(f.liveKey, session.id, signed);
    expect(bound.status).toBe(200);
    expect(bound.body).toMatchObject({ type: "firm", provider_quote_id: id });
    return { wallet, session };
  }

  it("passes a bound firm quote's id once the anchor confirms it, without asking for another", async () => {
    const { wallet, session } = await depositWithFirmQuote("bound-firm-ok");
    const [interactive, firmRequests] = [anchor.state.interactiveRequests.length, anchor.state.quoteRequests.length];
    const res = await signIn(wallet, session);
    expect(res.statusCode).toBe(200);
    expect(anchor.state.quoteRequests.length).toBe(firmRequests);
    expect(anchor.state.quoteReads.at(-1)).toBe("bound-firm-ok");
    expect(anchor.state.interactiveRequests[interactive]).toMatchObject({ quote_id: "bound-firm-ok", amount: "10", source_asset: "iso4217:USD" });
    expect(res.json().quote).toMatchObject({ type: "firm", status: "USED", sep24_quote_id: "bound-firm-ok", note: null });
  });

  it("passes no quote_id when the anchor's copy of a bound firm quote no longer fits the session", async () => {
    const { wallet, session } = await depositWithFirmQuote("bound-firm-moved");
    anchor.state.readBack = (_id, issued) => ({ status: 200, body: { ...issued, sell_amount: "12" } });
    try {
      const before = anchor.state.interactiveRequests.length;
      const res = await signIn(wallet, session);
      expect(res.statusCode).toBe(200);
      expect(anchor.state.interactiveRequests[before].quote_id).toBeUndefined();
      expect(res.json().quote.note).toMatch(/bound firm quote was refused.*fiat_amount is 10; the quote has 12/);
    } finally {
      anchor.state.readBack = null;
    }
  });

  it("starts the deposit as before when no quote was selected", async () => {
    const wallet = Keypair.random();
    const res = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: auth(f.liveKey),
      payload: { direction: "ON", provider: "ANCHOR", anchor_domain: ANCHOR_DOMAIN, wallet_address: wallet.publicKey(), crypto_amount: 5, skip_preflight: true },
    });
    const before = anchor.state.interactiveRequests.length;
    const authed = await signIn(wallet, res.json());
    expect(authed.json().quote).toBeNull();
    expect(anchor.state.interactiveRequests[before]).toMatchObject({ amount: "5" });
    expect(anchor.state.interactiveRequests[before].quote_id).toBeUndefined();
  });

  it("refuses an indicative quote turned firm after it was bound, before asking the anchor about the forged id", async () => {
    const { wallet, session } = await depositWithQuote();
    await db().sessionQuote.update({
      where: { sessionId: session.id },
      data: { type: "FIRM", providerQuoteId: "forged", expiresAt: new Date(Date.now() + 3600_000) },
    });
    const [reads, interactive] = [anchor.state.quoteReads.length, anchor.state.interactiveRequests.length];
    const res = await signIn(wallet, session);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("quote_altered");
    expect(anchor.state.quoteReads.length).toBe(reads);
    expect(anchor.state.interactiveRequests.length).toBe(interactive);
  });

  it("refuses to sign in with a quote altered since it was selected, before contacting the anchor", async () => {
    const { wallet, session } = await depositWithQuote();
    await db().sessionQuote.update({ where: { sessionId: session.id }, data: { sellAsset: "iso4217:CAD" } });
    const quotesBefore = anchor.state.quoteRequests.length;
    const res = await signIn(wallet, session);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("quote_altered");
    expect(anchor.state.quoteRequests.length).toBe(quotesBefore);
  });
});
