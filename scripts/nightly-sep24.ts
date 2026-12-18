/**
 * Nightly testnet run: one complete SEP-24 deposit through Rampart against
 * testanchor.stellar.org, ending with its receipt on Stellar testnet.
 *
 *   DATABASE_URL=... ENCRYPTION_KEY=... RECEIPTS_CONTRACT_ID=C... RECEIPTS_ATTESTER_SECRET=S... \
 *     pnpm run nightly:sep24
 *
 * It runs the real service in-process against a migrated database, and:
 *
 *   1. makes a fresh wallet with Friendbot and a USDC trustline;
 *   2. creates a live ANCHOR session with the SDK, which gets the anchor's SEP-10 challenge;
 *   3. signs the challenge as the wallet, which opens the anchor's interactive deposit;
 *   4. fills in the anchor's form the way its reference UI does (amount, name, email);
 *   5. runs reconciler passes until the anchor has sent the USDC, Rampart has
 *      confirmed it on Horizon, and the receipt is in the ramp-receipts contract;
 *   6. reads the receipt back from the contract and Horizon with the public
 *      verifier (src/stellar/receipt-verify.ts) and requires "verified".
 *
 * It writes a JSON report (NIGHTLY_REPORT, default nightly-report.json) and, in
 * GitHub Actions, a job summary. Exit status 1 when any step fails, so a change
 * at the anchor or a provider shows up as a failed nightly run, not a user report.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { Rampart, type RampSession } from "../packages/sdk/src/index";
import { buildServer } from "../src/app";
import { config } from "../src/config";
import { reconcileOnce } from "../src/engine/reconciler";
import { encrypt } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { newApiKey } from "../src/lib/keys";
import { receiptNetwork } from "../src/stellar/receipt-codec";
import { ReceiptReader } from "../src/stellar/receipt-reader";
import { verifyReceipt } from "../src/stellar/receipt-verify";
import { usdc } from "../src/stellar/network";

const ANCHOR = process.env.NIGHTLY_ANCHOR_DOMAIN ?? "testanchor.stellar.org";
/** The anchor's reference business server, which its interactive UI posts the form to. */
const ANCHOR_FORM_SERVER = process.env.NIGHTLY_ANCHOR_FORM_SERVER ?? "https://anchor-reference-server-testanchor.stellar.org";
const AMOUNT = Number(process.env.NIGHTLY_AMOUNT ?? "5");
const DEADLINE_MS = Number(process.env.NIGHTLY_TIMEOUT_SECONDS ?? "420") * 1000;
const HORIZON = "https://horizon-testnet.stellar.org";

type Step = { step: string; ok: boolean; at: string; detail?: unknown };
const steps: Step[] = [];
const record = (step: string, ok: boolean, detail?: unknown) => {
  steps.push({ step, ok, at: new Date().toISOString(), detail });
  console.log(`${ok ? "✓" : "✗"} ${step}${detail !== undefined ? ` ${JSON.stringify(detail)}` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function friendbot(account: string) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${account}`, { headers: { "User-Agent": "rampart-nightly" } });
  if (!res.ok) throw new Error(`Friendbot could not fund ${account} (HTTP ${res.status})`);
}

async function trustUsdc(wallet: Keypair) {
  const horizon = new Horizon.Server(HORIZON);
  const account = await horizon.loadAccount(wallet.publicKey());
  const { code, issuer } = usdc();
  if (!issuer) throw new Error("No USDC issuer is configured for testnet.");
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset: new Asset(code, issuer) }))
    .setTimeout(120)
    .build();
  tx.sign(wallet);
  return (await horizon.submitTransaction(tx)).hash;
}

/** What the anchor's reference UI does when the user submits its form: start, then submit the fields. */
async function fillAnchorForm(interactiveUrl: string) {
  const url = new URL(interactiveUrl);
  const token = url.searchParams.get("token");
  if (!token) throw new Error(`The interactive URL has no token: ${url.origin}${url.pathname}`);
  // /start exchanges the URL's token for a form session, which /submit takes.
  const start = await fetch(`${ANCHOR_FORM_SERVER}/start`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  if (!start.ok) throw new Error(`The anchor's form server refused /start (HTTP ${start.status})`);
  const { sessionId } = (await start.json()) as { sessionId?: string };
  if (!sessionId) throw new Error("The anchor's form server gave no session from /start.");
  const headers = { Authorization: `Bearer ${sessionId}`, "Content-Type": "application/json" };
  const body = { amount: String(AMOUNT), name: "Rampart", surname: "Nightly", email: "nightly@rampart.invalid" };
  const submit = await fetch(`${ANCHOR_FORM_SERVER}/submit`, { method: "POST", headers, body: JSON.stringify(body) });
  if (!submit.ok) throw new Error(`The anchor's form server refused /submit (HTTP ${submit.status}): ${(await submit.text()).slice(0, 200)}`);
}

async function main(): Promise<number> {
  const cfg = config();
  if (cfg.STELLAR_NETWORK !== "TESTNET") throw new Error("The nightly run is testnet-only.");
  if (!cfg.RECEIPTS_CONTRACT_ID || !cfg.RECEIPTS_ATTESTER_SECRET) throw new Error("Set RECEIPTS_CONTRACT_ID and RECEIPTS_ATTESTER_SECRET.");
  const started = Date.now();
  const app = buildServer();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as { port: number };
  let session: RampSession | null = null;
  try {
    const live = newApiKey("LIVE");
    const project = await db().project.create({
      data: { name: `Nightly SEP-24 ${new Date().toISOString().slice(0, 10)}`, webhookSecretEnc: encrypt("whsec_nightly"), apiKeys: { create: [{ mode: "LIVE", keyHash: live.hash, prefix: live.prefix }] } },
    });
    const ramp = new Rampart(live.key, { baseUrl: `http://127.0.0.1:${port}`, maxRetries: 1 });

    const wallet = Keypair.random();
    await friendbot(wallet.publicKey());
    const trustTx = await trustUsdc(wallet);
    record("wallet funded with Friendbot and USDC trustline added", true, { wallet: wallet.publicKey(), trustline_tx: trustTx });

    session = await ramp.sessions.create({
      direction: "ON",
      provider: "ANCHOR",
      anchor_domain: ANCHOR,
      wallet_address: wallet.publicKey(),
      asset: "USDC",
      fiat_currency: "USD",
      fiat_amount: AMOUNT,
      external_reference: `nightly-${Date.now()}`,
    });
    const challenge = session.next_action as { type: string; xdr: string; network_passphrase: string };
    record("live ANCHOR session created; the anchor issued a SEP-10 challenge", challenge.type === "sign_sep10_challenge", { session: session.id, project: project.id });

    const tx = TransactionBuilder.fromXDR(challenge.xdr, challenge.network_passphrase) as Transaction;
    tx.sign(wallet);
    session = await ramp.sessions.submitAnchorAuth(session.id, tx.toXDR());
    const open = session.next_action as { type: string; url?: string };
    if (open.type !== "open_url" || !open.url) throw new Error(`Expected the interactive deposit to open, got ${open.type}`);
    record("wallet signed the challenge; the anchor opened its SEP-24 interactive deposit", true, { provider_status: session.provider_status });

    await fillAnchorForm(open.url);
    record("anchor's deposit form submitted", true, { amount: AMOUNT });

    // Reconciler passes: poll the anchor, verify on Horizon, record the receipt.
    let row = await db().rampSession.findUniqueOrThrow({ where: { id: session.id } });
    while (Date.now() - started < DEADLINE_MS && !(row.status === "COMPLETED" && row.onchainVerified === true && row.receiptTxHash)) {
      if (["FAILED", "EXPIRED", "REFUNDED"].includes(row.status) || row.onchainVerified === false || row.receiptError) break;
      await reconcileOnce(new Date(), (msg, err) => console.error(`[reconciler] ${msg}`, err ?? ""));
      await sleep(5000);
      row = await db().rampSession.findUniqueOrThrow({ where: { id: session.id } });
    }
    session = await ramp.sessions.retrieve(session.id);
    record("anchor delivered the USDC and Rampart confirmed it on Horizon", row.status === "COMPLETED" && row.onchainVerified === true, {
      status: row.status, provider_status: row.providerStatus, stellar_tx: row.stellarTxHash, crypto_amount: row.cryptoAmount?.toString(), onchain_verified: row.onchainVerified,
    });
    record("receipt recorded in the ramp-receipts contract", Boolean(row.receiptTxHash), { receipt_tx: row.receiptTxHash, receipt_error: row.receiptError, contract: cfg.RECEIPTS_CONTRACT_ID });

    if (row.receiptTxHash) {
      const reader = new ReceiptReader({ network: receiptNetwork("TESTNET"), contractId: cfg.RECEIPTS_CONTRACT_ID });
      const v = await verifyReceipt(reader, row.id, { wallet: wallet.publicKey(), direction: "ON", txHash: row.stellarTxHash ?? undefined, status: "DELIVERED" });
      record("receipt verified independently from the contract and Horizon", v.status === "verified", {
        status: v.status, reason: v.reason, receipt_id: v.receiptId, failed_checks: v.checks.filter((c) => c.ok === false).map((c) => c.id),
      });
    }
  } catch (e) {
    record("run failed", false, { error: (e as Error).message });
  } finally {
    await app.close();
  }

  const ok = steps.length > 0 && steps.every((s) => s.ok);
  const report = {
    ok,
    anchor: ANCHOR,
    network: "TESTNET",
    receipts_contract: cfg.RECEIPTS_CONTRACT_ID,
    session_id: session?.id ?? null,
    seconds: Math.round((Date.now() - started) / 1000),
    links: session?.stellar_tx_hash
      ? { delivery: `https://stellar.expert/explorer/testnet/tx/${session.stellar_tx_hash}`, receipt: session.receipt ? `https://stellar.expert/explorer/testnet/tx/${session.receipt.tx_hash}` : null }
      : null,
    steps,
  };
  writeFileSync(process.env.NIGHTLY_REPORT ?? "nightly-report.json", `${JSON.stringify(report, null, 2)}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      `## Nightly SEP-24 deposit on testnet: ${ok ? "passed" : "FAILED"}`,
      "",
      `Anchor \`${ANCHOR}\` · receipts contract \`${cfg.RECEIPTS_CONTRACT_ID}\` · ${report.seconds}s`,
      "",
      "| Step | Result |",
      "|---|---|",
      ...steps.map((s) => `| ${s.step} | ${s.ok ? "✅" : "❌"} |`),
      "",
      report.links ? `Delivery: ${report.links.delivery}${report.links.receipt ? `  \nReceipt: ${report.links.receipt}` : ""}` : "",
    ];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
  }
  return ok ? 0 : 1;
}

main()
  .then(async (code) => {
    await db().$disconnect();
    process.exit(code);
  })
  .catch(async (e) => {
    console.error(e);
    await db().$disconnect();
    process.exit(1);
  });
