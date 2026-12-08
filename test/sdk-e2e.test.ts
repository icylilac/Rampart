import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RampRunner } from "../packages/sdk/src/browser";
import { RampartError, Rampart, selectBestQuote } from "../packages/sdk/src/index";
import { buildServer } from "../src/app";
import { deliverDue } from "../src/engine/outbound";
import { encrypt } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { newApiKey } from "../src/lib/keys";

/** The SDK against the real server over HTTP, in test mode. */
let app: FastifyInstance;
let baseUrl: string;
let ramp: Rampart;
const webhookSecret = "whsec_e2e_secret";

beforeAll(async () => {
  app = buildServer();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
  const test = newApiKey("TEST");
  await db().project.create({
    data: {
      name: "SDK e2e",
      webhookUrl: "https://project.example/e2e",
      webhookSecretEnc: encrypt(webhookSecret),
      apiKeys: { create: [{ mode: "TEST", keyHash: test.hash, prefix: test.prefix }] },
    },
  });
  ramp = new Rampart(test.key, { baseUrl });
});

afterAll(async () => {
  await app.close();
});

describe("SDK end to end (test mode)", () => {
  it("off-ramp: the browser runner signs the payment and follows it to COMPLETED", async () => {
    const wallet = Keypair.random();
    const created = await ramp.sessions.create({
      direction: "OFF",
      wallet_address: wallet.publicKey(),
      asset: "USDC",
      crypto_amount: "12.5",
      external_reference: `e2e-${Date.now()}`,
    });
    expect(created.provider).toBe("SANDBOX");
    expect(created.client_secret).toBeDefined();

    const statuses: string[] = [];
    const runner = new RampRunner({
      sessionId: created.id,
      clientSecret: created.client_secret!,
      baseUrl,
      pollIntervalMs: 50,
      openUrl: () => {}, // the sandbox checkout page; nothing to do in a test
      // A real wallet signature, as Freighter or Stellar Wallets Kit would produce.
      signTransaction: async (xdr, { networkPassphrase }) => {
        const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
        tx.sign(wallet);
        return tx.toXDR();
      },
      onUpdate: (s) => statuses.push(s.status),
    });
    const done = runner.start();

    // Drive the scenario forward instead of waiting for real time.
    for (let i = 0; i < 40; i++) {
      const r = await ramp.sandbox.advance(created.id);
      if (r.session.status === "COMPLETED") break;
      await new Promise((res) => setTimeout(res, 60));
    }
    const final = await done;
    expect(final.status).toBe("COMPLETED");

    // The runner stops at COMPLETED; the on-chain check is saved just after
    // (onchain_verified is null until then), so wait for it.
    let checked = final;
    for (let i = 0; i < 40 && checked.onchain_verified === null; i++) {
      await new Promise((res) => setTimeout(res, 50));
      checked = await ramp.sessions.retrieve(created.id);
    }
    expect(checked.onchain_verified).toBe(true);
    expect(statuses).toContain("AWAITING_PAYMENT");
    expect(statuses).toContain("PROCESSING");

    const events = await ramp.sessions.events(created.id);
    expect(events.status_changes.map((c) => c.to)).toEqual(["AWAITING_USER", "AWAITING_PAYMENT", "PROCESSING", "COMPLETED"]);
  });

  it("quotes: finds a pair, gets the same firm sandbox quote twice, selects it and sees it used", async () => {
    const pairs = await ramp.quotes.pairs();
    const pair = pairs.data.find((p) => p.direction === "ON" && p.asset === "USDC" && p.fiat_currency === "USD")!;
    expect(pair).toMatchObject({ provider: "SANDBOX", quote_id_supported: true });

    const session = await ramp.sessions.create({
      direction: pair.direction,
      wallet_address: Keypair.random().publicKey(),
      asset: pair.asset,
      fiat_currency: pair.fiat_currency,
      fiat_amount: "25",
    });
    const [a, b] = [await ramp.quotes.list({ session_id: session.id, type: "firm" }), await ramp.quotes.list({ session_id: session.id, type: "firm" })];
    const [qa, qb] = [a.data[0], b.data[0]];
    // Deterministic, unless the two asks straddle the sandbox's 5-minute window.
    if (qa.expires_at === qb.expires_at) expect(qb.provider_quote_id).toBe(qa.provider_quote_id);
    expect(qa).toMatchObject({ provider: "SANDBOX", type: "firm", sell_asset: pair.sell_asset, buy_asset: pair.buy_asset, sell_amount: "25", buy_amount: "24.25" });
    expect(qa.fee).toMatchObject({ total: "0.75", asset: "iso4217:USD" });

    const { quote, selected } = await selectBestQuote(ramp, session, { type: "firm" });
    expect(selected).toMatchObject({ quote_id: quote.id, type: "firm", status: "SELECTED", provider_quote_id: quote.provider_quote_id, expires_at: quote.expires_at });

    const advanced = await ramp.sandbox.advance(session.id);
    expect(advanced.session.quote).toMatchObject({ quote_id: quote.id, status: "USED" });
    expect((await ramp.sessions.quote(session.id)).status).toBe("USED");
  });

  it("webhooks the service sends verify with the SDK", async () => {
    const received: { body: string; sig: string }[] = [];
    // Other test files' projects share this database; check only this project's deliveries.
    await deliverDue(200, async (url, init) => {
      if (url !== "https://project.example/e2e") return new Response(null, { status: 204 });
      received.push({ body: String(init?.body), sig: String((init?.headers as Record<string, string>)["Rampart-Signature"]) });
      return new Response(null, { status: 204 });
    }, new Date(), async () => ["203.0.113.7"]);
    expect(received.length).toBeGreaterThan(0);
    for (const r of received) {
      const event = Rampart.webhooks.constructEvent(r.body, r.sig, webhookSecret);
      expect(event.type).toBe("ramp_session.updated");
      expect(event.livemode).toBe(false);
    }
  });

  it("API errors arrive as RampartError with the API's code", async () => {
    const err = await ramp.sessions.create({ direction: "ON", wallet_address: "nope", fiat_amount: 5 }).catch((e) => e);
    expect(err).toBeInstanceOf(RampartError);
    expect(err.code).toBe("invalid_wallet");
    const all: string[] = [];
    for await (const s of ramp.sessions.listAll({ limit: 1 })) all.push(s.id);
    expect(all.length).toBeGreaterThanOrEqual(1);
  });
});
