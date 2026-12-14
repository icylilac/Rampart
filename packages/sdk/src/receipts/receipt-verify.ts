// Generated from src/stellar/receipt-verify.ts by packages/sdk/scripts/sync-receipts.mjs. Don't edit: change the original and run the script.
import { Asset } from "@stellar/stellar-sdk";
import { type OnchainReceipt, type ReceiptNetwork, assetLabel, expertUrl, fromStroops, receiptIdHex, toStroops } from "./receipt-codec.js";
import { type HorizonOp, type ReceiptReader, ReceiptReadError } from "./receipt-reader.js";

/**
 * Verifies one receipt from the ramp-receipts contract against Stellar
 * itself: the contract's record, then the delivery transaction on Horizon.
 * Runs anywhere `fetch` does (the site's /r/<id> page, the SDK's
 * `@rampart/sdk/receipts`), with no key, no account and no Rampart server.
 * The reads are the receipts explorer's and `pnpm run receipt:check`'s
 * (receipt-reader.ts); this adds the verdict.
 */

/**
 * - verified: the contract has the receipt and Stellar shows the delivery it describes.
 * - mismatched: the contract has the receipt, but Stellar (or what you expected) says otherwise.
 * - not_found: the contract has no receipt for this id.
 * - temporarily_unavailable: Soroban RPC or Horizon couldn't be read; nothing was decided.
 */
export type VerificationStatus = "verified" | "mismatched" | "not_found" | "temporarily_unavailable";

export type CheckId =
  | "receipt"
  | "delivery_tx"
  | "delivery_successful"
  | "delivery_payment"
  | "delivery_amount"
  | "refund_tx"
  | "expected_wallet"
  | "expected_amount"
  | "expected_asset"
  | "expected_direction"
  | "expected_tx_hash"
  | "expected_status";

/** One thing that was checked: passed, failed, or (null) couldn't be checked. */
export type VerificationCheck = { id: CheckId; ok: boolean | null; label: string; detail: string };

/**
 * What you were told about the receipt elsewhere (a Rampart session, a
 * support ticket), to hold against the contract. Every field is optional;
 * any that differs makes the result mismatched.
 */
export type ExpectedReceipt = {
  wallet?: string;
  /** Decimal string, e.g. "25.5". Compared to the stroop. */
  amount?: string;
  /** Asset code ("USDC", "XLM") or its Stellar Asset Contract address (C...). */
  asset?: string;
  direction?: "ON" | "OFF";
  txHash?: string;
  status?: "DELIVERED" | "REFUNDED";
};

export type ReceiptLinks = {
  contract: string;
  wallet?: string;
  deliveryTx?: string;
  refundTx?: string;
};

export type ReceiptVerification = {
  status: VerificationStatus;
  /** One sentence on why. */
  reason: string;
  /** What was asked for, as given. */
  id: string;
  /** How the id was read: a receipt id, a session id, or a delivery transaction hash. */
  via: "receipt_id" | "session" | "tx" | null;
  receiptId: string | null;
  contractId: string;
  network: ReceiptNetwork["name"];
  /** The receipt as the contract returned it; absent when not found or unavailable before the read. */
  receipt?: OnchainReceipt;
  /** The delivery transaction as Horizon reported it. */
  delivery?: { ledger: number; createdAt: Date; sourceAccount: string; successful: boolean; deliveredAmount: string | null };
  checks: VerificationCheck[];
  /** Pages on stellar.expert, a third-party explorer, to look at the same records. */
  links: ReceiptLinks;
  /** Which read failed, when temporarily_unavailable. */
  unavailable?: { source: string; message: string };
  checkedAt: Date;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64 = /^(?:0x)?[0-9a-f]{64}$/i;

/** Whether `id` is something a receipt can be opened by: a receipt id, session id or delivery transaction hash. */
export function isReceiptRef(id: string): boolean {
  const v = id.trim();
  return UUID.test(v) || HEX64.test(v);
}

const DELIVERY_TYPES = new Set(["payment", "path_payment_strict_receive", "path_payment_strict_send"]);

/** The Stellar Asset Contract address of an operation's asset, from Horizon's type/code/issuer. */
function sacOf(net: ReceiptNetwork, assetType?: string, code?: string, issuer?: string): string | null {
  try {
    if (assetType === "native") return Asset.native().contractId(net.passphrase);
    if (code && issuer) return new Asset(code, issuer).contractId(net.passphrase);
  } catch {
    // A malformed asset matches nothing.
  }
  return null;
}

/** create_claimable_balance's "native" or "CODE:ISSUER" as a contract address. */
function sacOfCanonical(net: ReceiptNetwork, canonical?: string): string | null {
  if (!canonical) return null;
  if (canonical === "native") return sacOf(net, "native");
  const [code, issuer] = canonical.split(":");
  return sacOf(net, "credit", code, issuer);
}

const stroops = (amount: string | undefined): bigint => {
  try {
    return amount ? toStroops(amount) : 0n;
  } catch {
    return 0n;
  }
};

/**
 * How much of the receipt's asset the transaction moved to the wallet (an
 * on-ramp) or from it (an off-ramp), the way Rampart counted it before
 * recording: payments and path payments, claimable balances the wallet can
 * claim (anchors use these when a trustline is missing), and Stellar Asset
 * Contract transfers made by a contract call (contract wallets).
 */
export function deliveredStroops(net: ReceiptNetwork, receipt: Pick<OnchainReceipt, "wallet" | "direction" | "asset">, ops: HorizonOp[]): bigint {
  const on = receipt.direction === "ON";
  const moves = (from?: string, to?: string) => (on ? to === receipt.wallet : from === receipt.wallet);
  let total = 0n;
  for (const op of ops) {
    if (DELIVERY_TYPES.has(op.type)) {
      const from = op.from ?? op.source_account;
      if (moves(from, op.to) && sacOf(net, op.asset_type, op.asset_code, op.asset_issuer) === receipt.asset) total += stroops(op.amount);
    } else if (op.type === "create_claimable_balance" && on) {
      if (op.claimants?.some((c) => c.destination === receipt.wallet) && sacOfCanonical(net, op.asset) === receipt.asset) total += stroops(op.amount);
    } else if (op.type === "invoke_host_function") {
      for (const c of op.asset_balance_changes ?? []) {
        if (c.type === "transfer" && moves(c.from, c.to) && sacOf(net, c.asset_type, c.asset_code, c.asset_issuer) === receipt.asset) {
          total += stroops(c.amount);
        }
      }
    }
  }
  return total;
}

/** The receipt id an id names, and how it was read; null when the contract has none. */
async function resolve(reader: ReceiptReader, id: string): Promise<{ receiptId: string; via: "receipt_id" | "session" | "tx"; receipt: OnchainReceipt } | null> {
  const v = id.trim();
  if (UUID.test(v)) {
    const receiptId = receiptIdHex(v.toLowerCase());
    const receipt = await reader.get(receiptId);
    return receipt ? { receiptId, via: "session", receipt } : null;
  }
  const hex = v.replace(/^0x/i, "").toLowerCase();
  // /r/<id> links carry receipt ids, so try that first; a pasted delivery transaction hash next.
  const direct = await reader.get(hex);
  if (direct) return { receiptId: hex, via: "receipt_id", receipt: direct };
  const byTx = await reader.receiptForTx(hex);
  if (!byTx) return null;
  const receipt = await reader.get(byTx);
  return receipt ? { receiptId: byTx, via: "tx", receipt } : null;
}

function expectedChecks(net: ReceiptNetwork, r: OnchainReceipt, expected: ExpectedReceipt): VerificationCheck[] {
  const checks: VerificationCheck[] = [];
  const add = (id: CheckId, label: string, ok: boolean, want: string, got: string) =>
    checks.push({ id, ok, label, detail: ok ? `Matches: ${got}.` : `Expected ${want}, but the contract says ${got}.` });
  if (expected.wallet !== undefined) add("expected_wallet", "Wallet", expected.wallet.trim().toUpperCase() === r.wallet, expected.wallet, r.wallet);
  if (expected.amount !== undefined) {
    let ok = false;
    try {
      ok = toStroops(expected.amount) === toStroops(r.amount);
    } catch {
      ok = false;
    }
    add("expected_amount", "Amount", ok, expected.amount, r.amount);
  }
  if (expected.asset !== undefined) {
    const want = expected.asset.trim();
    const label = assetLabel(net, r.asset);
    const ok = want.startsWith("C") && want.length === 56 ? want === r.asset : label.code !== null && want.toUpperCase() === label.code;
    add("expected_asset", "Asset", ok, want, label.code ?? r.asset);
  }
  if (expected.direction !== undefined) add("expected_direction", "Direction", expected.direction === r.direction, expected.direction, r.direction);
  if (expected.txHash !== undefined) {
    const want = expected.txHash.trim().replace(/^0x/i, "").toLowerCase();
    add("expected_tx_hash", "Delivery transaction", want === r.txHash, want, r.txHash);
  }
  if (expected.status !== undefined) add("expected_status", "Status", expected.status === r.status, expected.status, r.status);
  return checks;
}

/**
 * Checks a receipt by its receipt id, session id or delivery transaction
 * hash. Never throws for a failed read: a Soroban RPC or Horizon outage is
 * `temporarily_unavailable`, and nothing is decided until the reads succeed.
 */
export async function verifyReceipt(reader: ReceiptReader, id: string, expected: ExpectedReceipt = {}): Promise<ReceiptVerification> {
  const net = reader.network;
  const links: ReceiptLinks = { contract: expertUrl(net, "contract", reader.contractId) };
  const base = { id, contractId: reader.contractId, network: net.name, links, checks: [] as VerificationCheck[] };
  const done = (status: VerificationStatus, reason: string, extra: Partial<ReceiptVerification> = {}): ReceiptVerification => ({
    via: null,
    receiptId: null,
    ...base,
    ...extra,
    status,
    reason,
    checkedAt: new Date(),
  });

  if (!isReceiptRef(id)) {
    return done("not_found", "That isn't a receipt id, session id or transaction hash: receipt ids and transaction hashes are 64 hex characters.");
  }

  const checks = base.checks;
  let found: Awaited<ReturnType<typeof resolve>>;
  try {
    found = await resolve(reader, id);
  } catch (e) {
    return unavailable(done, e, {});
  }
  if (!found) return done("not_found", `The contract ${reader.contractId} has no receipt for this id.`);

  const { receiptId, via, receipt: r } = found;
  links.wallet = expertUrl(net, "account", r.wallet);
  links.deliveryTx = expertUrl(net, "tx", r.txHash);
  if (r.refundTxHash) links.refundTx = expertUrl(net, "tx", r.refundTxHash);
  const known = { via, receiptId, receipt: r };
  checks.push({ id: "receipt", ok: true, label: "Receipt in the contract", detail: `Recorded ${r.recordedAt.toISOString()} by ${r.attester}.` });

  // What the caller expected can be checked without the network.
  checks.push(...expectedChecks(net, r, expected));

  let delivery: ReceiptVerification["delivery"];
  try {
    const tx = await reader.horizonTx(r.txHash);
    if (!tx.found) {
      checks.push({ id: "delivery_tx", ok: false, label: "Delivery transaction on Stellar", detail: `Horizon has no transaction ${r.txHash}.` });
    } else {
      checks.push({ id: "delivery_tx", ok: true, label: "Delivery transaction on Stellar", detail: `In ledger ${tx.ledger} at ${tx.createdAt.toISOString()}.` });
      checks.push({
        id: "delivery_successful",
        ok: tx.successful,
        label: "Delivery transaction succeeded",
        detail: tx.successful ? "Stellar applied it." : "Stellar recorded it as failed: nothing it contained took effect.",
      });
      let deliveredAmount: string | null = null;
      if (tx.successful) {
        const ops = (await reader.horizonOperations(r.txHash)) ?? [];
        const moved = deliveredStroops(net, r, ops);
        deliveredAmount = fromStroops(moved);
        const asset = assetLabel(net, r.asset).label;
        const toFrom = r.direction === "ON" ? `to ${r.wallet}` : `from ${r.wallet}`;
        checks.push({
          id: "delivery_payment",
          ok: moved > 0n,
          label: "Delivery moved the asset",
          detail: moved > 0n ? `It moved ${deliveredAmount} ${asset} ${toFrom}.` : `It moved no ${asset} ${toFrom}.`,
        });
        if (moved > 0n) {
          const same = moved === toStroops(r.amount);
          checks.push({
            id: "delivery_amount",
            ok: same,
            label: "Amount matches the receipt",
            detail: same ? `${r.amount} ${asset}, to the stroop.` : `The receipt says ${r.amount} ${asset}; the transaction moved ${deliveredAmount}.`,
          });
        }
      }
      delivery = { ledger: tx.ledger, createdAt: tx.createdAt, sourceAccount: tx.sourceAccount, successful: tx.successful, deliveredAmount };
    }

    if (r.status === "REFUNDED" && r.refundTxHash) {
      const refund = await reader.horizonTx(r.refundTxHash);
      checks.push({
        id: "refund_tx",
        ok: refund.found && refund.successful,
        label: "Refund transaction on Stellar",
        detail: !refund.found
          ? `Horizon has no transaction ${r.refundTxHash}.`
          : refund.successful
            ? `Succeeded in ledger ${refund.ledger}.`
            : "Stellar recorded it as failed.",
      });
    }
  } catch (e) {
    return unavailable(done, e, { ...known, delivery });
  }

  const failed = checks.filter((c) => c.ok === false);
  if (failed.length) {
    return done("mismatched", `${failed[0].label}: ${failed[0].detail}`, { ...known, delivery });
  }
  const refunded = r.status === "REFUNDED" ? " It was later marked refunded." : "";
  return done("verified", `The contract's receipt matches the delivery on Stellar.${refunded}`, { ...known, delivery });
}

function unavailable(
  done: (s: VerificationStatus, reason: string, extra?: Partial<ReceiptVerification>) => ReceiptVerification,
  e: unknown,
  extra: Partial<ReceiptVerification>,
): ReceiptVerification {
  const source = e instanceof ReceiptReadError ? e.source : "Stellar";
  const message = e instanceof Error ? e.message : String(e);
  return done("temporarily_unavailable", `Couldn't read ${source}, so nothing was decided. Try again in a moment.`, {
    ...extra,
    unavailable: { source, message },
  });
}
