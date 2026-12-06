import { hash } from "@stellar/stellar-sdk";

/**
 * Encoding and decoding for the ramp-receipts contract (contracts/ramp-receipts)
 * that runs anywhere: Node, the CLI script and the browser (the site's receipts
 * explorer imports this file). No Node built-ins, no config, no Buffer.
 */

/** A receipt as the contract stores it, with amounts and hashes made readable. */
export type OnchainReceipt = {
  wallet: string;
  direction: "ON" | "OFF";
  provider: string;
  /** Stellar Asset Contract address of the delivered asset. */
  asset: string;
  /** Decimal string, e.g. "25.5". */
  amount: string;
  txHash: string;
  status: "DELIVERED" | "REFUNDED";
  refundTxHash: string | null;
  recordedAt: Date;
  attester: string;
};

/** What `scValToNative` makes of a `Receipt` struct. */
export type RawReceipt = {
  attester: string;
  wallet: string;
  direction: ["On"] | ["Off"];
  provider: string;
  asset: string;
  amount: bigint;
  tx_hash: Uint8Array;
  status: ["Delivered"] | ["Refunded", Uint8Array | undefined | null];
  recorded_at: bigint;
};

export const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function fromHex(hex: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})*$/i.test(hex)) throw new Error(`Not hex: ${hex}`);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** The receipt id the contract stores a session under: SHA-256 of the session id, as hex. */
export function receiptIdHex(sessionId: string): string {
  return toHex(hash(new TextEncoder().encode(sessionId)));
}

/** "25.5" -> 255000000n (7 decimals). Rejects anything that isn't a positive amount. */
export function toStroops(amount: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(amount.trim());
  if (!m) throw new Error(`Not a Stellar amount: ${amount}`);
  const stroops = BigInt(m[1]) * 10_000_000n + BigInt((m[2] ?? "").padEnd(7, "0"));
  if (stroops <= 0n) throw new Error(`Amount must be positive: ${amount}`);
  return stroops;
}

export function fromStroops(stroops: bigint): string {
  const sign = stroops < 0n ? "-" : "";
  const abs = stroops < 0n ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return sign + (frac ? `${whole}.${frac}` : whole.toString());
}

export function parseReceipt(raw: RawReceipt): OnchainReceipt {
  const refunded = raw.status[0] === "Refunded";
  const refundTx = refunded ? (raw.status[1] as Uint8Array | undefined | null) : null;
  return {
    wallet: raw.wallet,
    direction: raw.direction[0] === "On" ? "ON" : "OFF",
    provider: raw.provider,
    asset: raw.asset,
    amount: fromStroops(BigInt(raw.amount)),
    txHash: toHex(raw.tx_hash),
    status: refunded ? "REFUNDED" : "DELIVERED",
    refundTxHash: refundTx ? toHex(refundTx) : null,
    recordedAt: new Date(Number(raw.recorded_at) * 1000),
    attester: raw.attester,
  };
}
