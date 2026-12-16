import { describe, expect, it } from "vitest";
import { checkText, failureKind } from "../src/domain/failures";

describe("failure kinds", () => {
  const kind = (failureReason: string | null, providerStatus: string | null = null) => failureKind({ status: "FAILED", providerStatus, failureReason });

  // The messages the adapters in src/providers really write.
  it.each([
    ["Rejected by Stripe (KYC, sanctions or fraud checks).", "rejected", "identity"],
    ["Identity verification failed (sandbox scenario kyc_rejected).", "sbx_kyc_rejected", "identity"],
    ["anchor.example refused the receiver: name mismatch", "customer_rejected", "identity"],
    ["anchor.example refused the customer's KYC.", "customer_info_denied", "identity"],
    ["Anchor reported too_small.", "too_small", "amount"],
    ["Anchor reported no_market.", "no_market", "amount"],
    ["card_declined", "failed", "payment"],
    ["Transak reported CANCELLED.", "CANCELLED", "payment"],
    ["The provider is unavailable.", "create_failed", "not_started"],
    ["Failed at MoonPay.", "failed", "other"],
    [null, null, "other"],
  ] as const)("%s (%s) is %s", (reason, status, expected) => {
    expect(kind(reason, status)).toBe(expected);
  });

  it("goes by the status first for refunds and undelivered ramps", () => {
    expect(failureKind({ status: "REFUNDED", providerStatus: "refunded", failureReason: "KYC" })).toBe("refunded");
    expect(failureKind({ status: "COMPLETED", providerStatus: "completed", failureReason: null })).toBe("not_delivered");
  });

  it("words what the on-chain check found, even an answer it doesn't know", () => {
    expect(checkText("amount_short")).toContain("paid less");
    expect(checkText("new_reason")).toContain("new_reason");
    expect(checkText(null)).toBeNull();
  });
});
