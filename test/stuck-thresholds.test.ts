import { afterEach, describe, expect, it } from "vitest";
import { resetConfig } from "../src/config";
import { STUCK_AFTER_MS } from "../src/domain/stuck";
import { shortestOpenWait, stuckThresholds } from "../src/engine/stuck-thresholds";

describe("stuck thresholds from the environment", () => {
  const keys = ["STUCK_PROCESSING_MINUTES", "STUCK_AWAITING_PAYMENT_MINUTES"] as const;
  afterEach(() => {
    for (const k of keys) delete process.env[k];
    resetConfig();
  });

  it("defaults to the built-in limits", () => {
    resetConfig();
    expect(stuckThresholds()).toEqual(STUCK_AFTER_MS);
  });

  it("takes minutes per status, and leaves the rest alone", () => {
    process.env.STUCK_PROCESSING_MINUTES = "20";
    process.env.STUCK_AWAITING_PAYMENT_MINUTES = "90";
    resetConfig();
    const t = stuckThresholds();
    expect(t.processing).toBe(20 * 60_000);
    expect(t.payment).toBe(90 * 60_000);
    expect(t.processingAnchor).toBe(STUCK_AFTER_MS.processingAnchor);
    expect(shortestOpenWait(t)).toBe(20 * 60_000);
  });
});
