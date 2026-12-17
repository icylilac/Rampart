import { useEffect, useState } from "react";
import { api, ApiError, type Project, type User } from "../../lib/api";
import { opsPath, toSignIn, useDashboard, type Delivery, type Mode } from "../../lib/operator";
import { Link, navigate, useLocation } from "../../lib/router";
import { DashFooter, DashNav } from "../Dashboard";
import { DeliveryLog, type DeliveryFilter } from "./DeliveryLog";

/** What Rampart told the project's server, what it answered, and a way to say it again. */
export function WebhooksPage({ projectId }: { projectId: string }) {
  const { path, search } = useLocation();
  const mode: Mode = search.get("mode") === "test" ? "test" : "live";
  const filter: DeliveryFilter = { status: search.get("status") ?? "", search: search.get("search") ?? "" };
  const [refresh, setRefresh] = useState(0);
  const again = () => setRefresh((n) => n + 1);

  const me = useDashboard<User>("/v1/auth/me");
  const projects = useDashboard<{ data: Project[] }>("/v1/dashboard/projects");
  const project = projects.data?.data.find((p) => p.id === projectId);

  function show(change: Partial<Record<"mode" | keyof DeliveryFilter, string>>) {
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
          <Link className="back-link mono-label" to={`${opsPath(projectId)}?mode=${mode}`}>← Operations</Link>
          <h1>Webhooks{project ? ` for ${project.name}` : ""}</h1>
          <div className="ops-controls">
            <div className="ops-switch" role="group" aria-label="Mode">
              {(["live", "test"] as const).map((m) => (
                <button key={m} aria-pressed={mode === m} onClick={() => show({ mode: m })}>{m}</button>
              ))}
            </div>
            <button className="btn btn-outline btn-sm" onClick={again}>Refresh</button>
          </div>
        </section>
        <section className="box ops-block">
          <h2>Your endpoint</h2>
          {projects.error && <p role="alert" className="form-error">{projects.error}</p>}
          {project && <Endpoint key={mode} project={project} mode={mode} onSent={again} />}
        </section>
        <section className="box ops-block">
          <h2>Sent to your server</h2>
          <DeliveryLog projectId={projectId} mode={mode} filter={filter} onFilter={show} refresh={refresh} onRefresh={again} />
        </section>
      </main>
      <DashFooter />
    </div>
  );
}

function Endpoint({ project, mode, onSent }: { project: Project; mode: Mode; onSent: () => void }) {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; failed: boolean } | null>(null);
  useEffect(() => setSaid(null), [project.webhook_url]);

  async function test() {
    setBusy(true);
    setSaid(null);
    try {
      const d = await api<Delivery>(`/v1/dashboard/projects/${project.id}/webhooks/test`, { method: "POST", body: { mode } });
      setSaid(d.status === "DELIVERED" ? { text: `Your server accepted it (HTTP ${d.last_status_code}).`, failed: false } : { text: `It didn’t go through: ${d.last_error}.`, failed: true });
      onSent();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return toSignIn();
      setSaid({ text: err instanceof Error ? err.message : "Could not send it.", failed: true });
    } finally {
      setBusy(false);
    }
  }

  if (!project.webhook_url) {
    return (
      <p className="muted">
        This project has no webhook URL, so nothing can be sent. <Link className="ops-ext" to="/dashboard">Add one on your projects page</Link>.
      </p>
    );
  }
  return (
    <>
      <p className="inline-value"><code>{project.webhook_url}</code></p>
      <div className="hook-all">
        <button className="btn btn-solid btn-sm" disabled={busy} onClick={() => void test()}>{busy ? "Sending…" : "Send test event"}</button>
        <span role="status" className={said ? (said.failed ? "bad" : "good") : "muted"}>{said?.text ?? `Sends a signed ${mode} webhook.test event. No ramp is involved.`}</span>
      </div>
      <p className="ops-define muted">Anything you resend goes to this URL, with the event id it always had, so your server can skip events it has already handled.</p>
    </>
  );
}
