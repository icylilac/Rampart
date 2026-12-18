import { stuckReason } from "../../domain/stuck";
import { stuckThresholds } from "../stuck-thresholds";
import { buildTimeline } from "../../domain/timeline";
import { db } from "../../lib/db";
import { ownSession } from "./scope";

/** One ramp with everything that happened to it, and what to do if it is stuck. */
export async function inspectSession(projectId: string, id: string, now = new Date()) {
  const session = await ownSession(projectId, id);
  const [transitions, events, deliveries, sponsorships] = await Promise.all([
    db().sessionTransition.findMany({ where: { sessionId: id }, orderBy: { createdAt: "asc" } }),
    // Payloads stay out: they can hold what the user told the provider.
    db().providerEvent.findMany({ where: { sessionId: id }, orderBy: { receivedAt: "asc" }, select: { type: true, receivedAt: true } }),
    db().webhookDelivery.findMany({ where: { sessionId: id, projectId }, orderBy: { createdAt: "asc" } }),
    db().sponsorship.findMany({ where: { sessionId: id } }),
  ]);
  const statusSince = transitions.at(-1)?.createdAt ?? session.createdAt;
  return {
    session,
    timeline: buildTimeline({ session, transitions, events, deliveries, sponsorships }),
    stuck: stuckReason({ ...session, statusSince }, now, stuckThresholds()),
  };
}
