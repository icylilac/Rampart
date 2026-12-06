import { readFileSync } from "node:fs";
import { join } from "node:path";
import { nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  NETWORKS,
  assetLabel,
  bytes32Arg,
  decodeReceiptEvent,
  decodeReceiptIdResult,
  decodeReceiptResult,
  detectQuery,
  expertUrl,
  formatAmount,
  fromStroops,
  knownAssets,
  receiptEventTopics,
  receiptIdHex,
  receiptNetwork,
  shorten,
} from "../src/stellar/receipt-codec";
import { receiptId } from "../src/stellar/receipts";

const fixture = <T = any>(name: string): T => JSON.parse(readFileSync(join(__dirname, "fixtures/receipts", name), "utf8"));

// The testnet receipt the README and the site use as their example.
const SESSION = "44a12070-a5d7-4fa3-9a10-af8dc923c1fc";
const RECEIPT_ID = "21f8bf4d3c7a6239f313b1861d5405b0078e6a5c8d4241ce1b3d32c2b7d046f0";
const DELIVERY_TX = "6f4ff6af43841f7caaa57ce60bfc01dbca33c6eab3fa45835cdecdcf72304975";
const WALLET = "GDMKEHJKZSDTINH5DUYMULJIFRECVA7CJYWXGHWFTP2KYOKTL23TSPYG";
const ATTESTER = "GACZV7NOIP7KGN3QPAVC3NOTML6K4T7QKUCNY4QQOAVEXZDYCMJUDOBY";
const XLM_SAC_TESTNET = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

describe("detectQuery", () => {
  it("reads a UUID as a session id and hashes it to its receipt id", () => {
    expect(detectQuery(`  ${SESSION.toUpperCase()} `)).toEqual({ kind: "session", sessionId: SESSION, receiptId: RECEIPT_ID });
  });

  it("reads 64 hex characters as a hash, with or without 0x, in either case", () => {
    expect(detectQuery(DELIVERY_TX)).toEqual({ kind: "hash", hash: DELIVERY_TX });
    expect(detectQuery(`0x${DELIVERY_TX.toUpperCase()}`)).toEqual({ kind: "hash", hash: DELIVERY_TX });
  });

  it("reads a G... account as a wallet, and refuses one with a bad checksum", () => {
    expect(detectQuery(WALLET.toLowerCase())).toEqual({ kind: "wallet", wallet: WALLET });
    const typo = `${WALLET.slice(0, -1)}A`;
    expect(detectQuery(typo)).toMatchObject({ kind: "invalid", reason: expect.stringMatching(/checksum/) });
  });

  it("says why other input isn't searchable", () => {
    expect(detectQuery("   ")).toEqual({ kind: "empty" });
    expect(detectQuery(DELIVERY_TX.slice(1))).toMatchObject({ kind: "invalid", reason: expect.stringMatching(/64 hex characters; this has 63/) });
    expect(detectQuery("CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT")).toMatchObject({ kind: "invalid", reason: expect.stringMatching(/not a G/) });
    expect(detectQuery(`S${"A".repeat(55)}`)).toMatchObject({ kind: "invalid", reason: expect.stringMatching(/secret key/) });
    expect(detectQuery("order-1234")).toMatchObject({ kind: "invalid" });
  });
});

describe("receipt ids", () => {
  it("is the SHA-256 of the session id, the same in the browser module and the service", () => {
    expect(receiptIdHex(SESSION)).toBe(RECEIPT_ID);
    expect(receiptIdHex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(receiptIdHex(SESSION)).toBe(receiptId(SESSION).toString("hex"));
  });

  it("encodes a 32-byte argument and refuses anything else", () => {
    expect(Buffer.from(scValToNative(bytes32Arg(RECEIPT_ID))).toString("hex")).toBe(RECEIPT_ID);
    expect(() => bytes32Arg("abcd")).toThrow(/32 bytes/);
  });
});

describe("amounts and assets", () => {
  it("formats stroops and amounts without rounding", () => {
    expect(fromStroops(255_000_000n)).toBe("25.5");
    expect(fromStroops(1n)).toBe("0.0000001");
    expect(formatAmount("25.5")).toBe("25.50");
    expect(formatAmount("100")).toBe("100.00");
    expect(formatAmount("1234567.1234567")).toBe("1,234,567.1234567");
    expect(formatAmount("not a number")).toBe("not a number");
  });

  it("names the XLM and USDC asset contracts of each network", () => {
    const testnet = receiptNetwork("testnet");
    expect(assetLabel(testnet, XLM_SAC_TESTNET)).toEqual({ code: "XLM", label: "XLM" });
    const usdc = Object.entries(knownAssets(testnet)).find(([, a]) => a.code === "USDC")![0];
    expect(usdc).toMatch(/^C[A-Z2-7]{55}$/);
    // Asset contract ids depend on the network: testnet's XLM isn't mainnet's.
    expect(assetLabel(NETWORKS.PUBLIC, XLM_SAC_TESTNET)).toEqual({ code: null, label: "CDLZFC…CYSC" });
    expect(Object.keys(knownAssets(NETWORKS.PUBLIC))).not.toContain(usdc);
  });

  it("links to stellar.expert on the configured network", () => {
    expect(expertUrl(NETWORKS.TESTNET, "tx", DELIVERY_TX)).toBe(`https://stellar.expert/explorer/testnet/tx/${DELIVERY_TX}`);
    expect(expertUrl(NETWORKS.PUBLIC, "account", WALLET)).toBe(`https://stellar.expert/explorer/public/account/${WALLET}`);
    // A contract wallet has a contract page, not an account page.
    expect(expertUrl(NETWORKS.PUBLIC, "account", XLM_SAC_TESTNET)).toContain("/public/contract/");
  });

  it("takes endpoint overrides and refuses unknown networks", () => {
    expect(receiptNetwork("PUBLIC", { rpcUrl: "https://rpc.example/" }).rpcUrl).toBe("https://rpc.example");
    expect(() => receiptNetwork("futurenet")).toThrow(/Unknown/);
    expect(shorten(WALLET)).toBe("GDMKEH…SPYG");
  });
});

describe("decoding recorded responses", () => {
  it("decodes get's return value from testnet", () => {
    const res = fixture("rpc-get-found.json");
    expect(decodeReceiptResult(res.result.results[0].xdr)).toEqual({
      wallet: WALLET,
      direction: "ON",
      provider: "STRIPE",
      asset: XLM_SAC_TESTNET,
      amount: "25.5",
      txHash: DELIVERY_TX,
      status: "DELIVERED",
      refundTxHash: null,
      recordedAt: new Date("2026-10-19T08:49:32.000Z"),
      attester: ATTESTER,
    });
    expect(decodeReceiptResult(fixture("rpc-get-none.json").result.results[0].xdr)).toBeNull();
  });

  it("decodes receipt_for_tx's return value from testnet", () => {
    expect(decodeReceiptIdResult(fixture("rpc-receipt-for-tx-found.json").result.results[0].xdr)).toBe(RECEIPT_ID);
    expect(decodeReceiptIdResult(fixture("rpc-receipt-for-tx-none.json").result.results[0].xdr)).toBeNull();
  });

  it("decodes the contract's recorded event as RPC and stellar.expert give it", () => {
    const rpc = fixture("rpc-events-recorded.json").result.events[0];
    const expected = { type: "recorded", receiptId: RECEIPT_ID, wallet: WALLET, amount: "25.5" };
    expect(decodeReceiptEvent(rpc.topic, rpc.value)).toEqual(expected);
    const expert = fixture("expert-events.json")._embedded.records;
    expect(expert.map((r: any) => decodeReceiptEvent(r.topicsXdr, r.bodyXdr))).toEqual([expected, null]);
  });

  it("decodes a refund event and ignores attester and admin events", () => {
    const sym = (s: string) => xdr.ScVal.scvSymbol(s).toXDR("base64");
    const topics = [sym("receipt"), sym("refunded"), bytes32Arg(RECEIPT_ID).toXDR("base64")];
    const wallet = nativeToScVal(WALLET, { type: "address" }).toXDR("base64");
    expect(decodeReceiptEvent(topics, wallet)).toEqual({ type: "refunded", receiptId: RECEIPT_ID, wallet: WALLET });
    expect(decodeReceiptEvent([sym("attester"), sym("added")], wallet)).toBeNull();
    expect(decodeReceiptEvent([sym("receipt"), sym("recorded"), sym("x")], wallet)).toBeNull();
  });

  it("filters getEvents to the receipt events", () => {
    const [recorded, refunded] = receiptEventTopics();
    expect(recorded).toEqual(["AAAADwAAAAdyZWNlaXB0AA==", "AAAADwAAAAhyZWNvcmRlZA==", "*"]);
    expect(refunded[1]).toBe(xdr.ScVal.scvSymbol("refunded").toXDR("base64"));
  });
});
