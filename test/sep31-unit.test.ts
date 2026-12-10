import { describe, expect, it } from "vitest";
import { amountRefusal, parseSep12Customer, partyTypes, receiveInfo, receiverMemo, type Sep31Info } from "../src/providers/sep31";

const info: Sep31Info = {
  receive: {
    USDC: {
      enabled: true,
      quotes_supported: true,
      min_amount: 1,
      max_amount: 10000,
      sep12: { sender: { types: { "sep31-sender": { description: "U.S. citizens" } } }, receiver: { types: { "sep31-receiver": {}, "sep31-foreign-receiver": {} } } },
    },
    native: { enabled: false },
  },
};

describe("SEP-31 /info", () => {
  it("finds the asset the anchor receives, with XLM as native", () => {
    expect(receiveInfo(info, "anchor.example", "USDC").max_amount).toBe(10000);
    expect(() => receiveInfo(info, "anchor.example", "XLM")).toThrow(/turned off/);
    expect(() => receiveInfo(info, "anchor.example", "EURC")).toThrow(/doesn't receive EURC/);
  });

  it("picks the first SEP-12 customer type for each party, or none", () => {
    expect(partyTypes(info.receive!.USDC!)).toEqual({ sender: "sep31-sender", receiver: "sep31-receiver" });
    expect(partyTypes({})).toEqual({ sender: null, receiver: null });
  });

  it("checks the amount against the anchor's limits", () => {
    const usdc = info.receive!.USDC!;
    expect(amountRefusal(usdc, 50, "a")).toBeNull();
    expect(amountRefusal(usdc, 0.5, "a")).toBe("a takes at least 1 per payout.");
    expect(amountRefusal(usdc, 20000, "a")).toBe("a takes at most 10000 per payout.");
  });
});

describe("SEP-12 answers", () => {
  it("lists the fields still needed, required first, with choices", () => {
    const c = parseSep12Customer({
      status: "NEEDS_INFO",
      fields: {
        email_address: { type: "string", description: "Email", optional: true },
        first_name: { type: "string", description: "First name" },
        id_type: { type: "string", choices: ["passport", "drivers_license"] },
      },
    });
    expect(c).toEqual({
      id: null,
      status: "NEEDS_INFO",
      message: null,
      fields: [
        { name: "first_name", description: "First name", optional: false, choices: null },
        { name: "id_type", description: null, optional: false, choices: ["passport", "drivers_license"] },
        { name: "email_address", description: "Email", optional: true, choices: null },
      ],
    });
  });

  it("gives each session's receiver its own id memo", () => {
    const a = receiverMemo("11111111-1111-4111-8111-111111111111");
    expect(a).toMatch(/^\d+$/);
    expect(BigInt(a) < 2n ** 63n).toBe(true);
    expect(receiverMemo("11111111-1111-4111-8111-111111111111")).toBe(a);
    expect(receiverMemo("22222222-2222-4222-8222-222222222222")).not.toBe(a);
  });
});
