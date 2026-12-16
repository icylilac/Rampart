import type { RampSession } from "@prisma/client";
import { byUrgency, type Stuck, STUCK_AFTER_MS, stuckReason } from "../../domain/stuck";
import { db } from "../../lib/db";
import { DAY, type Scope } from "./scope";

/** Completed ramps are looked over for this long; older ones are history, not work. */
const COMPLETED_WINDOW_MS = 7 * DAY;
const SCAN = 500;

/** Ramps that need someone's attention, most urgent first. `total` counts all of them, whatever the limit. */
export async function stuckSessions(scope: Scope, limit: number, now = new Date()): Promise<{ total: number; rows: { session: RampSession; stuck: Stuck }[] }> {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const rows = await db().rampSession.findMany({
    where: {
      ...scope,
      OR: [
        { status: { in: ["PROCESSING", "AWAITING_PAYMENT"] }, createdAt: { lt: ago(STUCK_AFTER_MS.processing) } },
        { status: { in: ["CREATED", "AWAITING_USER"] }, expiresAt: { lt: ago(STUCK_AFTER_MS.overdue) } },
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
    const stuck = stuckReason({ ...session, statusSince: transitions[0]?.createdAt ?? session.createdAt }, now);
    return stuck ? [{ session, stuck }] : [];
  });
  found.sort((a, b) => byUrgency(a.stuck, b.stuck));
  return { total: found.length, rows: found.slice(0, limit) };
}
