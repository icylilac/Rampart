import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/app";
import { resetConfig } from "../src/config";
import { encrypt } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { usdc } from "../src/stellar/network";

const CONTRACT = "CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const hex = (n: number) => n.toString(16).padStart(64, "0");

describe("GET /v1/receipts", () => {
  let app: FastifyInstance;
  let projectId: string;
  const wallet = Keypair.random().publicKey();
  const other = Keypair.random().publicKey();
  let n = 0;

  async function session(overrides: Record<string, unknown> = {}) {
    n++;
    return db().rampSession.create({
      data: {
        projectId,
        livemode: true,
        direction: "ON",
        provider: "STRIPE",
        status: "COMPLETED",
        walletAddress: wallet,
        assetCode: "USDC",
        assetIssuer: usdc().issuer,
        cryptoAmount: "25",
        fiatCurrency: "USD",
        fiatAmount: "25",
        externalReference: `order-secret-${n}`,
        stellarTxHash: hex(n),
        onchainVerified: true,
        expiresAt: new Date(Date.now() + 3600_000),
        ...overrides,
      },
    });
  }

  beforeAll(async () => {
    process.env.RECEIPTS_CONTRACT_ID = CONTRACT;
    process.env.RECEIPTS_ATTESTER_SECRET = Keypair.random().secret();
    resetConfig();
    app = buildServer();
    const project = await db().project.create({ data: { name: "Receipts API project", webhookSecretEnc: encrypt("whsec_receipts_api") } });
    projectId = project.id;
  });

  afterAll(async () => {
    delete process.env.RECEIPTS_CONTRACT_ID;
    delete process.env.RECEIPTS_ATTESTER_SECRET;
    resetConfig();
    await app.close();
  });

  it("lists a wallet's recorded live receipts, newest first, with no key", async () => {
    const older = await session({ receiptRecordedAt: new Date("2026-10-01T00:00:00Z"), receiptTxHash: hex(900) });
    const refunded = await session({
      status: "REFUNDED",
      receiptRecordedAt: new Date("2026-10-02T00:00:00Z"),
      receiptRefundedAt: new Date("2026-10-03T00:00:00Z"),
      receiptTxHash: hex(901),
    });
    // Not listed: no receipt yet, a test-mode session, a failed recording, another wallet's.
    await session({ receiptRecordedAt: null });
    await session({ livemode: false, provider: "SANDBOX", receiptRecordedAt: new Date() });
    await session({ receiptRecordedAt: null, receiptError: "tx_already_used" });
    await session({ walletAddress: other, receiptRecordedAt: new Date() });

    const res = await app.inject({ method: "GET", url: `/v1/receipts?wallet=${wallet}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.json()).toEqual({
      object: "list",
      network: "TESTNET",
      contract_id: CONTRACT,
      has_more: false,
      data: [
        {
          object: "receipt",
          contract_id: CONTRACT,
          receipt_id: sha256(refunded.id),
          wallet_address: wallet,
          tx_hash: refunded.stellarTxHash,
          receipt_tx_hash: hex(901),
          status: "REFUNDED",
          recorded_at: "2026-10-02T00:00:00.000Z",
          refunded_at: "2026-10-03T00:00:00.000Z",
        },
        {
          object: "receipt",
          contract_id: CONTRACT,
          receipt_id: sha256(older.id),
          wallet_address: wallet,
          tx_hash: older.stellarTxHash,
          receipt_tx_hash: hex(900),
          status: "DELIVERED",
          recorded_at: "2026-10-01T00:00:00.000Z",
          refunded_at: null,
        },
      ],
    });
  });

  it("never gives out session ids, projects, references or fiat amounts", async () => {
    const res = await app.inject({ method: "GET", url: `/v1/receipts?wallet=${wallet}` });
    const body = res.body;
    const sessions = await db().rampSession.findMany({ where: { walletAddress: wallet } });
    for (const s of sessions) expect(body).not.toContain(s.id);
    expect(body).not.toContain(projectId);
    expect(body).not.toContain("order-secret");
    expect(body).not.toMatch(/fiat|external_reference|project|session/);
  });

  it("pages with limit and has_more", async () => {
    const res = await app.inject({ method: "GET", url: `/v1/receipts?wallet=${wallet}&limit=1` });
    expect(res.json()).toMatchObject({ has_more: true, data: [{ status: "REFUNDED" }] });
  });

  it("answers a browser's preflight", async () => {
    const res = await app.inject({ method: "OPTIONS", url: `/v1/receipts?wallet=${wallet}`, headers: { origin: "https://example.com", "access-control-request-method": "GET" } });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });

  it("refuses anything but a valid account and its limit", async () => {
    for (const url of [
      "/v1/receipts",
      "/v1/receipts?wallet=GABC",
      `/v1/receipts?wallet=${wallet.slice(0, -1)}A`,
      `/v1/receipts?wallet=${CONTRACT}`,
      `/v1/receipts?wallet=${wallet}&limit=101`,
      `/v1/receipts?wallet=${wallet}&project_id=${projectId}`,
    ]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(400);
      expect(res.json().error.code).toBe("validation_error");
    }
  });

  it("lists nothing when receipts aren't configured", async () => {
    delete process.env.RECEIPTS_CONTRACT_ID;
    delete process.env.RECEIPTS_ATTESTER_SECRET;
    resetConfig();
    const res = await app.inject({ method: "GET", url: `/v1/receipts?wallet=${wallet}` });
    expect(res.json()).toEqual({ object: "list", network: "TESTNET", contract_id: null, data: [], has_more: false });
    process.env.RECEIPTS_CONTRACT_ID = CONTRACT;
    process.env.RECEIPTS_ATTESTER_SECRET = Keypair.random().secret();
    resetConfig();
  });

  it("is rate-limited per IP like the other public routes", async () => {
    process.env.RATE_LIMIT_PER_MINUTE = "3";
    resetConfig();
    const limited = buildServer();
    try {
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) codes.push((await limited.inject({ method: "GET", url: `/v1/receipts?wallet=${wallet}` })).statusCode);
      expect(codes).toEqual([200, 200, 200, 429]);
    } finally {
      await limited.close();
      process.env.RATE_LIMIT_PER_MINUTE = "0";
      resetConfig();
    }
  });
});
