import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The receipts explorer reads the chain with the same code as the service and
// `pnpm run receipt:check` (src/stellar/receipt-codec.ts and receipt-reader.ts).
const shared = fileURLToPath(new URL("../src/stellar", import.meta.url));

// Root base: the dashboard pages (/login, /dashboard) load the same assets as the landing page.
export default defineConfig({
  plugins: [react()],
  base: "/",
  resolve: {
    alias: { "@receipts": shared },
    // The shared files sit outside site/; their Stellar SDK import must come
    // from site/node_modules, which is the only one a site-only install has.
    dedupe: ["@stellar/stellar-sdk"],
  },
  server: { fs: { allow: [".", shared] } },
});
