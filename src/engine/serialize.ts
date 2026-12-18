import type { Prisma, RampSession, SessionTransition, WebhookDelivery } from "@prisma/client";
import type { NextAction } from "../providers/types";
import type { SandboxMeta } from "../providers/sandbox";
import type { Sep31Meta } from "../providers/anchor";
import { config } from "../config";
import { receiptId } from "../stellar/receipts";

type SessionQuoteSummary = {
  id: string;
  quote_id: string;
  type: "indicative" | "firm";
  status: string;
  sep24_quote_id: string | null;
  note: string | null;
};

const dec = (v: Prisma.Decimal | null) => (v === null ? null : v.toString());
const iso = (d: Date | null) => (d ? d.toISOString() : null);

/**
 * The public JSON shape of a session (snake_case, amounts as decimal strings).
 * Never includes provider secrets; the client secret only on creation.
 */
export function serializeSession(s: RampSession, opts: { clientSecret?: string } = {}) {
  const meta = (s.metadata ?? {}) as { sandbox?: SandboxMeta; quote?: SessionQuoteSummary; anchorFlow?: "sep24" | "sep6" | "sep31"; sep31?: Sep31Meta };
  return {
    id: s.id,
    object: "ramp_session" as const,
    livemode: s.livemode,
    direction: s.direction,
    provider: s.provider,
    status: s.status,
    provider_status: s.providerStatus,
    wallet_address: s.walletAddress,
    asset: { code: s.assetCode, issuer: s.assetIssuer },
    fiat_currency: s.fiatCurrency,
    fiat_amount: dec(s.fiatAmount),
    crypto_amount: dec(s.cryptoAmount),
    external_reference: s.externalReference,
    anchor_domain: s.anchorDomain,
    anchor_flow: s.provider === "ANCHOR" ? (meta.anchorFlow ?? "sep24") : null,
    // SEP-31: where the payout goes and the anchor's ids for its parties, to reuse on the next payout. No KYC fields.
    payout: meta.sep31
      ? {
          destination_asset: meta.sep31.destinationAsset,
          sender_id: meta.sep31.senderId,
          receiver_id: meta.sep31.receiverId,
          quote_id: meta.sep31.quoteId ?? null,
        }
      : null,
    next_action: (s.nextAction ?? { type: "none" }) as NextAction,
    stellar_tx_hash: s.stellarTxHash,
    onchain_verified: s.onchainVerified,
    onchain_check: s.onchainCheck ?? null,
    failure_reason: s.failureReason,
    /** Set while the ramp is flagged as stuck (see the ramp_session.stuck event); null otherwise. */
    stuck: s.stuckKind ? { kind: s.stuckKind, alerted_at: iso(s.stuckAlertedAt) } : null,
    receipt: serializeReceipt(s),
    // The bound quote once used: the quote_id the anchor got, or why it got none.
    quote: meta.quote ?? null,
    sandbox: meta.sandbox
      ? { scenario: meta.sandbox.scenario, simulating: meta.sandbox.simulating ?? null }
      : undefined,
    expires_at: iso(s.expiresAt),
    completed_at: iso(s.completedAt),
    created_at: iso(s.createdAt),
    updated_at: iso(s.updatedAt),
    ...(opts.clientSecret ? { client_secret: opts.clientSecret } : {}),
  };
}

/**
 * Where to find the session's on-chain receipt (contracts/ramp-receipts):
 * null until one is recorded, or when receipts aren't configured.
 */
function serializeReceipt(s: RampSession) {
  const contractId = config().RECEIPTS_CONTRACT_ID;
  if (!contractId || !s.receiptRecordedAt) return null;
  return {
    contract_id: contractId,
    receipt_id: receiptId(s.id).toString("hex"),
    status: s.receiptRefundedAt ? ("REFUNDED" as const) : ("DELIVERED" as const),
    tx_hash: s.receiptTxHash,
    recorded_at: iso(s.receiptRecordedAt),
    refunded_at: iso(s.receiptRefundedAt),
  };
}

export type SerializedSession = ReturnType<typeof serializeSession>;

export function serializeTransition(t: SessionTransition) {
  return {
    object: "status_change" as const,
    from: t.fromStatus,
    to: t.toStatus,
    source: t.source,
    detail: t.detail,
    at: t.createdAt.toISOString(),
  };
}

/** A webhook to the project's server, as its log shows it. */
export function serializeDelivery(d: WebhookDelivery, opts: { payload?: boolean } = {}) {
  return {
    id: d.id,
    object: "webhook_delivery" as const,
    event_id: (d.payload as { id?: string } | null)?.id ?? null,
    type: d.eventType,
    livemode: d.livemode,
    session_id: d.sessionId,
    status: d.status,
    attempts: d.attempts,
    last_status_code: d.lastStatusCode,
    last_error: d.lastError,
    next_attempt_at: d.status === "PENDING" ? iso(d.nextAttemptAt) : null,
    created_at: iso(d.createdAt),
    delivered_at: iso(d.deliveredAt),
    resent_at: iso(d.resentAt),
    ...(opts.payload ? { payload: d.payload } : {}),
  };
}
