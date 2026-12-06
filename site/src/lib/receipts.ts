import { expertUrl, receiptNetwork, type ExpertKind } from "@receipts/receipt-codec";
import { ReceiptReader, rampartLeadSource } from "@receipts/receipt-reader";
import { API_URL } from "./api";

/**
 * Which receipts contract the explorer reads, on which network. Set at build
 * time; the defaults are Rampart's testnet deployment and SDF's public RPC
 * and Horizon, all of which allow browser requests.
 *
 *   VITE_STELLAR_NETWORK        TESTNET (default) or PUBLIC
 *   VITE_RECEIPTS_CONTRACT_ID   the ramp-receipts contract (C...)
 *   VITE_SOROBAN_RPC_URL        optional RPC override
 *   VITE_HORIZON_URL            optional Horizon override
 */
const env = import.meta.env as Record<string, string | undefined>;

export const NETWORK = receiptNetwork(env.VITE_STELLAR_NETWORK || "TESTNET", {
  rpcUrl: env.VITE_SOROBAN_RPC_URL,
  horizonUrl: env.VITE_HORIZON_URL,
});

export const CONTRACT = env.VITE_RECEIPTS_CONTRACT_ID || "CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT";

export const expert = (kind: ExpertKind, id: string) => expertUrl(NETWORK, kind, id);
export const CONTRACT_URL = expert("contract", CONTRACT);

/** A fresh reader per search, so each one fetches the event indexes anew. */
export function newReader(): ReceiptReader {
  return new ReceiptReader({
    network: NETWORK,
    contractId: CONTRACT,
    // The Rampart API adds receipts older than RPC's window; the contract still has the last word.
    leadSources: [rampartLeadSource({ apiUrl: API_URL, contractId: CONTRACT })],
    // stellar.expert's API refuses requests from other sites' pages.
    stellarExpert: false,
  });
}

/** The explorer's address for a search, e.g. /receipts?q=44a12070-... */
export const receiptsPath = (q?: string) => (q ? `/receipts?q=${encodeURIComponent(q)}` : "/receipts");
