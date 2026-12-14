import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Asset, Networks, TransactionBuilder, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { receiptNetwork, receiptIdHex } from "../src/stellar/receipt-codec";
import { type FetchLike, ReceiptReader } from "../src/stellar/receipt-reader";
import { deliveredStroops, isReceiptRef, verifyReceipt } from "../src/stellar/receipt-verify";

/**
 * The receipt verifier against Rampart's testnet deployment, answered from
 * responses recorded from Soroban RPC and Horizon (test/fixtures/receipts).
 * The known receipt: session 44a12070-…, 25.5 XLM delivered to GDMK…SPYG by
 * transaction 6f4ff6af…, recorded in CDJK…KUYT.
 */
const fixture = <T = any>(name: string): T => JSON.parse(readFileSync(join(__dirname, "fixtures/receipts", name), "utf8"));

const NET = receiptNetwork("TESTNET");
const CONTRACT = "CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT";
const SESSION = "44a12070-a5d7-4fa3-9a10-af8dc923c1fc";
const RECEIPT_ID = "21f8bf4d3c7a6239f313b1861d5405b0078e6a5c8d4241ce1b3d32c2b7d046f0";
const DELIVERY_TX = "6f4ff6af43841f7caaa57ce60bfc01dbca33c6eab3fa45835cdecdcf72304975";
const REFUND_TX = "aa".repeat(32);
const WALLET = "GDMKEHJKZSDTINH5DUYMULJIFRECVA7CJYWXGHWFTP2KYOKTL23TSPYG";
const OTHER_WALLET = "GACZV7NOIP7KGN3QPAVC3NOTML6K4T7QKUCNY4QQOAVEXZDYCMJUDOBY";
const SENDER = "GBSRRF6TG3DV6QVUOEUEQ2AY73QYLAU62EACO2Y3VUL5ZTU4WBKFLIRV";
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/** The recorded get() answer, with fields of the receipt struct replaced (Stellar SDK 17 decodes XDR to plain objects). */
function getAnswer(change: Record<string, xdr.ScVal> = {}) {
  const answer = fixture("rpc-get-found.json");
  const value = xdr.ScVal.fromXDR(answer.result.results[0].xdr, "base64") as any;
  for (const entry of value.map) {
    const name = String(entry.key.sym);
    if (name in change) entry.val = change[name];
  }
  answer.result.results[0].xdr = value.toXDR("base64");
  return answer;
}

const refunded = (tx: string | null) =>
  xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Refunded"), ...(tx ? [nativeToScVal(Buffer.from(tx, "hex"), { type: "bytes" })] : [])]);

function simulatedCall(body: { params: { transaction: string } }) {
  const tx = TransactionBuilder.fromXDR(body.params.transaction, Networks.TESTNET) as any;
  const call = tx.operations[0].func.invokeContract;
  return { fn: new TextDecoder().decode(call.functionName.bytes), arg: Buffer.from(scValToNative(call.args[0])).toString("hex") };
}

type Fake = {
  receipt?: Record<string, xdr.ScVal>;
  rpc?: "ok" | "down" | "throws";
  tx?: "found" | "missing" | "failed" | "down";
  ops?: unknown[];
  refundTx?: "found" | "missing" | "failed";
};

/** Answers like Soroban RPC and Horizon on testnet; anything else fails the test. Keeps every URL asked. */
function fakeFetch(opts: Fake = {}) {
  const urls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    urls.push(url);
    if (url === NET.rpcUrl) {
      if (opts.rpc === "throws") throw new Error("ECONNREFUSED");
      if (opts.rpc === "down") return json(503, {});
      const body = JSON.parse(init!.body!);
      if (body.method !== "simulateTransaction") throw new Error(`unexpected RPC call ${body.method}`);
      const { fn, arg } = simulatedCall(body);
      if (fn === "get") return json(200, arg === RECEIPT_ID ? getAnswer(opts.receipt) : fixture("rpc-get-none.json"));
      if (fn === "receipt_for_tx") return json(200, fixture(arg === DELIVERY_TX ? "rpc-receipt-for-tx-found.json" : "rpc-receipt-for-tx-none.json"));
      throw new Error(`unexpected contract call ${fn}`);
    }
    const tx = /^https:\/\/horizon-testnet\.stellar\.org\/transactions\/([0-9a-f]{64})(\/operations\?limit=200)?$/.exec(url);
    if (tx) {
      const [, hash, ops] = tx;
      if (hash === REFUND_TX) {
        if (opts.refundTx === "missing") return json(404, {});
        return json(200, { ...fixture("horizon-delivery-tx.json"), hash, successful: opts.refundTx !== "failed", ledger: 5300000 });
      }
      if (opts.tx === "down") return json(502, {});
      if (opts.tx === "missing") return json(404, {});
      if (ops) return json(200, opts.ops ? { _embedded: { records: opts.ops } } : fixture("horizon-delivery-ops.json"));
      return json(200, { ...fixture("horizon-delivery-tx.json"), successful: opts.tx !== "failed" });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { fetch, urls };
}

const check = (opts: Fake = {}) => {
  const fake = fakeFetch(opts);
  return { reader: new ReceiptReader({ network: NET, contractId: CONTRACT, fetch: fake.fetch }), urls: fake.urls };
};

const payment = (over: Record<string, unknown> = {}) => ({ type: "payment", asset_type: "native", from: SENDER, to: WALLET, amount: "25.5000000", ...over });

describe("verifyReceipt: verified", () => {
  it("verifies the known testnet receipt by its receipt id", async () => {
    const { reader } = check();
    const v = await verifyReceipt(reader, RECEIPT_ID);
    expect(v).toMatchObject({
      status: "verified",
      via: "receipt_id",
      receiptId: RECEIPT_ID,
      contractId: CONTRACT,
      network: "TESTNET",
      receipt: { wallet: WALLET, direction: "ON", amount: "25.5", txHash: DELIVERY_TX, status: "DELIVERED" },
      delivery: { ledger: 5275234, successful: true, deliveredAmount: "25.5", sourceAccount: SENDER },
    });
    expect(v.checks.map((c) => [c.id, c.ok])).toEqual([
      ["receipt", true],
      ["delivery_tx", true],
      ["delivery_successful", true],
      ["delivery_payment", true],
      ["delivery_amount", true],
    ]);
    expect(v.reason).toBe("The contract's receipt matches the delivery on Stellar.");
  });

  it("opens the same receipt by its session id and by its delivery transaction", async () => {
    const bySession = await verifyReceipt(check().reader, SESSION);
    expect(bySession).toMatchObject({ status: "verified", via: "session", receiptId: RECEIPT_ID });
    const byTx = await verifyReceipt(check().reader, `0x${DELIVERY_TX.toUpperCase()}`);
    expect(byTx).toMatchObject({ status: "verified", via: "tx", receiptId: RECEIPT_ID });
  });

  it("links the contract, wallet and delivery transaction on stellar.expert", async () => {
    const v = await verifyReceipt(check().reader, RECEIPT_ID);
    expect(v.links).toEqual({
      contract: `https://stellar.expert/explorer/testnet/contract/${CONTRACT}`,
      wallet: `https://stellar.expert/explorer/testnet/account/${WALLET}`,
      deliveryTx: `https://stellar.expert/explorer/testnet/tx/${DELIVERY_TX}`,
    });
  });

  it("needs no sign-in: it reads only Soroban RPC and Horizon, never Rampart", async () => {
    const { reader, urls } = check();
    await verifyReceipt(reader, RECEIPT_ID);
    const hosts = new Set(urls.map((u) => new URL(u).host));
    expect([...hosts].sort()).toEqual(["horizon-testnet.stellar.org", "soroban-testnet.stellar.org"]);
  });

  it("verifies what you expected when it matches", async () => {
    const v = await verifyReceipt(check().reader, RECEIPT_ID, {
      wallet: WALLET.toLowerCase(),
      amount: "25.5000000",
      asset: "xlm",
      direction: "ON",
      txHash: DELIVERY_TX,
      status: "DELIVERED",
    });
    expect(v.status).toBe("verified");
    expect(v.checks.filter((c) => c.id.startsWith("expected_")).every((c) => c.ok)).toBe(true);
  });
});
