import type { Project } from "@prisma/client";
import { Account, Asset, Keypair, Operation, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildServer } from "../src/app";
import { resetConfig } from "../src/config";
import { setHorizonClient } from "../src/engine/sessions";
import { encrypt } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { newApiKey } from "../src/lib/keys";
import { HorizonClient, type HorizonAccount } from "../src/stellar/horizon";
import { networkPassphrase, usdc } from "../src/stellar/network";

/**
 * Sponsored onboarding through the API, against a fake Horizon: who may ask,
 * each limit at its boundary, and what Rampart refuses to submit.
 */

// ------------------------------------------------------------------ fake Horizon

const accounts = new Map<string, HorizonAccount>();
const submitted: string[] = [];
let submitResult: { status: number; body: unknown } | null = null;

function fundedAccount(id: string, xlm = "10000.0000000", sequence = "4000"): HorizonAccount {
  return { id, sequence, subentry_count: 0, balances: [{ asset_type: "native", balance: xlm }] };
}

const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
  const path = new URL(url).pathname;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const acct = /^\/accounts\/(G[A-Z2-7]{55})$/.exec(path);
  if (acct) return accounts.has(acct[1]) ? json(200, accounts.get(acct[1])) : json(404, { status: 404 });
  if (path === "/transactions" && init?.method === "POST") {
    const xdr = new URLSearchParams(String(init.body)).get("tx")!;
    submitted.push(xdr);
    if (submitResult) return json(submitResult.status, submitResult.body);
    const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase()) as Transaction;
    return json(200, { hash: Buffer.from(tx.hash()).toString("hex"), successful: true });
  }
  return json(404, { status: 404 });
};

// ------------------------------------------------------------------ fixtures

let app: FastifyInstance;
const auth = (key: string) => ({ authorization: `Bearer ${key}` });

type Fixture = { project: Project; liveKey: string; testKey: string; sponsor: Keypair };

async function makeProject(settings: Partial<Project> = {}): Promise<Fixture> {
  const live = newApiKey("LIVE");
  const test = newApiKey("TEST");
  const sponsor = Keypair.random();
  accounts.set(sponsor.publicKey(), fundedAccount(sponsor.publicKey()));
  const project = await db().project.create({
    data: {
      name: "Sponsoring project",
      webhookSecretEnc: encrypt("whsec_sponsor"),
      sponsorAccount: sponsor.publicKey(),
      ...settings,
      apiKeys: {
        create: [
          { mode: "LIVE", keyHash: live.hash, prefix: live.prefix },
          { mode: "TEST", keyHash: test.hash, prefix: test.prefix },
        ],
      },
    },
  });
  return { project, liveKey: live.key, testKey: test.key, sponsor };
}

/** A live SEP-24 USDC deposit waiting for the user, as the anchor provider leaves it. */
async function openSession(f: Fixture, wallet: string, over: Record<string, unknown> = {}) {
  const asset = usdc();
  return db().rampSession.create({
    data: {
      projectId: f.project.id,
      livemode: true,
      direction: "ON",
      provider: "ANCHOR",
      status: "AWAITING_USER",
      walletAddress: wallet,
      assetCode: asset.code,
      assetIssuer: asset.issuer,
      anchorDomain: "testanchor.stellar.org",
      expiresAt: new Date(Date.now() + 3600_000),
      ...over,
    },
  });
}

type PrepareBody = {
  ready: boolean;
  issues: { code: string }[];
  onboarding: { create_account: boolean; add_trustline: boolean } | null;
  sponsorship: {
    id: string;
    status: string;
    xdr: string;
    sequence: string;
    fee_stroops: number;
    reserve_xlm: string;
    create_account: boolean;
    sponsor_account: string;
    network_passphrase: string;
  } | null;
  error?: { code: string; details?: { reason?: string } };
};

async function prepare(f: Fixture, wallet: string, sessionId: string, sponsor: Record<string, unknown> = {}, key = f.liveKey) {
  const res = await app.inject({
    method: "POST",
    url: "/v1/preflight",
    headers: auth(key),
    payload: { wallet_address: wallet, asset: "USDC", direction: "ON", sponsor: { session_id: sessionId, customer_ip: "198.51.100.1", ...sponsor } },
  });
  return { status: res.statusCode, body: res.json() as PrepareBody };
}

/** Opens a session for a fresh wallet and asks for its sponsorship. */
async function onboard(f: Fixture, ip = "198.51.100.1") {
  const wallet = Keypair.random();
  const session = await openSession(f, wallet.publicKey());
  return { wallet, session, ...(await prepare(f, wallet.publicKey(), session.id, { customer_ip: ip })) };
}

beforeAll(async () => {
  setHorizonClient(new HorizonClient("https://horizon.fake", fakeFetch));
  app = buildServer();
});

beforeEach(() => {
  submitted.length = 0;
  submitResult = null;
});

afterAll(async () => {
  await app.close();
  await db().$disconnect();
});

// ------------------------------------------------------------------ prepare

describe("preparing a sponsored onboarding", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await makeProject();
  });

  it("prepares the account and trustline for a wallet that doesn't exist", async () => {
    const { status, body, wallet } = await onboard(f);
    expect(status).toBe(200);
    expect(body.issues.map((i) => i.code)).toEqual(["account_not_found"]);
    expect(body.onboarding).toEqual({ create_account: true, add_trustline: true });
    const s = body.sponsorship!;
    expect(s.status).toBe("PREPARED");
    expect(s.create_account).toBe(true);
    expect(s.reserve_xlm).toBe("1.5000000");
    expect(s.fee_stroops).toBe(400);
    expect(s.sequence).toBe("4001");
    expect(s.sponsor_account).toBe(f.sponsor.publicKey());
    const tx = TransactionBuilder.fromXDR(s.xdr, s.network_passphrase) as Transaction;
    expect(tx.source).toBe(f.sponsor.publicKey());
    expect(tx.operations.map((o) => o.type)).toEqual(["beginSponsoringFutureReserves", "createAccount", "changeTrust", "endSponsoringFutureReserves"]);
    expect((tx.operations[1] as { destination: string }).destination).toBe(wallet.publicKey());
  });

  it("prepares the trustline alone for an account that exists", async () => {
    const wallet = Keypair.random().publicKey();
    accounts.set(wallet, fundedAccount(wallet, "1.0000000"));
    const session = await openSession(f, wallet);
    const { status, body } = await prepare(f, wallet, session.id, { customer_ip: "198.51.100.2" });
    expect(status).toBe(200);
    // Exactly the minimum balance: enough, since the sponsor pays the trustline's reserve and the fee.
    expect(body.issues.map((i) => i.code)).toEqual(["missing_trustline"]);
    expect(body.sponsorship!.create_account).toBe(false);
    expect(body.sponsorship!.reserve_xlm).toBe("0.5000000");
    expect(body.sponsorship!.fee_stroops).toBe(300);
  });

  it("prepares nothing for a wallet that is already onboarded", async () => {
    const wallet = Keypair.random().publicKey();
    accounts.set(wallet, {
      ...fundedAccount(wallet, "2.0000000"),
      subentry_count: 1,
      balances: [
        { asset_type: "native", balance: "2.0000000" },
        { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: usdc().issuer!, balance: "0.0000000", limit: "922337203685.4775807", is_authorized: true },
      ],
    });
    const session = await openSession(f, wallet);
    const { status, body } = await prepare(f, wallet, session.id, { customer_ip: "198.51.100.3" });
    expect(status).toBe(200);
    expect(body.ready).toBe(true);
    expect(body.sponsorship).toBeNull();
  });

  it("is refused when the sponsor can't cover the reserves", async () => {
    const poor = await makeProject();
    accounts.set(poor.sponsor.publicKey(), fundedAccount(poor.sponsor.publicKey(), "2.5000000")); // 1 XLM minimum, 1.5 spare
    const { status, body } = await onboard(poor);
    expect(status).toBe(422);
    expect(body.error?.code).toBe("sponsor_insufficient_xlm");
  });
});

// ------------------------------------------------------------------ eligibility

describe("session eligibility", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await makeProject();
  });

  async function refusedWith(over: Record<string, unknown>, walletOverride?: string) {
    const wallet = Keypair.random().publicKey();
    const session = await openSession(f, wallet, over);
    const r = await prepare(f, walletOverride ?? wallet, session.id, { customer_ip: `203.0.113.${Math.floor(Math.random() * 250)}` });
    expect(r.status).toBe(422);
    expect(r.body.error?.code).toBe("session_not_eligible");
    return r.body.error?.details?.reason;
  }

  it("refuses a session that isn't a SEP-24 deposit", async () => {
    expect(await refusedWith({ direction: "OFF" })).toBe("not_anchor_deposit");
    expect(await refusedWith({ provider: "MOONPAY" })).toBe("not_anchor_deposit");
  });

  it("refuses a session for another asset", async () => {
    expect(await refusedWith({ assetCode: "XLM", assetIssuer: null })).toBe("not_usdc");
  });

  it("refuses a session that is finished, processing or expired", async () => {
    expect(await refusedWith({ status: "COMPLETED" })).toBe("session_closed");
    expect(await refusedWith({ status: "FAILED" })).toBe("session_closed");
    expect(await refusedWith({ status: "PROCESSING" })).toBe("session_closed");
    expect(await refusedWith({ expiresAt: new Date(Date.now() - 1000) })).toBe("session_expired");
  });

  it("refuses a wallet other than the session's", async () => {
    expect(await refusedWith({}, Keypair.random().publicKey())).toBe("wallet_mismatch");
  });

  it("refuses test-mode sessions", async () => {
    const wallet = Keypair.random().publicKey();
    const session = await openSession(f, wallet, { livemode: false, provider: "SANDBOX" });
    const r = await prepare(f, wallet, session.id, {}, f.testKey);
    expect(r.status).toBe(422);
    expect(r.body.error?.details?.reason).toBe("test_mode");
  });

  it("refuses another project's session as if it didn't exist", async () => {
    const other = await makeProject();
    const wallet = Keypair.random().publicKey();
    const session = await openSession(other, wallet);
    const r = await prepare(f, wallet, session.id);
    expect(r.status).toBe(404);
  });

  it("refuses a project without a sponsor account", async () => {
    const none = await makeProject({ sponsorAccount: null });
    const r = await onboard(none);
    expect(r.status).toBe(400);
    expect(r.body.error?.code).toBe("sponsor_not_configured");
  });

  it("refuses anything but testnet", async () => {
    process.env.STELLAR_NETWORK = "PUBLIC";
    resetConfig();
    try {
      const r = await onboard(f);
      expect(r.status).toBe(403);
      expect(r.body.error?.code).toBe("sponsorship_testnet_only");
    } finally {
      process.env.STELLAR_NETWORK = "TESTNET";
      resetConfig();
    }
  });

  it("refuses XLM or off-ramp pre-flights asking for a sponsor", async () => {
    const wallet = Keypair.random().publicKey();
    const session = await openSession(f, wallet);
    const res = await app.inject({
      method: "POST",
      url: "/v1/preflight",
      headers: auth(f.liveKey),
      payload: { wallet_address: wallet, asset: "XLM", sponsor: { session_id: session.id } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("sponsorship_not_supported");
  });
});

// ------------------------------------------------------------------ limits, each at its boundary

describe("limits", () => {
  it("per wallet: one sponsored onboarding, ever", async () => {
    const f = await makeProject();
    const first = await onboard(f, "192.0.2.1");
    expect(first.status).toBe(200);
    expect(first.body.sponsorship).not.toBeNull();

    // The same wallet again, even for a new session and from another IP.
    const again = await openSession(f, first.wallet.publicKey());
    const second = await prepare(f, first.wallet.publicKey(), again.id, { customer_ip: "192.0.2.2" });
    expect(second.status).toBe(409);
    expect(second.body.error?.code).toBe("sponsorship_wallet_limit");

    // Confirmed, it still counts: "ever" means ever.
    await db().sponsorship.update({ where: { id: first.body.sponsorship!.id }, data: { status: "CONFIRMED" } });
    expect((await prepare(f, first.wallet.publicKey(), again.id, { customer_ip: "192.0.2.3" })).status).toBe(409);
  });

  it("per wallet: an onboarding that failed or expired doesn't count", async () => {
    const f = await makeProject();
    const first = await onboard(f, "192.0.2.10");
    await db().sponsorship.update({ where: { id: first.body.sponsorship!.id }, data: { status: "FAILED" } });
    const retry = await prepare(f, first.wallet.publicKey(), first.session.id, { customer_ip: "192.0.2.11" });
    expect(retry.status).toBe(200);
    await db().sponsorship.update({ where: { id: retry.body.sponsorship!.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await prepare(f, first.wallet.publicKey(), first.session.id, { customer_ip: "192.0.2.12" })).status).toBe(200);
  });

  it("per IP: five sponsorship requests an hour, the sixth refused", async () => {
    const f = await makeProject();
    for (let i = 1; i <= 5; i++) {
      const r = await onboard(f, "192.0.2.50");
      expect(r.status, `request ${i}`).toBe(200);
    }
    const sixth = await onboard(f, "192.0.2.50");
    expect(sixth.status).toBe(429);
    expect(sixth.body.error?.code).toBe("sponsorship_ip_limit");
    // Another IP is unaffected.
    expect((await onboard(f, "192.0.2.51")).status).toBe(200);
  });

  it("per IP: refused requests count too, and the hour rolls", async () => {
    const f = await makeProject();
    const wallet = Keypair.random().publicKey();
    const closed = await openSession(f, wallet, { status: "COMPLETED" });
    for (let i = 0; i < 5; i++) expect((await prepare(f, wallet, closed.id, { customer_ip: "192.0.2.60" })).status).toBe(422);
    expect((await onboard(f, "192.0.2.60")).status).toBe(429);

    // Move every request back just over an hour: the window is empty again.
    await db().sponsorshipRequest.updateMany({ where: { projectId: f.project.id }, data: { createdAt: new Date(Date.now() - 3601_000) } });
    expect((await onboard(f, "192.0.2.60")).status).toBe(200);
  });

  it("per project: twenty sponsored onboardings a UTC day, the twenty-first refused", async () => {
    const f = await makeProject();
    for (let i = 1; i <= 20; i++) {
      const r = await onboard(f, `192.0.2.${100 + Math.ceil(i / 5)}`); // five per IP, so the IP limit stays out of it
      expect(r.status, `onboarding ${i}`).toBe(200);
    }
    const reserves = await db().sponsorship.aggregate({ where: { projectId: f.project.id }, _sum: { reserveXlm: true } });
    expect(reserves._sum.reserveXlm?.toNumber()).toBe(30); // 20 x 1.5 XLM

    const over = await onboard(f, "192.0.2.120");
    expect(over.status).toBe(429);
    expect(over.body.error?.code).toBe("sponsorship_daily_limit");

    // Yesterday's onboardings don't count toward today.
    const yesterday = new Date(Date.now() - 86400_000);
    await db().sponsorship.updateMany({ where: { projectId: f.project.id }, data: { createdAt: yesterday } });
    expect((await onboard(f, "192.0.2.121")).status).toBe(200);
  });

  it("fee ceiling: 10,000 stroops per transaction, one more refused", async () => {
    const f = await makeProject();
    const atCeiling = await onboard(f, "192.0.2.130").then(async ({ wallet, session }) => {
      await db().sponsorship.deleteMany({ where: { projectId: f.project.id } });
      return prepare(f, wallet.publicKey(), session.id, { customer_ip: "192.0.2.131", fee_stroops: 10_000 });
    });
    expect(atCeiling.status).toBe(200);
    expect(atCeiling.body.sponsorship!.fee_stroops).toBe(10_000);

    const wallet = Keypair.random().publicKey();
    const session = await openSession(f, wallet);
    const over = await prepare(f, wallet, session.id, { customer_ip: "192.0.2.132", fee_stroops: 10_001 });
    expect(over.status).toBe(400);
    expect(over.body.error?.code).toBe("fee_above_ceiling");

    const under = await prepare(f, wallet, session.id, { customer_ip: "192.0.2.133", fee_stroops: 399 });
    expect(under.status).toBe(400);
    expect(under.body.error?.code).toBe("fee_too_low");
  });

  it("are set per project", async () => {
    const f = await makeProject({ sponsorWalletLimit: 2, sponsorIpHourlyLimit: 2, sponsorDailyLimit: 3, sponsorMaxFeeStroops: 500 });
    const a = await onboard(f, "192.0.2.140");
    expect(a.status).toBe(200);
    // A second onboarding for the same wallet is allowed here.
    expect((await prepare(f, a.wallet.publicKey(), a.session.id, { customer_ip: "192.0.2.140" })).status).toBe(200);
    expect((await onboard(f, "192.0.2.140")).body.error?.code).toBe("sponsorship_ip_limit");
    expect((await onboard(f, "192.0.2.141")).status).toBe(200);
    expect((await onboard(f, "192.0.2.142")).body.error?.code).toBe("sponsorship_daily_limit");

    const g = await makeProject({ sponsorMaxFeeStroops: 500 });
    const wallet = Keypair.random().publicKey();
    const session = await openSession(g, wallet);
    expect((await prepare(g, wallet, session.id, { fee_stroops: 500 })).status).toBe(200);
    const w2 = Keypair.random().publicKey();
    const s2 = await openSession(g, w2);
    expect((await prepare(g, w2, s2.id, { fee_stroops: 501 })).body.error?.code).toBe("fee_above_ceiling");
  });
});

// ------------------------------------------------------------------ submit

describe("submitting a sponsored onboarding", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await makeProject();
  });

  const parse = (xdr: string) => TransactionBuilder.fromXDR(xdr, networkPassphrase()) as Transaction;

  async function submit(id: string, signedXdr: string) {
    const res = await app.inject({ method: "POST", url: `/v1/sponsorships/${id}/submit`, headers: auth(f.liveKey), payload: { signed_xdr: signedXdr } });
    return { status: res.statusCode, body: res.json() as { status?: string; failure_reason?: string | null; error?: { code: string; details?: unknown } } };
  }

  async function prepared(ip: string) {
    const r = await onboard(f, ip);
    expect(r.status).toBe(200);
    return { ...r, s: r.body.sponsorship! };
  }

  /** Re-signs a modified copy of the prepared transaction with both keys, as a careless sponsor would. */
  function tamper(xdr: string, wallet: Keypair, edit: (b: TransactionBuilder) => TransactionBuilder, opts: { fee?: string; sequence?: string } = {}) {
    const tx = parse(xdr);
    const b = new TransactionBuilder(new Account(tx.source, String(BigInt(opts.sequence ?? tx.sequence) - 1n)), {
      fee: opts.fee ?? String(Number(tx.fee) / tx.operations.length),
      networkPassphrase: networkPassphrase(),
      timebounds: tx.timeBounds!,
    });
    const rebuilt = edit(b).build();
    rebuilt.sign(f.sponsor, wallet);
    return rebuilt.toXDR();
  }

  it("submits it once the wallet and the sponsor have signed", async () => {
    const { s, wallet } = await prepared("10.0.0.1");
    const tx = parse(s.xdr);
    tx.sign(wallet, f.sponsor);
    const r = await submit(s.id, tx.toXDR());
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("CONFIRMED");
    expect(submitted).toEqual([tx.toXDR()]);

    const again = await submit(s.id, tx.toXDR());
    expect(again.status).toBe(409);
    expect(again.body.error?.code).toBe("sponsorship_not_pending");
    expect(submitted).toHaveLength(1);

    const read = await app.inject({ method: "GET", url: `/v1/sponsorships/${s.id}`, headers: auth(f.liveKey) });
    expect(read.json().status).toBe("CONFIRMED");
  });

  it("refuses it without the sponsor's or the wallet's signature", async () => {
    const { s, wallet } = await prepared("10.0.0.2");
    const walletOnly = parse(s.xdr);
    walletOnly.sign(wallet);
    const r = await submit(s.id, walletOnly.toXDR());
    expect(r.status).toBe(400);
    expect(r.body.error).toMatchObject({ code: "missing_signature", details: { missing: ["sponsor"] } });

    const sponsorOnly = parse(s.xdr);
    sponsorOnly.sign(f.sponsor);
    expect((await submit(s.id, sponsorOnly.toXDR())).body.error).toMatchObject({ details: { missing: ["wallet"] } });

    const strangers = parse(s.xdr);
    strangers.sign(Keypair.random(), Keypair.random());
    expect((await submit(s.id, strangers.toXDR())).body.error).toMatchObject({ details: { missing: ["sponsor", "wallet"] } });
    expect(submitted).toHaveLength(0);
  });

  it("refuses an extra operation, even signed by both", async () => {
    const { s, wallet } = await prepared("10.0.0.3");
    const tx = parse(s.xdr);
    const xdr = tamper(s.xdr, wallet, (b) => {
      for (const op of tx.operations.slice(0, 3)) b.addOperation(rebuild(op));
      b.addOperation(Operation.payment({ destination: wallet.publicKey(), asset: Asset.native(), amount: "500", source: f.sponsor.publicKey() }));
      return b.addOperation(rebuild(tx.operations[3]));
    });
    const r = await submit(s.id, xdr);
    expect(r.status).toBe(400);
    expect(r.body.error?.code).toBe("sponsorship_mismatch");
    expect(submitted).toHaveLength(0);
  });

  it("refuses a different fee or sequence number", async () => {
    const { s, wallet } = await prepared("10.0.0.4");
    const ops = parse(s.xdr).operations;
    const same = (b: TransactionBuilder) => ops.reduce((acc, op) => acc.addOperation(rebuild(op)), b);

    const higherFee = await submit(s.id, tamper(s.xdr, wallet, same, { fee: "2500" }));
    expect(higherFee.body.error?.code).toBe("sponsorship_mismatch");
    expect(higherFee.body.error?.details).toEqual(["fee is 10000 stroops, expected 400"]);

    const overCeiling = await submit(s.id, tamper(s.xdr, wallet, same, { fee: "2501" }));
    expect(overCeiling.body.error?.details).toEqual(["fee is 10004 stroops, above the ceiling of 10000"]);

    const otherSeq = await submit(s.id, tamper(s.xdr, wallet, same, { sequence: "4002" }));
    expect(otherSeq.body.error?.details).toEqual(["sequence number is 4002, expected 4001"]);
    expect(submitted).toHaveLength(0);
  });

  it("refuses a fee-bump wrapper and garbage", async () => {
    const { s, wallet } = await prepared("10.0.0.5");
    const tx = parse(s.xdr);
    tx.sign(wallet, f.sponsor);
    const bump = TransactionBuilder.buildFeeBumpTransaction(f.sponsor, "5000", tx, networkPassphrase());
    bump.sign(f.sponsor);
    expect((await submit(s.id, bump.toXDR())).body.error?.code).toBe("invalid_xdr");
    expect((await submit(s.id, "AAAA")).body.error?.code).toBe("invalid_xdr");
  });

  it("refuses an expired sponsorship and frees its place", async () => {
    const { s, wallet, session } = await prepared("10.0.0.6");
    await db().sponsorship.update({ where: { id: s.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const tx = parse(s.xdr);
    tx.sign(wallet, f.sponsor);
    const r = await submit(s.id, tx.toXDR());
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe("sponsorship_expired");
    expect((await prepare(f, wallet.publicKey(), session.id, { customer_ip: "10.0.0.6" })).status).toBe(200);
  });

  it("refuses it once the session has closed", async () => {
    const { s, wallet, session } = await prepared("10.0.0.7");
    await db().rampSession.update({ where: { id: session.id }, data: { status: "EXPIRED" } });
    const tx = parse(s.xdr);
    tx.sign(wallet, f.sponsor);
    const r = await submit(s.id, tx.toXDR());
    expect(r.status).toBe(422);
    expect(r.body.error?.code).toBe("session_not_eligible");
  });

  it("marks it failed when Stellar rejects it", async () => {
    const { s, wallet } = await prepared("10.0.0.8");
    submitResult = { status: 400, body: { extras: { result_codes: { transaction: "tx_bad_seq" } } } };
    const tx = parse(s.xdr);
    tx.sign(wallet, f.sponsor);
    const r = await submit(s.id, tx.toXDR());
    expect(r.status).toBe(502);
    expect(r.body.error?.code).toBe("stellar_submit_failed");
    const row = await db().sponsorship.findUniqueOrThrow({ where: { id: s.id } });
    expect(row.status).toBe("FAILED");
    expect(row.failureReason).toContain("tx_bad_seq");
  });

  it("is only visible to its own project", async () => {
    const { s } = await prepared("10.0.0.9");
    const other = await makeProject();
    const res = await app.inject({ method: "GET", url: `/v1/sponsorships/${s.id}`, headers: auth(other.liveKey) });
    expect(res.statusCode).toBe(404);
  });
});

/** An operation from a parsed transaction, back as XDR for a builder. */
function rebuild(op: Transaction["operations"][number]) {
  const o = op as unknown as Record<string, unknown> & { type: string; source?: string };
  switch (o.type) {
    case "beginSponsoringFutureReserves":
      return Operation.beginSponsoringFutureReserves({ sponsoredId: o.sponsoredId as string, source: o.source });
    case "createAccount":
      return Operation.createAccount({ destination: o.destination as string, startingBalance: o.startingBalance as string, source: o.source });
    case "changeTrust":
      return Operation.changeTrust({ asset: new Asset((o.line as Asset).getCode(), (o.line as Asset).getIssuer()), source: o.source });
    case "endSponsoringFutureReserves":
      return Operation.endSponsoringFutureReserves({ source: o.source });
    default:
      throw new Error(`unexpected ${o.type}`);
  }
}

// ------------------------------------------------------------------ sessions and settings

describe("sessions with sponsored_onboarding", () => {
  async function createSession(key: string, body: Record<string, unknown>) {
    const res = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: auth(key),
      payload: { direction: "ON", wallet_address: Keypair.random().publicKey(), fiat_amount: 5, sponsored_onboarding: true, ...body },
    });
    return { status: res.statusCode, code: res.json().error?.code as string | undefined };
  }

  it("is refused for test keys, off-ramps and other assets", async () => {
    const f = await makeProject();
    expect(await createSession(f.testKey, {})).toEqual({ status: 400, code: "sponsorship_requires_live_key" });
    expect(await createSession(f.liveKey, { provider: "ANCHOR", direction: "OFF", crypto_amount: 5 })).toMatchObject({ code: "sponsorship_not_supported" });
    expect(await createSession(f.liveKey, { provider: "ANCHOR", asset: "XLM", anchor_domain: "testanchor.stellar.org" })).toMatchObject({
      code: "sponsorship_not_supported",
    });
  });

  it("is refused for a project without a sponsor", async () => {
    const f = await makeProject({ sponsorAccount: null });
    expect(await createSession(f.liveKey, { provider: "ANCHOR", anchor_domain: "testanchor.stellar.org" })).toEqual({
      status: 400,
      code: "sponsor_not_configured",
    });
  });

  it("without it, a wallet with no account still fails pre-flight", async () => {
    const f = await makeProject();
    expect(await createSession(f.liveKey, { provider: "ANCHOR", anchor_domain: "testanchor.stellar.org", sponsored_onboarding: false })).toEqual({
      status: 422,
      code: "preflight_failed",
    });
  });
});

describe("dashboard sponsorship settings", () => {
  it("lets the owner set the sponsor account and limits, and refuses secret keys", async () => {
    const { randomUUID } = await import("node:crypto");
    const { sha256Hex } = await import("../src/lib/crypto");
    const user = await db().user.create({ data: { email: `sponsor-${randomUUID()}@example.com` } });
    const token = `rds_${randomUUID().replace(/-/g, "")}`;
    await db().userSession.create({ data: { userId: user.id, tokenHash: sha256Hex(token), method: "supabase", expiresAt: new Date(Date.now() + 86_400_000) } });
    const f = await makeProject({ ownerId: user.id, sponsorAccount: null });
    const patch = (sponsorship: Record<string, unknown>) =>
      app.inject({ method: "PATCH", url: `/v1/dashboard/projects/${f.project.id}`, headers: auth(token), payload: { sponsorship } });

    const sponsor = Keypair.random();
    const ok = await patch({ sponsor_account: sponsor.publicKey(), per_wallet: 1, per_ip_per_hour: 3, per_day: 10, max_fee_stroops: 2000 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().sponsorship).toEqual({ sponsor_account: sponsor.publicKey(), per_wallet: 1, per_ip_per_hour: 3, per_day: 10, max_fee_stroops: 2000 });

    expect((await patch({ sponsor_account: sponsor.secret() })).statusCode).toBe(400);
    expect((await patch({ max_fee_stroops: 399 })).statusCode).toBe(400);
    expect((await patch({ per_day: -1 })).statusCode).toBe(400);

    const off = await patch({ sponsor_account: null });
    expect(off.json().sponsorship.sponsor_account).toBeNull();
    expect(off.json().sponsorship.per_day).toBe(10);
  });
});

describe("the worker", () => {
  it("fails expired sponsorships and settles ones whose submission went unanswered", async () => {
    const { settleSponsorships } = await import("../src/engine/sponsorship");
    const f = await makeProject();
    const stale = await onboard(f, "10.1.0.1");
    const unanswered = await onboard(f, "10.1.0.2");
    const lost = await onboard(f, "10.1.0.3");
    const past = new Date(Date.now() - 120_000);
    await db().sponsorship.update({ where: { id: stale.body.sponsorship!.id }, data: { expiresAt: past } });
    await db().sponsorship.update({ where: { id: unanswered.body.sponsorship!.id }, data: { status: "SUBMITTED", submittedAt: new Date() } });
    await db().sponsorship.update({ where: { id: lost.body.sponsorship!.id }, data: { status: "SUBMITTED", submittedAt: past, expiresAt: past } });

    // Horizon knows the unanswered one's transaction, and not the lost one's.
    const hash = (await db().sponsorship.findUniqueOrThrow({ where: { id: unanswered.body.sponsorship!.id } })).txHash;
    setHorizonClient(
      new HorizonClient("https://horizon.fake", async (url, init) =>
        new URL(url).pathname === `/transactions/${hash}`
          ? new Response(JSON.stringify({ hash, successful: true, ledger: 1 }), { status: 200 })
          : fakeFetch(url, init),
      ),
    );
    try {
      await settleSponsorships();
    } finally {
      setHorizonClient(new HorizonClient("https://horizon.fake", fakeFetch));
    }
    const status = async (id: string) => (await db().sponsorship.findUniqueOrThrow({ where: { id } })).status;
    expect(await status(stale.body.sponsorship!.id)).toBe("FAILED");
    expect(await status(unanswered.body.sponsorship!.id)).toBe("CONFIRMED");
    expect(await status(lost.body.sponsorship!.id)).toBe("FAILED");
  });
});
