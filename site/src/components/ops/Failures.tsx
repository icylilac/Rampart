import { providerLabel, type FailureReport } from "../../lib/operator";

/** Failures by kind, most common first. Length shows the count; picking one lists those ramps. */
export function Failures({ rows, onShow }: { rows: FailureReport[]; onShow: () => void }) {
  if (rows.length === 0) return <p className="muted ops-calm">No ramp failed in this period.</p>;
  const most = rows[0]!.count;
  return (
    <>
      <ul className="ops-failures">
        {rows.map((f) => (
          <li key={f.kind}>
            <div className="ops-failure-head">
              <strong>{f.title}</strong>
              <span className="muted">{f.providers.map(providerLabel).join(", ")}</span>
            </div>
            <div className="ops-hbar">
              <span style={{ width: `${(f.count / most) * 100}%` }} aria-hidden />
              <b>{f.count.toLocaleString()}</b>
            </div>
            <p className="ops-advice">{f.hint}</p>
            {f.example && <p className="ops-example">“{f.example}”</p>}
          </li>
        ))}
      </ul>
      <button className="link-btn" onClick={onShow}>
        List the failed ramps
      </button>
    </>
  );
}
