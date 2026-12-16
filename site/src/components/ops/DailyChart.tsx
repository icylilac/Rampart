import { useState, type KeyboardEvent } from "react";
import { axisTicks, dayLabel } from "../../lib/format";
import { OUTCOME_LABEL, OUTCOMES, type Day } from "../../lib/operator";

const total = (d: Day) => OUTCOMES.reduce((n, o) => n + d[o], 0);
/** Every series at one day, for the tooltip and screen readers. */
const summary = (d: Day) => `${dayLabel(d.day)}: ${OUTCOMES.map((o) => `${d[o]} ${OUTCOME_LABEL[o].toLowerCase()}`).join(", ")}`;

/**
 * Ramps created each day, stacked by what became of them. One tab stop: the
 * arrow keys move from day to day, and the same numbers are in a table below.
 */
export function DailyChart({ days }: { days: Day[] }) {
  const [at, setAt] = useState<number | null>(null);
  const ticks = axisTicks(Math.max(...days.map(total)));
  const top = ticks.at(-1)!;
  const picked = at === null ? null : days[at];
  // About six dates fit; the last day always has one.
  const every = Math.max(1, Math.ceil(days.length / 6));

  function onKey(e: KeyboardEvent) {
    const from = at ?? days.length - 1;
    const to = { ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: days.length - 1 }[e.key];
    if (e.key === "Escape") setAt(null);
    if (to === undefined) return;
    e.preventDefault();
    setAt(Math.min(days.length - 1, Math.max(0, to)));
  }

  return (
    <figure className="ops-chart">
      <ul className="ops-legend" aria-label="Legend">
        {OUTCOMES.map((o) => (
          <li key={o}>
            <span className={`ops-swatch ${o}`} aria-hidden /> {OUTCOME_LABEL[o]}
          </li>
        ))}
      </ul>
      <div className="ops-plot">
        <div className="ops-axis" aria-hidden>
          {ticks.map((t) => (
            <span key={t} style={{ bottom: `${(t / top) * 100}%` }}>
              {t.toLocaleString()}
            </span>
          ))}
        </div>
        <div
          className="ops-bars"
          role="slider"
          tabIndex={0}
          aria-label="Ramps per day. Use the arrow keys to read each day."
          aria-valuemin={1}
          aria-valuemax={days.length}
          aria-valuenow={(at ?? days.length - 1) + 1}
          aria-valuetext={summary(picked ?? days.at(-1)!)}
          onKeyDown={onKey}
          onFocus={() => setAt((i) => i ?? days.length - 1)}
          onBlur={() => setAt(null)}
          onPointerLeave={() => setAt(null)}
        >
          {ticks.map((t) => (
            <span key={t} className="ops-grid" style={{ bottom: `${(t / top) * 100}%` }} aria-hidden />
          ))}
          {days.map((d, i) => (
            <div key={d.day} className={`ops-day${i === at ? " on" : ""}`} onPointerEnter={() => setAt(i)}>
              <div className="ops-stack" style={{ height: `${(total(d) / top) * 100}%` }}>
                {OUTCOMES.filter((o) => d[o] > 0).map((o) => (
                  <span key={o} className={`ops-seg ${o}`} style={{ flexGrow: d[o] }} />
                ))}
              </div>
              {(days.length - 1 - i) % every === 0 && <span className="ops-date">{dayLabel(d.day)}</span>}
            </div>
          ))}
          {picked && (
            <div className="ops-tip" style={at! < days.length / 2 ? { left: `${((at! + 1) / days.length) * 100}%` } : { right: `${(1 - at! / days.length) * 100}%` }} aria-hidden>
              <span className="muted">{dayLabel(picked.day)}</span>
              {OUTCOMES.map((o) => (
                <span key={o} className="ops-tip-row">
                  <span className={`ops-key ${o}`} />
                  <strong>{picked[o]}</strong> {OUTCOME_LABEL[o].toLowerCase()}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
      <details className="ops-table-toggle">
        <summary>Show as a table</summary>
        <div className="ops-scroll">
          <table className="ops-table">
            <thead>
              <tr>
                <th scope="col">Day (UTC)</th>
                {OUTCOMES.map((o) => (
                  <th key={o} scope="col" className="num">
                    {OUTCOME_LABEL[o]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {[...days].reverse().map((d) => (
                <tr key={d.day}>
                  <th scope="row">{dayLabel(d.day)}</th>
                  {OUTCOMES.map((o) => (
                    <td key={o} className="num">
                      {d[o]}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
