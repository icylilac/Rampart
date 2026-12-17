import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError } from "../../lib/api";
import { DELIVERY_LABEL, DELIVERY_STATUSES, toSignIn, useDashboard, type Delivery, type DeliveryPage, type Mode } from "../../lib/operator";
import { DeliveryRow } from "./DeliveryRow";

export type DeliveryFilter = { status: string; search: string };
type Props = { projectId: string; mode: Mode; filter: DeliveryFilter; onFilter: (f: DeliveryFilter) => void; refresh: number; onRefresh: () => void };

/** Every webhook sent to the project's server in this mode, and the buttons to send them again. */
export function DeliveryLog({ projectId, mode, filter, onFilter, refresh, onRefresh }: Props) {
  const base = `/v1/dashboard/projects/${projectId}/webhooks`;
  const qs = new URLSearchParams({ mode, limit: "20" });
  if (filter.status) qs.set("status", filter.status);
  if (filter.search) qs.set("search", filter.search);
  const { data, error, busy, set } = useDashboard<DeliveryPage>(`${base}?${qs}`, refresh);
  const [text, setText] = useState(filter.search);
  const [more, setMore] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const [all, setAll] = useState<{ busy: boolean; said: string | null; failed: boolean }>({ busy: false, said: null, failed: false });
  useEffect(() => setText(filter.search), [filter.search]);
  useEffect(() => setAll({ busy: false, said: null, failed: false }), [mode]);

  function submit(e: FormEvent) {
    e.preventDefault();
    onFilter({ ...filter, search: text.trim() });
  }

  async function loadMore(page: DeliveryPage) {
    setMore({ busy: true, error: null });
    try {
      const next = await api<DeliveryPage>(`${base}?${qs}&starting_after=${page.data.at(-1)!.id}`);
      set({ ...next, data: [...page.data, ...next.data] });
      setMore({ busy: false, error: null });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return toSignIn();
      setMore({ busy: false, error: err instanceof Error ? err.message : "Could not load more." });
    }
  }

  async function resendAll() {
    setAll({ busy: true, said: null, failed: false });
    try {
      const { queued, remaining } = await api<{ queued: number; remaining: number }>(`${base}/resend-failed`, { method: "POST", body: { mode } });
      const left = remaining > 0 ? ` ${remaining.toLocaleString()} more are left: resend again for those.` : "";
      setAll({ busy: false, said: `${queued.toLocaleString()} queued. They go out a few at a time, oldest first.${left}`, failed: false });
      onRefresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return toSignIn();
      setAll({ busy: false, said: err instanceof Error ? err.message : "Could not resend them.", failed: true });
    }
  }

  /** A resent row stays where it is, even if it no longer matches the filter, so its answer can be read. */
  function changed(page: DeliveryPage, d: Delivery) {
    const before = page.data.find((x) => x.id === d.id);
    const recovered = before?.status === "FAILED" && d.status === "DELIVERED" && d.session_id ? 1 : 0;
    set({ ...page, failed: page.failed - recovered, data: page.data.map((x) => (x.id === d.id ? d : x)) });
  }

  const narrowed = Boolean(filter.status || filter.search);
  return (
    <>
      <form className="ops-filters hook-filters" onSubmit={submit} role="search">
        <label>
          <span>Status</span>
          <select value={filter.status} onChange={(e) => onFilter({ ...filter, status: e.target.value })}>
            <option value="">All</option>
            {DELIVERY_STATUSES.map((s) => (
              <option key={s} value={s}>{DELIVERY_LABEL[s]}</option>
            ))}
          </select>
        </label>
        <label className="ops-find">
          <span>Find a webhook</span>
          <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Session id or event id (evt_…)" maxLength={200} spellCheck={false} />
        </label>
        <button type="submit" className="btn btn-solid btn-sm">Find</button>
      </form>
      {data && (data.failed > 0 || all.said) && (
        <div className="hook-all">
          {data.failed > 0 && (
            <button className="btn btn-outline btn-sm" disabled={all.busy} onClick={() => void resendAll()}>
              {all.busy ? "Queuing…" : `Resend all ${data.failed.toLocaleString()} failed`}
            </button>
          )}
          <span role="status" className={all.failed ? "bad" : "muted"}>{all.said ?? "Each gets one more try."}</span>
        </div>
      )}
      {error && <p role="alert" className="form-error">{error}</p>}
      {!data && busy && <p className="muted">Loading…</p>}
      {data && (
        <div className={busy ? "ops-stale" : undefined} aria-busy={busy}>
          {data.data.length === 0 ? (
            <p className="muted ops-calm">
              {narrowed ? "No webhook matches. " : `No ${mode} webhooks yet. One is sent each time a ramp changes, if the project has a webhook URL.`}
              {narrowed && (
                <button className="link-btn" onClick={() => onFilter({ status: "", search: "" })}>Show all</button>
              )}
            </p>
          ) : (
            <ul className="ramp-list">
              {data.data.map((d) => (
                <DeliveryRow key={d.id} projectId={projectId} delivery={d} onChange={(next) => changed(data, next)} />
              ))}
            </ul>
          )}
          {data.has_more && (
            <button className="btn btn-outline btn-sm ops-more" disabled={more.busy || busy} onClick={() => void loadMore(data)}>
              {more.busy ? "Loading…" : "Load more"}
            </button>
          )}
          {more.error && <p role="alert" className="form-error">{more.error}</p>}
        </div>
      )}
    </>
  );
}
