import { describe, expect, it } from "vitest";
import { amount, axisTicks, dayLabel, duration, percent } from "../site/src/lib/format";

/** The dashboard's numbers as people read them. The site has no test runner of its own. */
describe("percent", () => {
  it("never claims 100% while something failed, or 0% while something worked", () => {
    expect(percent(1)).toBe("100%");
    expect(percent(0.99999)).toBe("99.9%");
    expect(percent(0)).toBe("0%");
    expect(percent(0.0001)).toBe("0.1%");
    expect(percent(0.8658)).toBe("86.6%");
  });
  it("has nothing to say without data", () => expect(percent(null)).toBe("–"));
});

describe("duration", () => {
  it.each([
    [0, "0s"],
    [45, "45s"],
    [95, "1m 35s"],
    [3600, "1h"],
    [15_120, "4h 12m"],
    [216_000, "2d 12h"],
    [-5, "0s"],
  ])("%i seconds is %s", (s, text) => expect(duration(s)).toBe(text));
});

describe("axisTicks", () => {
  it.each([
    [0, [0, 1]],
    [1, [0, 1]],
    [3, [0, 2, 4]],
    [5, [0, 5]],
    [7, [0, 5, 10]],
    [39, [0, 20, 40]],
    [120, [0, 100, 200]],
  ])("covers %i with whole numbers", (max, ticks) => expect(axisTicks(max)).toEqual(ticks));
});

it("writes amounts in the order the user trades them", () => {
  const ramp = { fiat_amount: "25.00", fiat_currency: "USD", crypto_amount: "24.5000000", asset: { code: "USDC" } };
  expect(amount({ ...ramp, direction: "ON" })).toBe("25 USD → 24.5 USDC");
  expect(amount({ ...ramp, direction: "OFF", fiat_amount: null })).toBe("24.5 USDC → USD");
});

it("keeps a UTC day on its own date everywhere", () => expect(dayLabel("2026-12-16")).toContain("16"));
