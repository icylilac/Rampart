import { Keypair, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/app";
import { encrypt } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { newApiKey } from "../src/lib/keys";
import { ANCHOR_DOMAIN, fakeAnchor } from "./fake-anchor";

/**
 * SEP-6 anchors through the API: no popup. After the wallet signs in, a
 * deposit gets bank instructions and a withdrawal the payment to sign; an
 * anchor that wants KYC first gets the customer's fields through Rampart.
 */

const anchor = fakeAnchor();
let app: FastifyInstance;
let liveKey: string;
const auth = () => ({ authorization: `Bearer ${liveKey}` });

type Session = {
  id: string;
  status: string;
  provider_status: string | null;
  anchor_flow: string | null;
  failure_reason: string | null;
  next_action: Record<string, unknown> & { type: string; xdr?: string; network_passphrase?: string };
};

beforeAll(async () => {
  vi.stubGlobal("fetch", anchor.fetch);
  app = buildServer();
  const live = newApiKey("LIVE");
  await db().project.create({ data: { name: "SEP-6 project", webhookSecretEnc: encrypt("whsec_sep6"), apiKeys: { create: [{ mode: "LIVE", keyHash: live.hash, prefix: live.prefix }] } } });
  liveKey = live.key;
});

afterEach(() => {
  anchor.state.kyc = "accepted";
  anchor.state.kycAfterPut = "accepted";
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
});

async function sep6Session(over: Record<string, unknown> = {}) {
  const wallet = Keypair.random();
  const res = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    headers: auth(),
    payload: { direction: "ON", provider: "ANCHOR", anchor_domain: ANCHOR_DOMAIN, anchor_flow: "sep6", wallet_address: wallet.publicKey(), asset: "USDC", crypto_amount: 25, skip_preflight: true, ...over },
  });
  expect(res.statusCode).toBe(201);
  return { wallet, session: res.json() as Session };
}

async function signIn(wallet: Keypair, session: Session) {
  const tx = TransactionBuilder.fromXDR(session.next_action.xdr!, session.next_action.network_passphrase!) as Transaction;
  tx.sign(wallet);
  const res = await app.inject({ method: "POST", url: `/v1/sessions/${session.id}/anchor/auth`, headers: auth(), payload: { signed_xdr: tx.toXDR() } });
  return { status: res.statusCode, body: res.json() as Session };
}

describe("SEP-6 deposits", () => {
  it("start with a SEP-10 sign-in, like SEP-24, and say which flow they use", async () => {
    const { session } = await sep6Session();
    expect(session.anchor_flow).toBe("sep6");
    expect(session.next_action.type).toBe("sign_sep10_challenge");
  });

  it("answer the sign-in with the anchor's deposit instructions, not a popup", async () => {
    const { wallet, session } = await sep6Session();
    const before = anchor.state.sep6Requests.length;
    const { status, body } = await signIn(wallet, session);
    expect(status).toBe(200);
    expect(anchor.state.sep6Requests[before]).toEqual({
      kind: "deposit",
      query: { asset_code: "USDC", account: wallet.publicKey(), lang: "en", amount: "25", claimable_balance_supported: "true" },
    });
    expect(body.status).toBe("AWAITING_PAYMENT");
    expect(body.next_action).toEqual({
      type: "deposit_instructions",
      instructions: [
        { key: "organization.bank_number", value: "121122676", description: "US bank routing number" },
        { key: "organization.bank_account_number", value: "13719713158835300", description: "US bank account number" },
      ],
      how: "Make a payment to Bank: 121122676 Account: 13719713158835300",
      eta_seconds: 3600,
      message: "Use the transaction id as the reference.",
    });
    const row = await db().rampSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(row.providerRef).toMatch(/^sep6-deposit-/);
  });

  it("poll the SEP-6 server for the transaction", async () => {
    const { wallet, session } = await sep6Session();
    await signIn(wallet, session);
    anchor.state.sep6Transaction = (id) => ({ id, kind: "deposit", status: "pending_anchor", amount_out: "25" });
    try {
      const res = await app.inject({ method: "POST", url: `/v1/sessions/${session.id}/refresh`, headers: auth() });
      expect(res.statusCode).toBe(200);
      expect((res.json() as Session).status).toBe("PROCESSING");
    } finally {
      anchor.state.sep6Transaction = null;
    }
  });
});

describe("SEP-6 KYC", () => {
  it("asks for the anchor's fields, passes them to SEP-12, then starts the deposit", async () => {
    anchor.state.kyc = "needed";
    const { wallet, session } = await sep6Session();
    const signed = await signIn(wallet, session);
    expect(signed.body.status).toBe("AWAITING_USER");
    expect(signed.body.provider_status).toBe("customer_info_needed");
    expect(signed.body.next_action).toEqual({ type: "provide_customer_info", fields: ["first_name", "last_name", "email_address"], status: null, more_info_url: null });

    const res = await app.inject({
      method: "POST",
      url: `/v1/sessions/${session.id}/anchor/customer`,
      headers: auth(),
      payload: { fields: { first_name: "Ada", last_name: "Lovelace", email_address: "ada@example.com" } },
    });
    expect(res.statusCode).toBe(200);
    expect(anchor.state.customerPuts.at(-1)).toEqual({ account: wallet.publicKey(), first_name: "Ada", last_name: "Lovelace", email_address: "ada@example.com" });
    expect((res.json() as Session).next_action.type).toBe("deposit_instructions");
    // Passed through, never kept.
    const row = await db().rampSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(JSON.stringify(row)).not.toContain("Lovelace");
  });

  it("waits while the anchor reviews, and asks again on refresh", async () => {
    anchor.state.kyc = "needed";
    anchor.state.kycAfterPut = "pending";
    const { wallet, session } = await sep6Session();
    await signIn(wallet, session);
    const sent = await app.inject({ method: "POST", url: `/v1/sessions/${session.id}/anchor/customer`, headers: auth(), payload: { fields: { first_name: "Ada" } } });
    expect((sent.json() as Session).next_action).toMatchObject({ type: "provide_customer_info", status: "pending", more_info_url: `https://${ANCHOR_DOMAIN}/kyc-status` });

    anchor.state.kyc = "accepted";
    const res = await app.inject({ method: "POST", url: `/v1/sessions/${session.id}/refresh`, headers: auth() });
    expect((res.json() as Session).next_action.type).toBe("deposit_instructions");
  });

  it("fails the session when the anchor refuses the customer", async () => {
    anchor.state.kyc = "denied";
    const { wallet, session } = await sep6Session();
    const { body } = await signIn(wallet, session);
    expect(body.status).toBe("FAILED");
    expect(body.failure_reason).toMatch(/refused the customer's KYC/);
  });

  it("refuses customer fields when none are asked for, and field names that aren't SEP-9's", async () => {
    const { wallet, session } = await sep6Session();
    await signIn(wallet, session);
    const notWaiting = await app.inject({ method: "POST", url: `/v1/sessions/${session.id}/anchor/customer`, headers: auth(), payload: { fields: { first_name: "Ada" } } });
    expect(notWaiting.statusCode).toBe(400);
    expect(notWaiting.json().error.code).toBe("no_pending_customer_info");
    const badName = await app.inject({ method: "POST", url: `/v1/sessions/${session.id}/anchor/customer`, headers: auth(), payload: { fields: { "First Name": "Ada" } } });
    expect(badName.statusCode).toBe(400);
  });
});

describe("SEP-6 withdrawals", () => {
  it("answer the sign-in with the payment to sign, to the anchor's account and memo", async () => {
    const { wallet, session } = await sep6Session({ direction: "OFF", fiat_currency: "USD", crypto_amount: 30 });
    const { body } = await signIn(wallet, session);
    expect(anchor.state.sep6Requests.at(-1)).toMatchObject({ kind: "withdraw", query: { type: "bank_account", amount: "30" } });
    expect(body.status).toBe("AWAITING_PAYMENT");
    expect(body.next_action).toMatchObject({ type: "sign_payment", destination: anchor.state.withdrawAccount, amount: "30", memo: "48151623", memo_type: "id" });
  });
});

describe("anchor_flow", () => {
  it("is only for anchors", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: auth(),
      payload: { direction: "ON", provider: "STRIPE", anchor_flow: "sep6", wallet_address: Keypair.random().publicKey(), fiat_amount: 10, skip_preflight: true },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("anchor_flow_requires_anchor");
  });

  it("defaults to sep24 for anchors", async () => {
    const { session } = await sep6Session({ anchor_flow: undefined });
    expect(session.anchor_flow).toBe("sep24");
  });
});

type Quoted = Session & { quote?: { status: string; type: string; sep24_quote_id: string | null; note: string | null } };

/** Lists the session's quotes, binds the anchor's, and returns it. */
async function bindAnchorQuote(sessionId: string) {
  const listed = await app.inject({ method: "GET", url: `/v1/quotes?${new URLSearchParams({ session_id: sessionId })}`, headers: auth() });
  expect(listed.statusCode).toBe(200);
  const q = (listed.json() as { data: { id: string; provider: string; sell_amount: string; buy_amount: string }[] }).data.find((x) => x.provider === "ANCHOR")!;
  expect(q).toBeDefined();
  const selected = await app.inject({ method: "POST", url: `/v1/sessions/${sessionId}/quote`, headers: auth(), payload: { quote: q } });
  expect(selected.statusCode).toBe(200);
  return q;
}

describe("SEP-6 with a bound quote", () => {
  it("makes the quote firm with context sep6 and sends it to deposit-exchange", async () => {
    const { wallet, session } = await sep6Session({ fiat_currency: "USD" });
    await bindAnchorQuote(session.id);
    const { status, body } = await signIn(wallet, session);
    expect(status).toBe(200);

    const asked = anchor.state.quoteRequests.at(-1)!;
    expect(asked).toMatchObject({ sell_asset: "iso4217:USD", buy_amount: "25", context: "sep6" });
    const firm = [...anchor.state.issued.values()].at(-1)!;
    const sent = anchor.state.sep6Requests.at(-1)!;
    // SEP-6: amount is in the source asset and equals the quote's sell_amount (written canonically).
    expect(Number(sent.query.amount)).toBe(Number(firm.sell_amount));
    expect(sent).toEqual({
      kind: "deposit-exchange",
      query: {
        source_asset: "iso4217:USD",
        destination_asset: "USDC",
        amount: sent.query.amount,
        quote_id: firm.id,
        account: wallet.publicKey(),
        lang: "en",
        claimable_balance_supported: "true",
      },
    });
    expect(body.status).toBe("AWAITING_PAYMENT");
    expect(body.next_action.type).toBe("deposit_instructions");
    expect((body as Quoted).quote).toMatchObject({ status: "USED", type: "firm", sep24_quote_id: firm.id, note: null });
  });

  it("checks the firm quote against the anchor's copy before sending it", async () => {
    const { wallet, session } = await sep6Session({ fiat_currency: "USD" });
    await bindAnchorQuote(session.id);
    const reads = anchor.state.quoteReads.length;
    await signIn(wallet, session);
    const firm = [...anchor.state.issued.values()].at(-1)!;
    expect(anchor.state.quoteReads.slice(reads)).toContain(firm.id);
  });
});

describe("SEP-6 with a bound quote, beyond the deposit", () => {
  it("sends a withdrawal's quote to withdraw-exchange, and the wallet pays the quote's sell_amount", async () => {
    const { wallet, session } = await sep6Session({ direction: "OFF", fiat_currency: "USD", crypto_amount: 30 });
    await bindAnchorQuote(session.id);
    const { body } = await signIn(wallet, session);
    const firm = [...anchor.state.issued.values()].at(-1)!;
    expect(anchor.state.quoteRequests.at(-1)).toMatchObject({ sell_asset: "stellar:USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5", sell_amount: "30", buy_asset: "iso4217:USD", context: "sep6" });
    expect(anchor.state.sep6Requests.at(-1)).toMatchObject({
      kind: "withdraw-exchange",
      query: { source_asset: "USDC", destination_asset: "iso4217:USD", amount: "30", quote_id: firm.id, type: "bank_account" },
    });
    expect(body.next_action).toMatchObject({ type: "sign_payment", destination: anchor.state.withdrawAccount, amount: "30", memo: "48151623" });
  });

  it("sends the same quote again once the anchor has the customer's KYC", async () => {
    anchor.state.kyc = "needed";
    const { wallet, session } = await sep6Session({ fiat_currency: "USD" });
    await bindAnchorQuote(session.id);
    const signed = await signIn(wallet, session);
    expect(signed.body.next_action.type).toBe("provide_customer_info");
    const firstAsk = anchor.state.sep6Requests.at(-1)!;
    expect(firstAsk.kind).toBe("deposit-exchange");
    const issued = anchor.state.quotesIssued;

    const res = await app.inject({ method: "POST", url: `/v1/sessions/${session.id}/anchor/customer`, headers: auth(), payload: { fields: { first_name: "Ada" } } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as Session).next_action.type).toBe("deposit_instructions");
    expect(anchor.state.sep6Requests.at(-1)).toEqual(firstAsk);
    expect(anchor.state.quotesIssued).toBe(issued);
  });

  it("stops the ramp when the quote expired while the anchor waited for KYC", async () => {
    anchor.state.kyc = "needed";
    const { wallet, session } = await sep6Session({ fiat_currency: "USD" });
    await bindAnchorQuote(session.id);
    await signIn(wallet, session);
    const row = await db().rampSession.findUniqueOrThrow({ where: { id: session.id } });
    const meta = row.metadata as { sep6Exchange: { expiresAt: string; quoteId: string } };
    meta.sep6Exchange.expiresAt = new Date(Date.now() - 1000).toISOString();
    await db().rampSession.update({ where: { id: session.id }, data: { metadata: meta } });

    const asked = anchor.state.sep6Requests.length;
    const res = await app.inject({ method: "POST", url: `/v1/sessions/${session.id}/anchor/customer`, headers: auth(), payload: { fields: { first_name: "Ada" } } });
    expect(res.statusCode).toBe(200);
    const done = res.json() as Session;
    expect(done.status).toBe("FAILED");
    expect(done.provider_status).toBe("quote_expired");
    expect(done.failure_reason).toContain(meta.sep6Exchange.quoteId);
    // The deposit wasn't asked for without the quote.
    expect(anchor.state.sep6Requests.length).toBe(asked);
  });

  it("falls back to the plain deposit, and says why, when the anchor's SEP-6 /info offers no deposit-exchange", async () => {
    const info = anchor.state.sep6Info;
    anchor.state.sep6Info = { ...info, "deposit-exchange": {} };
    try {
      const { wallet, session } = await sep6Session({ fiat_currency: "USD" });
      await bindAnchorQuote(session.id);
      const { body } = await signIn(wallet, session);
      expect(anchor.state.sep6Requests.at(-1)!.kind).toBe("deposit");
      expect((body as Quoted).quote).toMatchObject({
        status: "USED",
        sep24_quote_id: null,
        note: `${ANCHOR_DOMAIN}'s SEP-6 /info doesn't offer USDC for deposit-exchange, so a quote can't be sent.`,
      });
    } finally {
      anchor.state.sep6Info = info;
    }
  });

  it("refuses to pass on a firm quote the anchor's copy disagrees with", async () => {
    anchor.state.readBack = (_id, issued) => ({ status: 200, body: { ...issued, sell_amount: "999" } });
    try {
      const { wallet, session } = await sep6Session({ fiat_currency: "USD" });
      await bindAnchorQuote(session.id);
      const { body } = await signIn(wallet, session);
      expect(anchor.state.sep6Requests.at(-1)!.kind).toBe("deposit");
      expect((body as Quoted).quote?.note).toMatch(/copy of its firm quote differs in .*sell_amount/);
    } finally {
      anchor.state.readBack = null;
    }
  });
});
