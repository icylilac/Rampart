import { describe, expect, it } from "vitest";
import { ago, MINUTE, operator } from "./operator-fixture";

describe("finding ramps", () => {
  it("filters by outcome and provider", async () => {
    const { get, ramp } = await operator();
    const lost = await ramp({ onchainVerified: false });
    const fine = await ramp({ provider: "MOONPAY" });
    const ids = async (qs: string) => ((await get(`/sessions?mode=live&${qs}`)).json().data as { id: string }[]).map((s) => s.id);
    expect(await ids("outcome=failed")).toEqual([lost.id]);
    expect(await ids("outcome=delivered")).toEqual([fine.id]);
    expect(await ids("provider=MOONPAY")).toEqual([fine.id]);
    expect(await ids("provider=MOONPAY&outcome=failed")).toEqual([]);
    expect((await get("/sessions?outcome=nope")).statusCode).toBe(400);
  });

  it("finds a ramp by any id a user might send support", async () => {
    const { get, ramp } = await operator();
    const tx = "ab".repeat(32);
    const s = await ramp({ externalReference: "order-42", providerRef: "mp_9", stellarTxHash: tx });
    await ramp();
    for (const text of [s.id, s.walletAddress, tx.toUpperCase(), "order-42", "mp_9"]) {
      const found = (await get(`/sessions?mode=live&search=${encodeURIComponent(text)}`)).json().data;
      expect(found.map((r: { id: string }) => r.id), text).toEqual([s.id]);
    }
    expect((await get("/sessions?mode=live&search=order")).json().data).toEqual([]);
  });

  it("pages through a filtered list", async () => {
    const { get, ramp } = await operator();
    const all = [];
    for (let i = 0; i < 3; i++) all.push((await ramp({ status: "FAILED", createdAt: ago((3 - i) * MINUTE) })).id);
    await ramp();
    const first = (await get("/sessions?mode=live&outcome=failed&limit=2")).json();
    expect(first).toMatchObject({ has_more: true, data: [{ id: all[2] }, { id: all[1] }] });
    expect((await get(`/sessions?mode=live&outcome=failed&limit=2&starting_after=${all[1]}`)).json()).toMatchObject({ has_more: false, data: [{ id: all[0] }] });
  });
});
