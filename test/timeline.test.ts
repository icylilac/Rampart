import { Prisma, type RampSession, type SessionTransition } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { buildTimeline, type TimelineFacts } from "../src/domain/timeline";

const at = (s: number) => new Date(Date.UTC(2026, 11, 16, 12, 0, s));

const session = (over: Partial<RampSession> = {}) =>
  ({
    direction: "ON",
    provider: "MOONPAY",
    anchorDomain: null,
    status: "COMPLETED",
    assetCode: "USDC",
    createdAt: at(0),
    completedAt: at(20),
    onchainVerified: true,
    onchainCheck: { verified: true, reason: "ok", txHash: "ab", deliveredAmount: "25.5000000" } as Prisma.JsonObject,
    failureReason: null,
    receiptRecordedAt: at(40),
    receiptRefundedAt: null,
    ...over,
  }) as RampSession;

const change = (toStatus: SessionTransition["toStatus"], source: string, s: number) => ({ toStatus, source, createdAt: at(s) }) as SessionTransition;
const facts = (over: Partial<TimelineFacts> = {}): TimelineFacts => ({ session: session(), transitions: [], events: [], deliveries: [], sponsorships: [], ...over });
const delivery = (over: Partial<TimelineFacts["deliveries"][number]>) => ({
  status: "DELIVERED" as const,
  attempts: 1,
  createdAt: at(21),
  deliveredAt: at(22),
  lastStatusCode: 200,
  lastError: null,
  resentAt: null,
  ...over,
});

describe("buildTimeline", () => {
  it("tells a delivered ramp's story in order", () => {
    const t = buildTimeline(
      facts({
        transitions: [change("AWAITING_USER", "create", 0), change("PROCESSING", "webhook", 10), change("COMPLETED", "poll", 20)],
        events: [{ type: "transaction_updated", receivedAt: at(9) }],
        deliveries: [delivery({})],
      }),
    );
    expect(t.map((e) => e.title)).toEqual([
      "Session created",
      "Waiting for the user",
      "Provider webhook received",
      "Paid: the provider is working on it",
      "The provider says it's done",
      "Delivery confirmed on Stellar",
      "Your server was notified",
      "Receipt recorded on-chain",
    ]);
    expect(t[0]!.detail).toBe("On-ramp with MoonPay");
    expect(t[4]!.detail).toBe("Found by asking the provider");
    expect(t[5]!.detail).toBe("25.5 USDC in the transaction");
  });

  it("says what was wrong with a delivery that isn't on Stellar", () => {
    const t = buildTimeline(facts({ session: session({ onchainVerified: false, onchainCheck: { reason: "no_matching_payment" }, receiptRecordedAt: null }) }));
    expect(t.at(-1)).toMatchObject({ title: "Delivery not found on Stellar", detail: expect.stringContaining("doesn't pay this wallet"), tone: "bad" });
  });

  it("gives the reason for a failure", () => {
    const failed = session({ status: "FAILED", completedAt: null, onchainVerified: null, receiptRecordedAt: null, failureReason: "card_declined" });
    expect(buildTimeline(facts({ session: failed, transitions: [change("FAILED", "webhook", 5)] })).at(-1)).toMatchObject({ detail: "card_declined", tone: "bad" });
  });

  it("shows webhooks that are failing or gave up, but not ones simply queued", () => {
    const titles = (d: Parameters<typeof delivery>[0]) => buildTimeline(facts({ deliveries: [delivery({ deliveredAt: null, ...d })] })).filter((e) => e.kind === "webhook");
    expect(titles({ status: "PENDING", attempts: 0 })).toEqual([]);
    expect(titles({ status: "PENDING", attempts: 2, lastError: "HTTP 500" })[0]).toMatchObject({ detail: "HTTP 500 · 2 tries", tone: "wait" });
    expect(titles({ status: "FAILED", attempts: 9, lastError: "HTTP 404" })[0]).toMatchObject({ detail: "HTTP 404 · 9 tries", tone: "bad" });
  });

  it("mentions a sponsored setup only once it is on Stellar", () => {
    const sp = { status: "CONFIRMED", confirmedAt: at(3), createAccount: true, assetCode: "USDC" };
    expect(buildTimeline(facts({ sponsorships: [sp] }))[1]).toMatchObject({ detail: "Paid for its account and USDC trustline" });
    expect(buildTimeline(facts({ sponsorships: [{ ...sp, status: "FAILED" }] })).some((e) => e.kind === "sponsorship")).toBe(false);
  });

  it("tells a webhook resent after it arrived from one that only arrived when resent", () => {
    const hooks = (over: Parameters<typeof delivery>[0]) => buildTimeline(facts({ deliveries: [delivery(over)] })).filter((e) => e.kind === "webhook");
    expect(hooks({ attempts: 10, resentAt: at(50), deliveredAt: at(51) })).toMatchObject([{ at: at(51), detail: "After 10 tries, the last one resent by hand" }]);
    expect(hooks({ attempts: 2, deliveredAt: at(22), resentAt: at(50), lastError: "HTTP 500" })).toMatchObject([
      { at: at(22), title: "Your server was notified", detail: null },
      { at: at(50), title: "Webhook sent to your server again", detail: "HTTP 500. It had already arrived once." },
    ]);
  });
});
