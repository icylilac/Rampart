import { describe, expect, it } from "vitest";
import { betterQuote, rankQuotes } from "../src/domain/quote";

const q = (sell: string, buy: string, name: string) => ({ name, sell_amount: sell, buy_amount: buy, sell_asset: "iso4217:USD", buy_asset: "stellar:native" });

describe("rankQuotes", () => {
  it("puts the most bought first when the amount sold is fixed", () => {
    const ranked = rankQuotes([q("100", "97.5", "stripe"), q("100", "98.9", "anchor"), q("100", "96", "moonpay")], "sell");
    expect(ranked.map((r) => r.quote.name)).toEqual(["anchor", "stripe", "moonpay"]);
    expect(ranked.map((r) => r.rank)).toEqual([1, 2, 3]);
    expect(ranked.map((r) => r.shortfall)).toEqual(["0", "1.4", "2.9"]);
    expect(ranked[0].shortfall_asset).toBe("stellar:native");
  });

  it("puts the least sold first when the amount bought is fixed", () => {
    const ranked = rankQuotes([q("103.2", "100", "stripe"), q("101.05", "100", "anchor")], "buy");
    expect(ranked.map((r) => r.quote.name)).toEqual(["anchor", "stripe"]);
    expect(ranked[1].shortfall).toBe("2.15");
    expect(ranked[1].shortfall_asset).toBe("iso4217:USD");
  });

  it("compares amounts exactly, past float precision", () => {
    expect(betterQuote(q("10", "10.0000001", "a"), q("10", "10", "b"), "sell")).toBeLessThan(0);
  });

  it("keeps ties in order and sinks amounts it can't read", () => {
    const ranked = rankQuotes([q("10", "bad", "broken"), q("10", "9", "first"), q("10", "9", "second")], "sell");
    expect(ranked.map((r) => r.quote.name)).toEqual(["first", "second", "broken"]);
  });

  it("ranks nothing as nothing", () => {
    expect(rankQuotes([], "sell")).toEqual([]);
  });
});
