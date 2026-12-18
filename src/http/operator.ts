import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { config } from "../config";
import { FAILURE_KINDS, failureKind } from "../domain/failures";
import { OUTCOMES, outcomeOf } from "../domain/outcome";
import type { Stuck } from "../domain/stuck";
import type { TimelineEntry } from "../domain/timeline";
import { inspectSession } from "../engine/operator/inspect";
import { overview } from "../engine/operator/overview";
import { recheckSession } from "../engine/operator/recheck";
import type { Scope } from "../engine/operator/scope";
import { findSessions } from "../engine/operator/search";
import { badRequest } from "../lib/errors";
import { stuckSessions } from "../engine/operator/stuck";
import { findDeliveries } from "../engine/operator/webhooks";
import { ownDelivery, resendDelivery, resendFailed, sendTestEvent } from "../engine/outbound";
import { serializeDelivery, serializeSession } from "../engine/serialize";
import { requireUser } from "./auth";
import { ownedProject } from "./owned-project";

/**
 * The operator's side of the dashboard: how a project's ramps are doing, which
 * ones need a look, what happened to any one of them, and what the project's
 * server was told. Read-only, apart from asking the provider again and
 * resending webhooks.
 */

const projectParams = z.object({ id: z.string().uuid() });
const sessionParams = projectParams.extend({ sessionId: z.string().uuid() });
const mode = z.enum(["live", "test"]).default("test");
const overviewQuery = z.object({ mode, days: z.coerce.number().pipe(z.union([z.literal(7), z.literal(30), z.literal(90)])).default(7) });
const stuckQuery = z.object({ mode, limit: z.coerce.number().int().min(1).max(50).default(10) });
const sessionsQuery = z.object({
  mode,
  outcome: z.enum(OUTCOMES).optional(),
  status: z.enum(["CREATED", "AWAITING_USER", "AWAITING_PAYMENT", "PROCESSING", "COMPLETED", "FAILED", "EXPIRED", "REFUNDED"]).optional(),
  provider: z.enum(["STRIPE", "MOONPAY", "TRANSAK", "ANCHOR", "SANDBOX"]).optional(),
  wallet: z.string().trim().regex(/^G[A-Z2-7]{55}$/, "wallet must be a Stellar account (G...)").optional(),
  /** A date (YYYY-MM-DD, from the start of that UTC day) or a full ISO time. */
  created_from: z.string().trim().pipe(z.coerce.date()).optional(),
  /** A date (to the end of that UTC day) or a full ISO time. */
  created_to: z.string().trim().optional(),
  stuck: z.enum(["true", "false"]).optional(),
  search: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  starting_after: z.string().uuid().optional(),
});
const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;
/** created_to: a bare date includes that whole UTC day. */
function endOf(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const d = new Date(DAY_ONLY.test(value) ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(d.getTime())) throw badRequest("invalid_date", "created_to must be a date (YYYY-MM-DD) or an ISO time.");
  return DAY_ONLY.test(value) ? new Date(d.getTime() + 86_400_000) : d;
}
const deliveryParams = projectParams.extend({ deliveryId: z.string().uuid() });
const deliveriesQuery = z.object({
  mode,
  status: z.enum(["PENDING", "DELIVERED", "FAILED"]).optional(),
  search: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  starting_after: z.string().uuid().optional(),
});
/** Sending is for one mode, and named: there is no default to send to the wrong one by. */
const sendBody = z.object({ mode: z.enum(["live", "test"]) }).strict();

const serializeStuck = (s: Stuck) => ({ kind: s.kind, severity: s.severity, since: s.since.toISOString(), title: s.title, advice: s.advice });
const serializeEntry = (e: TimelineEntry) => ({ at: e.at.toISOString(), kind: e.kind, title: e.title, detail: e.detail, tone: e.tone });

/** The signed-in user's project and the mode asked for, or a 404. */
async function scopeOf(request: FastifyRequest, m: "live" | "test"): Promise<Scope> {
  const { user } = await requireUser(request);
  const { id } = projectParams.parse(request.params);
  await ownedProject(user.id, id);
  return { projectId: id, livemode: m === "live" };
}

export function operatorRoutes(app: FastifyInstance) {
  app.get("/v1/dashboard/projects/:id/overview", async (request) => {
    const q = overviewQuery.parse(request.query);
    const scope = await scopeOf(request, q.mode);
    const [o, stuck] = await Promise.all([overview(scope, q.days), stuckSessions(scope, 1)]);
    return {
      object: "overview",
      mode: q.mode,
      days: o.days,
      from: o.from.toISOString(),
      to: o.to.toISOString(),
      total: o.total,
      outcomes: o.outcomes,
      success_rate: o.successRate,
      previous: { total: o.previous.total, success_rate: o.previous.successRate },
      delivery_seconds: o.deliverySeconds && { median: o.deliverySeconds.median, slowest_10_percent: o.deliverySeconds.slowest10 },
      daily: o.daily,
      providers: o.providers.map((p) => ({ provider: p.provider, total: p.total, outcomes: p.outcomes, success_rate: p.successRate, median_seconds: p.medianSeconds })),
      failures: o.failures,
      volume: o.volume,
      webhooks: o.webhooks,
      stuck: stuck.total,
    };
  });

  app.get("/v1/dashboard/projects/:id/stuck", async (request) => {
    const q = stuckQuery.parse(request.query);
    const { total, rows } = await stuckSessions(await scopeOf(request, q.mode), q.limit);
    return { object: "list", total, data: rows.map((r) => ({ session: serializeSession(r.session), stuck: serializeStuck(r.stuck) })) };
  });

  // Newest first, one mode at a time, narrowed by outcome, status, provider,
  // wallet, creation date, stuck flag or a pasted id.
  app.get("/v1/dashboard/projects/:id/sessions", async (request) => {
    const q = sessionsQuery.parse(request.query);
    const { rows, hasMore } = await findSessions(await scopeOf(request, q.mode), {
      outcome: q.outcome,
      status: q.status,
      provider: q.provider,
      wallet: q.wallet,
      from: q.created_from,
      to: endOf(q.created_to),
      stuck: q.stuck === "true",
      search: q.search,
      limit: q.limit,
      startingAfter: q.starting_after,
    });
    return { object: "list", data: rows.map((s) => serializeSession(s)), has_more: hasMore };
  });

  const inspect = async (projectId: string, sessionId: string) => {
    const { session, timeline, stuck } = await inspectSession(projectId, sessionId);
    const outcome = outcomeOf(session);
    const kind = outcome === "failed" ? failureKind(session) : null;
    return {
      object: "session_report",
      session: serializeSession(session),
      outcome,
      failure: kind && { kind, ...FAILURE_KINDS[kind] },
      stuck: stuck && serializeStuck(stuck),
      provider_ref: session.providerRef,
      receipt_error: session.receiptError,
      last_checked_at: session.lastPolledAt?.toISOString() ?? null,
      timeline: timeline.map(serializeEntry),
    };
  };

  app.get("/v1/dashboard/projects/:id/sessions/:sessionId", async (request) => {
    const { user } = await requireUser(request);
    const { id, sessionId } = sessionParams.parse(request.params);
    await ownedProject(user.id, id);
    return inspect(id, sessionId);
  });

  app.post("/v1/dashboard/projects/:id/sessions/:sessionId/recheck", async (request) => {
    const { user } = await requireUser(request);
    const { id, sessionId } = sessionParams.parse(request.params);
    await ownedProject(user.id, id);
    await recheckSession(id, sessionId);
    return inspect(id, sessionId);
  });

  // ---------------------------------------------------------------- webhooks to the project's server
  app.get("/v1/dashboard/projects/:id/webhooks", async (request) => {
    const q = deliveriesQuery.parse(request.query);
    const { rows, hasMore, failed } = await findDeliveries(await scopeOf(request, q.mode), {
      status: q.status,
      search: q.search,
      limit: q.limit,
      startingAfter: q.starting_after,
    });
    return { object: "list", data: rows.map((d) => serializeDelivery(d)), has_more: hasMore, failed };
  });

  app.get("/v1/dashboard/projects/:id/webhooks/:deliveryId", async (request) => {
    const { user } = await requireUser(request);
    const { id, deliveryId } = deliveryParams.parse(request.params);
    await ownedProject(user.id, id);
    return serializeDelivery(await ownDelivery(id, deliveryId), { payload: true });
  });

  // These make Rampart call a server of the user's choosing on demand, so they get a lower limit than reading.
  const sendLimit =
    config().RATE_LIMIT_PER_MINUTE > 0
      ? { config: { rateLimit: { max: Math.min(30, config().RATE_LIMIT_PER_MINUTE), timeWindow: "1 minute", keyGenerator: (r: FastifyRequest) => `webhooks:${r.ip}` } } }
      : {};

  app.post("/v1/dashboard/projects/:id/webhooks/test", sendLimit, async (request, reply) => {
    const { mode: m } = sendBody.parse(request.body);
    const { projectId, livemode } = await scopeOf(request, m);
    return reply.status(201).send(serializeDelivery(await sendTestEvent(projectId, livemode), { payload: true }));
  });

  app.post("/v1/dashboard/projects/:id/webhooks/resend-failed", sendLimit, async (request) => {
    const { mode: m } = sendBody.parse(request.body);
    const { projectId, livemode } = await scopeOf(request, m);
    return { object: "webhook_resend", ...(await resendFailed(projectId, livemode)) };
  });

  app.post("/v1/dashboard/projects/:id/webhooks/:deliveryId/resend", sendLimit, async (request) => {
    const { user } = await requireUser(request);
    const { id, deliveryId } = deliveryParams.parse(request.params);
    await ownedProject(user.id, id);
    return serializeDelivery(await resendDelivery(id, deliveryId), { payload: true });
  });
}
