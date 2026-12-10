/**
 * SEP-31 cross-border payouts: a wallet sends USDC on Stellar to a receiving
 * anchor, which pays the receiver in fiat in another country. Rampart plays
 * the sending client: the wallet signs in (SEP-10), the sender and receiver
 * are registered with the anchor's SEP-12 server, the anchor opens the
 * transaction (POST /transactions) and names the Stellar account and memo to
 * pay, and the wallet signs that payment.
 *
 * This file holds the wire formats and two small clients: SEP-31's direct
 * payment server and SEP-12's KYC server. The flow lives in anchor.ts.
 */
import { createHash } from "node:crypto";
import { badRequest, upstream } from "../lib/errors";
import type { FetchLike } from "../stellar/horizon";
import type { PartyField } from "./types";

type SepTypes = { types?: Record<string, { description?: string }> };

export type Sep31AssetInfo = {
  enabled?: boolean;
  quotes_supported?: boolean;
  quotes_required?: boolean;
  min_amount?: number;
  max_amount?: number;
  sep12?: { sender?: SepTypes; receiver?: SepTypes };
  /** SEP-31 v2: how the receiver can be paid (e.g. SEPA, SWIFT). */
  funding_methods?: string[];
};

export type Sep31Info = { receive?: Record<string, Sep31AssetInfo> };

/** SEP-31 calls XLM "native", like SEP-24. */
export const sep31Code = (code: string) => (code === "XLM" ? "native" : code);

/** The asset's entry in /info `receive`, or why the anchor won't receive it. */
export function receiveInfo(info: Sep31Info, domain: string, assetCode: string): Sep31AssetInfo {
  const entry = info.receive?.[sep31Code(assetCode)];
  if (!entry) throw badRequest("anchor_sep31_asset_unsupported", `${domain} doesn't receive ${assetCode} payouts over SEP-31.`);
  if (entry.enabled === false) throw badRequest("anchor_sep31_asset_unsupported", `${domain} has ${assetCode} payouts turned off.`);
  return entry;
}

/**
 * The SEP-12 customer types the anchor wants for the sender and the
 * receiver: the first it lists for each, or null when it lists none (that
 * party needs no KYC).
 */
export function partyTypes(entry: Sep31AssetInfo): { sender: string | null; receiver: string | null } {
  const first = (t?: SepTypes) => Object.keys(t?.types ?? {})[0] ?? null;
  return { sender: first(entry.sep12?.sender), receiver: first(entry.sep12?.receiver) };
}

/** Checks the amount against the anchor's limits; returns why it's refused, or null. */
export function amountRefusal(entry: Sep31AssetInfo, amount: number, domain: string): string | null {
  if (entry.min_amount !== undefined && amount < entry.min_amount) return `${domain} takes at least ${entry.min_amount} per payout.`;
  if (entry.max_amount !== undefined && amount > entry.max_amount) return `${domain} takes at most ${entry.max_amount} per payout.`;
  return null;
}

export async function readJson(res: Response): Promise<Record<string, unknown>> {
  return ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
}

export const errorText = (body: Record<string, unknown>): string | undefined => (typeof body.error === "string" ? body.error : undefined);

export class Sep31Client {
  constructor(
    readonly server: string,
    private readonly fetchImpl: FetchLike,
  ) {}

  async info(token?: string): Promise<Sep31Info> {
    const res = await this.fetchImpl(`${this.server}/info`, { headers: token ? { Authorization: `Bearer ${token}` } : {} }).catch(() => null);
    if (!res?.ok) throw upstream("anchor_sep31_unavailable", `Could not read the anchor's SEP-31 /info (${this.server}).`);
    return (await readJson(res)) as Sep31Info;
  }
}

/** What SEP-12 GET /customer answers about a customer, existing or not. */
export type Sep12Customer = {
  id: string | null;
  status: "ACCEPTED" | "PROCESSING" | "NEEDS_INFO" | "REJECTED" | string;
  fields: PartyField[];
  message: string | null;
};

type FieldSpec = { description?: string; optional?: boolean; choices?: unknown[] };

/** The fields a SEP-12 answer still needs, required ones first. */
export function parseSep12Customer(body: Record<string, unknown>): Sep12Customer {
  const raw = (body.fields ?? {}) as Record<string, FieldSpec>;
  const fields = Object.entries(raw)
    .map(([name, f]) => ({
      name,
      description: typeof f?.description === "string" ? f.description : null,
      optional: f?.optional === true,
      choices: Array.isArray(f?.choices) ? f.choices.map(String) : null,
    }))
    .sort((a, b) => Number(a.optional) - Number(b.optional));
  return {
    id: typeof body.id === "string" ? body.id : null,
    status: typeof body.status === "string" ? body.status : "NEEDS_INFO",
    fields,
    message: typeof body.message === "string" ? body.message : null,
  };
}

/**
 * The SEP-12 memo that keeps a session's receiver apart from the wallet's own
 * customer record: both are registered under the wallet's SEP-10 account, so
 * the receiver gets an id memo derived from the session (63 bits, so it fits
 * a Stellar id memo).
 */
export function receiverMemo(sessionId: string): string {
  const h = createHash("sha256").update(`sep31-receiver:${sessionId}`).digest();
  return (h.readBigUInt64BE(0) >> 1n).toString();
}

export type CustomerRef = { type: string; id?: string | null; memo?: string | null };

/** SEP-12: registers or looks up the sender and receiver with the anchor's KYC server. */
export class Sep12Client {
  constructor(
    readonly server: string,
    private readonly fetchImpl: FetchLike,
  ) {}

  private query(ref: CustomerRef): URLSearchParams {
    const q = new URLSearchParams({ type: ref.type });
    if (ref.id) q.set("id", ref.id);
    if (ref.memo) {
      q.set("memo", ref.memo);
      q.set("memo_type", "id");
    }
    return q;
  }

  async getCustomer(ref: CustomerRef, token: string): Promise<Sep12Customer> {
    const res = await this.fetchImpl(`${this.server}/customer?${this.query(ref)}`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
    if (!res) throw upstream("anchor_kyc_unavailable", `Could not reach the anchor's KYC server (${this.server}).`);
    const body = await readJson(res);
    if (!res.ok) throw upstream("anchor_kyc_failed", errorText(body) ?? `SEP-12 GET /customer returned HTTP ${res.status}.`, body);
    return parseSep12Customer(body);
  }

  /** PUT /customer: the fields go straight to the anchor, form-encoded; Rampart keeps none. Returns the customer id. */
  async putCustomer(ref: CustomerRef, fields: Record<string, string>, token: string): Promise<string> {
    const form = this.query(ref);
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    const res = await this.fetchImpl(`${this.server}/customer`, {
      method: "PUT",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Bearer ${token}` },
      body: form.toString(),
    }).catch(() => null);
    if (!res) throw upstream("anchor_kyc_unavailable", `Could not reach the anchor's KYC server (${this.server}).`);
    const body = await readJson(res);
    if (!res.ok) throw badRequest("anchor_customer_rejected", errorText(body) ?? `The anchor refused the customer (HTTP ${res.status}).`, body);
    if (typeof body.id !== "string") throw upstream("anchor_kyc_failed", "The anchor's KYC server answered without a customer id.");
    return body.id;
  }
}
