import type { SessionStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { noOutcomes, outcomeOf } from "../src/domain/outcome";
import { overview, period } from "../src/engine/operator/overview";
import { ago, operator } from "./operator-fixture";

describe("overview", () => {
  it("counts in the database exactly as outcomeOf does, for every status", async () => {
    const { project, ramp } = await operator();
    const expected = noOutcomes();
    const statuses: SessionStatus[] = ["CREATED", "AWAITING_USER", "AWAITING_PAYMENT", "PROCESSING", "COMPLETED", "FAILED", "EXPIRED", "REFUNDED"];
    for (const status of statuses) {
      for (const onchainVerified of [null, true, false]) {
        await ramp({ status, onchainVerified });
        expected[outcomeOf({ status, onchainVerified })]++;
      }
    }
    const o = await overview({ projectId: project.id, livemode: true }, 7);
    expect(o.outcomes).toEqual(expected);
    expect(o.total).toBe(24);
    expect(o.successRate).toBeCloseTo(2 / 9);
  });

  it("reports rates, providers, speed, failures and volume, one mode at a time", async () => {
    const { get, ramp } = await operator();
    const created = ago(5000);
    const took = (s: number) => ({ createdAt: created, completedAt: new Date(created.getTime() + s * 1000), onchainVerified: true });
    await ramp(took(60));
    await ramp(took(120));
    await ramp({ ...took(600), provider: "MOONPAY" });
    await ramp({ status: "FAILED", failureReason: "Rejected by Stripe (KYC, sanctions or fraud checks)." });
    await ramp({ status: "FAILED", provider: "ANCHOR", providerStatus: "too_small", failureReason: "Anchor reported too_small." });
    await ramp({ status: "FAILED", failureReason: "Identity verification failed" });
    await ramp({ status: "EXPIRED" });
    await ramp({ livemode: false, provider: "SANDBOX" });

    const o = (await get("/overview?mode=live&days=7")).json();
    expect(o).toMatchObject({
      total: 7,
      outcomes: { delivered: 3, failed: 3, abandoned: 1, open: 0 },
      success_rate: 0.5,
      previous: { total: 0, success_rate: null },
      delivery_seconds: { median: 120 },
      volume: [{ asset: "USDC", count: 3 }],
    });
    expect(Number(o.volume[0].amount)).toBe(30);
    expect(o.providers[0]).toMatchObject({ provider: "STRIPE", total: 5, success_rate: 0.5, median_seconds: 90 });
    expect(o.providers.find((p: { provider: string }) => p.provider === "ANCHOR")).toMatchObject({ success_rate: 0, median_seconds: null });
    expect(o.failures.map((f: { kind: string; count: number }) => [f.kind, f.count])).toEqual([
      ["identity", 2],
      ["amount", 1],
    ]);
    expect(o.daily).toHaveLength(7);
    expect((await get("/overview?mode=test")).json()).toMatchObject({ total: 1, success_rate: 1 });
  });

  it("compares with the days just before, and leaves out older ones", async () => {
    const { project, ramp } = await operator();
    const now = new Date("2026-12-16T15:00:00Z");
    await ramp({ createdAt: new Date("2026-12-10T00:00:00Z") });
    await ramp({ createdAt: new Date("2026-12-09T23:59:59Z"), status: "FAILED" });
    await ramp({ createdAt: new Date("2026-12-02T23:59:59Z"), status: "FAILED" });
    const o = await overview({ projectId: project.id, livemode: true }, 7, now);
    expect(o).toMatchObject({ total: 1, successRate: 1, previous: { total: 1, successRate: 0 } });
    expect(o.daily[0]).toMatchObject({ day: "2026-12-10", delivered: 1 });
    expect(o.daily.at(-1)?.day).toBe("2026-12-16");
  });

  it("is empty, not broken, for a new project", async () => {
    const { get } = await operator();
    expect((await get("/overview?mode=live")).json()).toMatchObject({ total: 0, success_rate: null, delivery_seconds: null, providers: [], failures: [], stuck: 0 });
  });

  it("takes 7, 30 or 90 days only", async () => {
    const { get } = await operator();
    expect((await get("/overview?days=90")).json().daily).toHaveLength(90);
    expect((await get("/overview?days=8")).statusCode).toBe(400);
    expect(period(1, new Date("2026-12-16T23:59:59Z")).days).toEqual(["2026-12-16"]);
  });
});
