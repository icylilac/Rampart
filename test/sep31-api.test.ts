import { Keypair, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/app";
import { encrypt } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { newApiKey } from "../src/lib/keys";
import { receiverMemo } from "../src/providers/sep31";
import { ANCHOR_DOMAIN, fakeAnchor } from "./fake-anchor";

/**
 * SEP-31 cross-border payouts through the API: the wallet signs in to the
 * receiving anchor, the sender and receiver are registered with its SEP-12
 * server, the anchor opens the payout and the wallet signs the payment to
 * it. Same lifecycle, same verification and receipts as any off-ramp.
 */

const anchor = fakeAnchor();
let app: FastifyInstance;
let liveKey: string;
const auth = () => ({ authorization: `Bearer ${liveKey}` });

type Party = { role: string; customer_type: string; fields: { name: string; optional: boolean }[]; status: string | null; customer_id: string | null };
type Session = {
  id: string;
  status: string;
  provider_status: string | null;
  anchor_flow: string | null;
  failure_reason: string | null;
  payout: { destination_asset: string; sender_id: string | null; receiver_id: string | null; quote_id: string | null } | null;
  next_action: Record<string, unknown> & { type: string; xdr?: string; network_passphrase?: string; parties?: Party[] };
};

beforeAll(async () => {
  vi.stubGlobal("fetch", anchor.fetch);
  app = buildServer();
  const live = newApiKey("LIVE");
  await db().project.create({ data: { name: "SEP-31 project", webhookSecretEnc: encrypt("whsec_sep31"), apiKeys: { create: [{ mode: "LIVE", keyHash: live.hash, prefix: live.prefix }] } } });
  liveKey = live.key;
});

afterEach(() => {
  // The fake keys customers by type and memo only (every wallet's token is the same), so each test starts with none.
  anchor.state.customers.clear();
  anchor.state.sep31AfterPut = "ACCEPTED";
  anchor.state.sep31Create = null;
  anchor.state.sep31Transaction = null;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
});

async function payout(over: Record<string, unknown> = {}) {
  const wallet = Keypair.random();
  const res = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    headers: auth(),
    payload: {
      direction: "OFF",
      provider: "ANCHOR",
      anchor_domain: ANCHOR_DOMAIN,
      anchor_flow: "sep31",
      wallet_address: wallet.publicKey(),
      asset: "USDC",
      crypto_amount: 50,
      fiat_currency: "brl",
      skip_preflight: true,
      ...over,
    },
  });
  return { wallet, res, session: res.json() as Session };
}

async function signIn(wallet: Keypair, session: Session) {
  const tx = TransactionBuilder.fromXDR(session.next_action.xdr!, session.next_action.network_passphrase!) as Transaction;
  tx.sign(wallet);
  const res = await app.inject({ method: "POST", url: `/v1/sessions/${session.id}/anchor/auth`, headers: auth(), payload: { signed_xdr: tx.toXDR() } });
  return { status: res.statusCode, body: res.json() as Session };
}

const parties = (id: string, payload: unknown) => app.inject({ method: "POST", url: `/v1/sessions/${id}/anchor/parties`, headers: auth(), payload });

const sender = { first_name: "Ada", last_name: "Lovelace" };
const receiver = { first_name: "Grace", last_name: "Hopper", bank_account_number: "0001234-5" };

describe("creating a SEP-31 payout", () => {
  it("starts with a SEP-10 sign-in and shows where the payout goes", async () => {
    const { res, session } = await payout();
    expect(res.statusCode).toBe(201);
    expect(session.anchor_flow).toBe("sep31");
    expect(session.next_action.type).toBe("sign_sep10_challenge");
    expect(session.payout).toEqual({ destination_asset: "iso4217:BRL", sender_id: null, receiver_id: null, quote_id: null });
  });

  it("needs an off-ramp with a receiving currency", async () => {
    const on = await payout({ direction: "ON" });
    expect(on.res.statusCode).toBe(400);
    expect(on.res.json().error.code).toBe("sep31_requires_off");
    const noCurrency = await payout({ fiat_currency: undefined });
    expect(noCurrency.res.statusCode).toBe(400);
    expect(noCurrency.res.json().error.code).toBe("fiat_currency_required");
  });

  it("only takes customer ids for SEP-31", async () => {
    const { res } = await payout({ anchor_flow: "sep6", sender_id: "customer-1" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("parties_require_sep31");
  });
});

describe("the parties", () => {
  it("are asked for after sign-in, with the fields the anchor's SEP-12 server lists", async () => {
    const { wallet, session } = await payout();
    const { status, body } = await signIn(wallet, session);
    expect(status).toBe(200);
    expect(body.status).toBe("AWAITING_USER");
    expect(body.provider_status).toBe("customer_info_needed");
    expect(body.next_action.type).toBe("provide_parties");
    expect(body.next_action.parties!.map((p) => [p.role, p.customer_type])).toEqual([
      ["sender", "sep31-sender"],
      ["receiver", "sep31-receiver"],
    ]);
    expect(body.next_action.parties![1]!.fields.map((f) => f.name)).toEqual(["first_name", "last_name", "bank_account_number", "email_address"]);
  });

  it("go to SEP-12 (the receiver under its own memo), then the payout opens with the payment to sign", async () => {
    const { wallet, session } = await payout();
    await signIn(wallet, session);
    const res = await parties(session.id, { sender, receiver });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Session;

    const puts = anchor.state.customerPuts.slice(-2);
    expect(puts[0]).toMatchObject({ type: "sep31-sender", ...sender });
    expect(puts[0]).not.toHaveProperty("memo");
    expect(puts[1]).toMatchObject({ type: "sep31-receiver", memo: receiverMemo(session.id), memo_type: "id", ...receiver });

    expect(anchor.state.sep31Requests.at(-1)).toMatchObject({
      amount: "50",
      asset_code: "USDC",
      destination_asset: "iso4217:BRL",
      sender_id: body.payout!.sender_id,
      receiver_id: body.payout!.receiver_id,
    });
    expect(body.status).toBe("AWAITING_PAYMENT");
    expect(body.provider_status).toBe("pending_sender");
    expect(body.next_action).toMatchObject({ type: "sign_payment", destination: anchor.state.sep31Account, amount: "50", memo: "271828", memo_type: "id" });

    // The fields went to the anchor; Rampart kept only the ids.
    const row = await db().rampSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(row.providerRef).toMatch(/^sep31-/);
    expect(JSON.stringify(row)).not.toContain("Hopper");
    expect(JSON.stringify(row)).not.toContain("0001234-5");
  });

  it("can come one at a time, and only the ones still missing are asked for", async () => {
    const { wallet, session } = await payout();
    await signIn(wallet, session);
    const first = (await parties(session.id, { sender })).json() as Session;
    expect(first.next_action.type).toBe("provide_parties");
    expect(first.next_action.parties!.map((p) => p.role)).toEqual(["receiver"]);
    const refused = await parties(session.id, { sender });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.code).toBe("party_not_needed");
    const done = (await parties(session.id, { receiver })).json() as Session;
    expect(done.next_action.type).toBe("sign_payment");
  });

  it("are skipped when the anchor already knows them by id", async () => {
    const first = await payout();
    await signIn(first.wallet, first.session);
    const known = ((await parties(first.session.id, { sender, receiver })).json() as Session).payout!;

    const again = await payout({ sender_id: known.sender_id, receiver_id: known.receiver_id });
    const { body } = await signIn(again.wallet, again.session);
    expect(body.next_action.type).toBe("sign_payment");
    expect(anchor.state.sep31Requests.at(-1)).toMatchObject({ sender_id: known.sender_id, receiver_id: known.receiver_id });
  });

  it("wait while the anchor reviews them, and the payout opens on refresh once accepted", async () => {
    anchor.state.sep31AfterPut = "PROCESSING";
    const { wallet, session } = await payout();
    await signIn(wallet, session);
    const waiting = (await parties(session.id, { sender, receiver })).json() as Session;
    expect(waiting.provider_status).toBe("customer_info_pending");
    expect(waiting.next_action.parties!.every((p) => p.status === "PROCESSING")).toBe(true);

    for (const c of anchor.state.customers.values()) c.status = "ACCEPTED";
    const res = await app.inject({ method: "POST", url: `/v1/sessions/${session.id}/refresh`, headers: auth() });
    expect((res.json() as Session).next_action.type).toBe("sign_payment");
  });

  it("fail the session when the anchor rejects one", async () => {
    anchor.state.sep31AfterPut = "REJECTED";
    const { wallet, session } = await payout();
    await signIn(wallet, session);
    const body = (await parties(session.id, { sender, receiver })).json() as Session;
    expect(body.status).toBe("FAILED");
    expect(body.failure_reason).toBe(`${ANCHOR_DOMAIN} refused the sender: Sanctions match`);
  });

  it("are refused when the session isn't waiting for them, or when none are given", async () => {
    const { session } = await payout();
    const early = await parties(session.id, { sender });
    expect(early.statusCode).toBe(400);
    expect(early.json().error.code).toBe("no_pending_parties");
    const empty = await parties(session.id, {});
    expect(empty.statusCode).toBe(400);
  });
});

describe("following the payout", () => {
  async function opened() {
    const { wallet, session } = await payout();
    await signIn(wallet, session);
    await parties(session.id, { sender, receiver });
    return session;
  }
  const refresh = async (id: string) => (await app.inject({ method: "POST", url: `/v1/sessions/${id}/refresh`, headers: auth() })).json() as Session;

  it("moves with the anchor's status: paying the receiver, then completed", async () => {
    const session = await opened();
    anchor.state.sep31Transaction = (id) => ({ id, status: "pending_receiver", amount_in: "50", amount_out: "268.40", stellar_transaction_id: "ab".repeat(32) });
    let s = await refresh(session.id);
    expect(s.status).toBe("PROCESSING");
    expect(s.next_action.type).toBe("none");
    anchor.state.sep31Transaction = (id) => ({ id, status: "completed", amount_in: "50", amount_out: "268.40", stellar_transaction_id: "ab".repeat(32) });
    s = await refresh(session.id);
    expect(s.status).toBe("COMPLETED");
  });

  it("asks for the parties again when the anchor wants their information updated", async () => {
    const session = await opened();
    for (const c of anchor.state.customers.values()) if (c.type === "sep31-receiver") c.status = "NEEDS_INFO";
    anchor.state.sep31Transaction = (id) => ({ id, status: "pending_customer_info_update" });
    const s = await refresh(session.id);
    expect(s.status).toBe("AWAITING_USER");
    expect(s.provider_status).toBe("pending_customer_info_update");
    expect(s.next_action.parties!.map((p) => p.role)).toEqual(["receiver"]);
  });

  it("reports the anchor's message when the payout fails", async () => {
    const session = await opened();
    anchor.state.sep31Transaction = (id) => ({ id, status: "error", status_message: "Receiver's bank refused the transfer" });
    const s = await refresh(session.id);
    expect(s.status).toBe("FAILED");
    expect(s.failure_reason).toBe("Receiver's bank refused the transfer");
  });

  it("builds the payment from GET /transactions/:id when POST /transactions gives no account", async () => {
    anchor.state.sep31Create = () => ({ status: 201, body: { id: "sep31-late" } });
    const { wallet, session } = await payout();
    await signIn(wallet, session);
    const opened = (await parties(session.id, { sender, receiver })).json() as Session;
    expect(opened.status).toBe("AWAITING_PAYMENT");
    expect(opened.next_action.type).toBe("none");
    const s = await refresh(session.id);
    expect(s.next_action).toMatchObject({ type: "sign_payment", destination: anchor.state.sep31Account, memo: "271828" });
  });
});

describe("the anchor's limits", () => {
  it("refuse a payout outside them at sign-in", async () => {
    const { wallet, session } = await payout({ crypto_amount: 5000 });
    const { status, body } = await signIn(wallet, session);
    expect(status).toBe(400);
    expect((body as unknown as { error: { code: string; message: string } }).error).toMatchObject({ code: "anchor_amount_refused", message: `${ANCHOR_DOMAIN} takes at most 1000 per payout.` });
  });
});

describe("a bound quote", () => {
  it("is made firm with context sep31 at sign-in and its quote_id opens the payout", async () => {
    const { wallet, session } = await payout({ fiat_currency: "USD", crypto_amount: 5 });
    const listed = await app.inject({ method: "GET", url: `/v1/quotes?${new URLSearchParams({ session_id: session.id })}`, headers: auth() });
    expect(listed.statusCode).toBe(200);
    const q = (listed.json() as { data: { id: string; sell_amount: string }[] }).data[0]!;
    const selected = await app.inject({ method: "POST", url: `/v1/sessions/${session.id}/quote`, headers: auth(), payload: { quote: q } });
    expect(selected.statusCode).toBe(200);

    const { body } = await signIn(wallet, session);
    expect(anchor.state.quoteRequests.at(-1)).toMatchObject({ sell_amount: "5", buy_asset: "iso4217:USD", context: "sep31" });
    const done = (await parties(session.id, { sender, receiver })).json() as Session;
    const sent = anchor.state.sep31Requests.at(-1)!;
    expect(sent.quote_id).toMatch(/^00000000-0000-4000-8000-/);
    expect(sent).toMatchObject({ amount: "5", destination_asset: "iso4217:USD" });
    expect(done.payout!.quote_id).toBe(sent.quote_id);
    expect((body as unknown as { quote: { status: string; sep24_quote_id: string } }).quote).toMatchObject({ status: "USED", sep24_quote_id: sent.quote_id });
  });
});

describe("paying the anchor", () => {
  it("refuses a signed payment that doesn't match the anchor's account, amount or memo", async () => {
    const { wallet, session } = await payout();
    await signIn(wallet, session);
    const open = (await parties(session.id, { sender, receiver })).json() as Session;
    const { Account, Asset, Memo, Networks, Operation, TransactionBuilder: Builder } = await import("@stellar/stellar-sdk");
    const usdc = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
    const wrong = new Builder(new Account(wallet.publicKey(), "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.payment({ destination: open.next_action.destination as string, asset: usdc, amount: "50" }))
      .addMemo(Memo.id("1"))
      .setTimeout(600)
      .build();
    wrong.sign(wallet);
    const res = await app.inject({ method: "POST", url: `/v1/sessions/${session.id}/transactions`, headers: auth(), payload: { signed_xdr: wrong.toXDR() } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("payment_mismatch");
    expect(JSON.stringify(res.json().error.details)).toContain("memo is 1, expected 271828");
  });
});

describe("GET /v1/payouts/corridors", () => {
  it("lists what an anchor pays out: assets, limits, quotes, party types and currencies", async () => {
    const res = await app.inject({ method: "GET", url: `/v1/payouts/corridors?anchor_domain=${ANCHOR_DOMAIN}`, headers: auth() });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: Record<string, unknown>[]; errors: unknown[] };
    expect(body.errors).toEqual([]);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      object: "payout_corridor",
      anchor_domain: ANCHOR_DOMAIN,
      asset: "USDC",
      enabled: true,
      min_amount: 0.1,
      max_amount: 1000,
      quotes_supported: true,
      sender_types: ["sep31-sender"],
      receiver_types: ["sep31-receiver"],
    });
    expect(body.data[0]!.fiat_currencies).toContain("USD");
  });

  it("reports an anchor that isn't allowed as an error, not a failure", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/payouts/corridors?anchor_domain=evil.example", headers: auth() });
    expect(res.statusCode).toBe(200);
    expect(res.json().errors).toEqual([expect.objectContaining({ anchor_domain: "evil.example", code: "anchor_not_allowed" })]);
  });

  it("needs an API key", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/payouts/corridors" });
    expect(res.statusCode).toBe(401);
  });
});

describe("test mode", () => {
  it("runs a SEP-31 payout on the sandbox, with the same checks", async () => {
    const test = newApiKey("TEST");
    await db().project.create({ data: { name: "SEP-31 sandbox", webhookSecretEnc: encrypt("whsec_sep31_test"), apiKeys: { create: [{ mode: "TEST", keyHash: test.hash, prefix: test.prefix }] } } });
    const create = (over: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: "/v1/sessions",
        headers: { authorization: `Bearer ${test.key}` },
        payload: { direction: "OFF", provider: "ANCHOR", anchor_flow: "sep31", wallet_address: Keypair.random().publicKey(), crypto_amount: 10, fiat_currency: "BRL", ...over },
      });
    const ok = await create({});
    expect(ok.statusCode).toBe(201);
    expect(ok.json().provider).toBe("SANDBOX");
    expect((await create({ direction: "ON" })).json().error.code).toBe("sep31_requires_off");
  });
});
