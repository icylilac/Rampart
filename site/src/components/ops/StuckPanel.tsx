import { amount, since } from "../../lib/format";
import { providerLabel, rampPath, useDashboard, type Mode, type StuckList } from "../../lib/operator";
import { Link } from "../../lib/router";

/** Ramps that need someone, most urgent first. Not tied to the period: a ramp stuck since last month is still stuck. */
export function StuckPanel({ projectId, mode, refresh }: { projectId: string; mode: Mode; refresh: number }) {
  const { data, error } = useDashboard<StuckList>(`/v1/dashboard/projects/${projectId}/stuck?mode=${mode}&limit=10`, refresh);
  if (error) return <p role="alert" className="form-error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  if (data.total === 0) return <p className="muted ops-calm">Nothing is stuck. Every open ramp is moving.</p>;
  return (
    <>
      <ul className="ops-stuck">
        {data.data.map(({ session: s, stuck }) => (
          <li key={s.id}>
            <span className={`ops-flag ${stuck.severity}`}>{stuck.severity === "high" ? "Urgent" : "Check"}</span>
            <span className="ops-stuck-what">
              <Link className="ramp-link" to={rampPath(projectId, s.id)}>
                <strong>{stuck.title}</strong> for {since(stuck.since)}
              </Link>
              <span className="muted">
                {amount(s)} · {s.anchor_domain ?? providerLabel(s.provider)}
              </span>
              <span className="ops-advice">{stuck.advice}</span>
            </span>
          </li>
        ))}
      </ul>
      {data.total > data.data.length && <p className="muted">And {(data.total - data.data.length).toLocaleString()} more, less urgent.</p>}
    </>
  );
}
