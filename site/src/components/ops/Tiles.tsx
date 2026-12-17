import type { ReactNode } from "react";
import { duration, percent } from "../../lib/format";
import { webhooksPath, type Overview } from "../../lib/operator";
import { Link } from "../../lib/router";

function Tile({ label, value, children }: { label: string; value: string; children?: ReactNode }) {
  return (
    <div className="ops-tile">
      <span className="ops-tile-label">{label}</span>
      <span className="ops-tile-value">{value}</span>
      <span className="ops-tile-note">{children}</span>
    </div>
  );
}

/** How the success rate moved, in points: "up 2.1 points on the 7 days before". */
function rateChange(o: Overview): { text: string; tone: string } {
  const was = o.previous.success_rate;
  if (o.success_rate === null) return { text: "No ramp has finished yet", tone: "" };
  if (was === null) return { text: `Nothing finished in the ${o.days} days before`, tone: "" };
  const points = Math.round((o.success_rate - was) * 1000) / 10;
  if (points === 0) return { text: `Same as the ${o.days} days before`, tone: "" };
  return { text: `${points > 0 ? "Up" : "Down"} ${Math.abs(points)} ${Math.abs(points) === 1 ? "point" : "points"} on the ${o.days} days before`, tone: points > 0 ? "good" : "bad" };
}

/** The four numbers to look at first. */
export function Tiles({ overview: o }: { overview: Overview }) {
  const change = rateChange(o);
  const finished = o.outcomes.delivered + o.outcomes.failed;
  return (
    <section className="box ops-tiles" aria-label="Summary">
      <Tile label="Success rate" value={percent(o.success_rate)}>
        <span className={change.tone}>{change.text}</span>
      </Tile>
      <Tile label="Ramps created" value={o.total.toLocaleString()}>
        {o.previous.total.toLocaleString()} in the {o.days} days before
      </Tile>
      <Tile label="Typical delivery" value={o.delivery_seconds ? duration(o.delivery_seconds.median) : "–"}>
        {o.delivery_seconds ? `The slowest 10% took over ${duration(o.delivery_seconds.slowest_10_percent)}` : "Nothing delivered yet"}
      </Tile>
      <Tile label="Failed" value={o.outcomes.failed.toLocaleString()}>
        {finished > 0 ? `Out of ${finished.toLocaleString()} that finished` : "Nothing finished yet"}
      </Tile>
    </section>
  );
}

/** Amounts delivered and webhooks sent: worth knowing, not worth a tile. */
export function Totals({ overview: o, projectId }: { overview: Overview; projectId: string }) {
  const { delivered, pending, failed } = o.webhooks;
  return (
    <dl className="ops-totals">
      <div>
        <dt>Delivered</dt>
        <dd>{o.volume.length > 0 ? o.volume.map((v) => `${Number(v.amount).toLocaleString(undefined, { maximumFractionDigits: 2 })} ${v.asset}`).join(" · ") : "Nothing yet"}</dd>
      </div>
      <div>
        <dt>Webhooks to your server</dt>
        <dd>
          {delivered + pending + failed === 0 ? (
            "None sent"
          ) : (
            <>
              {delivered.toLocaleString()} received
              {pending > 0 && ` · ${pending.toLocaleString()} waiting`}
              {failed > 0 && (
                <>
                  {" · "}
                  <Link className="ops-ext bad" to={webhooksPath(projectId, { mode: o.mode, status: "FAILED" })}>{failed.toLocaleString()} never received</Link>
                </>
              )}
            </>
          )}
        </dd>
      </div>
    </dl>
  );
}
