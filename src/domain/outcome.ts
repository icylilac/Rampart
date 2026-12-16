import type { SessionStatus } from "@prisma/client";

/**
 * What became of a ramp, for the operator dashboard:
 *
 * - delivered: the provider finished and nothing says the funds didn't arrive
 * - failed: it failed, was refunded, or "completed" without the funds being on Stellar
 * - abandoned: the user never finished, so nobody's integration is at fault
 * - open: still going
 */
export const OUTCOMES = ["delivered", "failed", "abandoned", "open"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** Keep in step with OUTCOME_SQL in src/engine/operator/overview.ts; test/operator-overview.test.ts holds them together. */
export function outcomeOf(s: { status: SessionStatus; onchainVerified: boolean | null }): Outcome {
  switch (s.status) {
    case "COMPLETED":
      return s.onchainVerified === false ? "failed" : "delivered";
    case "FAILED":
    case "REFUNDED":
      return "failed";
    case "EXPIRED":
      return "abandoned";
    default:
      return "open";
  }
}

export type OutcomeCounts = Record<Outcome, number>;

export const noOutcomes = (): OutcomeCounts => ({ delivered: 0, failed: 0, abandoned: 0, open: 0 });

/**
 * Delivered out of delivered + failed, from 0 to 1. Abandoned and open ramps
 * don't count, as neither says whether ramps work. Null when none finished:
 * "no data" must not read as 0% or 100%.
 */
export function successRate(c: Pick<OutcomeCounts, "delivered" | "failed">): number | null {
  const finished = c.delivered + c.failed;
  return finished === 0 ? null : c.delivered / finished;
}
