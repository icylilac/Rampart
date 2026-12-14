/**
 * Which receipts contract the site points at, on which network. Set at build
 * time; the defaults are Rampart's testnet deployment. Kept free of the
 * Stellar SDK so the landing page can link to receipts without loading it.
 *
 *   VITE_STELLAR_NETWORK        TESTNET (default) or PUBLIC
 *   VITE_RECEIPTS_CONTRACT_ID   the ramp-receipts contract (C...)
 *   VITE_SOROBAN_RPC_URL        optional RPC override (explorer only)
 *   VITE_HORIZON_URL            optional Horizon override (explorer only)
 */
const env = import.meta.env as Record<string, string | undefined>;

export const NETWORK_NAME: "TESTNET" | "PUBLIC" = env.VITE_STELLAR_NETWORK?.toUpperCase() === "PUBLIC" ? "PUBLIC" : "TESTNET";
export const CONTRACT = env.VITE_RECEIPTS_CONTRACT_ID || "CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT";
export const CONTRACT_URL = `https://stellar.expert/explorer/${NETWORK_NAME === "PUBLIC" ? "public" : "testnet"}/contract/${CONTRACT}`;

/** The explorer's address for a search, e.g. /receipts?q=44a12070-... */
export const receiptsPath = (q?: string) => (q ? `/receipts?q=${encodeURIComponent(q)}` : "/receipts");

/**
 * The public page for one receipt, e.g. /r/21f8bf4d…: a receipt id, session id
 * or delivery transaction hash. `expected` adds what you were told about it
 * (wallet, amount, asset), which the page holds against the contract.
 */
export function receiptPath(id: string, expected: { wallet?: string; amount?: string; asset?: string } = {}): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(expected)) if (v) q.set(k, v);
  const query = q.toString();
  return `/r/${encodeURIComponent(id)}${query ? `?${query}` : ""}`;
}
