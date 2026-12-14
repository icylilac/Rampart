import { expertUrl, receiptNetwork, type ExpertKind } from "@receipts/receipt-codec";
import { ReceiptReader, rampartLeadSource } from "@receipts/receipt-reader";
import { API_URL } from "./api";
import { CONTRACT, NETWORK_NAME } from "./network";

export { CONTRACT, CONTRACT_URL, receiptPath, receiptsPath } from "./network";

/**
 * The explorer's chain access: SDF's public Soroban RPC and Horizon for the
 * configured network (see ./network.ts), both of which allow browser requests.
 */
const env = import.meta.env as Record<string, string | undefined>;

export const NETWORK = receiptNetwork(NETWORK_NAME, {
  rpcUrl: env.VITE_SOROBAN_RPC_URL,
  horizonUrl: env.VITE_HORIZON_URL,
});

export const expert = (kind: ExpertKind, id: string) => expertUrl(NETWORK, kind, id);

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

/** A reader for one receipt: the verifier needs no event index or Rampart lead. */
export function newSingleReader(): ReceiptReader {
  return new ReceiptReader({ network: NETWORK, contractId: CONTRACT, stellarExpert: false });
}
