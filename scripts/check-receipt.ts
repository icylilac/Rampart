/**
 * Look up on-chain receipts, without trusting the service.
 *
 *   pnpm run receipt:check <contract C...> <session id | tx hash | receipt id | wallet G...> [TESTNET|PUBLIC]
 *
 * Reads straight from the ramp-receipts contract over Soroban RPC (no key or
 * .env needed), then confirms on Horizon that each delivery transaction
 * exists and succeeded. It shares its reads and decoding with the site's
 * receipts explorer (src/stellar/receipt-reader.ts).
 */
import { type OnchainReceipt, assetLabel, detectQuery, receiptNetwork } from "../src/stellar/receipt-codec";
import { type FoundReceipt, ReceiptReader } from "../src/stellar/receipt-reader";

/** The site's public receipt page covers Rampart's testnet contract (site/src/lib/network.ts). */
const PAGE_CONTRACT = "CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT";

const USAGE = "Usage: pnpm run receipt:check <contract C...> <session id | tx hash | receipt id | wallet G...> [TESTNET|PUBLIC]";

async function main() {
  const [contractId, search, networkName = "TESTNET"] = process.argv.slice(2);
  const query = detectQuery(search ?? "");
  if (!contractId || !/^C[A-Z2-7]{55}$/.test(contractId) || !["TESTNET", "PUBLIC"].includes(networkName.toUpperCase())) {
    console.error(USAGE);
    process.exit(2);
  }
  if (query.kind === "empty" || query.kind === "invalid") {
    console.error(query.kind === "invalid" ? query.reason : USAGE);
    process.exit(2);
  }
  const network = receiptNetwork(networkName);
  const reader = new ReceiptReader({ network, contractId });
  const result = await reader.lookup(query);

  if (result.kind === "not_found") {
    console.log(`✗ No receipt for ${search} in ${contractId}.`);
    process.exitCode = 1;
    return;
  }
  if (result.kind === "wallet") {
    for (const s of result.sources) {
      const span = s.from ? ` (${s.from.toISOString()} to ${s.to?.toISOString() ?? "now"})` : "";
      console.log(`Source ${s.source}: ${s.ok ? `${s.events} receipt events${span}` : `unavailable, ${s.error}`}`);
    }
    for (const r of result.rejected) console.log(`! ${r.sources.join(", ")} listed ${r.receiptId}: ${r.reason}`);
    console.log(`${result.receipts.length} receipt(s) for ${result.wallet}.\n`);
    if (result.receipts.length === 0) process.exitCode = 1;
  }
  const found = result.kind === "wallet" ? result.receipts : [result.found];
  for (const f of found) {
    if (!(await print(reader, f))) process.exitCode = 1;
  }
}

async function print(reader: ReceiptReader, f: FoundReceipt): Promise<boolean> {
  const r: OnchainReceipt = f.receipt;
  const asset = assetLabel(reader.network, r.asset);
  console.log(`Receipt:      ${f.receiptId}`);
  console.log(`Status:       ${r.status}${r.refundTxHash ? ` (refund tx ${r.refundTxHash})` : ""}${f.refundedAt ? ` at ${f.refundedAt.toISOString()}` : ""}`);
  console.log(`Wallet:       ${r.wallet}`);
  console.log(`Direction:    ${r.direction} via ${r.provider}`);
  console.log(`Amount:       ${r.amount} ${asset.code ?? "of asset contract"}${asset.code ? "" : ` ${r.asset}`}`);
  console.log(`Delivery tx:  ${r.txHash}`);
  console.log(`Recorded:     ${r.recordedAt.toISOString()} by ${r.attester}${f.recordTxHash ? ` in tx ${f.recordTxHash}` : ""}`);
  if (f.contractId === PAGE_CONTRACT && reader.network.name === "TESTNET") console.log(`Public page:  https://rampartpay.xyz/r/${f.receiptId}`);

  const tx = await reader.horizonTx(r.txHash);
  const ok = tx.found && tx.successful;
  if (!tx.found) console.log("✗ Horizon doesn't know the delivery transaction.\n");
  else console.log(tx.successful ? `✓ Delivery transaction succeeded in ledger ${tx.ledger} at ${tx.createdAt.toISOString()}.\n` : "✗ Delivery transaction failed on Stellar.\n");
  return ok;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
