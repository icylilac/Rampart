import { randomUUID } from "node:crypto";
import type { RampSession, WebhookDelivery } from "@prisma/client";
import { config } from "../config";
import { decrypt, hmacHex } from "../lib/crypto";
import { db, utc } from "../lib/db";
import { conflict, notFound } from "../lib/errors";
import { assertDeliverable, postPinned, resolveHost, type ResolveHost } from "../lib/webhook-target";
import type { FetchLike } from "../stellar/horizon";
import { serializeSession } from "./serialize";

/** Retry schedule after a failed delivery; the last entry is the final attempt. */
export const RETRY_DELAYS_SECONDS = [30, 120, 600, 1800, 3600, 10800, 21600, 43200];
const TIMEOUT_MS = 10_000;
/** How long a try with no retry after it stays claimed, so another worker doesn't start it again meanwhile. */
const CLAIM_SECONDS = 60;

/** `Rampart-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "t.body")>` */
export function signPayload(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v1=${hmacHex(secret, `${timestamp}.${body}`)}`;
}

export const TEST_EVENT = "webhook.test";

const newEvent = (type: string, livemode: boolean) => ({
  id: `evt_${randomUUID().replace(/-/g, "")}`,
  object: "event",
  type,
  created: Math.floor(Date.now() / 1000),
  livemode,
});

/** Queues a ramp_session.updated event for the project's webhook endpoint, if it has one. */
export async function enqueueSessionEvent(session: RampSession): Promise<void> {
  const project = await db().project.findUnique({ where: { id: session.projectId }, select: { webhookUrl: true } });
  if (!project?.webhookUrl) return;
  const payload = {
    ...newEvent("ramp_session.updated", session.livemode),
    data: { object: serializeSession(session) },
  };
  await db().webhookDelivery.create({
    data: { projectId: session.projectId, sessionId: session.id, livemode: session.livemode, eventType: payload.type, payload },
  });
}

export const STUCK_EVENT = "ramp_session.stuck";

/** What a ramp_session.stuck event says about why the ramp needs a look (see src/domain/stuck.ts). */
export type StuckDetail = { kind: string; severity: string; since: Date; title: string; advice: string };

/**
 * Queues a ramp_session.stuck event: the session as it is now, and why it
 * counts as stuck. Returns the delivery's id, or null when the project has no
 * webhook endpoint.
 */
export async function enqueueStuckEvent(session: RampSession, stuck: StuckDetail): Promise<string | null> {
  const project = await db().project.findUnique({ where: { id: session.projectId }, select: { webhookUrl: true } });
  if (!project?.webhookUrl) return null;
  const payload = {
    ...newEvent(STUCK_EVENT, session.livemode),
    data: {
      object: serializeSession(session),
      stuck: { kind: stuck.kind, severity: stuck.severity, since: stuck.since.toISOString(), title: stuck.title, advice: stuck.advice },
    },
  };
  const d = await db().webhookDelivery.create({
    data: { projectId: session.projectId, sessionId: session.id, livemode: session.livemode, eventType: payload.type, payload },
  });
  return d.id;
}

/** Where deliveries go out. Tests stand in for the network with their own. */
export type Network = { fetchImpl?: FetchLike; resolve?: ResolveHost };

const withTarget = { project: { select: { webhookUrl: true, webhookSecretEnc: true } } } as const;
type Due = WebhookDelivery & { project: { webhookUrl: string | null; webhookSecretEnc: string } };

/**
 * POSTs the event as it was queued, signed now. The URL is checked right
 * before sending (see src/lib/webhook-target.ts), the connection goes to the
 * address that was checked, and redirects aren't followed, so it can't lead to
 * an internal address.
 */
async function post(d: Due, url: string, { fetchImpl, resolve = resolveHost }: Network): Promise<{ statusCode: number | null; error: string | null }> {
  const body = JSON.stringify(d.payload);
  try {
    const [address] = await assertDeliverable(url, config().NODE_ENV === "development", resolve);
    const headers = {
      "Content-Type": "application/json",
      "User-Agent": "Rampart-Webhooks/1",
      "Rampart-Signature": signPayload(decrypt(d.project.webhookSecretEnc), body),
      "Rampart-Event-Id": (d.payload as { id?: string }).id ?? d.id,
    };
    const res = fetchImpl
      ? await fetchImpl(url, { method: "POST", headers, body, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" })
      : await postPinned(url, address!, { headers, body, timeoutMs: TIMEOUT_MS });
    const error = res.status >= 300 && res.status < 400 ? `HTTP ${res.status}: redirects are not followed` : res.ok ? null : `HTTP ${res.status}`;
    return { statusCode: res.status, error };
  } catch (e) {
    return { statusCode: null, error: (e as Error).message.slice(0, 500) };
  }
}

/**
 * One try at a waiting delivery. It is claimed with a conditional update on
 * its attempt count first, so several workers can run without sending an
 * event twice. Returns whether the project's server accepted it.
 */
async function attempt(d: Due, now: Date, network: Network): Promise<boolean> {
  const attempts = d.attempts + 1;
  const final = attempts > RETRY_DELAYS_SECONDS.length;
  const nextAttemptAt = new Date(now.getTime() + (RETRY_DELAYS_SECONDS[attempts - 1] ?? CLAIM_SECONDS) * 1000);
  const claimed = await db().webhookDelivery.updateMany({ where: { id: d.id, attempts: d.attempts, status: "PENDING" }, data: { attempts, nextAttemptAt } });
  if (claimed.count === 0) return false;

  if (!d.project.webhookUrl) {
    await db().webhookDelivery.update({ where: { id: d.id }, data: { status: "FAILED", lastError: "Project has no webhook URL." } });
    return false;
  }
  const { statusCode, error } = await post(d, d.project.webhookUrl, network);
  await db().webhookDelivery.update({
    where: { id: d.id },
    data: error
      ? { status: final ? "FAILED" : "PENDING", lastStatusCode: statusCode, lastError: error }
      : { status: "DELIVERED", deliveredAt: new Date(), lastStatusCode: statusCode, lastError: null },
  });
  return !error;
}

/** Sends due deliveries, longest due first. Returns how many were accepted. */
export async function deliverDue(limit = 25, fetchImpl?: FetchLike, now = new Date(), resolve: ResolveHost = resolveHost): Promise<number> {
  const due = await db().webhookDelivery.findMany({
    where: { status: "PENDING", nextAttemptAt: { lte: now } },
    orderBy: { nextAttemptAt: "asc" },
    take: limit,
    include: withTarget,
  });
  let sent = 0;
  for (const d of due) if (await attempt(d, now, { fetchImpl, resolve })) sent++;
  return sent;
}

/** A project's delivery, or a 404. Another project's looks like it doesn't exist. */
export async function ownDelivery(projectId: string, id: string): Promise<WebhookDelivery> {
  const d = await db().webhookDelivery.findFirst({ where: { id, projectId } });
  if (!d) throw notFound("Webhook");
  return d;
}

/**
 * Sends a delivery now, because someone asked. It is the same event with the
 * same id, so a server that already handled it can tell, and it goes to the
 * project's current URL.
 *
 * A waiting delivery gets its next try early. A finished one gets a single
 * try and no retries: if that fails, a failed delivery stays failed, and one
 * that had arrived still counts as delivered.
 */
export async function resendDelivery(projectId: string, id: string, network: Network = {}): Promise<WebhookDelivery> {
  await ownDelivery(projectId, id);
  const d = await db().webhookDelivery.findUniqueOrThrow({ where: { id }, include: withTarget });
  if (!d.project.webhookUrl) throw noWebhookUrl();
  const now = new Date();
  if (d.status === "PENDING") {
    await attempt(d, now, network);
  } else {
    const claimed = await db().webhookDelivery.updateMany({
      where: { id, attempts: d.attempts, status: d.status },
      data: { attempts: d.attempts + 1, resentAt: d.attempts > 0 ? now : undefined },
    });
    // Nothing claimed: someone else is resending it this moment.
    if (claimed.count > 0) {
      const { statusCode, error } = await post(d, d.project.webhookUrl, network);
      await db().webhookDelivery.update({
        where: { id },
        data: error
          ? { lastStatusCode: statusCode, lastError: error }
          : { status: "DELIVERED", deliveredAt: d.deliveredAt ?? new Date(), lastStatusCode: statusCode, lastError: null },
      });
    }
  }
  return db().webhookDelivery.findUniqueOrThrow({ where: { id } });
}

const noWebhookUrl = () => conflict("no_webhook_url", "This project has no webhook URL. Set one first.");

/**
 * Sends a webhook.test event, signed like any other, to check an endpoint.
 * Its type is its own and it holds no session, so a server can't mistake it
 * for a ramp. One try, no retries.
 */
export async function sendTestEvent(projectId: string, livemode: boolean, network: Network = {}): Promise<WebhookDelivery> {
  const project = await db().project.findUniqueOrThrow({ where: { id: projectId }, select: { webhookUrl: true } });
  if (!project.webhookUrl) throw noWebhookUrl();
  const payload = {
    ...newEvent(TEST_EVENT, livemode),
    data: { object: { object: "webhook_test", project_id: projectId, message: "Your endpoint works. No ramp is behind this event." } },
  };
  // Not PENDING, so the worker leaves it to this request, and an interrupted one reads as not sent.
  const { id } = await db().webhookDelivery.create({
    data: { projectId, livemode, eventType: payload.type, payload, status: "FAILED", lastError: "Not sent." },
  });
  return resendDelivery(projectId, id, network);
}

/** One "resend all" queues this many at most, and spaces them out so a server that just recovered isn't flooded. */
export const RESEND_ALL_LIMIT = 1000;
const RESEND_SPACING_MS = 250;

/** Failed deliveries worth resending: a failed test event has nothing to catch up on. */
export const failedDeliveries = (projectId: string, livemode: boolean) => ({ projectId, livemode, status: "FAILED" as const, sessionId: { not: null } });

/**
 * Queues the project's failed deliveries for the worker, oldest first. They
 * keep their attempt count, so one that used up its retries gets one more try
 * and, if that fails, is failed again. Returns how many were queued and how
 * many are still failed.
 */
export async function resendFailed(projectId: string, livemode: boolean): Promise<{ queued: number; remaining: number }> {
  const project = await db().project.findUniqueOrThrow({ where: { id: projectId }, select: { webhookUrl: true } });
  if (!project.webhookUrl) throw noWebhookUrl();
  const now = utc(new Date());
  const queued = await db().$executeRaw`
    UPDATE webhook_deliveries d
    SET status = 'PENDING', resent_at = ${now}, next_attempt_at = ${now} + f.n * ${RESEND_SPACING_MS}::int * interval '1 millisecond'
    FROM (
      SELECT id, row_number() OVER (ORDER BY created_at, id) AS n
      FROM webhook_deliveries
      WHERE project_id = ${projectId} AND livemode = ${livemode} AND status = 'FAILED' AND session_id IS NOT NULL
      ORDER BY created_at, id LIMIT ${RESEND_ALL_LIMIT}
    ) f
    WHERE d.id = f.id AND d.status = 'FAILED'`;
  return { queued, remaining: await db().webhookDelivery.count({ where: failedDeliveries(projectId, livemode) }) };
}
