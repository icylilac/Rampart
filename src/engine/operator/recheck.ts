import { refreshSession, verifySession } from "../sessions";
import { OPEN, ownSession } from "./scope";

/**
 * Looks again now instead of waiting for the worker: asks the provider about
 * an open ramp, or Stellar about a completed one it hasn't confirmed. A
 * settled ramp is left as it is.
 */
export async function recheckSession(projectId: string, id: string): Promise<void> {
  const session = await ownSession(projectId, id);
  if (OPEN.includes(session.status)) {
    await refreshSession(session);
    return;
  }
  if (session.status !== "COMPLETED" || session.onchainVerified !== null) return;
  // The provider may only now know the transaction.
  const fresh = session.stellarTxHash ? session : await refreshSession(session);
  if (fresh.onchainVerified === null) await verifySession(fresh);
}
