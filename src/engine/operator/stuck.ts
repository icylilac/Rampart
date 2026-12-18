import type { RampSession } from "@prisma/client";
import { byUrgency, type Stuck, stuckReason } from "../../domain/stuck";
import { db } from "../../lib/db";
import { shortestOpenWait, stuckThresholds } from "../stuck-thresholds";
import { DAY, type Scope } from "./scope";

/** Completed ramps are looked over for this long; older ones are history, not work. */
const COMPLETED_WINDOW_MS = 7 * DAY;
const SCAN = 500;

/** Ramps that need someone's attention, most urgent first. `total` counts all of them, whatever the limit. */
export async function stuckSessions(scope: Scope, limit: number, now = new Date()): Promise<{ total: number; rows: { session: RampSession; stuck: Stuck }[] }> {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const limits = stuckThresholds();
  const rows = await db().rampSession.findMany({
    where: {
      ...scope,
      OR: [
        { status: { in: ["PROCESSING", "AWAITING_PAYMENT"] }, createdAt: { lt: ago(shortestOpenWait(limits)) } },
        { status: { in: ["CREATED", "AWAITING_USER"] }, expiresAt: { lt: ago(limits.overdue) } },
        {
          status: "COMPLETED",
          completedAt: { gt: ago(COMPLETED_WINDOW_MS) },
          OR: [{ onchainVerified: null }, { receiptError: { not: null } }],
        },
      ],
    },
    orderBy: { createdAt: "asc" },
    take: SCAN,
    include: { transitions: { orderBy: { createdAt: "desc" }, take: 1 } },
  });
  const found = rows.flatMap(({ transitions, ...session }) => {
    const stuck = stuckReason({ ...session, statusSince: transitions[0]?.createdAt ?? session.createdAt }, now, limits);
    return stuck ? [{ session, stuck }] : [];
  });
  found.sort((a, b) => byUrgency(a.stuck, b.stuck));
  return { total: found.length, rows: found.slice(0, limit) };
}
