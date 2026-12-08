import { describe, expect, it } from "vitest";
import { toUnits } from "../src/domain/quote";
import { ApiError } from "../src/lib/errors";
import { sandboxFirmExpiry, sandboxQuote, sandboxQuotePairs, type SandboxQuoteRequest } from "../src/providers/sandbox-quotes";
import { resolveAsset } from "../src/stellar/network";

/** The sandbox's quotes: the same answer for the same question, and SEP-38's price formulas. */

const USDC = { code: "USDC", issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" };
const XLM = { code: "XLM", issuer: null };
const at = (iso: string) => new Date(iso);
const on = (over: Partial<SandboxQuoteRequest> = {}): SandboxQuoteRequest => ({
  direction: "ON",
  asset: USDC,
  fiatCurrency: "USD",
  sellAmount: "10",
  type: "indicative",
  ...over,
});

describe("sandbox quotes", () => {
  it("prices a USD → USDC on-ramp at the fixed rate and fee", () => {
    const q = sandboxQuote(on(), at("2026-12-05T10:00:00Z"));
    expect(q).toMatchObject({
      provider: "SANDBOX",
      type: "indicative",
      direction: "ON",
      sell_asset: "iso4217:USD",
      buy_asset: `stellar:USDC:${USDC.issuer}`,
      sell_amount: "10",
      buy_amount: "9.4", // 10 − (1% + 0.50)
      price: "1",
      expires_at: null,
      provider_quote_id: null,
    });
    expect(q.fee).toMatchObject({ total: "0.6", asset: "iso4217:USD" });
    expect(q.fee!.details!.map((d) => d.amount)).toEqual(["0.1", "0.5"]);
  });

  it("gives an indicative quote no id and no expiry, and a firm one both", () => {
    const now = at("2026-12-05T10:02:00Z");
    const indicative = sandboxQuote(on(), now);
    const firm = sandboxQuote(on({ type: "firm" }), now);
    expect(indicative.type).toBe("indicative");
    expect(indicative.expires_at).toBeNull();
    expect(indicative.provider_quote_id).toBeNull();
    expect(firm.type).toBe("firm");
    expect(firm.expires_at).toBe("2026-12-05T10:15:00.000Z");
    expect(firm.provider_quote_id).toMatch(/^sbxq_[0-9a-f]{32}$/);
    // Same price either way: only the promise differs.
    expect(firm.buy_amount).toBe(indicative.buy_amount);
  });

  it("is deterministic: same inputs and window, same quote", () => {
    const a = sandboxQuote(on({ type: "firm" }), at("2026-12-05T10:00:01Z"));
    const b = sandboxQuote(on({ type: "firm" }), at("2026-12-05T10:04:59Z"));
    expect(b).toEqual(a);
    // The next window gets a new id and a later expiry.
    const c = sandboxQuote(on({ type: "firm" }), at("2026-12-05T10:05:00Z"));
    expect(c.provider_quote_id).not.toBe(a.provider_quote_id);
    expect(c.expires_at).toBe("2026-12-05T10:20:00.000Z");
  });

  it("derives the firm id from the inputs", () => {
    const now = at("2026-12-05T10:00:00Z");
    const ids = new Set(
      [on({ type: "firm" }), on({ type: "firm", sellAmount: "11" }), on({ type: "firm", fiatCurrency: "EUR" }), on({ type: "firm", asset: XLM })].map(
        (r) => sandboxQuote(r, now).provider_quote_id,
      ),
    );
    expect(ids.size).toBe(4);
    expect(sandboxQuote(on({ type: "firm", sellAmount: "10.00" }), now).provider_quote_id).toBe(sandboxQuote(on({ type: "firm" }), now).provider_quote_id);
  });

  it("always leaves a firm quote 10 to 15 minutes", () => {
    for (const t of ["2026-12-05T10:00:00Z", "2026-12-05T10:04:59.999Z", "2026-12-05T23:57:30Z"]) {
      const left = sandboxFirmExpiry(at(t)).getTime() - at(t).getTime();
      expect(left).toBeGreaterThan(10 * 60_000);
      expect(left).toBeLessThanOrEqual(15 * 60_000);
    }
  });

  it("keeps SEP-38's formulas: sell = buy × price + fee", () => {
    const cases: SandboxQuoteRequest[] = [
      on(),
      on({ asset: XLM, sellAmount: "25" }),
      on({ fiatCurrency: "EUR", sellAmount: "100" }),
      on({ sellAmount: undefined, buyAmount: "20" }),
      { direction: "OFF", asset: USDC, fiatCurrency: "USD", sellAmount: "50", type: "firm" },
      { direction: "OFF", asset: XLM, fiatCurrency: "EUR", buyAmount: "12.34", type: "indicative" },
    ];
    for (const req of cases) {
      const q = sandboxQuote(req, at("2026-12-05T10:00:00Z"));
      const sell = toUnits(q.sell_amount);
      const fee = toUnits(q.fee!.total);
      const buy = toUnits(q.buy_amount);
      const price = toUnits(q.price!);
      // Amounts are rounded to 2 decimals (fiat) or 7 (Stellar), always in the
      // provider's favour, so the gap is never negative and under one cent's worth.
      const gap = sell - fee - (buy * price) / 10_000_000n;
      const cent = toUnits("0.01");
      expect(gap).toBeGreaterThanOrEqual(0n);
      expect(gap).toBeLessThan(cent + (cent * price) / 10_000_000n);
      if (req.sellAmount) expect(q.sell_amount).toBe(String(Number(req.sellAmount)));
      if (req.buyAmount) expect(q.buy_amount).toBe(req.buyAmount);
    }
  });

  it("quotes an off-ramp with the fee in the Stellar asset", () => {
    const q = sandboxQuote({ direction: "OFF", asset: XLM, fiatCurrency: "USD", sellAmount: "100", type: "indicative" }, at("2026-12-05T10:00:00Z"));
    expect(q.sell_asset).toBe("stellar:native");
    expect(q.buy_asset).toBe("iso4217:USD");
    expect(q.price).toBe("4"); // XLM per USD
    expect(q.fee).toMatchObject({ total: "3", asset: "stellar:native" }); // 1 XLM + 2 XLM (= USD 0.50)
    expect(q.buy_amount).toBe("24.25");
  });

  it("refuses what it can't quote", () => {
    const now = at("2026-12-05T10:00:00Z");
    const code = (req: SandboxQuoteRequest) => {
      try {
        sandboxQuote(req, now);
      } catch (e) {
        return (e as ApiError).code;
      }
    };
    expect(code(on({ sellAmount: "0.5" }))).toBe("amount_too_small");
    expect(code(on({ fiatCurrency: "GBP" }))).toBe("unsupported_quote_pair");
    expect(code(on({ sellAmount: "-1" }))).toBe("invalid_amount");
    expect(code(on({ buyAmount: "5" }))).toBe("invalid_amount");
  });

  it("lists every pair it quotes, and quotes each one it lists", () => {
    const pairs = sandboxQuotePairs();
    expect(pairs).toHaveLength(8);
    expect(pairs).toContainEqual({
      provider: "SANDBOX",
      anchor_domain: null,
      direction: "OFF",
      asset: "XLM",
      fiat_currency: "EUR",
      sell_asset: "stellar:native",
      buy_asset: "iso4217:EUR",
      quote_id_supported: true,
      note: null,
    });
    const now = at("2026-12-05T10:00:00Z");
    for (const p of pairs) {
      const q = sandboxQuote({ direction: p.direction, asset: resolveAsset(p.asset), fiatCurrency: p.fiat_currency, sellAmount: "100", type: "firm" }, now);
      expect([q.sell_asset, q.buy_asset]).toEqual([p.sell_asset, p.buy_asset]);
    }
  });
});
