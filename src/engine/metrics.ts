import { STUCK_SEVERITY, type StuckKind } from "../domain/stuck";
import { db } from "../lib/db";

/** One project's ramps in one mode (the API key's). */
export type MetricsScope = { projectId: string; livemode: boolean };
type Labels = Record<string, string>;
export type Sample = { labels: Labels; value: number };
export type Metric = { name: string; type: "counter" | "gauge"; help: string; samples: Sample[] };

/**
 * Counters for a project's ramps, read from the database on every scrape, so
 * they are the same from every instance and survive restarts. Counts are
 * totals since the project began (counters) or the state right now (gauges).
 */
export async function projectMetrics(scope: MetricsScope): Promise<Metric[]> {
  const where = { projectId: scope.projectId, livemode: scope.livemode };
  const [byStatus, stuckNow, alerts, deliveries, resent, receipts] = await Promise.all([
    db().rampSession.groupBy({ by: ["status", "provider"], where, _count: { _all: true } }),
    db().rampSession.groupBy({ by: ["stuckKind"], where: { ...where, stuckKind: { not: null } }, _count: { _all: true } }),
    db().stuckAlert.groupBy({ by: ["kind", "emailStatus"], where, _count: { _all: true } }),
    db().webhookDelivery.groupBy({ by: ["eventType", "status"], where, _count: { _all: true } }),
    db().webhookDelivery.count({ where: { ...where, resentAt: { not: null } } }),
    db().rampSession.count({ where: { ...where, receiptTxHash: { not: null } } }),
  ]);
  return [
    {
      name: "rampart_sessions",
      type: "gauge",
      help: "Ramp sessions by current status and provider.",
      samples: byStatus.map((r) => ({ labels: { status: r.status, provider: r.provider }, value: r._count._all })),
    },
    {
      name: "rampart_sessions_stuck",
      type: "gauge",
      help: "Ramps flagged as stuck right now, by kind and severity.",
      samples: stuckNow.map((r) => ({ labels: { kind: r.stuckKind!, severity: STUCK_SEVERITY[r.stuckKind as StuckKind] ?? "low" }, value: r._count._all })),
    },
    {
      name: "rampart_stuck_alerts_total",
      type: "counter",
      help: "ramp_session.stuck alerts raised, by kind and what happened to the email.",
      samples: alerts.map((r) => ({ labels: { kind: r.kind, email: r.emailStatus }, value: r._count._all })),
    },
    {
      name: "rampart_webhook_deliveries_total",
      type: "counter",
      help: "Outbound webhook deliveries, by event type and status.",
      samples: deliveries.map((r) => ({ labels: { event_type: r.eventType, status: r.status }, value: r._count._all })),
    },
    { name: "rampart_webhook_resends_total", type: "counter", help: "Webhook deliveries resent from the dashboard.", samples: [{ labels: {}, value: resent }] },
    { name: "rampart_receipts_recorded_total", type: "counter", help: "Deliveries with an on-chain receipt in the ramp-receipts contract.", samples: [{ labels: {}, value: receipts }] },
  ];
}

const escapeLabel = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

/** The Prometheus text exposition format (version 0.0.4). */
export function toPrometheus(metrics: Metric[]): string {
  const lines: string[] = [];
  for (const m of metrics) {
    lines.push(`# HELP ${m.name} ${m.help}`, `# TYPE ${m.name} ${m.type}`);
    for (const s of m.samples) {
      const labels = Object.entries(s.labels).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}="${escapeLabel(v)}"`);
      lines.push(`${m.name}${labels.length ? `{${labels.join(",")}}` : ""} ${s.value}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
