import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { assetLabel, detectQuery, formatAmount, shorten, type ReceiptQuery } from "@receipts/receipt-codec";
import type { FoundReceipt, HorizonCheck as HorizonResult, LookupResult, SourceName, WalletReceipts } from "@receipts/receipt-reader";
import { GITHUB } from "../content";
import { CONTRACT, CONTRACT_URL, NETWORK, expert, newReader, receiptPath, receiptsPath } from "../lib/receipts";
import { Link, navigate, useLocation } from "../lib/router";
import { Icon } from "./Icon";

const DOCS = `${GITHUB}/blob/main/docs/reference.md#on-chain-receipts`;

const KIND_LABEL: Record<ReceiptQuery["kind"], string> = {
  session: "Session id",
  hash: "Transaction hash or receipt id",
  wallet: "Wallet",
  empty: "",
  invalid: "",
};

type State =
  | { status: "idle" }
  | { status: "invalid"; reason: string }
  | { status: "loading"; query: ReceiptQuery }
  | { status: "error"; message: string }
  | { status: "done"; result: LookupResult };

/** "2026-10-19 08:49:32 UTC": the same for every visitor, as on-chain times are. */
export const utc = (d: Date) => `${d.toISOString().slice(0, 19).replace("T", " ")} UTC`;

/**
 * The public receipts explorer: look up the ramp-receipts contract by
 * session, transaction, receipt id or wallet. Everything shown is read by
 * this browser from Stellar, not from Rampart.
 */
export function ReceiptsPage() {
  const { search } = useLocation();
  const q = search.get("q") ?? "";
  const [input, setInput] = useState(q);
  const [state, setState] = useState<State>({ status: "idle" });

  useEffect(() => {
    setInput(q);
    const query = detectQuery(q);
    if (query.kind === "empty") return setState({ status: "idle" });
    if (query.kind === "invalid") return setState({ status: "invalid", reason: query.reason });
    let live = true;
    setState({ status: "loading", query });
    newReader()
      .lookup(query)
      .then((result) => live && setState({ status: "done", result }))
      .catch((e: unknown) => live && setState({ status: "error", message: e instanceof Error ? e.message : String(e) }));
    return () => {
      live = false;
    };
  }, [q]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const next = input.trim();
    if (next === q) return;
    navigate(receiptsPath(next));
  };

  const typed = detectQuery(input);

  return (
    <div className="page dash">
      <header className="nav box dash-nav">
        <Link className="nav-brand" to="/" aria-label="Rampart home">
          <img src="/icon.svg" alt="" />
          <span>Rampart</span>
        </Link>
        <div className="nav-right">
          <a className="nav-icon" href={GITHUB} aria-label="GitHub" target="_blank" rel="noreferrer">
            <Icon name="github" />
          </a>
          <a className="btn btn-outline" href={DOCS} target="_blank" rel="noreferrer">
            Docs
          </a>
        </div>
      </header>

      <main>
        <section className="box section dash-head">
          <span className="mono-label">On-chain receipts · {NETWORK.name.toLowerCase()}</span>
          <h1>Receipts explorer</h1>
          <p className="muted">
            Check a ramp's delivery without trusting Rampart. Your browser reads the receipt from the{" "}
            <a className="text-link" href={CONTRACT_URL} target="_blank" rel="noreferrer">
              ramp-receipts contract
            </a>{" "}
            over Soroban RPC and confirms its transaction on Horizon.
          </p>
        </section>

        <form className="box rx-search" onSubmit={submit} role="search">
          <label className="field">
            <span className="mono-label">Wallet, session id, transaction hash or receipt id</span>
            <div className="rx-search-row">
              <input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="G…, 44a12070-…, 6f4ff6af…"
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                aria-describedby="rx-kind"
              />
              <button className="btn btn-solid" type="submit" disabled={state.status === "loading"}>
                Look up
              </button>
            </div>
          </label>
          <span id="rx-kind" className="field-hint" aria-live="polite">
            {typed.kind === "invalid" && input.trim() && input.trim() !== q ? typed.reason : KIND_LABEL[typed.kind] ? `Searching as: ${KIND_LABEL[typed.kind]}` : " "}
          </span>
        </form>

        <Results state={state} />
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

function Results({ state }: { state: State }) {
  switch (state.status) {
    case "idle":
      return (
        <section className="box section rx-empty">
          <p className="muted">
            Paste a wallet (G…) to list its receipts, or a session id, delivery transaction hash or receipt id to open one. Searches are shareable: the
            address bar keeps them.
          </p>
        </section>
      );
    case "invalid":
      return (
        <section className="box section">
          <p role="alert" className="form-error">
            {state.reason}
          </p>
        </section>
      );
    case "loading":
      return (
        <section className="box section muted" aria-busy="true">
          {state.query.kind === "wallet" ? "Searching the contract's events for this wallet's receipts…" : "Reading the contract…"}
        </section>
      );
    case "error":
      return (
        <section className="box section">
          <p role="alert" className="form-error">
            Couldn't read the chain: {state.message}
          </p>
          <p className="muted">Nothing was decided about the receipt; try again in a moment.</p>
        </section>
      );
    case "done":
      return <Found result={state.result} />;
  }
}

function Found({ result }: { result: LookupResult }) {
  if (result.kind === "not_found") {
    const what = { session: "this session", hash: "this transaction or receipt id", wallet: "this wallet" }[result.query.kind as "session" | "hash" | "wallet"];
    return (
      <section className="box section">
        <h2 className="rx-h2">No receipt found</h2>
        <p className="muted">
          The contract has no receipt for {what}. Receipts are written only for live deliveries Rampart verified on Stellar, a little after the session
          completes; test-mode sessions never get one.
        </p>
      </section>
    );
  }
  if (result.kind === "wallet") {
    return (
      <section className="box section rx-list">
        <h2 className="rx-h2">
          {result.receipts.length} receipt{result.receipts.length === 1 ? "" : "s"} for{" "}
          <a className="text-link" href={expert("account", result.wallet)} target="_blank" rel="noreferrer" title={result.wallet}>
            {shorten(result.wallet)}
          </a>
        </h2>
        <Sources result={result} />
        {result.receipts.length === 0 && (
          <p className="muted">
            None of the sources above lists a receipt for this wallet that the contract confirms. If a source was unavailable or only covers recent
            days, an older receipt can still be opened by its session id or delivery transaction.
          </p>
        )}
        {result.receipts.map((f) => (
          <ReceiptCard key={f.receiptId} found={f} />
        ))}
      </section>
    );
  }
  const via = { session: "session id", tx: "delivery transaction", receipt_id: "receipt id" }[result.via];
  return (
    <section className="box section rx-list">
      <span className="mono-label">Found by {via}</span>
      <ReceiptCard found={result.found} />
    </section>
  );
}

const SOURCE_INFO: Record<SourceName, { name: string; scope: string }> = {
  rpc: { name: "Soroban RPC events", scope: "the contract's own events; RPC keeps only recent ledgers" },
  "stellar.expert": { name: "stellar.expert index", scope: "the contract's full event history, indexed by a third party" },
  rampart: { name: "Rampart API", scope: "receipts the service says it recorded, from its database" },
};

/**
 * Where the wallet's receipts were looked for. The contract can't list a
 * wallet's receipts by itself, so leads come from these; each receipt shown
 * was then read from the contract, and leads it didn't confirm are called out.
 */
function Sources({ result }: { result: WalletReceipts }) {
  return (
    <div className="rx-sources">
      <ul>
        {result.sources.map((s) => (
          <li key={s.source}>
            <span className={`rx-dot ${s.ok ? "ok" : "bad"}`} aria-hidden />
            <b>{SOURCE_INFO[s.source].name}</b>
            <span className="muted">
              {s.ok
                ? `${s.events} ${s.source === "rampart" ? "receipt" : "receipt event"}${s.events === 1 ? "" : "s"}${s.truncated ? " (first pages only)" : ""}`
                : `unavailable: ${s.error}`}
              {s.from && s.to ? ` · covers ${utc(s.from).slice(0, 10)} to ${utc(s.to).slice(0, 10)}` : ""}
            </span>
            <span className="rx-source-scope muted">{SOURCE_INFO[s.source].scope}</span>
          </li>
        ))}
      </ul>
      <p className="muted">
        A contract can't be asked for a wallet's receipts, so these sources only point at them. Every receipt below was read again from the
        contract, which decides what is listed. The contract's whole event history is also on{" "}
        <a className="text-link" href={CONTRACT_URL} target="_blank" rel="noreferrer">
          stellar.expert
        </a>
        .
      </p>
      {result.rejected.map((r) => (
        <p key={r.receiptId} className="rx-check warn">
          ! {r.sources.map((s) => SOURCE_INFO[s].name).join(" and ")} listed receipt {shorten(r.receiptId, 8, 6)}, but: {r.reason}
        </p>
      ))}
    </div>
  );
}

function ReceiptCard({ found }: { found: FoundReceipt }) {
  const r = found.receipt;
  const asset = assetLabel(NETWORK, r.asset);
  const refunded = r.status === "REFUNDED";
  return (
    <article className="rx-card">
      <header className="rx-card-head">
        <span className={`rx-badge ${refunded ? "refunded" : "delivered"}`}>{refunded ? "Refunded" : "Delivered"}</span>
        <span className="rx-badge">{r.direction === "ON" ? "On-ramp" : "Off-ramp"}</span>
        <span className="rx-amount">
          {formatAmount(r.amount)} {asset.code ?? "units"}
        </span>
        <Link className="rx-verify" to={receiptPath(found.receiptId)} title="Check this receipt against its delivery on Stellar, on a page anyone can open">
          Verify <Icon name="arrow" />
        </Link>
      </header>
      <dl className="rx-rows">
        <Row label="Provider">{r.provider}</Row>
        <Row label="Wallet">
          <Id value={r.wallet} href={expert("account", r.wallet)} />
        </Row>
        <Row label="Asset">
          {asset.code ?? "Unknown asset"} · <Id value={r.asset} href={expert("contract", r.asset)} short />
        </Row>
        <Row label="Amount">
          {r.amount} {asset.code ?? ""}
        </Row>
        <Row label="Delivery tx">
          <Id value={r.txHash} href={expert("tx", r.txHash)} />
        </Row>
        <Row label="On Horizon">
          <HorizonCheck txHash={r.txHash} />
        </Row>
        <Row label="Recorded">
          {utc(r.recordedAt)}
          {found.recordTxHash && (
            <>
              {" "}
              · tx <Id value={found.recordTxHash} href={expert("tx", found.recordTxHash)} short />
            </>
          )}
        </Row>
        <Row label="Refunded">
          {refunded ? (
            <>
              {found.refundedAt ? utc(found.refundedAt) : "Yes (the contract doesn't store when)"}
              {r.refundTxHash && (
                <>
                  {" "}
                  · tx <Id value={r.refundTxHash} href={expert("tx", r.refundTxHash)} short />
                </>
              )}
            </>
          ) : (
            "No"
          )}
        </Row>
        <Row label="Attester">
          <Id value={r.attester} href={expert("account", r.attester)} />
        </Row>
        <Row label="Receipt id">
          <Id value={found.receiptId} />
        </Row>
        <Row label="Contract">
          <Id value={found.contractId} href={expert("contract", found.contractId)} />
        </Row>
      </dl>
    </article>
  );
}

/** Confirms the delivery transaction on Horizon, independently of the contract. */
function HorizonCheck({ txHash }: { txHash: string }) {
  const [check, setCheck] = useState<HorizonResult | { error: string } | null>(null);
  useEffect(() => {
    let live = true;
    setCheck(null);
    newReader()
      .horizonTx(txHash)
      .then((c) => live && setCheck(c))
      .catch((e: unknown) => live && setCheck({ error: e instanceof Error ? e.message : String(e) }));
    return () => {
      live = false;
    };
  }, [txHash]);

  if (!check) return <span className="muted">Checking the delivery transaction…</span>;
  if ("error" in check) return <span className="rx-check warn">Couldn't check: {check.error}</span>;
  if (!check.found) return <span className="rx-check bad">✗ Horizon doesn't know this transaction</span>;
  if (!check.successful) return <span className="rx-check bad">✗ The transaction failed on Stellar</span>;
  return (
    <span className="rx-check ok">
      <Icon name="check" /> Verified: succeeded in ledger {check.ledger.toLocaleString("en-US")} at {utc(check.createdAt)}
    </span>
  );
}

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** A hash or address, linked to stellar.expert when it has a page there, with a button to copy it whole. */
export function Id({ value, href, short }: { value: string; href?: string; short?: boolean }) {
  const text = short ? shorten(value, 8, 6) : value;
  return (
    <span className="rx-id">
      {href ? (
        <a className="text-link mono" href={href} target="_blank" rel="noreferrer" title={`${value} on stellar.expert`}>
          {text}
        </a>
      ) : (
        <code>{text}</code>
      )}
      <CopyButton value={value} />
    </span>
  );
}

function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = () =>
    void navigator.clipboard?.writeText(value).then(
      () => setCopied(true),
      () => undefined,
    );
  return (
    <button type="button" className="rx-copy" onClick={copy} aria-label={`Copy ${value}`} title="Copy">
      {copied ? <Icon name="check" /> : <Icon name="copy" />}
    </button>
  );
}
