import type { Project } from "@prisma/client";
import { Keypair, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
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
