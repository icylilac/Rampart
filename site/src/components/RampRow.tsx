import type { RampSession, RampStatus } from "../lib/api";
import { amount, when } from "../lib/format";
import { receiptPath } from "../lib/network";
import { rampPath } from "../lib/operator";
import { Link } from "../lib/router";
import { shortAddress } from "../lib/wallet";
import { Icon } from "./Icon";

export function StatusChip({ status }: { status: RampStatus }) {
  return <span className={`ramp-status ${status.toLowerCase()}`}>{status.replace(/_/g, " ")}</span>;
}

export function ReceiptLink({ session: s }: { session: RampSession }) {
  if (!s.receipt) return null;
  return (
    <Link
      className="ramp-receipt"
      to={receiptPath(s.receipt.receipt_id, { wallet: s.wallet_address, amount: s.crypto_amount ?? undefined, asset: s.asset.code })}
      title="Check this ramp's receipt against the contract and Stellar, holding it to what this dashboard shows"
    >
      {s.receipt.status === "REFUNDED" ? "Receipt (refunded)" : "On-chain receipt"} <Icon name="arrow" />
    </Link>
  );
}

/** One ramp in a list, linking to everything that happened to it. */
export function RampRow({ projectId, session: s }: { projectId: string; session: RampSession }) {
  return (
    <li className="ramp-row">
      <StatusChip status={s.status} />
      <span className="ramp-what">
        <Link className="ramp-link" to={rampPath(projectId, s.id)}>
          <strong>{s.direction === "ON" ? "On-ramp" : "Off-ramp"}</strong> {amount(s)}
        </Link>
        <span className="mono-label">
          {s.anchor_domain ?? s.provider.toLowerCase()}
          {s.sandbox ? ` · ${s.sandbox.scenario.replace(/_/g, " ")}` : ""}
          {s.onchain_verified ? " · verified on Stellar" : ""}
        </span>
        {s.stuck && <span className="ramp-fail" title={`Flagged ${s.stuck.alerted_at ?? ""}`}>Stuck: {s.stuck.kind.replace(/_/g, " ")}</span>}
        {s.onchain_verified === false && <span className="ramp-fail">Not found on Stellar</span>}
        {s.failure_reason && <span className="ramp-fail">{s.failure_reason}</span>}
        <ReceiptLink session={s} />
      </span>
      <code className="ramp-wallet" title={s.wallet_address}>
        {shortAddress(s.wallet_address)}
      </code>
      <span className="muted ramp-when">{when(s.created_at)}</span>
    </li>
  );
}
