import { describe, expect, it } from "vitest";
import { HorizonClient, type HorizonOperation } from "../src/stellar/horizon";
import { verifyDelivery } from "../src/stellar/verify";

const USDC = { code: "USDC", issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" };
const WALLET = "GBAO33AP7EPF2NMPZTAOJIOJHTB7QP53KCA4PSH3C3K72JH2IF7AABNM";
const ANCHOR = "GABCKCYPAGDDQMSCTMSBO7C2L34NU3XXCW7LR4VVSWCCXMAJY3B4YCZP";
const TX = "b1a87024ee8342a30908a3903dbe59137a21b99ed695c981549666ee40cb9a3f";

/** Horizon with one successful transaction made of these operations. */
function horizon(ops: HorizonOperation[]) {
  return new HorizonClient("https://horizon.test", async (url) => {
    const body = url.endsWith("/operations?limit=200") ? { _embedded: { records: ops } } : { hash: TX, successful: true, ledger: 6313245 };
    return new Response(JSON.stringify(body), { status: 200 });
  });
}

/** As testanchor.stellar.org delivered a deposit on 2026-12-18: a USDC transfer through its Stellar Asset Contract. */
const sacTransfer = (over: Partial<NonNullable<HorizonOperation["asset_balance_changes"]>[number]> = {}): HorizonOperation => ({
  type: "invoke_host_function",
  transaction_successful: true,
  asset_balance_changes: [{ asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC.issuer, type: "transfer", from: ANCHOR, to: WALLET, amount: "4.5000000", ...over }],
});

describe("verifyDelivery", () => {
  it("accepts a delivery made through the asset's Stellar Asset Contract", async () => {
    expect(await verifyDelivery(horizon([sacTransfer()]), { txHash: TX, to: WALLET, asset: USDC, minAmount: 4.5 })).toMatchObject({
      verified: true, reason: "ok", deliveredAmount: "4.5000000", ledger: 6313245,
    });
  });

  it("refuses a contract transfer to someone else, of another asset, or a mint", async () => {
    for (const op of [sacTransfer({ to: ANCHOR }), sacTransfer({ asset_code: "SRT" }), sacTransfer({ type: "mint" })]) {
      expect((await verifyDelivery(horizon([op]), { txHash: TX, to: WALLET, asset: USDC })).reason).toBe("no_matching_payment");
    }
    expect((await verifyDelivery(horizon([sacTransfer({ amount: "1" })]), { txHash: TX, to: WALLET, asset: USDC, minAmount: 4.5 })).reason).toBe("amount_short");
  });

  it("still accepts payments and claimable balances", async () => {
    const payment: HorizonOperation = { type: "payment", to: WALLET, amount: "4.5", asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC.issuer };
    expect((await verifyDelivery(horizon([payment]), { txHash: TX, to: WALLET, asset: USDC })).verified).toBe(true);
    const claimable: HorizonOperation = { type: "create_claimable_balance", asset: `USDC:${USDC.issuer}`, amount: "4.5", claimants: [{ destination: WALLET }] };
    expect((await verifyDelivery(horizon([claimable]), { txHash: TX, to: WALLET, asset: USDC })).verified).toBe(true);
  });

  it("counts native XLM moved by a contract", async () => {
    const xlm = sacTransfer({ asset_type: "native", asset_code: undefined, asset_issuer: undefined, amount: "10" });
    expect((await verifyDelivery(horizon([xlm]), { txHash: TX, to: WALLET, asset: { code: "XLM", issuer: null } })).deliveredAmount).toBe("10.0000000");
  });
});
