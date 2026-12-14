// Copies the service's receipt code (src/stellar/receipt-*.ts) into the SDK,
// so `@rampart/sdk/receipts` checks receipts with the same code as the site's
// /r/<id> page, the receipts explorer and `pnpm run receipt:check`.
//
// The SDK builds only its own src/, and its NodeNext resolution wants ".js"
// on relative imports, so the copies get those. Run it after changing the
// originals; test/sdk-receipts-sync.test.ts fails while the copies differ.
//
//   node packages/sdk/scripts/sync-receipts.mjs          write the copies
//   node packages/sdk/scripts/sync-receipts.mjs --check  exit 1 if they're stale
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const FILES = ["receipt-codec", "receipt-reader", "receipt-verify"];

const from = (name) => new URL(`../../../src/stellar/${name}.ts`, import.meta.url);
const to = (name) => new URL(`../src/receipts/${name}.ts`, import.meta.url);

/** The SDK's copy of one original. */
export function copyOf(name) {
  const source = readFileSync(from(name), "utf8").replace(/\r\n/g, "\n");
  const header = `// Generated from src/stellar/${name}.ts by packages/sdk/scripts/sync-receipts.mjs. Don't edit: change the original and run the script.\n`;
  return header + source.replace(/from "\.\/(receipt-[a-z]+)"/g, 'from "./$1.js"');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const check = process.argv.includes("--check");
  let stale = 0;
  for (const name of FILES) {
    const want = copyOf(name);
    let have = null;
    try {
      have = readFileSync(to(name), "utf8").replace(/\r\n/g, "\n");
    } catch {}
    if (have === want) continue;
    if (check) {
      console.error(`packages/sdk/src/receipts/${name}.ts is out of date: run node packages/sdk/scripts/sync-receipts.mjs`);
      stale++;
    } else {
      writeFileSync(to(name), want);
      console.log(`wrote packages/sdk/src/receipts/${name}.ts`);
    }
  }
  if (stale) process.exit(1);
}
