import { Account, BASE_FEE, Contract, TimeoutInfinite, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import {
  type OnchainReceipt,
  type ReceiptEvent,
  type ReceiptNetwork,
  bytes32Arg,
  decodeReceiptEvent,
  decodeReceiptIdResult,
  decodeReceiptResult,
  receiptEventTopics,
} from "./receipt-codec";

/**
 * Reads the ramp-receipts contract over Soroban RPC's JSON-RPC and checks
 * transactions on Horizon, with nothing but `fetch`: no key, no account, no
 * Rampart server. The receipts explorer runs it in the browser; the
 * receipt:check script runs it in Node.
 */

/** Reads simulate from this all-zero account, as the Stellar SDK does, so they need no key. */
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export type ReaderOptions = {
  network: ReceiptNetwork;
  contractId: string;
  fetch?: FetchLike;
};

/** A read failed: the RPC, Horizon or an index couldn't be reached or refused the request. */
export class ReceiptReadError extends Error {
  constructor(
    readonly source: string,
    message: string,
  ) {
    super(`${source}: ${message}`);
  }
}

export type HorizonCheck =
  | { found: false }
  | { found: true; successful: boolean; ledger: number; createdAt: Date; sourceAccount: string };

/** Where a lead to a receipt came from. Only the contract itself is trusted; these just say where to look. */
export type SourceName = "rpc" | "stellar.expert" | "rampart";

export type SourceReport = {
  source: SourceName;
  ok: boolean;
  /** How many receipt events (or, for Rampart, receipts) it listed. */
  events: number;
  error?: string;
  /** The span searched, when the source keeps only part of the history. */
  from?: Date;
  to?: Date;
  /** Stopped after MAX_PAGES pages; there may be more. */
  truncated?: boolean;
};

export type IndexedEvent = ReceiptEvent & { at: Date; ledger: number | null; txHash: string | null; source: SourceName };

export type EventScan = { events: IndexedEvent[]; report: SourceReport };

type RpcEventsResult = {
  events: { topic: string[]; value: string; ledger: number; ledgerClosedAt: string; txHash?: string; inSuccessfulContractCall?: boolean }[];
  cursor?: string;
  oldestLedgerCloseTime?: string;
  latestLedgerCloseTime?: string;
};

type ExpertEventsPage = {
  _links?: { next?: { href?: string } };
  _embedded?: { records?: { id: string; ts: number; topicsXdr?: string[]; bodyXdr?: string; paging_token?: string }[] };
};

const PAGE = 200;
const MAX_PAGES = 10;

const seconds = (s: string | undefined) => (s && /^\d+$/.test(s) ? new Date(Number(s) * 1000) : undefined);

/** The ledger in a Horizon-style paging token (a TOID: ledger in the top 32 bits). */
function ledgerOf(token: string): number | null {
  const m = /^(\d+)/.exec(token);
  return m ? Number(BigInt(m[1]) >> 32n) : null;
}

export class ReceiptReader {
  readonly network: ReceiptNetwork;
  readonly contractId: string;
  protected readonly fetch: FetchLike;

  constructor(opts: ReaderOptions) {
    if (!/^C[A-Z2-7]{55}$/.test(opts.contractId)) throw new Error(`Not a contract address: ${opts.contractId}`);
    this.network = opts.network;
    this.contractId = opts.contractId;
    this.fetch = opts.fetch ?? ((url, init) => globalThis.fetch(url, init));
  }

  /** One Soroban RPC call. */
  protected async rpc<T>(method: string, params: unknown): Promise<T> {
    let res;
    try {
      res = await this.fetch(this.network.rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    } catch (e) {
      throw new ReceiptReadError("Soroban RPC", `can't reach ${this.network.rpcUrl} (${(e as Error).message})`);
    }
    if (!res.ok) throw new ReceiptReadError("Soroban RPC", `${method} returned HTTP ${res.status}`);
    const body = (await res.json()) as { result?: T; error?: { message?: string } };
    if (body.error || body.result === undefined) throw new ReceiptReadError("Soroban RPC", `${method}: ${body.error?.message ?? "no result"}`);
    return body.result;
  }

  /** Simulates a read-only call and returns its return value as base64 XDR. */
  protected async simulate(fn: string, args: xdr.ScVal[]): Promise<string> {
    const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: BASE_FEE, networkPassphrase: this.network.passphrase })
      .addOperation(new Contract(this.contractId).call(fn, ...args))
      .setTimeout(TimeoutInfinite)
      .build();
    const result = await this.rpc<{ error?: string; results?: { xdr: string }[] }>("simulateTransaction", { transaction: tx.toXDR() });
    if (result.error) throw new ReceiptReadError("Soroban RPC", `simulate ${fn}: ${result.error.split("\n")[0]}`);
    const retval = result.results?.[0]?.xdr;
    if (!retval) throw new ReceiptReadError("Soroban RPC", `simulate ${fn}: no return value`);
    return retval;
  }

  /** The contract's `get(receipt_id)`. */
  async get(receiptId: string): Promise<OnchainReceipt | null> {
    return decodeReceiptResult(await this.simulate("get", [bytes32Arg(receiptId)]));
  }

  /** The contract's `receipt_for_tx(tx_hash)`: the id of the receipt a delivery transaction backs. */
  async receiptForTx(txHash: string): Promise<string | null> {
    return decodeReceiptIdResult(await this.simulate("receipt_for_tx", [bytes32Arg(txHash)]));
  }

  /**
   * The contract's receipt events still in Soroban RPC's window. RPC nodes
   * keep only recent ledgers (SDF's keep about 7 days), so older receipts
   * aren't here; the report says which span was searched.
   */
  async rpcEvents(): Promise<EventScan> {
    const report: SourceReport = { source: "rpc", ok: false, events: 0 };
    try {
      const health = await this.rpc<{ oldestLedger: number; oldestLedgerCloseTime?: string; latestLedgerCloseTime?: string }>("getHealth", {});
      const filters = [{ type: "contract", contractIds: [this.contractId], topics: receiptEventTopics() }];
      const events: IndexedEvent[] = [];
      // A few ledgers in: the window's start moves on while we ask.
      let params: Record<string, unknown> = { startLedger: health.oldestLedger + 10, filters, pagination: { limit: PAGE } };
      for (let page = 0; ; page++) {
        const res = await this.rpc<RpcEventsResult>("getEvents", params);
        for (const e of res.events) {
          if (e.inSuccessfulContractCall === false) continue;
          const decoded = decodeReceiptEvent(e.topic, e.value);
          if (decoded) events.push({ ...decoded, at: new Date(e.ledgerClosedAt), ledger: e.ledger, txHash: e.txHash ?? null, source: "rpc" });
        }
        if (page === 0) report.from = seconds(res.oldestLedgerCloseTime ?? health.oldestLedgerCloseTime);
        report.to = seconds(res.latestLedgerCloseTime ?? health.latestLedgerCloseTime);
        if (res.events.length < PAGE || !res.cursor) break;
        if (page + 1 >= MAX_PAGES) {
          report.truncated = true;
          break;
        }
        params = { filters, pagination: { cursor: res.cursor, limit: PAGE } };
      }
      return { events, report: { ...report, ok: true, events: events.length } };
    } catch (e) {
      return { events: [], report: { ...report, error: (e as Error).message } };
    }
  }

  /**
   * The contract's receipt events from stellar.expert's index, which keeps
   * the whole history. A third party, not Rampart: what it lists is only a
   * lead, and every receipt is read again from the contract.
   */
  async expertEvents(): Promise<EventScan> {
    const report: SourceReport = { source: "stellar.expert", ok: false, events: 0 };
    const base = "https://api.stellar.expert";
    let path: string | undefined = `/explorer/${this.network.expert}/contract/${this.contractId}/events?order=desc&limit=${PAGE}`;
    const events: IndexedEvent[] = [];
    try {
      for (let page = 0; path; page++) {
        if (page >= MAX_PAGES) {
          report.truncated = true;
          break;
        }
        let res;
        try {
          res = await this.fetch(`${base}${path}`);
        } catch (e) {
          throw new ReceiptReadError("stellar.expert", `can't reach ${base} (${(e as Error).message})`);
        }
        // An index that has never seen the contract answers 404.
        if (res.status === 404) break;
        if (!res.ok) throw new ReceiptReadError("stellar.expert", `returned HTTP ${res.status}`);
        const body = (await res.json()) as ExpertEventsPage;
        const records = body._embedded?.records ?? [];
        for (const r of records) {
          const decoded = r.topicsXdr && r.bodyXdr ? decodeReceiptEvent(r.topicsXdr, r.bodyXdr) : null;
          if (decoded) events.push({ ...decoded, at: new Date(r.ts * 1000), ledger: ledgerOf(r.paging_token ?? r.id), txHash: null, source: "stellar.expert" });
        }
        if (records.length < PAGE) break;
        path = body._links?.next?.href;
      }
      return { events, report: { ...report, ok: true, events: events.length } };
    } catch (e) {
      return { events, report: { ...report, error: (e as Error).message } };
    }
  }

  /** Whether Horizon knows the transaction, and if so whether it succeeded, in which ledger and when. */
  async horizonTx(txHash: string): Promise<HorizonCheck> {
    let res;
    try {
      res = await this.fetch(`${this.network.horizonUrl}/transactions/${txHash}`);
    } catch (e) {
      throw new ReceiptReadError("Horizon", `can't reach ${this.network.horizonUrl} (${(e as Error).message})`);
    }
    if (res.status === 404) return { found: false };
    if (!res.ok) throw new ReceiptReadError("Horizon", `returned HTTP ${res.status}`);
    const tx = (await res.json()) as { successful: boolean; ledger: number; created_at: string; source_account: string };
    return { found: true, successful: tx.successful, ledger: tx.ledger, createdAt: new Date(tx.created_at), sourceAccount: tx.source_account };
  }
}
