import type { Provider, SessionStatus } from "@prisma/client";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** How long a ramp may sit somewhere before someone should look at it. These are the defaults; see stuckThresholds(). */
export const STUCK_AFTER_MS = {
  /** Paid, and a card provider hasn't delivered. They take minutes. */
  processing: HOUR,
  /** Paid, and an anchor hasn't. Its bank transfers can take a day. */
  processingAnchor: 24 * HOUR,
  /** Waiting for a payment. These never expire on their own, as one may be on its way. */
  payment: 24 * HOUR,
  /** Past its expiry and still open: the reconciler should have closed it. */
  overdue: 10 * MINUTE,
  /** Completed, and Stellar still hasn't confirmed it. Verification gives up waiting after 30 minutes. */
  unverified: 45 * MINUTE,
} as const;

/** The limits, per status, a ramp may stay put before it counts as stuck. */
export type StuckThresholds = Record<keyof typeof STUCK_AFTER_MS, number>;

export type StuckKind = "not_delivered_yet" | "unverified" | "receipt_failed" | "overdue" | "waiting_for_payment";
/** high: someone's money may be in limbo. */
export type Severity = "high" | "low";

/** Each kind's severity, as stuckReason gives it. */
export const STUCK_SEVERITY: Record<StuckKind, Severity> = {
  not_delivered_yet: "high",
  unverified: "high",
  receipt_failed: "low",
  overdue: "low",
  waiting_for_payment: "low",
};

export type Stuck = { kind: StuckKind; severity: Severity; since: Date; title: string; advice: string };

export type StuckFacts = {
  status: SessionStatus;
  provider: Provider;
  createdAt: Date;
  expiresAt: Date;
  completedAt: Date | null;
  onchainVerified: boolean | null;
  receiptError: string | null;
  /** When it entered its current status. */
  statusSince: Date;
};

/** Why a ramp needs a look, or null when it doesn't. */
export function stuckReason(s: StuckFacts, now: Date, limits: StuckThresholds = STUCK_AFTER_MS): Stuck | null {
  const past = (from: Date, ms: number) => now.getTime() - from.getTime() > ms;
  switch (s.status) {
    case "PROCESSING": {
      const limit = s.provider === "ANCHOR" ? limits.processingAnchor : limits.processing;
      if (!past(s.statusSince, limit)) return null;
      return {
        kind: "not_delivered_yet",
        severity: "high",
        since: s.statusSince,
        title: "Paid, but not delivered",
        advice: "Ask the provider for its status now. If nothing changes, contact its support with the reference.",
      };
    }
    case "AWAITING_PAYMENT":
      if (!past(s.statusSince, limits.payment)) return null;
      return {
        kind: "waiting_for_payment",
        severity: "low",
        since: s.statusSince,
        title: "Still waiting for the payment",
        advice: "The user probably gave up. Nothing was paid, as far as the provider knows.",
      };
    case "CREATED":
    case "AWAITING_USER":
      if (!past(s.expiresAt, limits.overdue)) return null;
      return {
        kind: "overdue",
        severity: "low",
        since: s.expiresAt,
        title: "Expired, but still open",
        advice: "The worker closes these within a minute. If many pile up, check that it is running.",
      };
    case "COMPLETED": {
      const done = s.completedAt ?? s.statusSince;
      if (s.onchainVerified === null && past(done, limits.unverified)) {
        return {
          kind: "unverified",
          severity: "high",
          since: done,
          title: "Completed, but not confirmed on Stellar",
          advice: "The provider may not have sent a transaction yet, or Horizon couldn't be read. Check again now.",
        };
      }
      if (s.receiptError) {
        return {
          kind: "receipt_failed",
          severity: "low",
          since: done,
          title: "Delivered, but no receipt",
          advice: `The receipts contract refused it: ${s.receiptError.replace(/_/g, " ")}.`,
        };
      }
      return null;
    }
    default:
      return null;
  }
}

/** Money in limbo first, then whichever has waited longest. */
export const byUrgency = (a: Stuck, b: Stuck) =>
  a.severity === b.severity ? a.since.getTime() - b.since.getTime() : a.severity === "high" ? -1 : 1;
