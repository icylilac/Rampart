import { Keypair } from "@stellar/stellar-sdk";
import { createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/app";
import { resetConfig } from "../src/config";
import { encrypt } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { newApiKey } from "../src/lib/keys";
import { verifyHs256 } from "../src/providers/transak";

/**
 * Transak through the API: a live session opens the widget, and signed
 * webhooks (a JWT under the partner access token, stubbed) move it on.
 */

const ENV = { TRANSAK_API_KEY: "tk_api_key", TRANSAK_API_SECRET: "tk_api_secret" };
const TOKEN = "transak_access_token_1";
const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

function jwt(payload: unknown, key = TOKEN, alg = "HS256") {
  const head = b64url(JSON.stringify({ alg, typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  return `${head}.${body}.${createHmac("sha256", key).update(`${head}.${body}`).digest("base64url")}`;
}

const refreshes: string[] = [];
async function transakFetch(input: string | URL | Request, init?: RequestInit) {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
  if (url.pathname === "/partners/api/v2/refresh-token") {
    refreshes.push(String((init?.headers as Record<string, string>)["api-secret"]));
    return new Response(JSON.stringify({ data: { accessToken: TOKEN, expiresAt: Math.floor(Date.now() / 1000) + 86400 } }), { status: 200 });
  }
  return new Response("{}", { status: 404 });
}

let app: FastifyInstance;
let liveKey: string;

beforeAll(async () => {
  Object.assign(process.env, ENV);
  resetConfig();
  vi.stubGlobal("fetch", transakFetch);
  app = buildServer();
  const live = newApiKey("LIVE");
  await db().project.create({ data: { name: "Transak project", webhookSecretEnc: encrypt("whsec_transak"), apiKeys: { create: [{ mode: "LIVE", keyHash: live.hash, prefix: live.prefix }] } } });
  liveKey = live.key;
});

afterAll(async () => {
  for (const k of Object.keys(ENV)) delete process.env[k];
  resetConfig();
  vi.unstubAllGlobals();
  await app.close();
});

async function newSession() {
  const res = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    headers: { authorization: `Bearer ${liveKey}` },
    payload: { direction: "ON", provider: "TRANSAK", wallet_address: Keypair.random().publicKey(), asset: "USDC", fiat_currency: "USD", fiat_amount: 40, skip_preflight: true },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; status: string; provider: string; next_action: { type: string; url?: string } };
}

const webhook = (data: string) => app.inject({ method: "POST", url: "/webhooks/transak", headers: { "content-type": "application/json" }, payload: JSON.stringify({ data }) });

describe("verifyHs256", () => {
  it("returns the payload only for the right key and algorithm", () => {
    expect(verifyHs256(jwt({ a: 1 }), TOKEN)).toEqual({ a: 1 });
    expect(verifyHs256(jwt({ a: 1 }), "another key")).toBeNull();
    expect(verifyHs256(jwt({ a: 1 }, TOKEN, "none"), TOKEN)).toBeNull();
    expect(verifyHs256("not.a.jwt.at.all", TOKEN)).toBeNull();
    expect(verifyHs256(jwt({ a: 1 }), "")).toBeNull();
  });
});

describe("Transak sessions", () => {
  it("open the Transak widget", async () => {
    const s = await newSession();
    expect(s.provider).toBe("TRANSAK");
    expect(s.status).toBe("AWAITING_USER");
    expect(s.next_action.type).toBe("open_url");
    expect(new URL(s.next_action.url!).searchParams.get("partnerOrderId")).toBe(s.id);
  });

  it("move on with a signed webhook, once per change", async () => {
    const s = await newSession();
    const event = { eventID: "ORDER_PROCESSING", webhookData: { id: "ord_api_1", partnerOrderId: s.id, status: "PROCESSING", fiatAmount: 40, cryptoAmount: 38.6, updatedAt: "2026-12-09T10:00:00Z" } };
    const first = await webhook(jwt(event));
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ received: true, outcome: "applied" });
    expect(refreshes).toEqual(["tk_api_secret"]);

    const again = await webhook(jwt(event));
    expect(again.json().outcome).toBe("duplicate");

    const row = await db().rampSession.findUniqueOrThrow({ where: { id: s.id } });
    expect(row.status).toBe("PROCESSING");
    expect(row.providerRef).toBe("ord_api_1");
    expect(row.providerStatus).toBe("PROCESSING");
  });

  it("refuse a webhook signed with another key", async () => {
    const s = await newSession();
    const res = await webhook(jwt({ eventID: "ORDER_COMPLETED", webhookData: { id: "ord_forged", partnerOrderId: s.id, status: "COMPLETED" } }, "forged"));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("invalid_signature");
    expect((await db().rampSession.findUniqueOrThrow({ where: { id: s.id } })).status).toBe("AWAITING_USER");
  });

  it("refuse a body without signed data", async () => {
    const res = await app.inject({ method: "POST", url: "/webhooks/transak", headers: { "content-type": "application/json" }, payload: JSON.stringify({ webhookData: {} }) });
    expect(res.statusCode).toBe(400);
  });
});
