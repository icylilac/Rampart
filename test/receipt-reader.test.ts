import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Networks, TransactionBuilder, nativeToScVal, scValToNative } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { bytes32Arg, detectQuery, receiptNetwork } from "../src/stellar/receipt-codec";
import { type FetchLike, type LeadSource, ReceiptReader, rampartLeadSource } from "../src/stellar/receipt-reader";

const fixture = <T = any>(name: string): T => JSON.parse(readFileSync(join(__dirname, "fixtures/receipts", name), "utf8"));

const CONTRACT = "CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT";
const SESSION = "44a12070-a5d7-4fa3-9a10-af8dc923c1fc";
const RECEIPT_ID = "21f8bf4d3c7a6239f313b1861d5405b0078e6a5c8d4241ce1b3d32c2b7d046f0";
const DELIVERY_TX = "6f4ff6af43841f7caaa57ce60bfc01dbca33c6eab3fa45835cdecdcf72304975";
const RECORD_TX = "d7ee4c84b293c1692f8fcb20e718f9a0cdbdb52c33e67231f8da1b089b82381b";
const WALLET = "GDMKEHJKZSDTINH5DUYMULJIFRECVA7CJYWXGHWFTP2KYOKTL23TSPYG";
const OTHER_WALLET = "GACZV7NOIP7KGN3QPAVC3NOTML6K4T7QKUCNY4QQOAVEXZDYCMJUDOBY";

const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/** The contract call inside a simulateTransaction request: its function and first argument's hex. */
function simulatedCall(body: { params: { transaction: string } }) {
  const tx = TransactionBuilder.fromXDR(body.params.transaction, Networks.TESTNET) as any;
  const call = tx.operations[0].func.invokeContract;
  return { fn: new TextDecoder().decode(call.functionName.bytes), arg: Buffer.from(scValToNative(call.args[0])).toString("hex") };
}

type Fake = {
  events?: "recorded" | "empty" | "down";
  expert?: "events" | "down" | "missing";
  horizon?: "found" | "missing";
};

/** A fetch that answers from the recorded testnet responses, and remembers what was asked. */
function fakeFetch(opts: Fake = {}) {
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    if (url === receiptNetwork("TESTNET").rpcUrl) {
      const body = JSON.parse(init!.body!);
      calls.push(`rpc ${body.method}`);
      if (body.method === "getHealth") return json(200, fixture("rpc-health.json"));
      if (body.method === "getEvents") {
        if (opts.events === "down") return json(503, {});
        expect(body.params.filters[0]).toMatchObject({ type: "contract", contractIds: [CONTRACT] });
        return json(200, fixture(opts.events === "recorded" ? "rpc-events-recorded.json" : "rpc-events-empty.json"));
      }
      if (body.method === "simulateTransaction") {
        const { fn, arg } = simulatedCall(body);
        calls.push(`${fn} ${arg.slice(0, 8)}`);
        if (fn === "get") return json(200, fixture(arg === RECEIPT_ID ? "rpc-get-found.json" : "rpc-get-none.json"));
        if (fn === "receipt_for_tx") return json(200, fixture(arg === DELIVERY_TX ? "rpc-receipt-for-tx-found.json" : "rpc-receipt-for-tx-none.json"));
      }
      throw new Error(`unexpected RPC call ${body.method}`);
    }
    if (url.startsWith("https://horizon-testnet.stellar.org/transactions/")) {
      calls.push("horizon");
      return opts.horizon === "missing" ? json(404, {}) : json(200, fixture("horizon-delivery-tx.json"));
    }
    if (url.startsWith(`https://api.stellar.expert/explorer/testnet/contract/${CONTRACT}/events`)) {
      calls.push("expert");
      if (opts.expert === "down") throw new Error("ECONNRESET");
      if (opts.expert === "missing") return json(404, {});
      return json(200, fixture("expert-events.json"));
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { fetch, calls };
}

const reader = (opts: Fake = {}, leadSources: LeadSource[] = []) => {
  const fake = fakeFetch({ expert: "events", events: "empty", ...opts });
  return { reader: new ReceiptReader({ network: receiptNetwork("TESTNET"), contractId: CONTRACT, fetch: fake.fetch, leadSources }), calls: fake.calls };
};

describe("ReceiptReader", () => {
  it("finds a session's receipt by its hashed id", async () => {
    const { reader: r, calls } = reader({ events: "recorded" });
    const res = await r.lookup(detectQuery(SESSION));
    expect(res).toMatchObject({
      kind: "receipt",
      via: "session",
      found: { receiptId: RECEIPT_ID, contractId: CONTRACT, recordTxHash: RECORD_TX, refundedAt: null, receipt: { wallet: WALLET, amount: "25.5", status: "DELIVERED" } },
    });
    expect(calls).toContain(`get ${RECEIPT_ID.slice(0, 8)}`);
  });

  it("finds a receipt by its delivery transaction, then by receipt id", async () => {
    const { reader: r, calls } = reader();
    expect(await r.lookup(detectQuery(DELIVERY_TX))).toMatchObject({ kind: "receipt", via: "tx", found: { receiptId: RECEIPT_ID } });
    expect(calls.filter((c) => c.startsWith("receipt_for_tx") || c.startsWith("get "))).toEqual([`receipt_for_tx ${DELIVERY_TX.slice(0, 8)}`, `get ${RECEIPT_ID.slice(0, 8)}`]);

    const byId = reader();
    expect(await byId.reader.lookup(detectQuery(RECEIPT_ID))).toMatchObject({ kind: "receipt", via: "receipt_id", found: { receiptId: RECEIPT_ID } });
  });

  it("says when nothing matches", async () => {
    const { reader: r } = reader();
    const q = detectQuery("11".repeat(32));
    expect(await r.lookup(q)).toEqual({ kind: "not_found", query: q });
    expect(await r.lookup(detectQuery("00000000-0000-4000-8000-000000000000"))).toMatchObject({ kind: "not_found" });
  });

  it("lists a wallet's receipts from stellar.expert when RPC's window has none, re-read from the contract", async () => {
    const { reader: r, calls } = reader({ events: "empty" });
    const res = await r.lookup(detectQuery(WALLET));
    if (res.kind !== "wallet") throw new Error(res.kind);
    expect(res.receipts.map((f) => [f.receiptId, f.foundBy])).toEqual([[RECEIPT_ID, ["stellar.expert"]]]);
    expect(res.rejected).toEqual([]);
    expect(res.sources).toEqual([
      { source: "rpc", ok: true, events: 0, from: new Date(1795948350 * 1000), to: new Date(1796553148 * 1000) },
      { source: "stellar.expert", ok: true, events: 1 },
    ]);
    expect(calls).toContain(`get ${RECEIPT_ID.slice(0, 8)}`);
  });

  it("keeps working, and says so, when an index is down", async () => {
    const { reader: r } = reader({ events: "recorded", expert: "down" });
    const res = await r.walletReceipts(WALLET);
    expect(res.receipts.map((f) => [f.receiptId, f.foundBy, f.recordTxHash])).toEqual([[RECEIPT_ID, ["rpc"], RECORD_TX]]);
    expect(res.sources[1]).toMatchObject({ source: "stellar.expert", ok: false, error: expect.stringMatching(/ECONNRESET/) });

    const none = reader({ events: "down", expert: "missing" });
    const empty = await none.reader.walletReceipts(WALLET);
    expect(empty.receipts).toEqual([]);
    expect(empty.sources).toMatchObject([{ source: "rpc", ok: false, error: expect.stringMatching(/HTTP 503/) }, { source: "stellar.expert", ok: true, events: 0 }]);
  });

  it("lists only what the contract confirms for the wallet, and says why it dropped the rest", async () => {
    const liar: LeadSource = async () => ({
      leads: [
        { receiptId: RECEIPT_ID, source: "rampart" },
        { receiptId: "22".repeat(32), source: "rampart" },
      ],
      report: { source: "rampart", ok: true, events: 2 },
    });
    const { reader: r } = reader({}, [liar]);
    // RECEIPT_ID belongs to WALLET, so for OTHER_WALLET both leads are wrong.
    const res = await r.walletReceipts(OTHER_WALLET);
    expect(res.receipts).toEqual([]);
    expect(res.rejected).toEqual(
      expect.arrayContaining([
        { receiptId: RECEIPT_ID, sources: ["rampart"], reason: `The contract says this receipt is for ${WALLET}.` },
        { receiptId: "22".repeat(32), sources: ["rampart"], reason: "The contract has no receipt with this id." },
      ]),
    );
  });

  it("takes leads from a Rampart server's GET /v1/receipts, for this contract only", async () => {
    const asked: string[] = [];
    const api: FetchLike = async (url) => {
      asked.push(url);
      return json(200, {
        object: "list",
        has_more: false,
        data: [
          { contract_id: CONTRACT, receipt_id: RECEIPT_ID, receipt_tx_hash: RECORD_TX, refunded_at: null },
          // Another deployment's receipt: not this contract's to check.
          { contract_id: "CCCIDUCFQMTMAGESMPTB3MFW4TURS62ORSZNICFOE6MNQZO3MI7F6QRJ", receipt_id: "33".repeat(32), receipt_tx_hash: null, refunded_at: null },
        ],
      });
    };
    const source = rampartLeadSource({ apiUrl: "https://api.example/", contractId: CONTRACT, fetch: api });
    const { reader: r } = reader({ expert: "missing" }, [source]);
    const res = await r.walletReceipts(WALLET);
    expect(asked).toEqual([`https://api.example/v1/receipts?wallet=${WALLET}&limit=100`]);
    expect(res.receipts.map((f) => [f.receiptId, f.foundBy, f.recordTxHash])).toEqual([[RECEIPT_ID, ["rampart"], RECORD_TX]]);
    expect(res.sources[2]).toEqual({ source: "rampart", ok: true, events: 1 });

    const down = rampartLeadSource({ apiUrl: "https://api.example", contractId: CONTRACT, fetch: async () => json(429, {}) });
    expect(await down(WALLET)).toEqual({ leads: [], report: { source: "rampart", ok: false, events: 0, error: "Rampart API: returned HTTP 429" } });
  });

  it("leaves stellar.expert out when told to, as browsers on other sites must", async () => {
    const fake = fakeFetch({ events: "empty", expert: "events" });
    const r = new ReceiptReader({ network: receiptNetwork("TESTNET"), contractId: CONTRACT, fetch: fake.fetch, stellarExpert: false });
    const res = await r.walletReceipts(WALLET);
    expect(res.receipts).toEqual([]);
    expect(res.sources.map((s) => s.source)).toEqual(["rpc"]);
    expect(fake.calls).not.toContain("expert");
  });

  it("confirms the delivery on Horizon", async () => {
    const { reader: r } = reader();
    expect(await r.horizonTx(DELIVERY_TX)).toEqual({
      found: true,
      successful: true,
      ledger: 5275234,
      createdAt: new Date("2026-10-19T08:49:17Z"),
      sourceAccount: "GBSRRF6TG3DV6QVUOEUEQ2AY73QYLAU62EACO2Y3VUL5ZTU4WBKFLIRV",
    });
    expect(await reader({ horizon: "missing" }).reader.horizonTx(DELIVERY_TX)).toEqual({ found: false });
  });

  it("reports a failed simulation instead of a receipt", async () => {
    const fetch: FetchLike = async () => json(200, { jsonrpc: "2.0", id: 1, result: { error: "HostError: Error(Storage, MissingValue)\nmore", latestLedger: 1 } });
    const r = new ReceiptReader({ network: receiptNetwork("TESTNET"), contractId: CONTRACT, fetch });
    await expect(r.get(RECEIPT_ID)).rejects.toThrow("Soroban RPC: simulate get: HostError: Error(Storage, MissingValue)");
    expect(() => new ReceiptReader({ network: receiptNetwork("TESTNET"), contractId: "nope" })).toThrow(/contract address/);
  });

  it("sends get the receipt id as BytesN<32>", () => {
    const arg = bytes32Arg(RECEIPT_ID);
    expect(arg.type).toBe("scvBytes");
    expect(nativeToScVal(Buffer.from(RECEIPT_ID, "hex")).toXDR("base64")).toBe(arg.toXDR("base64"));
  });
});

describe("ReceiptReader.horizonOperations", () => {
  const withHorizon = (status: number, body: unknown = {}) => {
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(url);
      return json(status, body);
    };
    return { reader: new ReceiptReader({ network: receiptNetwork("TESTNET"), contractId: CONTRACT, fetch }), urls };
  };

  it("lists a transaction's operations in one page", async () => {
    const { reader: r, urls } = withHorizon(200, fixture("horizon-delivery-ops.json"));
    const ops = await r.horizonOperations(DELIVERY_TX);
    expect(urls).toEqual([`https://horizon-testnet.stellar.org/transactions/${DELIVERY_TX}/operations?limit=200`]);
    expect(ops).toEqual([expect.objectContaining({ type: "payment", to: WALLET, amount: "25.5000000", asset_type: "native" })]);
  });

  it("is null for a transaction Horizon doesn't know, and a read error when Horizon fails", async () => {
    expect(await withHorizon(404).reader.horizonOperations(DELIVERY_TX)).toBeNull();
    await expect(withHorizon(503).reader.horizonOperations(DELIVERY_TX)).rejects.toThrow("Horizon: returned HTTP 503");
  });
});
