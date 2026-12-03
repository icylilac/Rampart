import { Keypair, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Rampart, RampartError, type RampSession } from "../packages/sdk/src/index";
import { signSponsoredOnboarding } from "../packages/sdk/src/sponsor";
import { RampartSponsorshipError } from "../packages/sdk/src/errors";
import { buildServer } from "../src/app";
import { encrypt } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { newApiKey } from "../src/lib/keys";
import { HorizonClient } from "../src/stellar/horizon";
import { usdc } from "../src/stellar/network";

/**
 * Sponsored onboarding on the real Stellar testnet, end to end:
 *
 *   RAMPART_TESTNET=1 pnpm test test/testnet-sponsorship.test.ts
 *
 * A wallet that has never existed opens a SEP-24 USDC deposit with
 * testanchor.stellar.org. The project's sponsor (funded by Friendbot) pays
 * for its account and trustline: Rampart prepares the transaction, the
 * wallet signs it, the project checks and signs it with the SDK helper, and
 * Rampart submits it. The wallet then signs in to the anchor, the anchor's
 * interactive flow is completed, and the deposit lands in the wallet,
 * verified on-chain. Then the refusals, against the real network.
 *
 * Off by default: it needs the network, Friendbot and the test anchor, and
 * takes a minute or two.
 */
const enabled = process.env.RAMPART_TESTNET === "1";
const ANCHOR = "testanchor.stellar.org";
const horizon = new HorizonClient("https://horizon-testnet.stellar.org");

/** testanchor.stellar.org's interactive pages post to its reference business server. */
const REFERENCE_SERVER = "https://anchor-reference-server-testanchor.stellar.org";

async function friendbot(account: string) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${account}`);
  if (!res.ok) throw new Error(`Friendbot could not fund ${account} (HTTP ${res.status})`);
}

/** Fills in the anchor's interactive deposit form, as the user would in its web page. */
async function completeInteractiveDeposit(interactiveUrl: string, amount: string) {
  const token = new URL(interactiveUrl).searchParams.get("token");
  if (!token) throw new Error(`No token in the interactive URL ${interactiveUrl}`);
  const start = await fetch(`${REFERENCE_SERVER}/start`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  const { sessionId } = (await start.json()) as { sessionId: string };
  const submit = await fetch(`${REFERENCE_SERVER}/submit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${sessionId}`, "Content-Type": "application/json" },
    body: JSON.stringify({ amount, name: "Testnet", surname: "Wallet", email: "testnet-wallet@example.com" }),
  });
  if (!submit.ok) throw new Error(`The anchor's form was refused (HTTP ${submit.status})`);
}

const sign = (xdr: string, passphrase: string, ...keys: Keypair[]) => {
  const tx = TransactionBuilder.fromXDR(xdr, passphrase) as Transaction;
  tx.sign(...keys);
  return tx.toXDR();
};

describe.runIf(enabled)("sponsored onboarding on testnet", () => {
  let app: FastifyInstance;
  let ramp: Rampart;
  const sponsor = Keypair.random();

  beforeAll(async () => {
    app = buildServer();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    await friendbot(sponsor.publicKey());
    const live = newApiKey("LIVE");
    await db().project.create({
      data: {
        name: "Testnet sponsor",
        webhookSecretEnc: encrypt("whsec_testnet"),
        sponsorAccount: sponsor.publicKey(),
        apiKeys: { create: [{ mode: "LIVE", keyHash: live.hash, prefix: live.prefix }] },
      },
    });
    ramp = new Rampart(live.key, { baseUrl: `http://127.0.0.1:${port}`, maxRetries: 0 });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db().$disconnect();
  });

  /** Opens a deposit session for a brand-new wallet and has its onboarding sponsored. */
  async function onboardNewWallet(ip: string) {
    const wallet = Keypair.random();
    const session = await ramp.sessions.create({
      direction: "ON",
      provider: "ANCHOR",
      anchor_domain: ANCHOR,
      wallet_address: wallet.publicKey(),
      asset: "USDC",
      crypto_amount: 1,
      sponsored_onboarding: true,
    });
    const pf = await ramp.preflight({ wallet_address: wallet.publicKey(), sponsor: { session_id: session.id, customer_ip: ip } });
    return { wallet, session, pf, sponsorship: pf.sponsorship! };
  }

  let onboarded: { wallet: Keypair; session: RampSession };

  it("onboards a wallet with no XLM, paid for by the sponsor", async () => {
    const { wallet, session, pf, sponsorship } = await onboardNewWallet("198.51.100.10");
    expect(session.next_action.type).toBe("sign_sep10_challenge");
    expect(pf.issues.map((i) => i.code)).toEqual(["account_not_found"]);
    expect(sponsorship.create_account).toBe(true);

    // The wallet signs in the browser; the project checks and co-signs on its server.
    const walletSigned = sign(sponsorship.xdr, sponsorship.network_passphrase, wallet);
    const signed = signSponsoredOnboarding(walletSigned, sponsor, { wallet: wallet.publicKey(), sequence: sponsorship.sequence });
    const done = await ramp.sponsorships.submit(sponsorship.id, signed);
    expect(done.status).toBe("CONFIRMED");

    const acct = await horizon.account(wallet.publicKey());
    expect(acct).not.toBeNull();
    expect(acct!.num_sponsored).toBe(3); // two for the account, one for the trustline
    const native = acct!.balances.find((b) => b.asset_type === "native");
    expect(Number(native!.balance)).toBe(0);
    expect(acct!.balances.some((b) => b.asset_code === "USDC" && b.asset_issuer === usdc().issuer)).toBe(true);
    const sponsorAcct = await horizon.account(sponsor.publicKey());
    expect(sponsorAcct!.num_sponsoring).toBe(3);

    // With its account and trustline, the wallet now passes pre-flight for the deposit.
    expect((await ramp.preflight({ wallet_address: wallet.publicKey() })).ready).toBe(true);
    onboarded = { wallet, session };
  }, 120_000);

  it("completes a SEP-24 deposit into the sponsored wallet", async () => {
    const { wallet, session } = onboarded;
    const challenge = session.next_action as { type: "sign_sep10_challenge"; xdr: string; network_passphrase: string };
    const authed = await ramp.sessions.submitAnchorAuth(session.id, sign(challenge.xdr, challenge.network_passphrase, wallet));
    expect(authed.next_action.type).toBe("open_url");
    await completeInteractiveDeposit((authed.next_action as { url: string }).url, "1");

    let s = authed;
    for (let i = 0; i < 40 && !["COMPLETED", "FAILED", "EXPIRED", "REFUNDED"].includes(s.status); i++) {
      await new Promise((r) => setTimeout(r, 3000));
      s = await ramp.sessions.refresh(session.id);
    }
    if (s.status === "FAILED" && /Error\(Contract, #10\)/.test(s.failure_reason ?? "")) {
      // The USDC contract's balance error, raised by the anchor's own payout.
      throw new Error(
        `${ANCHOR} could not pay out: its USDC distribution account has no USDC (${s.failure_reason}). ` +
          "The onboarding and the anchor flow worked; the anchor needs topping up before this deposit can complete.",
      );
    }
    expect(s.failure_reason).toBeNull();
    expect(s.status).toBe("COMPLETED");
    expect(s.stellar_tx_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(s.onchain_verified).toBe(true);
    const line = (await horizon.account(wallet.publicKey()))!.balances.find((b) => b.asset_code === "USDC");
    expect(Number(line!.balance)).toBeGreaterThan(0);
  }, 180_000);

  it("refuses a second onboarding for the same wallet", async () => {
    const { wallet } = onboarded;
    const again = await ramp.sessions.create({
      direction: "ON",
      provider: "ANCHOR",
      anchor_domain: ANCHOR,
      wallet_address: wallet.publicKey(),
      crypto_amount: 1,
      sponsored_onboarding: true,
    });
    const pf = await ramp.preflight({ wallet_address: wallet.publicKey(), sponsor: { session_id: again.id, customer_ip: "198.51.100.11" } });
    // It already has its account and trustline: nothing to sponsor.
    expect(pf.sponsorship).toBeNull();
  }, 60_000);

  it("refuses to sign, and Rampart refuses to submit, a transaction that pays out of the sponsor", async () => {
    const { wallet, sponsorship } = await onboardNewWallet("198.51.100.12");
    const { Account, Asset, Operation } = await import("@stellar/stellar-sdk");
    const tx = TransactionBuilder.fromXDR(sponsorship.xdr, sponsorship.network_passphrase) as Transaction;
    const b = new TransactionBuilder(new Account(tx.source, String(BigInt(tx.sequence) - 1n)), {
      fee: "100",
      networkPassphrase: sponsorship.network_passphrase,
      timebounds: tx.timeBounds!,
    })
      .addOperation(Operation.beginSponsoringFutureReserves({ sponsoredId: wallet.publicKey(), source: sponsor.publicKey() }))
      .addOperation(Operation.createAccount({ destination: wallet.publicKey(), startingBalance: "0", source: sponsor.publicKey() }))
      .addOperation(Operation.changeTrust({ asset: new Asset("USDC", usdc().issuer!), source: wallet.publicKey() }))
      .addOperation(Operation.endSponsoringFutureReserves({ source: wallet.publicKey() }))
      .addOperation(Operation.payment({ destination: wallet.publicKey(), asset: Asset.native(), amount: "1000", source: sponsor.publicKey() }));
    const tampered = b.build();

    expect(() => signSponsoredOnboarding(tampered.toXDR(), sponsor, { wallet: wallet.publicKey(), sequence: sponsorship.sequence })).toThrow(
      RampartSponsorshipError,
    );
    // Signed anyway, it is still refused before it reaches Stellar.
    tampered.sign(sponsor, wallet);
    const refused = await ramp.sponsorships.submit(sponsorship.id, tampered.toXDR()).catch((e: RampartError) => e);
    expect(refused).toBeInstanceOf(RampartError);
    expect((refused as RampartError).code).toBe("sponsorship_mismatch");
    expect(await horizon.account(wallet.publicKey())).toBeNull();
  }, 120_000);

  it("marks an onboarding failed when its sequence number has gone stale", async () => {
    // Two onboardings prepared from the same sponsor sequence: only the first can be applied.
    const first = await onboardNewWallet("198.51.100.13");
    const second = await onboardNewWallet("198.51.100.14");
    expect(second.sponsorship.sequence).toBe(first.sponsorship.sequence);
    const signFor = (o: typeof first) =>
      signSponsoredOnboarding(sign(o.sponsorship.xdr, o.sponsorship.network_passphrase, o.wallet), sponsor, {
        wallet: o.wallet.publicKey(),
        sequence: o.sponsorship.sequence,
      });
    expect((await ramp.sponsorships.submit(first.sponsorship.id, signFor(first))).status).toBe("CONFIRMED");
    const stale = await ramp.sponsorships.submit(second.sponsorship.id, signFor(second)).catch((e: RampartError) => e);
    expect((stale as RampartError).code).toBe("stellar_submit_failed");
    expect((await ramp.sponsorships.retrieve(second.sponsorship.id)).status).toBe("FAILED");
  }, 120_000);

  it("refuses the sixth request from one IP within the hour", async () => {
    // .10 to .14 were used once each above; one IP now takes five more.
    for (let i = 0; i < 5; i++) await onboardNewWallet("198.51.100.20");
    const sixth = await onboardNewWallet("198.51.100.20").catch((e: RampartError) => e);
    expect((sixth as RampartError).code).toBe("sponsorship_ip_limit");
  }, 180_000);
});
