import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { FAILURE_KINDS, failureKind } from "../domain/failures";
import { OUTCOMES, outcomeOf } from "../domain/outcome";
import type { Stuck } from "../domain/stuck";
import type { TimelineEntry } from "../domain/timeline";
import { inspectSession } from "../engine/operator/inspect";
import { overview } from "../engine/operator/overview";
import { recheckSession } from "../engine/operator/recheck";
import type { Scope } from "../engine/operator/scope";
import { findSessions } from "../engine/operator/search";
import { stuckSessions } from "../engine/operator/stuck";
import { serializeSession } from "../engine/serialize";
import { requireUser } from "./auth";
import { ownedProject } from "./owned-project";

/**
 * The operator's side of the dashboard: how a project's ramps are doing, which
 * ones need a look, and what happened to any one of them. Read-only, apart from
 * asking the provider again.
 */

const projectParams = z.object({ id: z.string().uuid() });
const sessionParams = projectParams.extend({ sessionId: z.string().uuid() });
const mode = z.enum(["live", "test"]).default("test");
const overviewQuery = z.object({ mode, days: z.coerce.number().pipe(z.union([z.literal(7), z.literal(30), z.literal(90)])).default(7) });
const stuckQuery = z.object({ mode, limit: z.coerce.number().int().min(1).max(50).default(10) });
const sessionsQuery = z.object({
  mode,
  outcome: z.enum(OUTCOMES).optional(),
  provider: z.enum(["STRIPE", "MOONPAY", "TRANSAK", "ANCHOR", "SANDBOX"]).optional(),
  search: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  starting_after: z.string().uuid().optional(),
});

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

  // Newest first, one mode at a time, narrowed by outcome, provider or a pasted id.
  app.get("/v1/dashboard/projects/:id/sessions", async (request) => {
    const q = sessionsQuery.parse(request.query);
    const { rows, hasMore } = await findSessions(await scopeOf(request, q.mode), {
      outcome: q.outcome,
      provider: q.provider,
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
}
