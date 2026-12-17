import { useState } from "react";
import { api, ApiError } from "../../lib/api";
import { when } from "../../lib/format";
import { DELIVERY_LABEL, rampPath, toSignIn, useDashboard, type Delivery } from "../../lib/operator";
import { Link } from "../../lib/router";

const CHIP = { DELIVERED: "completed", PENDING: "processing", FAILED: "failed" } as const;

/** What became of it, in a line: "HTTP 500 · 9 tries · next try 4:15 PM". */
function story(d: Delivery): string {
  const answer = d.last_error ?? (d.last_status_code ? `HTTP ${d.last_status_code}` : null);
  return [
    d.status === "DELIVERED" && d.last_error ? `Last resend failed: ${d.last_error}` : answer,
    d.attempts === 0 ? "Not tried yet" : `${d.attempts} ${d.attempts === 1 ? "try" : "tries"}`,
    d.next_attempt_at && d.attempts > 0 && `next try ${when(d.next_attempt_at)}`,
    d.resent_at && `resent ${when(d.resent_at)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** How a resend went, for the person who just clicked it. */
function outcome(before: Delivery, after: Delivery): { text: string; failed: boolean } {
  if (after.attempts === before.attempts) return { text: "Already being sent. Refresh to see how it went.", failed: false };
  if (!after.last_error) return { text: `Your server accepted it (HTTP ${after.last_status_code}).`, failed: false };
  const next = after.status === "PENDING" ? " It will be tried again." : after.status === "DELIVERED" ? " It had already arrived once, so it still counts as received." : "";
  return { text: `It didn’t go through: ${after.last_error}.${next}`, failed: true };
}

/** One webhook in the log. Opens to show what was sent. */
export function DeliveryRow({ projectId, delivery: d, onChange }: { projectId: string; delivery: Delivery; onChange: (d: Delivery) => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; failed: boolean } | null>(null);
  const path = `/v1/dashboard/projects/${projectId}/webhooks/${d.id}`;

  async function resend() {
    setBusy(true);
    setSaid(null);
    try {
      const after = await api<Delivery>(`${path}/resend`, { method: "POST", body: {} });
      setSaid(outcome(d, after));
      onChange(after);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return toSignIn();
      setSaid({ text: err instanceof Error ? err.message : "Could not resend it.", failed: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="hook">
      <div className="hook-row">
        <span className={`ramp-status ${CHIP[d.status]}`}>{DELIVERY_LABEL[d.status]}</span>
        <span className="ramp-what">
          <button className="hook-open" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            <strong>{d.session_id ? "Ramp updated" : "Test event"}</strong> <span className="muted">{d.type}</span>
          </button>
          <span className={d.status === "FAILED" ? "ramp-fail" : "muted hook-story"}>{story(d)}</span>
        </span>
        <time className="muted ramp-when" dateTime={d.created_at}>{when(d.created_at)}</time>
        <button className="btn btn-outline btn-sm" disabled={busy} onClick={() => void resend()} aria-label={`${d.status === "PENDING" ? "Send now" : "Resend"}: ${d.event_id ?? d.id}`}>
          {busy ? "Sending…" : d.status === "PENDING" ? "Send now" : "Resend"}
        </button>
      </div>
      <p role="status" className={`hook-said ${said?.failed ? "bad" : "good"}`}>{said?.text}</p>
      {open && <Sent projectId={projectId} path={path} delivery={d} />}
    </li>
  );
}

function Sent({ projectId, path, delivery: d }: { projectId: string; path: string; delivery: Delivery }) {
  const { data, error } = useDashboard<Delivery>(path);
  return (
    <div className="hook-sent">
      <p className="muted">
        Event <code>{d.event_id ?? "–"}</code>
        {d.session_id && (
          <>
            {" · "}
            <Link className="ops-ext" to={rampPath(projectId, d.session_id)}>Open the ramp</Link>
          </>
        )}
      </p>
      {error && <p role="alert" className="form-error">{error}</p>}
      {!data && !error && <p className="muted">Loading…</p>}
      {data && <pre tabIndex={0} aria-label="Payload">{JSON.stringify(data.payload, null, 2)}</pre>}
    </div>
  );
}
