import { Prisma, type Provider, type SessionStatus } from "@prisma/client";
import { FAILURE_KINDS, failureKind, type FailureKind } from "../../domain/failures";
import { noOutcomes, type Outcome, type OutcomeCounts, successRate } from "../../domain/outcome";
import { db } from "../../lib/db";
import { DAY, type Scope } from "./scope";

/** outcomeOf (src/domain/outcome.ts) for the database to count by. */
const OUTCOME_SQL = Prisma.sql`CASE
  WHEN status = 'COMPLETED' AND onchain_verified IS NOT FALSE THEN 'delivered'
  WHEN status IN ('COMPLETED', 'FAILED', 'REFUNDED') THEN 'failed'
  WHEN status = 'EXPIRED' THEN 'abandoned'
  ELSE 'open' END`;

/** Columns hold UTC without a zone. Compared with a plain Date, Postgres would shift it by the database's own time zone. */
const utc = (d: Date) => Prisma.sql`(${d} AT TIME ZONE 'UTC')`;

const inScope = (s: Scope, from: Date, to: Date) =>
  Prisma.sql`project_id = ${s.projectId} AND livemode = ${s.livemode} AND created_at >= ${utc(from)} AND created_at < ${utc(to)}`;

/** The UTC days a report covers, today included, so the last bar is still growing. */
export function period(days: number, now: Date): { from: Date; to: Date; days: string[] } {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const from = new Date(today - (days - 1) * DAY);
  return { from, to: new Date(today + DAY), days: Array.from({ length: days }, (_, i) => new Date(from.getTime() + i * DAY).toISOString().slice(0, 10)) };
}

const sum = (c: OutcomeCounts) => c.delivered + c.failed + c.abandoned + c.open;

export type Overview = {
  days: number;
  from: Date;
  to: Date;
  total: number;
  outcomes: OutcomeCounts;
  successRate: number | null;
  /** The same number of days just before, to compare with. */
  previous: { total: number; successRate: number | null };
  /** Seconds from creating a session to its delivery. */
  deliverySeconds: { median: number; slowest10: number } | null;
  daily: (OutcomeCounts & { day: string })[];
  providers: { provider: Provider; total: number; outcomes: OutcomeCounts; successRate: number | null; medianSeconds: number | null }[];
  failures: { kind: FailureKind; title: string; hint: string; count: number; providers: Provider[]; example: string | null }[];
  volume: { asset: string; amount: string; count: number }[];
  webhooks: { delivered: number; pending: number; failed: number };
};

/** How a project's ramps did over the last `days` days, by the day they were created. */
export async function overview(scope: Scope, days: number, now = new Date()): Promise<Overview> {
  const p = period(days, now);
  const before = new Date(p.from.getTime() - days * DAY);
  const where = inScope(scope, p.from, p.to);

  const [counts, previous, speeds, failed, volume, hooks] = await Promise.all([
    db().$queryRaw<{ day: string; provider: Provider; outcome: Outcome; n: number }[]>`
      SELECT to_char(created_at, 'YYYY-MM-DD') AS day, provider::text AS provider, ${OUTCOME_SQL} AS outcome, count(*)::int AS n
      FROM ramp_sessions WHERE ${where} GROUP BY 1, 2, 3`,
    db().$queryRaw<{ outcome: Outcome; n: number }[]>`
      SELECT ${OUTCOME_SQL} AS outcome, count(*)::int AS n
      FROM ramp_sessions WHERE ${inScope(scope, before, p.from)} GROUP BY 1`,
    // GROUPING SETS: one row per provider, and one (provider null) for all of them together.
    db().$queryRaw<{ provider: Provider | null; median: number; slowest10: number }[]>`
      SELECT provider::text AS provider,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM completed_at - created_at))::float8 AS median,
        percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM completed_at - created_at))::float8 AS slowest10
      FROM ramp_sessions
      WHERE ${where} AND completed_at IS NOT NULL AND status = 'COMPLETED' AND onchain_verified IS NOT FALSE
      GROUP BY GROUPING SETS ((provider), ())
      HAVING count(*) > 0`,
    db().$queryRaw<{ provider: Provider; status: SessionStatus; provider_status: string | null; failure_reason: string | null; n: number }[]>`
      SELECT provider::text AS provider, status::text AS status, provider_status, failure_reason, count(*)::int AS n
      FROM ramp_sessions WHERE ${where} AND ${OUTCOME_SQL} = 'failed'
      GROUP BY 1, 2, 3, 4 ORDER BY n DESC`,
    db().$queryRaw<{ asset: string; amount: string; n: number }[]>`
      SELECT asset_code AS asset, sum(crypto_amount)::text AS amount, count(*)::int AS n
      FROM ramp_sessions WHERE ${where} AND ${OUTCOME_SQL} = 'delivered' AND crypto_amount IS NOT NULL
      GROUP BY 1 ORDER BY n DESC`,
    db().$queryRaw<{ status: "PENDING" | "DELIVERED" | "FAILED"; n: number }[]>`
      SELECT d.status::text AS status, count(*)::int AS n
      FROM webhook_deliveries d JOIN ramp_sessions s ON s.id = d.session_id
      WHERE d.project_id = ${scope.projectId} AND s.livemode = ${scope.livemode} AND d.created_at >= ${utc(p.from)} AND d.created_at < ${utc(p.to)}
      GROUP BY 1`,
  ]);

  const outcomes = noOutcomes();
  const daily = new Map(p.days.map((day) => [day, { day, ...noOutcomes() }]));
  const byProvider = new Map<Provider, OutcomeCounts>();
  for (const c of counts) {
    outcomes[c.outcome] += c.n;
    const d = daily.get(c.day);
    if (d) d[c.outcome] += c.n;
    const own = byProvider.get(c.provider) ?? noOutcomes();
    own[c.outcome] += c.n;
    byProvider.set(c.provider, own);
  }
  const last = noOutcomes();
  for (const c of previous) last[c.outcome] += c.n;
  const all = speeds.find((s) => s.provider === null);
  const hook = (status: string) => hooks.find((h) => h.status === status)?.n ?? 0;

  return {
    days,
    from: p.from,
    to: p.to,
    total: sum(outcomes),
    outcomes,
    successRate: successRate(outcomes),
    previous: { total: sum(last), successRate: successRate(last) },
    deliverySeconds: all ? { median: Math.round(all.median), slowest10: Math.round(all.slowest10) } : null,
    daily: [...daily.values()],
    providers: [...byProvider]
      .map(([provider, c]) => {
        const speed = speeds.find((s) => s.provider === provider);
        return { provider, total: sum(c), outcomes: c, successRate: successRate(c), medianSeconds: speed ? Math.round(speed.median) : null };
      })
      .sort((a, b) => b.total - a.total || a.provider.localeCompare(b.provider)),
    failures: groupFailures(failed),
    volume: volume.map((v) => ({ asset: v.asset, amount: v.amount, count: v.n })),
    webhooks: { delivered: hook("DELIVERED"), pending: hook("PENDING"), failed: hook("FAILED") },
  };
}

/** Failures by kind, most common first, each with its commonest message as an example. Rows come most common first. */
function groupFailures(rows: { provider: Provider; status: SessionStatus; provider_status: string | null; failure_reason: string | null; n: number }[]): Overview["failures"] {
  const groups = new Map<FailureKind, Overview["failures"][number]>();
  for (const r of rows) {
    const kind = failureKind({ status: r.status, providerStatus: r.provider_status, failureReason: r.failure_reason });
    const g = groups.get(kind) ?? { kind, ...FAILURE_KINDS[kind], count: 0, providers: [], example: null };
    g.count += r.n;
    if (!g.providers.includes(r.provider)) g.providers.push(r.provider);
    g.example ??= r.failure_reason;
    groups.set(kind, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}
