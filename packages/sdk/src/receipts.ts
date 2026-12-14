import { receiptNetwork, type NetworkName } from "./receipts/receipt-codec.js";
import { type FetchLike, ReceiptReader } from "./receipts/receipt-reader.js";
import { type ExpectedReceipt, type ReceiptVerification, verifyReceipt as verifyWith } from "./receipts/receipt-verify.js";

/**
 * Check a Rampart receipt yourself, without trusting Rampart: the receipt is
 * read straight from the ramp-receipts contract over Soroban RPC, and its
 * delivery transaction from Horizon. No API key, account or sign-in.
 *
 *   import { verifyReceipt } from "@rampart/sdk/receipts";
 *
 *   const result = await verifyReceipt(session.receipt.receipt_id, {
 *     contractId: session.receipt.contract_id,
 *     expected: { wallet: session.wallet_address, amount: session.crypto_amount },
 *   });
 *   if (result.status === "verified") ...
 *
 * `status` is one of:
 * - "verified": the contract has the receipt and Stellar shows the delivery it describes;
 * - "mismatched": it has the receipt, but the delivery on Stellar (or your `expected`) differs;
 * - "not_found": the contract has no receipt for this id;
 * - "temporarily_unavailable": Soroban RPC or Horizon couldn't be read. Nothing was
 *   decided; try again later. It never throws for that.
 *
 * Works in Node 18+ and browsers (SDF's public RPC and Horizon allow browser
 * requests). Needs `@stellar/stellar-sdk` 17 (a peer dependency).
 */

export type {
  CheckId,
  ExpectedReceipt,
  ReceiptLinks,
  ReceiptVerification,
  VerificationCheck,
  VerificationStatus,
} from "./receipts/receipt-verify.js";
export type { OnchainReceipt, NetworkName } from "./receipts/receipt-codec.js";
export { isReceiptRef } from "./receipts/receipt-verify.js";

/** Rampart's ramp-receipts contract on testnet. */
export const TESTNET_RECEIPTS_CONTRACT = "CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT";

/** Rampart's site, which serves the public receipt page at /r/<id>. */
export const RAMPART_SITE = "https://rampartpay.xyz";

export type VerifyReceiptOptions = {
  /** The ramp-receipts contract (C...): a session's `receipt.contract_id`. Defaults to Rampart's testnet contract. */
  contractId?: string;
  /** Defaults to TESTNET. */
  network?: NetworkName;
  /** Your own Soroban RPC, instead of SDF's public one. */
  rpcUrl?: string;
  /** Your own Horizon, instead of SDF's public one. */
  horizonUrl?: string;
  /** What you were told about the receipt; any field that differs makes the result "mismatched". */
  expected?: ExpectedReceipt;
  /** Defaults to the global fetch. */
  fetch?: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
  }>;
};

/**
 * Verifies a receipt by its receipt id (a session's `receipt.receipt_id`),
 * session id or delivery transaction hash. See the module comment for what
 * each status means.
 */
export async function verifyReceipt(id: string, options: VerifyReceiptOptions = {}): Promise<ReceiptVerification> {
  const reader = new ReceiptReader({
    network: receiptNetwork(options.network ?? "TESTNET", { rpcUrl: options.rpcUrl, horizonUrl: options.horizonUrl }),
    contractId: options.contractId ?? TESTNET_RECEIPTS_CONTRACT,
    fetch: options.fetch as FetchLike | undefined,
    // A single receipt needs no event index.
    stellarExpert: false,
  });
  return verifyWith(reader, id, options.expected);
}

/** The public page that shows the same check to anyone, signed in or not: `https://rampartpay.xyz/r/<id>`. */
export function receiptPageUrl(id: string, site: string = RAMPART_SITE): string {
  return `${site.replace(/\/+$/, "")}/r/${encodeURIComponent(id.trim())}`;
}
