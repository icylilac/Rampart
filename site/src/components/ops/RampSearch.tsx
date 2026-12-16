import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError, type RampSession } from "../../lib/api";
import { OUTCOME_LABEL, OUTCOMES, providerLabel, toSignIn, useDashboard, type Mode } from "../../lib/operator";
import { RampRow } from "../RampRow";

type Page = { data: RampSession[]; has_more: boolean };
const PROVIDERS: Record<Mode, string[]> = { live: ["STRIPE", "MOONPAY", "TRANSAK", "ANCHOR"], test: ["SANDBOX"] };

export type RampFilter = { outcome: string; provider: string; search: string };

/** Every ramp of the project in this mode, narrowed by outcome, provider or an id from a support ticket. */
export function RampSearch({ projectId, mode, filter, onFilter, refresh }: { projectId: string; mode: Mode; filter: RampFilter; onFilter: (f: RampFilter) => void; refresh: number }) {
  const qs = new URLSearchParams({ mode, limit: "20" });
  if (filter.outcome) qs.set("outcome", filter.outcome);
  if (filter.provider) qs.set("provider", filter.provider);
  if (filter.search) qs.set("search", filter.search);
  const path = `/v1/dashboard/projects/${projectId}/sessions?${qs}`;
  const { data, error, busy, set } = useDashboard<Page>(path, refresh);
  const [text, setText] = useState(filter.search);
  const [more, setMore] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  useEffect(() => setText(filter.search), [filter.search]);

  function submit(e: FormEvent) {
    e.preventDefault();
    onFilter({ ...filter, search: text.trim() });
  }

  async function loadMore(page: Page) {
    setMore({ busy: true, error: null });
    try {
      const next = await api<Page>(`${path}&starting_after=${page.data.at(-1)!.id}`);
      set({ data: [...page.data, ...next.data], has_more: next.has_more });
      setMore({ busy: false, error: null });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return toSignIn();
      setMore({ busy: false, error: err instanceof Error ? err.message : "Could not load more." });
    }
  }

  const narrowed = Boolean(filter.outcome || filter.provider || filter.search);
  return (
    <>
      <form className="ops-filters" onSubmit={submit} role="search">
        <label>
          <span>Outcome</span>
          <select value={filter.outcome} onChange={(e) => onFilter({ ...filter, outcome: e.target.value })}>
            <option value="">All</option>
            {OUTCOMES.map((o) => (
              <option key={o} value={o}>{OUTCOME_LABEL[o]}</option>
            ))}
          </select>
        </label>
        <label>
          <span>Provider</span>
          <select value={filter.provider} onChange={(e) => onFilter({ ...filter, provider: e.target.value })}>
            <option value="">All</option>
            {PROVIDERS[mode].map((p) => (
              <option key={p} value={p}>{providerLabel(p)}</option>
            ))}
          </select>
        </label>
        <label className="ops-find">
          <span>Find a ramp</span>
          <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Session, wallet, transaction or your reference" maxLength={200} spellCheck={false} />
        </label>
        <button type="submit" className="btn btn-solid btn-sm">Find</button>
      </form>
      {error && <p role="alert" className="form-error">{error}</p>}
      {!data && busy && <p className="muted">Loading…</p>}
      {data && (
        <div className={busy ? "ops-stale" : undefined} aria-busy={busy}>
          {data.data.length === 0 ? (
            <p className="muted ops-calm">
              {narrowed ? "No ramp matches. " : `No ${mode} ramps yet. They appear when your backend creates a session with a ${mode} key.`}
              {narrowed && (
                <button className="link-btn" onClick={() => onFilter({ outcome: "", provider: "", search: "" })}>Show all</button>
              )}
            </p>
          ) : (
            <ul className="ramp-list">
              {data.data.map((s) => (
                <RampRow key={s.id} projectId={projectId} session={s} />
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
