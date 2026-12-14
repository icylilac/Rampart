import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Networks, TransactionBuilder, scValToNative } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { TESTNET_RECEIPTS_CONTRACT, isReceiptRef, receiptPageUrl, verifyReceipt } from "../src/receipts";

/**
 * `@rampart/sdk/receipts` against Rampart's testnet receipt, answered from
 * the service's recorded Soroban RPC and Horizon responses
 * (test/fixtures/receipts at the repo root).
 */
const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, "../../../test/fixtures/receipts", name), "utf8"));

const RECEIPT_ID = "21f8bf4d3c7a6239f313b1861d5405b0078e6a5c8d4241ce1b3d32c2b7d046f0";
const DELIVERY_TX = "6f4ff6af43841f7caaa57ce60bfc01dbca33c6eab3fa45835cdecdcf72304975";
const SESSION = "44a12070-a5d7-4fa3-9a10-af8dc923c1fc";
const WALLET = "GDMKEHJKZSDTINH5DUYMULJIFRECVA7CJYWXGHWFTP2KYOKTL23TSPYG";

const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function chain(opts: { rpc?: "down"; ops?: unknown[]; rpcUrl?: string; horizonUrl?: string } = {}) {
  const urls: string[] = [];
  const rpcUrl = opts.rpcUrl ?? "https://soroban-testnet.stellar.org";
  const horizonUrl = opts.horizonUrl ?? "https://horizon-testnet.stellar.org";
  const fetch = async (url: string, init?: { body?: string }) => {
    urls.push(url);
    if (url === rpcUrl) {
      if (opts.rpc === "down") return json(503, {});
      const tx = TransactionBuilder.fromXDR(JSON.parse(init!.body!).params.transaction, Networks.TESTNET) as any;
      const call = tx.operations[0].func.invokeContract;
      const fn = new TextDecoder().decode(call.functionName.bytes);
      const arg = Buffer.from(scValToNative(call.args[0])).toString("hex");
      if (fn === "get") return json(200, fixture(arg === RECEIPT_ID ? "rpc-get-found.json" : "rpc-get-none.json"));
      return json(200, fixture(arg === DELIVERY_TX ? "rpc-receipt-for-tx-found.json" : "rpc-receipt-for-tx-none.json"));
    }
    if (url === `${horizonUrl}/transactions/${DELIVERY_TX}`) return json(200, fixture("horizon-delivery-tx.json"));
    if (url === `${horizonUrl}/transactions/${DELIVERY_TX}/operations?limit=200`) {
      return json(200, opts.ops ? { _embedded: { records: opts.ops } } : fixture("horizon-delivery-ops.json"));
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { fetch, urls };
}

describe("verifyReceipt", () => {
  it("verifies Rampart's testnet receipt by default, with no key", async () => {
    const { fetch, urls } = chain();
    const v = await verifyReceipt(RECEIPT_ID, { fetch });
    expect(v).toMatchObject({ status: "verified", contractId: TESTNET_RECEIPTS_CONTRACT, network: "TESTNET", receipt: { wallet: WALLET, amount: "25.5" } });
    expect(new Set(urls.map((u) => new URL(u).host))).toEqual(new Set(["soroban-testnet.stellar.org", "horizon-testnet.stellar.org"]));
  });

  it("reports a mismatch with what you expected", async () => {
    const v = await verifyReceipt(SESSION, { fetch: chain().fetch, expected: { wallet: WALLET, amount: "20" } });
    expect(v.status).toBe("mismatched");
    expect(v.reason).toBe("Amount: Expected 20, but the contract says 25.5.");
  });

  it("reports a mismatch with the delivery on Stellar", async () => {
    const ops = [{ type: "payment", asset_type: "native", from: WALLET, to: "GBSRRF6TG3DV6QVUOEUEQ2AY73QYLAU62EACO2Y3VUL5ZTU4WBKFLIRV", amount: "25.5" }];
    const v = await verifyReceipt(DELIVERY_TX, { fetch: chain({ ops }).fetch });
    expect(v.status).toBe("mismatched");
    expect(v.checks.find((c) => c.id === "delivery_payment")?.ok).toBe(false);
  });

  it("reports an unknown id as not found", async () => {
    expect((await verifyReceipt("cd".repeat(32), { fetch: chain().fetch })).status).toBe("not_found");
  });

  it("returns temporarily_unavailable instead of throwing when RPC is down", async () => {
    const v = await verifyReceipt(RECEIPT_ID, { fetch: chain({ rpc: "down" }).fetch });
    expect(v).toMatchObject({ status: "temporarily_unavailable", unavailable: { source: "Soroban RPC" } });
  });

  it("uses your own RPC and Horizon when given", async () => {
    const own = { rpcUrl: "https://rpc.example", horizonUrl: "https://horizon.example" };
    const { fetch, urls } = chain(own);
    const v = await verifyReceipt(RECEIPT_ID, { fetch, rpcUrl: `${own.rpcUrl}/`, horizonUrl: own.horizonUrl });
    expect(v.status).toBe("verified");
    expect(urls.every((u) => u.startsWith(own.rpcUrl) || u.startsWith(own.horizonUrl))).toBe(true);
  });

  it("rejects a contract that isn't a contract address", async () => {
    await expect(verifyReceipt(RECEIPT_ID, { contractId: WALLET, fetch: chain().fetch })).rejects.toThrow("Not a contract address");
  });
});

describe("receiptPageUrl and isReceiptRef", () => {
  it("links the public receipt page", () => {
    expect(receiptPageUrl(RECEIPT_ID)).toBe(`https://rampartpay.xyz/r/${RECEIPT_ID}`);
    expect(receiptPageUrl(` ${SESSION} `, "http://localhost:5173/")).toBe(`http://localhost:5173/r/${SESSION}`);
  });

  it("tells receipt ids, session ids and hashes from anything else", () => {
    expect([RECEIPT_ID, SESSION, `0x${DELIVERY_TX}`].every(isReceiptRef)).toBe(true);
    expect(isReceiptRef(WALLET)).toBe(false);
  });
});
