import { Keypair, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Rampart, RampartError, selectBestQuote, type RampSession } from "../packages/sdk/src/index";
import { buildServer } from "../src/app";
import { withSecrets } from "../src/engine/sessions";
import { encrypt } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { newApiKey } from "../src/lib/keys";
import { AnchorProvider } from "../src/providers/anchor";
import { usdc } from "../src/stellar/network";

/**
 * Quotes from testanchor.stellar.org, end to end on the real testnet:
 *
 *   RAMPART_TESTNET=1 pnpm test test/testnet-quotes.test.ts
 *
 * Rampart asks the anchor's SEP-38 server for an indicative price, the
 * project selects it for a SEP-24 deposit session, and when the wallet
 * (funded by Friendbot) signs in, Rampart gets a firm quote and passes its
 * quote_id into the anchor's interactive deposit. The anchor's own record of
 * the deposit then carries that quote_id (Rampart reads the firm quote back
 * with GET /quote/:id before passing it). Then the refusals, with real quotes.
 *
 * Off by default: it needs the network, Friendbot and the test anchor.
 */
const enabled = process.env.RAMPART_TESTNET === "1";
const ANCHOR = "testanchor.stellar.org";
const USDC = `stellar:USDC:${usdc().issuer}`;

async function friendbot(account: string) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${account}`);
  if (!res.ok) throw new Error(`Friendbot could not fund ${account} (HTTP ${res.status})`);
}

const sign = (xdr: string, passphrase: string, key: Keypair) => {
  const tx = TransactionBuilder.fromXDR(xdr, passphrase) as Transaction;
  tx.sign(key);
  return tx.toXDR();
};

describe.runIf(enabled)("quotes from testanchor.stellar.org", () => {
  let app: FastifyInstance;
  let ramp: Rampart;

  beforeAll(async () => {
    app = buildServer();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    const live = newApiKey("LIVE");
    await db().project.create({
      data: { name: "Testnet quotes", webhookSecretEnc: encrypt("whsec_testnet"), apiKeys: { create: [{ mode: "LIVE", keyHash: live.hash, prefix: live.prefix }] } },
    });
    ramp = new Rampart(live.key, { baseUrl: `http://127.0.0.1:${port}`, maxRetries: 0 });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db().$disconnect();
  });

  async function deposit(fiatAmount: number) {
    const wallet = Keypair.random();
    await friendbot(wallet.publicKey());
    const session = await ramp.sessions.create({
      direction: "ON",
      provider: "ANCHOR",
      anchor_domain: ANCHOR,
      wallet_address: wallet.publicKey(),
      asset: "USDC",
      fiat_currency: "USD",
      fiat_amount: fiatAmount,
      // A fresh Friendbot account has no USDC trustline; the anchor's interactive flow doesn't need one to start.
      skip_preflight: true,
    });
    return { wallet, session };
  }

  it("lists an indicative quote from the anchor's SEP-38 server", async () => {
    const { data, errors } = await ramp.quotes.list({ direction: "ON", asset: "USDC", fiat_currency: "USD", fiat_amount: 5 });
    expect(errors).toEqual([]);
    expect(data).toHaveLength(1);
    const q = data[0];
    expect(q).toMatchObject({ provider: "ANCHOR", anchor_domain: ANCHOR, type: "indicative", direction: "ON", sell_asset: "iso4217:USD", buy_asset: USDC, sell_amount: "5" });
    expect(Number(q.buy_amount)).toBeGreaterThan(0);
    expect(q.fee?.asset).toBe("iso4217:USD");
    expect(q.expires_at).toBeNull();
    expect(q.provider_quote_id).toBeNull();
  }, 60_000);

  it("lists the pairs the anchor quotes, each taking a quote_id in SEP-24", async () => {
    const { data, errors } = await ramp.quotes.pairs();
    expect(errors).toEqual([]);
    expect(data).toContainEqual(
      expect.objectContaining({ provider: "ANCHOR", anchor_domain: ANCHOR, direction: "ON", asset: "USDC", fiat_currency: "USD", sell_asset: "iso4217:USD", buy_asset: USDC, quote_id_supported: true }),
    );
    expect(data).toContainEqual(expect.objectContaining({ direction: "OFF", asset: "USDC", fiat_currency: "USD", quote_id_supported: true }));
  }, 60_000);

  let used: { session: RampSession; sep24QuoteId: string };

  it("passes a firm quote's id into the SEP-24 deposit, and the anchor records it", async () => {
    const { wallet, session } = await deposit(5);
    const { quote, selected } = await selectBestQuote(ramp, session);
    expect(quote.type).toBe("indicative");
    expect(selected.status).toBe("SELECTED");

    const challenge = session.next_action as { type: "sign_sep10_challenge"; xdr: string; network_passphrase: string };
    const authed = await ramp.sessions.submitAnchorAuth(session.id, sign(challenge.xdr, challenge.network_passphrase, wallet));
    expect(authed.next_action.type).toBe("open_url");
    expect(authed.quote).toMatchObject({ quote_id: quote.id, type: "firm", status: "USED", note: null });
    const sep24QuoteId = authed.quote!.sep24_quote_id!;
    expect(sep24QuoteId).toBeTruthy();

    const bound = await ramp.sessions.quote(session.id);
    expect(bound).toMatchObject({ type: "firm", status: "USED", provider_quote_id: sep24QuoteId, sell_amount: "5", sep24: { quote_id: sep24QuoteId, note: null } });
    expect(Date.parse(bound.expires_at!)).toBeGreaterThan(Date.now());

    // The anchor's side, with the wallet's SEP-10 token: its quote, and its deposit carrying the quote_id.
    const row = withSecrets(await db().rampSession.findUniqueOrThrow({ where: { id: session.id } }));
    const token = row.secrets.sep10Token;
    const anchor = await new AnchorProvider().discover(ANCHOR);
    const firm = await new AnchorProvider().quoteClient(anchor).getQuote(sep24QuoteId, token);
    expect(firm).toMatchObject({ id: sep24QuoteId, sell_asset: "iso4217:USD", buy_asset: USDC, sell_amount: "5", buy_amount: bound.buy_amount });
    const res = await fetch(`${anchor.transferServer}/transaction?id=${encodeURIComponent(row.providerRef!)}`, { headers: { Authorization: `Bearer ${token}` } });
    const { transaction } = (await res.json()) as { transaction: { quote_id?: string; amount_in?: string; amount_in_asset?: string } };
    expect(transaction.quote_id).toBe(sep24QuoteId);
    expect(transaction.amount_in).toBe("5");
    expect(transaction.amount_in_asset).toBe("iso4217:USD");
    used = { session, sep24QuoteId };
  }, 120_000);

  it("refuses a quote for another amount", async () => {
    const { session } = await deposit(5);
    const { data } = await ramp.quotes.list({ direction: "ON", fiat_amount: 6 });
    const err = (await ramp.sessions.selectQuote(session.id, data[0]).catch((e) => e)) as RampartError;
    expect(err.code).toBe("quote_amount_mismatch");
  }, 60_000);

  it("refuses an altered quote", async () => {
    const { session } = await deposit(5);
    const { data } = await ramp.quotes.list({ session_id: session.id });
    const better = { ...data[0], buy_amount: String(Number(data[0].buy_amount) + 1) };
    const err = (await ramp.sessions.selectQuote(session.id, better).catch((e) => e)) as RampartError;
    expect(err.code).toBe("quote_altered");
  }, 60_000);

  it("refuses a new quote once the deposit has started", async () => {
    const { data } = await ramp.quotes.list({ session_id: used.session.id });
    const err = (await ramp.sessions.selectQuote(used.session.id, data[0]).catch((e) => e)) as RampartError;
    expect(err.code).toBe("quote_too_late");
  }, 60_000);
});
