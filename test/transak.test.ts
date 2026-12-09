import { describe, expect, it } from "vitest";
import { fromTransak } from "../src/domain/status";

describe("Transak statuses", () => {
  it("maps each order status onto the session lifecycle", () => {
    expect(fromTransak("AWAITING_PAYMENT_FROM_USER")).toBe("AWAITING_PAYMENT");
    for (const s of ["PAYMENT_DONE_MARKED_BY_USER", "PROCESSING", "PENDING_DELIVERY_FROM_TRANSAK", "ON_HOLD_PENDING_DELIVERY_FROM_TRANSAK"]) {
      expect(fromTransak(s)).toBe("PROCESSING");
    }
    expect(fromTransak("COMPLETED")).toBe("COMPLETED");
    expect(fromTransak("REFUNDED")).toBe("REFUNDED");
    expect(fromTransak("EXPIRED")).toBe("EXPIRED");
    expect(fromTransak("CANCELLED")).toBe("FAILED");
    expect(fromTransak("FAILED")).toBe("FAILED");
  });

  it("leaves a status it doesn't know alone", () => {
    expect(fromTransak("SOMETHING_NEW")).toBeNull();
  });
});
