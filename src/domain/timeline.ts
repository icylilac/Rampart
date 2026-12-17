import type { RampSession, SessionTransition } from "@prisma/client";
import type { OnchainCheck } from "../stellar/verify";
import { checkText } from "./failures";

export type TimelineTone = "good" | "bad" | "wait" | "plain";

export type TimelineEntry = {
  at: Date;
  kind: "session" | "status" | "provider_event" | "verification" | "receipt" | "webhook" | "sponsorship";
  title: string;
  detail: string | null;
  tone: TimelineTone;
};

export type TimelineFacts = {
  session: RampSession;
  transitions: SessionTransition[];
  events: { type: string; receivedAt: Date }[];
  deliveries: { status: "PENDING" | "DELIVERED" | "FAILED"; attempts: number; createdAt: Date; deliveredAt: Date | null; lastStatusCode: number | null; lastError: string | null; resentAt: Date | null }[];
  sponsorships: { status: string; confirmedAt: Date | null; createAccount: boolean; assetCode: string }[];
};

const PROVIDER: Record<RampSession["provider"], string> = { STRIPE: "Stripe", MOONPAY: "MoonPay", TRANSAK: "Transak", ANCHOR: "an anchor", SANDBOX: "the sandbox" };

const STATUS_TITLE: Record<RampSession["status"], string> = {
  CREATED: "Created",
  AWAITING_USER: "Waiting for the user",
  AWAITING_PAYMENT: "Waiting for the payment",
  PROCESSING: "Paid: the provider is working on it",
  COMPLETED: "The provider says it's done",
  FAILED: "Failed",
  EXPIRED: "Expired",
  REFUNDED: "Refunded",
};

/** How Rampart learned of a change. "poll" matters most: it means a webhook didn't get there first. */
const SOURCE: Record<string, string> = {
  create: "When the session was created",
  webhook: "From the provider's webhook",
  poll: "Found by asking the provider",
  submit: "After the wallet's payment was sent",
  expire: "Closed by Rampart when its time ran out",
  auth: "After the wallet signed in to the anchor",
  customer: "After the customer's details were sent",
};

const toneOf = (status: RampSession["status"]): TimelineTone =>
  status === "FAILED" || status === "REFUNDED" ? "bad" : status === "COMPLETED" ? "good" : status === "EXPIRED" ? "plain" : "wait";

/** Same-moment entries keep the order things happen in. */
const ORDER: TimelineEntry["kind"][] = ["session", "sponsorship", "provider_event", "status", "verification", "receipt", "webhook"];

/** Everything that happened to a ramp, oldest first, from the records Rampart already keeps. */
export function buildTimeline(f: TimelineFacts): TimelineEntry[] {
  const { session: s } = f;
  const out: TimelineEntry[] = [
    { at: s.createdAt, kind: "session", title: "Session created", detail: `${s.direction === "ON" ? "On-ramp" : "Off-ramp"} with ${s.anchorDomain ?? PROVIDER[s.provider]}`, tone: "plain" },
  ];

  for (const t of f.transitions) {
    const why = t.toStatus === "FAILED" || t.toStatus === "EXPIRED" ? s.failureReason : null;
    out.push({ at: t.createdAt, kind: "status", title: STATUS_TITLE[t.toStatus], detail: why ?? SOURCE[t.source] ?? t.source, tone: toneOf(t.toStatus) });
  }

  for (const e of f.events) out.push({ at: e.receivedAt, kind: "provider_event", title: "Provider webhook received", detail: e.type, tone: "plain" });

  for (const sp of f.sponsorships) {
    if (sp.status !== "CONFIRMED" || !sp.confirmedAt) continue;
    const what = sp.createAccount ? `account and ${sp.assetCode} trustline` : `${sp.assetCode} trustline`;
    out.push({ at: sp.confirmedAt, kind: "sponsorship", title: "Wallet set up by your sponsor account", detail: `Paid for its ${what}`, tone: "good" });
  }

  const check = s.onchainCheck as OnchainCheck | null;
  // The check has no time of its own: it belongs right after completion.
  if (s.completedAt && s.onchainVerified !== null) {
    out.push(
      s.onchainVerified
        ? { at: s.completedAt, kind: "verification", title: "Delivery confirmed on Stellar", detail: check?.deliveredAmount ? `${Number(check.deliveredAmount)} ${s.assetCode} in the transaction` : null, tone: "good" }
        : { at: s.completedAt, kind: "verification", title: "Delivery not found on Stellar", detail: checkText(check?.reason), tone: "bad" },
    );
  }
  if (s.receiptRecordedAt) out.push({ at: s.receiptRecordedAt, kind: "receipt", title: "Receipt recorded on-chain", detail: null, tone: "good" });
  if (s.receiptRefundedAt) out.push({ at: s.receiptRefundedAt, kind: "receipt", title: "Receipt marked refunded", detail: null, tone: "bad" });

  for (const d of f.deliveries) {
    const tries = `${d.attempts} ${d.attempts === 1 ? "try" : "tries"}`;
    // Resent after it had arrived: the tries no longer say how long arriving took, and an error is the resend's.
    const again = d.status === "DELIVERED" && d.resentAt && d.deliveredAt && d.resentAt > d.deliveredAt ? d.resentAt : null;
    if (d.status === "DELIVERED") out.push({ at: d.deliveredAt ?? d.createdAt, kind: "webhook", title: "Your server was notified", detail: d.attempts > 1 && !again ? `After ${tries}${d.resentAt ? ", the last one resent by hand" : ""}` : null, tone: "plain" });
    else if (d.status === "FAILED") out.push({ at: d.createdAt, kind: "webhook", title: "Your server never got this webhook", detail: [d.lastError, tries].filter(Boolean).join(" · "), tone: "bad" });
    else if (d.attempts > 0) out.push({ at: d.createdAt, kind: "webhook", title: "Webhook to your server is being retried", detail: [d.lastError, tries].filter(Boolean).join(" · "), tone: "wait" });
    if (again) out.push({ at: again, kind: "webhook", title: "Webhook sent to your server again", detail: d.lastError && `${d.lastError}. It had already arrived once.`, tone: "plain" });
  }

  return out.sort((a, b) => a.at.getTime() - b.at.getTime() || ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
}
