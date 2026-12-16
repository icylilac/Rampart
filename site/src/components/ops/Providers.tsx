import { duration, percent } from "../../lib/format";
import { OUTCOME_LABEL, OUTCOMES, providerLabel, type ProviderReport } from "../../lib/operator";

/** Each provider's own rates, busiest first. */
export function Providers({ rows }: { rows: ProviderReport[] }) {
  if (rows.length === 0) return <p className="muted ops-calm">No ramps in this period.</p>;
  return (
    <div className="ops-scroll">
      <table className="ops-table">
        <thead>
          <tr>
            <th scope="col">Provider</th>
            <th scope="col" className="num">Success rate</th>
            {OUTCOMES.map((o) => (
              <th key={o} scope="col" className="num">{OUTCOME_LABEL[o]}</th>
            ))}
            <th scope="col" className="num">Typical delivery</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.provider}>
              <th scope="row">{providerLabel(p.provider)}</th>
              <td className="num"><strong>{percent(p.success_rate)}</strong></td>
              {OUTCOMES.map((o) => (
                <td key={o} className="num">{p.outcomes[o].toLocaleString()}</td>
              ))}
              <td className="num">{p.median_seconds === null ? "–" : duration(p.median_seconds)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
