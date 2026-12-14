// Generated from src/stellar/receipt-reader.ts by packages/sdk/scripts/sync-receipts.mjs. Don't edit: change the original and run the script.
import { Account, BASE_FEE, Contract, TimeoutInfinite, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import {
  type OnchainReceipt,
  type ReceiptEvent,
  type ReceiptNetwork,
  type ReceiptQuery,
  bytes32Arg,
  decodeReceiptEvent,
  decodeReceiptIdResult,
  decodeReceiptResult,
  receiptEventTopics,
} from "./receipt-codec.js";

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
  /** More places to find a wallet's receipts, besides the contract's events. */
  leadSources?: LeadSource[];
  /**
   * Search stellar.expert's event index too (default true). Its API answers
   * servers and scripts but refuses other sites' browser requests (403 for
   * any Origin but its own), so the explorer page turns it off.
   */
  stellarExpert?: boolean;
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

/** The fields of a Horizon operation that say what it moved, from whom, to whom. */
export type HorizonOp = {
  type: string;
  source_account?: string;
  from?: string;
  to?: string;
  amount?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  /** create_claimable_balance: "native" or "CODE:ISSUER". */
  asset?: string;
  claimants?: { destination: string }[];
  /** invoke_host_function: what a contract call moved (Stellar Asset Contract transfers). */
  asset_balance_changes?: {
    type: string;
    from?: string;
    to?: string;
    amount: string;
    asset_type: string;
    asset_code?: string;
    asset_issuer?: string;
  }[];
};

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

/** A pointer to a receipt: worth reading from the contract, not trusted by itself. */
export type ReceiptLead = {
  receiptId: string;
  source: SourceName;
  recordTxHash?: string | null;
  refundedAt?: Date | null;
};

/** Lists leads to a wallet's receipts from somewhere other than the event indexes (e.g. a Rampart server). */
export type LeadSource = (wallet: string) => Promise<{ leads: ReceiptLead[]; report: SourceReport }>;

export type FoundReceipt = {
  receiptId: string;
  contractId: string;
  /** As the contract returned it just now. */
  receipt: OnchainReceipt;
  /** The transaction that recorded it, if an index saw it. */
  recordTxHash: string | null;
  /** When it was marked refunded. The contract doesn't store this; it comes from the refund event, if an index saw it. */
  refundedAt: Date | null;
  /** Which sources pointed to it. */
  foundBy: SourceName[];
};

export type WalletReceipts = {
  wallet: string;
  receipts: FoundReceipt[];
  sources: SourceReport[];
  /** Leads the contract didn't confirm. */
  rejected: { receiptId: string; sources: SourceName[]; reason: string }[];
};

export type LookupResult =
  | { kind: "receipt"; via: "session" | "tx" | "receipt_id"; found: FoundReceipt }
  | ({ kind: "wallet" } & WalletReceipts)
  | { kind: "not_found"; query: ReceiptQuery };

const leadFromEvent = (e: IndexedEvent): ReceiptLead => ({
  receiptId: e.receiptId,
  source: e.source,
  recordTxHash: e.type === "recorded" ? e.txHash : null,
  refundedAt: e.type === "refunded" ? e.at : null,
});

async function inBatches<T>(items: T[], size: number, run: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(run));
}

/**
 * Leads from a Rampart server's GET /v1/receipts: the receipts it recorded for
 * a wallet, from its database. Covers what the event indexes miss, but it's
 * the service's own word, so the reader checks each one in the contract.
 */
export function rampartLeadSource(opts: { apiUrl: string; contractId: string; fetch?: FetchLike }): LeadSource {
  const fetch: FetchLike = opts.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const base = opts.apiUrl.replace(/\/+$/, "");
  return async (wallet) => {
    const report: SourceReport = { source: "rampart", ok: false, events: 0 };
    try {
      let res;
      try {
        res = await fetch(`${base}/v1/receipts?wallet=${encodeURIComponent(wallet)}&limit=100`);
      } catch (e) {
        throw new ReceiptReadError("Rampart API", `can't reach ${base} (${(e as Error).message})`);
      }
      if (!res.ok) throw new ReceiptReadError("Rampart API", `returned HTTP ${res.status}`);
      const body = (await res.json()) as {
        has_more?: boolean;
        data?: { contract_id: string; receipt_id: string; receipt_tx_hash: string | null; refunded_at: string | null }[];
      };
      // Another deployment's contract isn't the one being read.
      const rows = (body.data ?? []).filter((r) => r.contract_id === opts.contractId && /^[0-9a-f]{64}$/.test(r.receipt_id));
      const leads = rows.map((r) => ({
        receiptId: r.receipt_id,
        source: "rampart" as const,
        recordTxHash: r.receipt_tx_hash && /^[0-9a-f]{64}$/.test(r.receipt_tx_hash) ? r.receipt_tx_hash : null,
        refundedAt: r.refunded_at ? new Date(r.refunded_at) : null,
      }));
      return { leads, report: { ...report, ok: true, events: leads.length, truncated: body.has_more || undefined } };
    } catch (e) {
      return { leads: [], report: { ...report, error: (e as Error).message } };
    }
  };
}

export class ReceiptReader {
  readonly network: ReceiptNetwork;
  readonly contractId: string;
  protected readonly fetch: FetchLike;
  protected readonly leadSources: LeadSource[];
  protected readonly useExpert: boolean;
  private scans?: Promise<EventScan[]>;

  constructor(opts: ReaderOptions) {
    if (!/^C[A-Z2-7]{55}$/.test(opts.contractId)) throw new Error(`Not a contract address: ${opts.contractId}`);
    this.network = opts.network;
    this.contractId = opts.contractId;
    this.fetch = opts.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.leadSources = opts.leadSources ?? [];
    this.useExpert = opts.stellarExpert ?? true;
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

  /** The event sources, fetched once per reader. */
  events(): Promise<EventScan[]> {
    this.scans ??= Promise.all(this.useExpert ? [this.rpcEvents(), this.expertEvents()] : [this.rpcEvents()]);
    return this.scans;
  }

  /** Every lead to a wallet's receipts: its events in either index, and whatever the extra sources list. */
  protected async leadsFor(wallet: string): Promise<{ leads: ReceiptLead[]; reports: SourceReport[] }> {
    const [scans, extra] = await Promise.all([this.events(), Promise.all(this.leadSources.map((s) => s(wallet)))]);
    const leads: ReceiptLead[] = [];
    for (const scan of scans) {
      for (const e of scan.events) if (e.wallet === wallet) leads.push(leadFromEvent(e));
    }
    for (const x of extra) leads.push(...x.leads);
    return { leads, reports: [...scans.map((s) => s.report), ...extra.map((x) => x.report)] };
  }

  /** What the leads add that the contract doesn't store: the recording transaction and when it was refunded. */
  protected found(receiptId: string, receipt: OnchainReceipt, leads: ReceiptLead[]): FoundReceipt {
    const mine = leads.filter((l) => l.receiptId === receiptId);
    return {
      receiptId,
      contractId: this.contractId,
      receipt,
      recordTxHash: mine.find((l) => l.recordTxHash)?.recordTxHash ?? null,
      refundedAt: receipt.status === "REFUNDED" ? (mine.find((l) => l.refundedAt)?.refundedAt ?? null) : null,
      foundBy: [...new Set(mine.map((l) => l.source))],
    };
  }

  /** A receipt by its id, with what the event indexes know about it. */
  async receipt(receiptId: string): Promise<FoundReceipt | null> {
    const receipt = await this.get(receiptId);
    if (!receipt) return null;
    const scans = await this.events();
    const leads = scans.flatMap((s) => s.events.filter((e) => e.receiptId === receiptId).map(leadFromEvent));
    return this.found(receiptId, receipt, leads);
  }

  /**
   * A wallet's receipts. Every lead, from any source, is read again from
   * the contract, and only receipts the contract says belong to the wallet
   * are listed; the rest are returned as rejected, with why.
   */
  async walletReceipts(wallet: string): Promise<WalletReceipts> {
    const { leads, reports } = await this.leadsFor(wallet);
    const ids = [...new Set(leads.map((l) => l.receiptId))];
    const receipts: FoundReceipt[] = [];
    const rejected: WalletReceipts["rejected"] = [];
    await inBatches(ids, 5, async (id) => {
      const sources = [...new Set(leads.filter((l) => l.receiptId === id).map((l) => l.source))];
      const receipt = await this.get(id);
      if (!receipt) rejected.push({ receiptId: id, sources, reason: "The contract has no receipt with this id." });
      else if (receipt.wallet !== wallet) rejected.push({ receiptId: id, sources, reason: `The contract says this receipt is for ${receipt.wallet}.` });
      else receipts.push(this.found(id, receipt, leads));
    });
    receipts.sort((a, b) => b.receipt.recordedAt.getTime() - a.receipt.recordedAt.getTime());
    return { wallet, receipts, sources: reports, rejected };
  }

  /** Finds whatever a search names: a session's receipt, a transaction's, a receipt by id, or a wallet's receipts. */
  async lookup(query: ReceiptQuery): Promise<LookupResult> {
    switch (query.kind) {
      case "session": {
        const found = await this.receipt(query.receiptId);
        return found ? { kind: "receipt", via: "session", found } : { kind: "not_found", query };
      }
      case "hash": {
        // A delivery transaction first; a receipt id is the less likely paste.
        const byTx = await this.receiptForTx(query.hash);
        const found = byTx ? await this.receipt(byTx) : null;
        if (found) return { kind: "receipt", via: "tx", found };
        const byId = await this.receipt(query.hash);
        return byId ? { kind: "receipt", via: "receipt_id", found: byId } : { kind: "not_found", query };
      }
      case "wallet":
        return { kind: "wallet", ...(await this.walletReceipts(query.wallet)) };
      default:
        throw new Error(`Nothing to look up: ${query.kind}`);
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

  /**
   * A transaction's operations, as Horizon lists them: what it moved, from
   * whom and to whom. A Stellar transaction has at most 100, so one page of
   * 200 holds them all. Null when Horizon doesn't know the transaction.
   */
  async horizonOperations(txHash: string): Promise<HorizonOp[] | null> {
    const url = `${this.network.horizonUrl}/transactions/${txHash}/operations?limit=200`;
    let res;
    try {
      res = await this.fetch(url);
    } catch (e) {
      throw new ReceiptReadError("Horizon", `can't reach ${this.network.horizonUrl} (${(e as Error).message})`);
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new ReceiptReadError("Horizon", `returned HTTP ${res.status}`);
    const body = (await res.json()) as { _embedded?: { records?: HorizonOp[] } };
    return body._embedded?.records ?? [];
  }
}
