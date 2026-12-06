import { Account, BASE_FEE, Contract, TimeoutInfinite, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import {
  type OnchainReceipt,
  type ReceiptNetwork,
  bytes32Arg,
  decodeReceiptIdResult,
  decodeReceiptResult,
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
