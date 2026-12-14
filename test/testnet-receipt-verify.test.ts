import { describe, expect, it } from "vitest";
import { receiptNetwork } from "../src/stellar/receipt-codec";
import { ReceiptReader } from "../src/stellar/receipt-reader";
import { verifyReceipt } from "../src/stellar/receipt-verify";

/**
 * The receipt verifier against the live testnet: Rampart's receipts
 * contract, SDF's Soroban RPC and Horizon, with no key, no sign-in and no
 * Rampart server. The receipt is the one the recorded fixtures come from.
 *
 * Off by default: it needs the network. RAMPART_TESTNET=1 turns it on.
 * A testnet reset wipes the receipt; then record a new one and update these.
 */
const enabled = process.env.RAMPART_TESTNET === "1";
const CONTRACT = "CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT";
const SESSION = "44a12070-a5d7-4fa3-9a10-af8dc923c1fc";
const RECEIPT_ID = "21f8bf4d3c7a6239f313b1861d5405b0078e6a5c8d4241ce1b3d32c2b7d046f0";
const WALLET = "GDMKEHJKZSDTINH5DUYMULJIFRECVA7CJYWXGHWFTP2KYOKTL23TSPYG";

describe.skipIf(!enabled)("receipt verification on testnet", () => {
  const reader = () => new ReceiptReader({ network: receiptNetwork("TESTNET"), contractId: CONTRACT });

  it("verifies the known receipt without signing in", async () => {
    const v = await verifyReceipt(reader(), RECEIPT_ID);
    expect(v.status).toBe("verified");
    expect(v.receipt).toMatchObject({ wallet: WALLET, amount: "25.5", direction: "ON" });
    expect(v.delivery).toMatchObject({ successful: true, deliveredAmount: "25.5" });
  });

  it("reports a mismatch when the receipt isn't what you were told", async () => {
    const v = await verifyReceipt(reader(), SESSION, { amount: "26" });
    expect(v.status).toBe("mismatched");
    expect(v.reason).toBe("Amount: Expected 26, but the contract says 25.5.");
  });

  it("reports an id the contract doesn't know as not found", async () => {
    expect((await verifyReceipt(reader(), "ab".repeat(32))).status).toBe("not_found");
  });
});
