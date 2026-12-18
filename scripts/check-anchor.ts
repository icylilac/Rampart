/**
 * Does an anchor support what the ramp needs?
 *
 *   pnpm run anchor:check <home-domain> [amount]
 *
 * Reads the anchor's stellar.toml (SEP-1), confirms SEP-10 and SEP-24
 * endpoints, and lists the deposit/withdraw assets from SEP-24 /info. If the
 * anchor publishes a SEP-38 quote server, lists the assets it quotes, the
 * pairs whose quote_id Rampart can pass into SEP-24 and SEP-6 (deposit-exchange
 * and withdraw-exchange), and an indicative price
 * for depositing `amount` (default 10) of fiat for USDC. If it publishes a
 * SEP-31 direct payment server, lists what it pays out cross-border.
 */
import { stellarAssetId } from "../src/domain/quote";
import { AnchorProvider } from "../src/providers/anchor";
import { fromSep38Price, Sep38Client } from "../src/providers/sep38";
import { usdc } from "../src/stellar/network";

async function main() {
  const domain = process.argv[2];
  if (!domain) {
    console.error("Usage: pnpm run anchor:check <home-domain> [amount]");
    process.exit(2);
  }
  // The allowlist guards the running service; this CLI checks whatever it is given.
  process.env.ANCHOR_DOMAINS = [process.env.ANCHOR_DOMAINS, domain].filter(Boolean).join(",");

  const provider = new AnchorProvider();
  const anchor = await provider.discover(domain);
  console.log(`Anchor:          ${anchor.domain}`);
  console.log(`SEP-10 auth:     ${anchor.webAuthEndpoint}`);
  console.log(`SEP-10 signer:   ${anchor.signingKey}`);
  console.log(`SEP-24 server:   ${anchor.transferServer}`);

  const res = await fetch(`${anchor.transferServer}/info`);
  if (!res.ok) throw new Error(`SEP-24 /info returned HTTP ${res.status}`);
  const info = (await res.json()) as Record<string, Record<string, { enabled?: boolean; min_amount?: number; max_amount?: number }>>;
  for (const kind of ["deposit", "withdraw"] as const) {
    const assets = Object.entries(info[kind] ?? {}).filter(([, a]) => a.enabled);
    const list = assets.map(([code, a]) => `${code}${a.min_amount !== undefined ? ` (${a.min_amount}–${a.max_amount ?? "∞"})` : ""}`);
    console.log(`${kind.padEnd(16)} ${list.join(", ") || "none"}`);
  }

  // SEP-6: the non-interactive endpoints, including the exchange ones that take a SEP-38 quote.
  if (anchor.sep6Server) {
    console.log(`SEP-6 server:    ${anchor.sep6Server}`);
    const sep6 = await provider.sep6Info(anchor);
    for (const kind of ["deposit", "withdraw", "deposit-exchange", "withdraw-exchange"] as const) {
      const assets = Object.entries(sep6?.[kind] ?? {}).filter(([, a]) => a.enabled).map(([code]) => code);
      console.log(`  ${kind.padEnd(18)} ${assets.join(", ") || "none"}`);
    }
  } else {
    console.log("SEP-6:           none (no TRANSFER_SERVER in stellar.toml)");
  }

  // SEP-31: cross-border payouts, with limits and the KYC each party needs.
  if (anchor.sep31Server && anchor.kycServer) {
    console.log(`SEP-31 server:   ${anchor.sep31Server}`);
    const corridors = await provider.payoutCorridors(anchor.domain);
    // testanchor.stellar.org answers {"receive":{}} without a SEP-10 token, so an empty list isn't proof of none.
    if (!corridors.length) console.log("  payout         none listed publicly (an anchor may list them only to signed-in senders)");
    for (const c of corridors) {
      const limits = c.min_amount !== null || c.max_amount !== null ? ` ${c.min_amount ?? 0}–${c.max_amount ?? "∞"}` : "";
      const kyc = `sender ${c.sender_types.join("/") || "none"}, receiver ${c.receiver_types.join("/") || "none"}`;
      console.log(`  payout         ${c.asset}${limits}${c.enabled ? "" : " (off)"}: ${kyc}${c.quotes_supported ? ", quotes" : ""}${c.fiat_currencies ? ` → ${c.fiat_currencies.join(", ")}` : ""}`);
    }
  } else {
    console.log("SEP-31 payouts:  none (no DIRECT_PAYMENT_SERVER and KYC_SERVER in stellar.toml)");
  }

  // SEP-38: the assets it quotes, and an indicative price for a USD → USDC deposit.
  if (!anchor.quoteServer) {
    console.log("SEP-38 quotes:   none (no ANCHOR_QUOTE_SERVER in stellar.toml)");
    return;
  }
  console.log(`SEP-38 server:   ${anchor.quoteServer}`);
  const quotes = new Sep38Client(anchor.quoteServer);
  const quoteInfo = await quotes.info();
  for (const a of quoteInfo.assets) {
    const methods = [...(a.sell_delivery_methods ?? []), ...(a.buy_delivery_methods ?? [])].map((m) => m.name);
    const extra = [a.country_codes?.length ? `countries ${a.country_codes.join("/")}` : "", methods.length ? `via ${[...new Set(methods)].join("/")}` : ""].filter(Boolean);
    console.log(`  quotes         ${a.asset}${extra.length ? ` (${extra.join(", ")})` : ""}`);
  }
  // The pairs Rampart can ramp with this anchor, and whether a selected quote's id reaches SEP-24.
  for (const p of await provider.quotePairs(anchor.domain)) {
    const pair = `${p.direction === "ON" ? "deposit " : "withdraw"} ${p.asset}/${p.fiat_currency}`;
    console.log(`  quote_id       ${pair.padEnd(18)} ${p.quote_id_supported ? "passed to SEP-24" : `not passed: ${p.note}`}`);
    if (p.sep6) console.log(`                 ${"".padEnd(18)} ${p.sep6.quote_id_supported ? "passed to SEP-6" : `SEP-6: ${p.sep6.note}`}`);
  }
  const fiat = quoteInfo.assets.find((a) => a.asset === "iso4217:USD")?.asset ?? quoteInfo.assets.find((a) => a.asset.startsWith("iso4217:"))?.asset;
  const usdcId = stellarAssetId(usdc());
  const stellar = quoteInfo.assets.find((a) => a.asset === usdcId)?.asset ?? quoteInfo.assets.find((a) => a.asset.startsWith("stellar:"))?.asset;
  if (!fiat || !stellar) return;
  const amount = process.argv[3] ?? "10";
  const req = { sell_asset: fiat, buy_asset: stellar, sell_amount: amount, context: "sep6" as const };
  const q = fromSep38Price(await quotes.price(req), req, anchor.domain);
  console.log(`Indicative:      ${q.sell_amount} ${fiat} → ${q.buy_amount} ${stellar}`);
  console.log(`                 price ${q.price}, total price ${q.total_price ?? "n/a"}, fee ${q.fee ? `${q.fee.total} ${q.fee.asset}` : "n/a"}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
