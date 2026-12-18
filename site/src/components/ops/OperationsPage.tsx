import { useRef, useState } from "react";
import type { Project, User } from "../../lib/api";
import { useDashboard, webhooksPath, type Mode, type Overview } from "../../lib/operator";
import { Link, navigate, useLocation } from "../../lib/router";
import { DashFooter, DashNav } from "../Dashboard";
import { DailyChart } from "./DailyChart";
import { Failures } from "./Failures";
import { Providers } from "./Providers";
import { NO_FILTER, RampSearch, type RampFilter } from "./RampSearch";
import { StuckPanel } from "./StuckPanel";
import { Tiles, Totals } from "./Tiles";

const PERIODS = [7, 30, 90] as const;

/**
 * How one project's ramps are doing: the rates, what is stuck, why ramps
 * fail, and a way to find any of them. What you are looking at is in the
 * URL, so it survives a reload and can be shared with a colleague.
 */
export function OperationsPage({ projectId }: { projectId: string }) {
  const { path, search } = useLocation();
  const mode: Mode = search.get("mode") === "test" ? "test" : "live";
  const days = PERIODS.find((d) => String(d) === search.get("days")) ?? 7;
  const filter: RampFilter = Object.fromEntries((Object.keys(NO_FILTER) as (keyof RampFilter)[]).map((k) => [k, search.get(k) ?? ""])) as RampFilter;
  const [refresh, setRefresh] = useState(0);
  const list = useRef<HTMLElement>(null);

  const me = useDashboard<User>("/v1/auth/me");
  const projects = useDashboard<{ data: Project[] }>("/v1/dashboard/projects");
  const { data: o, error, busy } = useDashboard<Overview>(`/v1/dashboard/projects/${projectId}/overview?mode=${mode}&days=${days}`, refresh);
  const project = projects.data?.data.find((p) => p.id === projectId);

  function show(change: Partial<Record<"mode" | "days" | keyof RampFilter, string>>) {
    const next = new URLSearchParams(search);
    for (const [key, value] of Object.entries(change)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    navigate(`${path}${next.size > 0 ? `?${next}` : ""}`, { replace: true, keepScroll: true });
  }

  return (
    <div className="page dash">
      <DashNav user={me.data} />
      <main>
        <section className="box section dash-head ops-head">
          <Link className="back-link mono-label" to="/dashboard">← Projects</Link>
          <h1>{project?.name ?? "Operations"}</h1>
          <div className="ops-controls">
            <div className="ops-switch" role="group" aria-label="Mode">
              {(["live", "test"] as const).map((m) => (
                // Providers differ between modes, so that filter doesn't carry over.
                <button key={m} aria-pressed={mode === m} onClick={() => show({ mode: m, provider: "" })}>{m}</button>
              ))}
            </div>
            <div className="ops-switch" role="group" aria-label="Period">
              {PERIODS.map((d) => (
                <button key={d} aria-pressed={days === d} onClick={() => show({ days: String(d) })}>{d} days</button>
              ))}
            </div>
            <button className="btn btn-outline btn-sm" disabled={busy} onClick={() => setRefresh((n) => n + 1)}>
              {busy ? "Refreshing…" : "Refresh"}
            </button>
            <Link className="link-btn" to={webhooksPath(projectId, { mode })}>Webhook log</Link>
          </div>
        </section>

        {error && (
          <div className="box section ops-block">
            <p role="alert" className="form-error">{error}</p>
            <Link className="link-btn" to="/dashboard">Back to your projects</Link>
          </div>
        )}
        {!o && !error && <div className="box section ops-block muted">Loading…</div>}

        {o && !error && (
          <div className={`ops-body${busy ? " ops-stale" : ""}`} aria-busy={busy}>
            <Tiles overview={o} />
            <section className="box ops-block">
              <h2>
                Needs a look {o.stuck > 0 && <span className="ops-count">{o.stuck.toLocaleString()}</span>}
              </h2>
              <StuckPanel projectId={projectId} mode={mode} refresh={refresh} />
            </section>
            <section className="box ops-block">
              <h2>Ramps per day</h2>
              {o.total > 0 ? <DailyChart days={o.daily} /> : <p className="muted ops-calm">No {mode} ramps in the last {o.days} days.</p>}
              <Totals overview={o} projectId={projectId} />
            </section>
            <div className="ops-pair">
              <section className="box ops-block">
                <h2>Why ramps failed</h2>
                <Failures
                  rows={o.failures}
                  onShow={() => {
                    show({ outcome: "failed", search: "", provider: "" });
                    list.current?.scrollIntoView({ block: "start" });
                  }}
                />
              </section>
              <section className="box ops-block">
                <h2>By provider</h2>
                <Providers rows={o.providers} />
              </section>
            </div>
            <p className="box ops-block ops-define muted">
              Success rate is delivered out of delivered plus failed. A ramp the provider calls complete but Stellar doesn’t show counts as failed, and so does a refund. Abandoned and
              open ramps are left out. Days are UTC.
            </p>
          </div>
        )}
        {!error && (
          <section className="box ops-block" ref={list}>
            <h2>All ramps</h2>
            <RampSearch projectId={projectId} mode={mode} filter={filter} onFilter={show} refresh={refresh} />
          </section>
        )}
      </main>
      <DashFooter />
    </div>
  );
}
