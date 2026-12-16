import { duration, since } from "../../lib/format";
import type { TimelineEntry } from "../../lib/operator";

/** Each step with the wait before it: in a slow ramp, the long gap is the answer. */
export function Timeline({ entries, open }: { entries: TimelineEntry[]; open: boolean }) {
  return (
    <ol className="ops-timeline">
      {entries.map((e, i) => {
        const before = entries[i - 1];
        const gap = before ? (new Date(e.at).getTime() - new Date(before.at).getTime()) / 1000 : 0;
        return (
          <li key={`${e.at} ${e.kind} ${i}`} className={e.tone}>
            {gap >= 60 && <span className="ops-gap">{duration(gap)} later</span>}
            <span className="ops-step">
              <strong>{e.title}</strong>
              {e.detail && <span className="muted">{e.detail}</span>}
            </span>
            <time dateTime={e.at} title={new Date(e.at).toLocaleString()}>
              {new Date(e.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" })}
            </time>
          </li>
        );
      })}
      {open && entries.length > 0 && <li className="wait now"><span className="ops-step">Nothing since, for {since(entries.at(-1)!.at)}</span></li>}
    </ol>
  );
}
