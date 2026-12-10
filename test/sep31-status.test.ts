import { describe, expect, it } from "vitest";
import { fromSep31 } from "../src/domain/status";

describe("fromSep31", () => {
  it("maps every SEP-31 status onto the shared lifecycle", () => {
    expect(fromSep31("pending_sender")).toBe("AWAITING_PAYMENT");
    expect(fromSep31("pending_stellar")).toBe("PROCESSING");
    expect(fromSep31("pending_receiver")).toBe("PROCESSING");
    expect(fromSep31("pending_external")).toBe("PROCESSING");
    expect(fromSep31("pending_customer_info_update")).toBe("AWAITING_USER");
    expect(fromSep31("pending_transaction_info_update")).toBe("AWAITING_USER");
    expect(fromSep31("completed")).toBe("COMPLETED");
    expect(fromSep31("refunded")).toBe("REFUNDED");
    expect(fromSep31("expired")).toBe("EXPIRED");
    expect(fromSep31("error")).toBe("FAILED");
  });

  it("leaves statuses it doesn't know alone", () => {
    expect(fromSep31("pending_anchor")).toBeNull();
  });
});
