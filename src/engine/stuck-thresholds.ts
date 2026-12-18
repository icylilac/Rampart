import { config } from "../config";
import { STUCK_AFTER_MS, type StuckThresholds } from "../domain/stuck";

const MINUTE = 60_000;

/** The configured stuck limits: STUCK_*_MINUTES where set, the defaults otherwise. */
export function stuckThresholds(): StuckThresholds {
  const c = config();
  const pick = (minutes: number | undefined, fallback: number) => (minutes ? minutes * MINUTE : fallback);
  return {
    processing: pick(c.STUCK_PROCESSING_MINUTES, STUCK_AFTER_MS.processing),
    processingAnchor: pick(c.STUCK_PROCESSING_ANCHOR_MINUTES, STUCK_AFTER_MS.processingAnchor),
    payment: pick(c.STUCK_AWAITING_PAYMENT_MINUTES, STUCK_AFTER_MS.payment),
    overdue: pick(c.STUCK_OVERDUE_MINUTES, STUCK_AFTER_MS.overdue),
    unverified: pick(c.STUCK_UNVERIFIED_MINUTES, STUCK_AFTER_MS.unverified),
  };
}

/** The shortest wait before an open, paid-or-paying ramp can be stuck: the cheapest filter for a scan. */
export const shortestOpenWait = (t: StuckThresholds) => Math.min(t.processing, t.processingAnchor, t.payment);
