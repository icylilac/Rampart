import type { RampSession, SessionStatus } from "@prisma/client";
import { db } from "../../lib/db";
import { notFound } from "../../lib/errors";

/** One project's sessions in one mode: what every question here is about. */
export type Scope = { projectId: string; livemode: boolean };

export const DAY = 86_400_000;
export const OPEN: SessionStatus[] = ["CREATED", "AWAITING_USER", "AWAITING_PAYMENT", "PROCESSING"];

/** A project's own session, test or live. Anyone else's looks like it doesn't exist. */
export async function ownSession(projectId: string, id: string): Promise<RampSession> {
  const session = await db().rampSession.findFirst({ where: { id, projectId } });
  if (!session) throw notFound("Session");
  return session;
}
