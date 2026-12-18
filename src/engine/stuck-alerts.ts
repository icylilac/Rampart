import type { RampSession } from "@prisma/client";
import { config } from "../config";
import { type Stuck, stuckReason } from "../domain/stuck";
import { db } from "../lib/db";
import { escapeHtml, sendEmail, type EmailResult } from "../lib/email";
import type { FetchLike } from "../stellar/horizon";
import { enqueueStuckEvent } from "./outbound";
import { shortestOpenWait, stuckThresholds } from "./stuck-thresholds";

const DAY = 24 * 3600_000;
/** Completed ramps are looked at for this long; after it, an unverified one is history. */
const COMPLETED_WINDOW_MS = 7 * DAY;
const SCAN = 500;

export type StuckPass = { flagged: number; cleared: number; emails: Record<EmailResult["status"] | "skipped_no_recipient", number> };
type Flagged = { session: RampSession; stuck: Stuck; deliveryId: string | null };

/**
 * One pass of the stuck-session detector, run by the reconciler.
 *
 * A ramp that has stayed in one state past its threshold (src/domain/stuck.ts,
 * STUCK_*_MINUTES) is flagged once: its stuck kind is saved on the session,
 * a ramp_session.stuck webhook is queued, and the project gets one email per
 * pass listing everything newly stuck. When the ramp moves on, the flag is
 * cleared, so a later stuck spell alerts again. The flag is claimed with a
 * conditional update, so several workers never alert twice.
 */
export async function detectStuck(now = new Date(), fetchImpl?: FetchLike): Promise<StuckPass> {
  const limits = stuckThresholds();
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const candidates = await db().rampSession.findMany({
    where: {
      project: { archivedAt: null },
      OR: [
        { stuckKind: { not: null } },
        { status: { in: ["PROCESSING", "AWAITING_PAYMENT"] }, createdAt: { lt: ago(shortestOpenWait(limits)) } },
        { status: { in: ["CREATED", "AWAITING_USER"] }, expiresAt: { lt: ago(limits.overdue) } },
        { status: "COMPLETED", completedAt: { gt: ago(COMPLETED_WINDOW_MS) }, OR: [{ onchainVerified: null }, { receiptError: { not: null } }] },
      ],
    },
    orderBy: { createdAt: "asc" },
    take: SCAN,
    include: { transitions: { orderBy: { createdAt: "desc" }, take: 1 } },
  });

  const pass: StuckPass = { flagged: 0, cleared: 0, emails: { sent: 0, failed: 0, skipped_not_configured: 0, skipped_no_recipient: 0 } };
  const byProject = new Map<string, Flagged[]>();
  for (const { transitions, ...session } of candidates) {
    const stuck = stuckReason({ ...session, statusSince: transitions[0]?.createdAt ?? session.createdAt }, now, limits);
    if (!stuck) {
      if (session.stuckKind) {
        const c = await db().rampSession.updateMany({ where: { id: session.id, stuckKind: session.stuckKind }, data: { stuckKind: null, stuckAlertedAt: null } });
        pass.cleared += c.count;
      }
      continue;
    }
    if (stuck.kind === session.stuckKind) continue; // already alerted for this spell
    const claimed = await db().rampSession.updateMany({
      where: { id: session.id, stuckKind: session.stuckKind },
      data: { stuckKind: stuck.kind, stuckAlertedAt: now },
    });
    if (claimed.count === 0) continue;
    const deliveryId = await enqueueStuckEvent(session, stuck);
    pass.flagged += 1;
    const list = byProject.get(session.projectId) ?? [];
    list.push({ session, stuck, deliveryId });
    byProject.set(session.projectId, list);
  }

  for (const [projectId, flagged] of byProject) {
    const result = await emailProject(projectId, flagged, fetchImpl);
    pass.emails[result.status] += 1;
    await db().stuckAlert.createMany({
      data: flagged.map(({ session, stuck, deliveryId }) => ({
        projectId,
        sessionId: session.id,
        livemode: session.livemode,
        kind: stuck.kind,
        severity: stuck.severity,
        status: session.status,
        stuckSince: stuck.since,
        webhookDeliveryId: deliveryId,
        emailStatus: result.status,
        emailError: result.error ?? null,
      })),
    });
  }
  return pass;
}

type EmailOutcome = { status: EmailResult["status"] | "skipped_no_recipient"; error?: string };

/** One email to the project's alert address (or its owner) listing what became stuck in this pass. */
async function emailProject(projectId: string, flagged: Flagged[], fetchImpl?: FetchLike): Promise<EmailOutcome> {
  const project = await db().project.findUnique({ where: { id: projectId }, select: { name: true, alertEmail: true, owner: { select: { email: true } } } });
  const to = project?.alertEmail ?? project?.owner?.email ?? null;
  if (!project || !to) return { status: "skipped_no_recipient" };
  return sendEmail(stuckEmail(project.name, projectId, to, flagged), fetchImpl);
}

/** The alert email: one line per ramp, most urgent first, each linking to its page on the dashboard. */
export function stuckEmail(projectName: string, projectId: string, to: string, flagged: Flagged[]) {
  const base = config().PUBLIC_BASE_URL.replace(/\/$/, "");
  const high = flagged.filter((f) => f.stuck.severity === "high").length;
  const rows = [...flagged].sort((a, b) => (a.stuck.severity === b.stuck.severity ? 0 : a.stuck.severity === "high" ? -1 : 1));
  const link = (s: RampSession) => `${base}/dashboard/projects/${projectId}/ramps/${s.id}${s.livemode ? "" : "?mode=test"}`;
  const subject = `[Rampart] ${flagged.length} stuck ramp${flagged.length === 1 ? "" : "s"} in ${projectName}${high ? ` (${high} with money in limbo)` : ""}`;
  const text = [
    `${flagged.length} ramp${flagged.length === 1 ? " has" : "s have"} been in one state longer than ${flagged.length === 1 ? "it" : "they"} should:`,
    "",
    ...rows.map(({ session: s, stuck }) =>
      `- ${stuck.title} (${stuck.severity}) · ${s.provider} · ${s.status}${s.livemode ? "" : " · test mode"} · since ${stuck.since.toISOString()}\n  ${stuck.advice}\n  ${link(s)}`),
    "",
    "You get one email when a ramp becomes stuck. A ramp_session.stuck webhook was queued for each one too.",
  ].join("\n");
  const html = `<p>${flagged.length} ramp${flagged.length === 1 ? " has" : "s have"} been in one state longer than expected.</p><ul>${rows
    .map(({ session: s, stuck }) => `<li><strong>${escapeHtml(stuck.title)}</strong> (${stuck.severity}) · ${escapeHtml(s.provider)} · ${escapeHtml(s.status)}${s.livemode ? "" : " · test mode"} · since ${stuck.since.toISOString()}<br>${escapeHtml(stuck.advice)}<br><a href="${escapeHtml(link(s))}">Open the ramp</a></li>`)
    .join("")}</ul><p>You get one email when a ramp becomes stuck. A ramp_session.stuck webhook was queued for each one too.</p>`;
  return { to, subject, text, html };
}
