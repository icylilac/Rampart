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

export type { PartyField };
