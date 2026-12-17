import { useState, type ReactNode } from "react";
import { api, ApiError, type User } from "../../lib/api";
import { amount, since } from "../../lib/format";
import { opsPath, providerLabel, rampPath, toSignIn, useDashboard, webhooksPath, type SessionReport } from "../../lib/operator";
import { Link } from "../../lib/router";
import { DashFooter, DashNav } from "../Dashboard";
import { StatusChip } from "../RampRow";
import { RampDetails } from "./RampDetails";
import { Timeline } from "./Timeline";

const OPEN = ["CREATED", "AWAITING_USER", "AWAITING_PAYMENT", "PROCESSING"];

/** One ramp: what state it is in, what to do about it, and everything that happened to it. */
export function RampPage({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const path = `/v1/dashboard${rampPath(projectId, sessionId).replace("/dashboard", "").replace("/ramps/", "/sessions/")}`;
  const me = useDashboard<User>("/v1/auth/me");
  const { data: r, error, set } = useDashboard<SessionReport>(path);
  const [check, setCheck] = useState<{ busy: boolean; said: string | null; failed: boolean }>({ busy: false, said: null, failed: false });

  async function recheck(before: SessionReport) {
    setCheck({ busy: true, said: null, failed: false });
    try {
      const after = await api<SessionReport>(`${path}/recheck`, { method: "POST", body: {} });
      set(after);
      const moved = after.session.status !== before.session.status || after.session.onchain_verified !== before.session.onchain_verified;
      setCheck({ busy: false, said: moved ? "It moved: this page is up to date." : "Checked just now. Nothing has changed.", failed: false });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return toSignIn();
      setCheck({ busy: false, said: err instanceof Error ? err.message : "Could not check.", failed: true });
    }
  }

  const s = r?.session;
  const canCheck = s && (OPEN.includes(s.status) || (s.status === "COMPLETED" && s.onchain_verified === null));
  return (
    <div className="page dash">
      <DashNav user={me.data} />
      <main>
        <section className="box section dash-head ops-head">
          <Link className="back-link mono-label" to={`${opsPath(projectId)}${s && !s.livemode ? "?mode=test" : ""}`}>← Operations</Link>
          <h1>{s ? amount(s) : "Ramp"}</h1>
          {s && (
            <div className="ops-controls">
              <StatusChip status={s.status} />
              <span className="muted">
                {s.direction === "ON" ? "On-ramp" : "Off-ramp"} with {s.anchor_domain ?? providerLabel(s.provider)} · {s.livemode ? "live" : "test"}
              </span>
              {canCheck && (
                <button className="btn btn-solid btn-sm" disabled={check.busy} onClick={() => void recheck(r)}>
                  {check.busy ? "Checking…" : OPEN.includes(s.status) ? "Ask the provider now" : "Check Stellar now"}
                </button>
              )}
              {check.said && <span role="status" className={check.failed ? "bad" : "muted"}>{check.said}</span>}
            </div>
          )}
        </section>

        {error && <div className="box ops-block"><p role="alert" className="form-error">{error}</p></div>}
        {!r && !error && <div className="box ops-block muted">Loading…</div>}

        {r?.stuck && (
          <Notice tone={r.stuck.severity === "high" ? "bad" : "wait"} title={`${r.stuck.title} for ${since(r.stuck.since)}`}>
            {r.stuck.advice}
          </Notice>
        )}
        {r?.failure && (
          <Notice tone="bad" title={r.failure.title}>
            {r.failure.hint}
            {r.session.failure_reason && <span className="ops-example">“{r.session.failure_reason}”</span>}
          </Notice>
        )}

        {r && (
          <div className="ops-pair ops-ramp">
            <section className="box ops-block">
              <h2>What happened</h2>
              <Timeline entries={r.timeline} open={OPEN.includes(r.session.status)} />
              {r.timeline.some((e) => e.kind === "webhook") && (
                <Link className="link-btn" to={webhooksPath(projectId, { mode: r.session.livemode ? "live" : "test", search: sessionId })}>See or resend its webhooks</Link>
              )}
            </section>
            <section className="box ops-block">
              <h2>Details</h2>
              <RampDetails report={r} />
            </section>
          </div>
        )}
      </main>
      <DashFooter />
    </div>
  );
}

function Notice({ tone, title, children }: { tone: "bad" | "wait"; title: string; children: ReactNode }) {
  return (
    <section className={`box ops-block ops-notice ${tone}`}>
      <h2>{title}</h2>
      <p>{children}</p>
    </section>
  );
}
