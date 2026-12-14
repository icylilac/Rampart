// Generated from src/stellar/receipt-codec.ts by packages/sdk/scripts/sync-receipts.mjs. Don't edit: change the original and run the script.
import { Asset, Networks, StrKey, hash, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";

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

// ------------------------------------------------------------------ XDR in and out

/** A `BytesN<32>` argument (receipt id or transaction hash) from its hex. */
export function bytes32Arg(hex: string): xdr.ScVal {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error(`Not 32 bytes of hex: ${hex}`);
  return nativeToScVal(fromHex(hex), { type: "bytes" });
}

const fromScVal = (b64: string): unknown => scValToNative(xdr.ScVal.fromXDR(b64, "base64"));

/** `get`'s return value (an `Option<Receipt>`, base64 XDR) as a receipt, or null for None. */
export function decodeReceiptResult(retvalXdr: string): OnchainReceipt | null {
  const value = fromScVal(retvalXdr);
  return value ? parseReceipt(value as RawReceipt) : null;
}

/** `receipt_for_tx`'s return value (an `Option<BytesN<32>>`) as the receipt id's hex, or null. */
export function decodeReceiptIdResult(retvalXdr: string): string | null {
  const value = fromScVal(retvalXdr);
  return value instanceof Uint8Array ? toHex(value) : null;
}

export type ReceiptEvent =
  | { type: "recorded"; receiptId: string; wallet: string; amount: string }
  | { type: "refunded"; receiptId: string; wallet: string };

/**
 * One of the contract's receipt events, from its topics and value as base64
 * XDR (Soroban RPC's getEvents and stellar.expert both give them so):
 *
 * - `("receipt", "recorded", receipt_id)` with `(wallet, amount)`
 * - `("receipt", "refunded", receipt_id)` with `wallet`
 *
 * Any other event (attester and admin changes) is null.
 */
export function decodeReceiptEvent(topicsXdr: string[], valueXdr: string): ReceiptEvent | null {
  if (topicsXdr.length !== 3) return null;
  const [scope, action, id] = topicsXdr.map(fromScVal);
  if (scope !== "receipt" || !(id instanceof Uint8Array) || id.length !== 32) return null;
  const value = fromScVal(valueXdr);
  if (action === "recorded" && Array.isArray(value) && typeof value[0] === "string") {
    return { type: "recorded", receiptId: toHex(id), wallet: value[0], amount: fromStroops(BigInt(value[1] as bigint)) };
  }
  if (action === "refunded" && typeof value === "string") return { type: "refunded", receiptId: toHex(id), wallet: value };
  return null;
}

/** getEvents topic filters for the contract's receipt events: `("receipt", "recorded"|"refunded", *)`. */
export function receiptEventTopics(): string[][] {
  const sym = (s: string) => xdr.ScVal.scvSymbol(s).toXDR("base64");
  return [
    [sym("receipt"), sym("recorded"), "*"],
    [sym("receipt"), sym("refunded"), "*"],
  ];
}

// ------------------------------------------------------------------ networks

export type NetworkName = "TESTNET" | "PUBLIC";

/** Circle's USDC issuers. */
export const USDC_ISSUER: Record<NetworkName, string> = {
  TESTNET: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  PUBLIC: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
};

export type ReceiptNetwork = {
  name: NetworkName;
  passphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  /** stellar.expert's path segment for the network. */
  expert: "testnet" | "public";
};

/** Public endpoints for each network; any of them can be overridden. */
export const NETWORKS: Record<NetworkName, ReceiptNetwork> = {
  TESTNET: {
    name: "TESTNET",
    passphrase: Networks.TESTNET,
    rpcUrl: "https://soroban-testnet.stellar.org",
    horizonUrl: "https://horizon-testnet.stellar.org",
    expert: "testnet",
  },
  PUBLIC: {
    name: "PUBLIC",
    passphrase: Networks.PUBLIC,
    rpcUrl: "https://mainnet.sorobanrpc.com",
    horizonUrl: "https://horizon.stellar.org",
    expert: "public",
  },
};

export function receiptNetwork(name: string = "TESTNET", overrides: { rpcUrl?: string; horizonUrl?: string } = {}): ReceiptNetwork {
  const upper = name.toUpperCase();
  if (upper !== "TESTNET" && upper !== "PUBLIC") throw new Error(`Unknown Stellar network: ${name}`);
  const base = NETWORKS[upper];
  return {
    ...base,
    rpcUrl: (overrides.rpcUrl || base.rpcUrl).replace(/\/+$/, ""),
    horizonUrl: (overrides.horizonUrl || base.horizonUrl).replace(/\/+$/, ""),
  };
}

export type ExpertKind = "contract" | "tx" | "account";

/** A stellar.expert page for a contract, transaction or account (or contract wallet). */
export function expertUrl(net: Pick<ReceiptNetwork, "expert">, kind: ExpertKind, id: string): string {
  const path = kind === "account" && id.startsWith("C") ? "contract" : kind;
  return `https://stellar.expert/explorer/${net.expert}/${path}/${id}`;
}

// ------------------------------------------------------------------ assets and amounts

/** Stellar Asset Contract addresses of the assets the ramp delivers, by contract id. */
export function knownAssets(net: Pick<ReceiptNetwork, "name" | "passphrase">): Record<string, { code: string; issuer: string | null }> {
  const usdc = new Asset("USDC", USDC_ISSUER[net.name]);
  return {
    [Asset.native().contractId(net.passphrase)]: { code: "XLM", issuer: null },
    [usdc.contractId(net.passphrase)]: { code: "USDC", issuer: USDC_ISSUER[net.name] },
  };
}

/** "USDC", "XLM", or a shortened contract address for assets the explorer doesn't know. */
export function assetLabel(net: Pick<ReceiptNetwork, "name" | "passphrase">, assetContract: string): { code: string | null; label: string } {
  const known = knownAssets(net)[assetContract];
  return known ? { code: known.code, label: known.code } : { code: null, label: shorten(assetContract) };
}

/** "25.5" -> "25.50"; "1234567.1234567" -> "1,234,567.1234567". At least two decimals, never rounded. */
export function formatAmount(amount: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(amount);
  if (!m) return amount;
  const whole = m[2].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${m[1]}${whole}.${(m[3] ?? "").padEnd(2, "0")}`;
}

// ------------------------------------------------------------------ what was searched for

export type ReceiptQuery =
  | { kind: "session"; sessionId: string; receiptId: string }
  /** 64 hex characters: a delivery transaction hash or a receipt id; only the contract can tell which. */
  | { kind: "hash"; hash: string }
  | { kind: "wallet"; wallet: string }
  | { kind: "empty" }
  | { kind: "invalid"; reason: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Works out what a search is from its format: a session id (Rampart's are
 * UUIDs), a transaction hash or receipt id (64 hex characters, with or without
 * 0x) or a wallet (a Stellar account, G...).
 */
export function detectQuery(input: string): ReceiptQuery {
  const q = input.trim();
  if (!q) return { kind: "empty" };
  if (UUID.test(q)) {
    const sessionId = q.toLowerCase();
    return { kind: "session", sessionId, receiptId: receiptIdHex(sessionId) };
  }
  const hex = q.replace(/^0x/i, "");
  if (/^[0-9a-f]{64}$/i.test(hex)) return { kind: "hash", hash: hex.toLowerCase() };
  if (/^G[A-Z2-7]{55}$/i.test(q)) {
    const wallet = q.toUpperCase();
    return StrKey.isValidEd25519PublicKey(wallet)
      ? { kind: "wallet", wallet }
      : { kind: "invalid", reason: "That looks like a Stellar account, but its checksum is wrong. Check for a mistyped character." };
  }
  if (/^[CMS][A-Z2-7]{55,68}$/i.test(q)) {
    const what = q[0].toUpperCase() === "S" ? "a secret key. Never paste it anywhere" : "not a G... account";
    return { kind: "invalid", reason: `That is ${what}. Search by a wallet (G...), a session id, a transaction hash or a receipt id.` };
  }
  if (/^[0-9a-f]+$/i.test(hex)) return { kind: "invalid", reason: `Transaction hashes and receipt ids are 64 hex characters; this has ${hex.length}.` };
  return { kind: "invalid", reason: "Search by a wallet (G...), a session id, a transaction hash or a receipt id." };
}

/** GDMKEHJK...SPYG: the first and last characters of a long id. */
export function shorten(id: string, head = 6, tail = 4): string {
  return id.length <= head + tail + 1 ? id : `${id.slice(0, head)}…${id.slice(-tail)}`;
}
