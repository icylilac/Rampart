import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `@rampart/sdk/receipts` must check receipts with the same code as the site
 * and `pnpm run receipt:check`. Its copies under packages/sdk/src/receipts
 * come from src/stellar by packages/sdk/scripts/sync-receipts.mjs; this fails
 * while they differ. Fix: node packages/sdk/scripts/sync-receipts.mjs
 */
describe("SDK receipt code", () => {
  it("matches the service's, file for file", async () => {
    const { FILES, copyOf } = (await import("../packages/sdk/scripts/sync-receipts.mjs")) as {
      FILES: string[];
      copyOf: (name: string) => string;
    };
    expect(FILES).toEqual(["receipt-codec", "receipt-reader", "receipt-verify"]);
    for (const name of FILES) {
      const copy = readFileSync(join(__dirname, "../packages/sdk/src/receipts", `${name}.ts`), "utf8").replace(/\r\n/g, "\n");
      expect(copy, `packages/sdk/src/receipts/${name}.ts is stale: run node packages/sdk/scripts/sync-receipts.mjs`).toBe(copyOf(name));
    }
  });
});
