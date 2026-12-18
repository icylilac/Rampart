import { describe, expect, it } from "vitest";
import { byUrgency, type StuckFacts, stuckReason } from "../src/domain/stuck";

const now = new Date("2026-12-16T12:00:00Z");
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

describe("stuck ramps", () => {
  const facts = (over: Partial<StuckFacts>): StuckFacts => ({
    status: "PROCESSING",
    provider: "STRIPE",
    createdAt: ago(600),
    expiresAt: ago(540),
    completedAt: null,
    onchainVerified: null,
    receiptError: null,
    statusSince: ago(90),
    ...over,
  });
  const kind = (over: Partial<StuckFacts>) => stuckReason(facts(over), now)?.kind ?? null;

  it("gives card providers an hour after payment, and anchors a day", () => {
    expect(kind({})).toBe("not_delivered_yet");
    expect(kind({ statusSince: ago(59) })).toBeNull();
    expect(kind({ provider: "ANCHOR" })).toBeNull();
    expect(kind({ provider: "ANCHOR", statusSince: ago(25 * 60) })).toBe("not_delivered_yet");
  });

  it("measures from the last change, not from creation", () => {
    expect(kind({ createdAt: ago(10_000), statusSince: ago(5) })).toBeNull();
  });

  it("spots ramps past their expiry that nothing closed", () => {
    expect(kind({ status: "AWAITING_USER", expiresAt: ago(11) })).toBe("overdue");
    expect(kind({ status: "AWAITING_USER", expiresAt: ago(5) })).toBeNull();
  });

  it("spots payments that never came", () => {
    expect(kind({ status: "AWAITING_PAYMENT", statusSince: ago(25 * 60) })).toBe("waiting_for_payment");
    expect(kind({ status: "AWAITING_PAYMENT" })).toBeNull();
  });

  it("spots completions Stellar hasn't confirmed, and refused receipts", () => {
    const done = { status: "COMPLETED", completedAt: ago(60) } as const;
    expect(kind(done)).toBe("unverified");
    expect(kind({ ...done, completedAt: ago(30) })).toBeNull();
    expect(kind({ ...done, onchainVerified: true })).toBeNull();
    expect(stuckReason(facts({ ...done, onchainVerified: true, receiptError: "tx_already_used" }), now)).toMatchObject({
      kind: "receipt_failed",
      advice: expect.stringContaining("tx already used"),
    });
  });

  it.each(["FAILED", "EXPIRED", "REFUNDED"] as const)("leaves %s ramps alone", (status) => {
    expect(kind({ status })).toBeNull();
  });

  it("puts money in limbo first, then the longest wait", () => {
    const waiting = stuckReason(facts({ status: "AWAITING_PAYMENT", statusSince: ago(9000) }), now)!;
    const recent = stuckReason(facts({}), now)!;
    const older = stuckReason(facts({ statusSince: ago(300) }), now)!;
    expect([waiting, recent, older].sort(byUrgency)).toEqual([older, recent, waiting]);
  });
});

describe("configurable thresholds", () => {
  const now = new Date("2026-12-18T12:00:00Z");
  const minutes = (m: number) => new Date(now.getTime() - m * 60_000);
  const base = {
    status: "PROCESSING" as const, provider: "STRIPE" as const, createdAt: minutes(500), expiresAt: minutes(400),
    completedAt: null, onchainVerified: null, receiptError: null, statusSince: minutes(20),
  };
  const limits = { processing: 15 * 60_000, processingAnchor: 120 * 60_000, payment: 60 * 60_000, overdue: 5 * 60_000, unverified: 30 * 60_000 };

  it("uses the limit given for each status", () => {
    expect(stuckReason(base, now)).toBeNull(); // default: an hour
    expect(stuckReason(base, now, limits)?.kind).toBe("not_delivered_yet");
    expect(stuckReason({ ...base, provider: "ANCHOR" }, now, limits)).toBeNull();
    expect(stuckReason({ ...base, status: "AWAITING_PAYMENT", statusSince: minutes(61) }, now, limits)?.kind).toBe("waiting_for_payment");
  });
});
