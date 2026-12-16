import { describe, expect, it } from "vitest";
import { outcomeOf, successRate } from "../src/domain/outcome";

describe("outcomes", () => {
  it("doesn't take the provider's word for a delivery Stellar contradicts", () => {
    expect(outcomeOf({ status: "COMPLETED", onchainVerified: true })).toBe("delivered");
    expect(outcomeOf({ status: "COMPLETED", onchainVerified: null })).toBe("delivered");
    expect(outcomeOf({ status: "COMPLETED", onchainVerified: false })).toBe("failed");
  });

  it("counts refunds as failures and expiries as abandoned", () => {
    expect(outcomeOf({ status: "REFUNDED", onchainVerified: true })).toBe("failed");
    expect(outcomeOf({ status: "EXPIRED", onchainVerified: null })).toBe("abandoned");
    expect(outcomeOf({ status: "PROCESSING", onchainVerified: null })).toBe("open");
  });

  it("has no success rate before anything finished", () => {
    expect(successRate({ delivered: 0, failed: 0 })).toBeNull();
    expect(successRate({ delivered: 3, failed: 1 })).toBe(0.75);
  });
});
