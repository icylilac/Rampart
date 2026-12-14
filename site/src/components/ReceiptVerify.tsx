import { useCallback, useEffect, useState } from "react";
import { assetLabel, formatAmount, shorten } from "@receipts/receipt-codec";
import { type ExpectedReceipt, type ReceiptVerification, type VerificationStatus, verifyReceipt } from "@receipts/receipt-verify";
import { GITHUB } from "../content";
import { CONTRACT, CONTRACT_URL, NETWORK, expert, newSingleReader, receiptsPath } from "../lib/receipts";
import { Link, useLocation } from "../lib/router";
import { Icon } from "./Icon";
import { Id, Row, utc } from "./Receipts";

const GUIDE = `${GITHUB}/blob/main/docs/verify-receipts.md`;

const VERDICT: Record<VerificationStatus, { title: string; tone: string }> = {
  verified: { title: "Verified", tone: "ok" },
  mismatched: { title: "Mismatched", tone: "bad" },
  not_found: { title: "Not found", tone: "none" },
  temporarily_unavailable: { title: "Temporarily unavailable", tone: "warn" },
};

/** What the link says you were told: ?wallet=&amount=&asset=, held against the contract. */
function expectedFrom(search: URLSearchParams): ExpectedReceipt {
  const expected: ExpectedReceipt = {};
  const wallet = search.get("wallet")?.trim();
  const amount = search.get("amount")?.trim();
  const asset = search.get("asset")?.trim();
  if (wallet) expected.wallet = wallet;
  if (amount) expected.amount = amount;
  if (asset) expected.asset = asset;
  return expected;
}

/**
 * The public page for one receipt, /r/<id>: anyone can open it, signed in or
 * not. This browser reads the receipt from the ramp-receipts contract over
 * Soroban RPC and the delivery from Horizon, then says whether they agree.
 * Nothing on it comes from Rampart's servers.
 */
export function ReceiptVerifyPage() {
  const { path, search } = useLocation();
  const id = decodeURIComponent(path.slice("/r/".length));
  const query = search.toString();
  const [result, setResult] = useState<ReceiptVerification | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setResult(null);
    void verifyReceipt(newSingleReader(), id, expectedFrom(new URLSearchParams(query))).then((r) => live && setResult(r));
    return () => {
      live = false;
    };
  }, [id, query, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  return (
    <div className="page dash">
      <header className="nav box dash-nav">
        <Link className="nav-brand" to="/" aria-label="Rampart home">
          <img src="/icon.svg" alt="" />
          <span>Rampart</span>
        </Link>
        <div className="nav-right">
          <Link className="btn btn-outline" to={receiptsPath()}>
            Receipts explorer
          </Link>
        </div>
      </header>

      <main>
        <section className="box section dash-head">
          <span className="mono-label">Receipt check · {NETWORK.name.toLowerCase()}</span>
          <h1>Is this receipt real?</h1>
          <p className="muted">
            Your browser reads this receipt from the{" "}
            <a className="text-link" href={CONTRACT_URL} target="_blank" rel="noreferrer">
              ramp-receipts contract
            </a>{" "}
            and its delivery from Stellar's Horizon, then checks that they agree. Nothing here comes from Rampart, and no sign-in is needed.{" "}
            <a className="text-link" href={GUIDE} target="_blank" rel="noreferrer">
              How the check works
            </a>
          </p>
        </section>

        {result ? <Verdict result={result} onRetry={retry} /> : <Checking id={id} />}
      </main>

      <footer className="footer">
        <span className="mono-label">
          Contract{" "}
          <a className="text-link" href={CONTRACT_URL} target="_blank" rel="noreferrer">
            {shorten(CONTRACT, 8, 6)}
          </a>{" "}
          · RPC {new URL(NETWORK.rpcUrl).host} · Horizon {new URL(NETWORK.horizonUrl).host}
        </span>
      </footer>
    </div>
  );
}

function Checking({ id }: { id: string }) {
  return (
    <section className="box section rv-verdict" aria-busy="true">
      <span className="rv-status">Checking…</span>
      <p className="muted">
        Reading <code>{shorten(id, 10, 8)}</code> from the contract, then its delivery from Horizon.
      </p>
    </section>
  );
}

function Verdict({ result, onRetry }: { result: ReceiptVerification; onRetry: () => void }) {
  const v = VERDICT[result.status];
  return (
    <>
      <section className={`box section rv-verdict ${v.tone}`} role="status" aria-live="polite">
        <span className={`rv-status ${v.tone}`}>
          {result.status === "verified" && <Icon name="check" />}
          {v.title}
        </span>
        <p className="rv-reason">{result.reason}</p>
        <p className="muted rv-meta">
          Checked {utc(result.checkedAt)}
          {result.via && result.via !== "receipt_id" ? ` · found by ${result.via === "session" ? "session id" : "delivery transaction"}` : ""}
        </p>
        <div className="rv-actions">
          {result.status === "temporarily_unavailable" && (
            <button type="button" className="btn btn-solid" onClick={onRetry}>
              Check again
            </button>
          )}
          <CopyLink />
          {result.links.deliveryTx && (
            <a className="btn btn-outline" href={result.links.deliveryTx} target="_blank" rel="noreferrer">
              Delivery on Stellar Expert <Icon name="arrow" />
            </a>
          )}
        </div>
        {result.unavailable && <p className="muted">{result.unavailable.message}</p>}
        {result.status === "not_found" && (
          <p className="muted">
            Receipts are written only for live deliveries Rampart verified on Stellar, a little after the session completes; test-mode sessions never
            get one. Search by wallet in the{" "}
            <Link className="text-link" to={receiptsPath()}>
              receipts explorer
            </Link>
            .
          </p>
        )}
      </section>

      {result.checks.length > 0 && <Checks result={result} />}
      {result.receipt && <Details result={result} />}
    </>
  );
}

function Checks({ result }: { result: ReceiptVerification }) {
  return (
    <section className="box section">
      <h2 className="rx-h2">What was checked</h2>
      {result.checks.some((c) => c.id.startsWith("expected_")) && (
        <p className="muted">
          This link also carried what you were shown elsewhere (in Rampart's dashboard, for example); those values are held against the contract
          too.
        </p>
      )}
      <ol className="rv-checks">
        {result.checks.map((c) => (
          <li key={c.id} className={c.ok === true ? "ok" : c.ok === false ? "bad" : "warn"}>
            <span className="rv-mark" aria-hidden>
              {c.ok === true ? <Icon name="check" /> : c.ok === false ? "✗" : "?"}
            </span>
            <b>{c.label}</b>
            <span className="muted">{c.detail}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Details({ result }: { result: ReceiptVerification }) {
  const r = result.receipt!;
  const asset = assetLabel(NETWORK, r.asset);
  const refunded = r.status === "REFUNDED";
  return (
    <section className="box section">
      <article className="rx-card">
        <header className="rx-card-head">
          <span className={`rx-badge ${refunded ? "refunded" : "delivered"}`}>{refunded ? "Refunded" : "Delivered"}</span>
          <span className="rx-badge">{r.direction === "ON" ? "On-ramp" : "Off-ramp"}</span>
          <span className="rx-amount">
            {formatAmount(r.amount)} {asset.code ?? "units"}
          </span>
        </header>
        <dl className="rx-rows">
          <Row label="Provider">{r.provider}</Row>
          <Row label="Wallet">
            <Id value={r.wallet} href={expert("account", r.wallet)} />
          </Row>
          <Row label="Asset">
            {asset.code ?? "Unknown asset"} · <Id value={r.asset} href={expert("contract", r.asset)} short />
          </Row>
          <Row label="Delivery tx">
            <Id value={r.txHash} href={expert("tx", r.txHash)} />
          </Row>
          {result.delivery && (
            <Row label="On Horizon">
              {result.delivery.successful ? "Succeeded" : "Failed"} in ledger {result.delivery.ledger.toLocaleString("en-US")} at{" "}
              {utc(result.delivery.createdAt)}
            </Row>
          )}
          <Row label="Recorded">{utc(r.recordedAt)}</Row>
          {refunded && (
            <Row label="Refund tx">{r.refundTxHash ? <Id value={r.refundTxHash} href={expert("tx", r.refundTxHash)} /> : "Not recorded"}</Row>
          )}
          <Row label="Attester">
            <Id value={r.attester} href={expert("account", r.attester)} />
          </Row>
          {result.receiptId && (
            <Row label="Receipt id">
              <Id value={result.receiptId} />
            </Row>
          )}
          <Row label="Contract">
            <Id value={result.contractId} href={result.links.contract} />
          </Row>
        </dl>
      </article>
    </section>
  );
}

function CopyLink() {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = () =>
    void navigator.clipboard?.writeText(window.location.href).then(
      () => setCopied(true),
      () => undefined,
    );
  return (
    <button type="button" className="btn btn-outline" onClick={copy}>
      {copied ? "Link copied" : "Copy link"} <Icon name={copied ? "check" : "copy"} />
    </button>
  );
}
