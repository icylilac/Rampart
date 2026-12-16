import type { ReactNode } from "react";
import { duration, when } from "../../lib/format";
import { NETWORK_NAME } from "../../lib/network";
import type { SessionReport } from "../../lib/operator";
import { ReceiptLink } from "../RampRow";

const EXPLORER = `https://stellar.expert/explorer/${NETWORK_NAME === "PUBLIC" ? "public" : "testnet"}`;

/** The ids and times support will ask for. Rows with nothing to say are left out. */
export function RampDetails({ report: r }: { report: SessionReport }) {
  const { session: s } = r;
  const rows: [string, ReactNode][] = [
    ["Session", <code key="id">{s.id}</code>],
    ["Your reference", s.external_reference && <code>{s.external_reference}</code>],
    ["Provider’s reference", r.provider_ref && <code>{r.provider_ref}</code>],
    [
      "Wallet",
      <a key="w" className="ops-ext" href={`${EXPLORER}/account/${s.wallet_address}`} target="_blank" rel="noreferrer">
        <code>{s.wallet_address}</code>
      </a>,
    ],
    [
      "Transaction",
      // The sandbox makes its hashes up, so there is nothing to open.
      s.stellar_tx_hash &&
        (s.livemode ? (
          <a className="ops-ext" href={`${EXPLORER}/tx/${s.stellar_tx_hash}`} target="_blank" rel="noreferrer">
            <code>{s.stellar_tx_hash}</code>
          </a>
        ) : (
          <code>{s.stellar_tx_hash}</code>
        )),
    ],
    ["On Stellar", s.onchain_verified === null ? (s.status === "COMPLETED" ? "Not confirmed yet" : null) : s.onchain_verified ? "Confirmed" : "Not found"],
    ["Receipt", s.receipt ? <ReceiptLink session={s} /> : r.receipt_error ? `Refused: ${r.receipt_error.replace(/_/g, " ")}` : null],
    ["Created", when(s.created_at)],
    ["Completed", s.completed_at && `${when(s.completed_at)}, after ${duration((Date.parse(s.completed_at) - Date.parse(s.created_at)) / 1000)}`],
    ["Expires", ["CREATED", "AWAITING_USER"].includes(s.status) ? when(s.expires_at) : null],
    ["Provider last asked", r.last_checked_at && when(r.last_checked_at)],
  ];
  return (
    <dl className="ops-details">
      {rows.map(([label, value]) => value && (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
