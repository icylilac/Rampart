# @rampart/sdk

SDK for [Rampart](../../README.md): non-custodial on/off-ramps for Stellar.

Its main parts:

| Import | Runs on | Authenticates with | Use it to |
|---|---|---|---|
| `@rampart/sdk` | Your server | Project API key (`rk_live_…` / `rk_test_…`) | Create and read sessions, pre-flight wallets, verify webhooks, drive the sandbox |
| `@rampart/sdk/browser` | The browser | The session's `client_secret` (`rcs_…`) | Follow one session and do each `next_action`: open the provider page, mount Stripe's widget, have the wallet sign |
| `@rampart/sdk/receipts` | Server or browser | Nothing | Verify a receipt against the contract and Stellar: verified, mismatched, not found or temporarily unavailable ([below](#verifying-a-receipt)) |

Your API key never reaches the browser. The client secret only opens its own session.

No runtime dependencies (`/receipts` and `/sponsor` need the `@stellar/stellar-sdk` peer). Node 18+ on the server; any modern browser.

## Server

```ts
import { Rampart } from "@rampart/sdk";

const ramp = new Rampart(process.env.RAMPART_KEY!, { baseUrl: "https://ramp.example.com" });

// Is the wallet ready? Returns unsigned fix-up XDR (e.g. a missing USDC trustline).
const pf = await ramp.preflight({ wallet_address, asset: "USDC", direction: "ON", crypto_amount: 50 });

const session = await ramp.sessions.create({
  direction: "ON",
  provider: "STRIPE",            // or MOONPAY / ANCHOR (+ anchor_domain)
  wallet_address,
  asset: "USDC",
  fiat_amount: 50,
  fiat_currency: "USD",
  external_reference: order.id,  // idempotent: safe to retry
});

// Hand these two values to your frontend:
res.json({ sessionId: session.id, clientSecret: session.client_secret });
```

Other calls: `sessions.retrieve(id)`, `sessions.list({ status, limit })`, `sessions.listAll()` (async iterator over every page), `sessions.events(id)` (status history), `sessions.refresh(id)`, `sessions.waitFor(id)`, `sessions.submitAnchorAuth(id, xdr)`, `sessions.submitTransaction(id, xdr)`, `providers()`.

Errors are `RampartError` with the API's `code` (`preflight_failed`, `idempotency_conflict`, `invalid_wallet`, …), `status` and `details`.

### Webhooks

Rampart POSTs a `ramp_session.updated` event whenever a session changes, signed with your project's webhook secret. A `ramp_session.stuck` event comes when a ramp stays in one state too long (once per stuck spell, with why and what to do). The dashboard can also send a `webhook.test` event to check your endpoint. Verify events against the **raw** body, and check `type`:

```ts
import express from "express";
import { Rampart, RampartSignatureError } from "@rampart/sdk";

app.post("/hooks/ramp", express.raw({ type: "application/json" }), (req, res) => {
  try {
    const event = Rampart.webhooks.constructEvent(req.body, req.header("Rampart-Signature"), process.env.RAMPART_WEBHOOK_SECRET!);
    if (event.type === "ramp_session.updated") {
      const session = event.data.object;
      if (session.status === "COMPLETED" && session.onchain_verified) fulfil(session.external_reference);
    }
    if (event.type === "ramp_session.stuck" && event.data.stuck.severity === "high") {
      page(`Ramp ${event.data.object.id}: ${event.data.stuck.title}. ${event.data.stuck.advice}`);
    }
    res.sendStatus(200);
  } catch (e) {
    res.sendStatus(e instanceof RampartSignatureError ? 400 : 500);
  }
});
```

An event can reach you more than once: a retry, or a resend from the dashboard. It keeps its `id` (also in the `Rampart-Event-Id` header) and the session as it was at the time, so skip ids you have already handled, and call `sessions.retrieve(id)` if you need the session as it is now.

Treat a session as delivered only when `onchain_verified` is `true`: Rampart checks the delivery on Stellar instead of trusting the provider's "completed".

### Metrics

`ramp.metrics()` returns your project's counters for the key's mode: ramps by status and provider, ramps stuck right now, stuck alerts raised and webhook deliveries. Prometheus can scrape the same numbers as text from `GET /v1/metrics` with the API key as a bearer token.

### Verifying a receipt

Each live delivery gets a receipt in Rampart's on-chain receipts contract
(`session.receipt`). `@rampart/sdk/receipts` checks one without trusting
Rampart: it reads the receipt from the contract over Soroban RPC and the
delivery from Horizon, with no API key. It needs `@stellar/stellar-sdk` 17 and
runs in Node 18+ or a browser.

```ts
import { verifyReceipt, receiptPageUrl } from "@rampart/sdk/receipts";

const result = await verifyReceipt(session.receipt.receipt_id, {
  contractId: session.receipt.contract_id,
  // Optional: what you showed the user; any difference is a mismatch.
  expected: { wallet: session.wallet_address, amount: session.crypto_amount ?? undefined },
});

result.status;                // "verified" | "mismatched" | "not_found" | "temporarily_unavailable"
result.reason;                // one sentence: why
result.checks;                // [{ id, ok, label, detail }, ...]
result.links.deliveryTx;      // the delivery on Stellar Expert
receiptPageUrl(result.id);    // https://rampartpay.xyz/r/<id>: the same check, for anyone
```

An RPC or Horizon outage returns `temporarily_unavailable` instead of throwing.
It also accepts a session id or a delivery transaction hash. Options: `network`
(`TESTNET` by default), `rpcUrl`, `horizonUrl`, `fetch`. See
[Verifying a receipt](../../docs/verify-receipts.md).

### Sponsored onboarding (testnet)

A wallet that doesn't exist yet can still receive a SEP-24 USDC deposit: your
sponsor account pays the reserves for its account and trustline (1.5 XLM).
Rampart prepares the transaction; you check it and sign it with your sponsor
key, which never leaves your server. `@rampart/sdk/sponsor` needs
`@stellar/stellar-sdk` 17.

```ts
import { signSponsoredOnboarding } from "@rampart/sdk/sponsor";

const session = await ramp.sessions.create({
  direction: "ON", provider: "ANCHOR", anchor_domain: "testanchor.stellar.org",
  wallet_address, crypto_amount: 10, sponsored_onboarding: true,
});
const { sponsorship } = await ramp.preflight({
  wallet_address,
  sponsor: { session_id: session.id, customer_ip: req.ip },
});

if (sponsorship) {
  const walletSigned = await signInTheBrowser(sponsorship.xdr);   // the wallet signs first
  // Throws RampartSponsorshipError, and signs nothing, unless it is exactly the
  // onboarding for this wallet: no extra operations, sources, assets, fees.
  const signed = signSponsoredOnboarding(walletSigned, process.env.SPONSOR_SECRET!, {
    wallet: wallet_address,          // from your own records
    sequence: sponsorship.sequence,
    maxFeeStroops: 10_000,
  });
  await ramp.sponsorships.submit(sponsorship.id, signed);         // CONFIRMED
}
```

Limits per project (defaults; change them in the dashboard): one onboarding per
wallet ever, five requests per IP an hour, twenty onboardings a UTC day (30 XLM
of reserves), 10,000 stroops of fees per transaction. Refusals come back as
`RampartError` with `sponsorship_wallet_limit`, `sponsorship_ip_limit`,
`sponsorship_daily_limit`, `fee_above_ceiling` or `session_not_eligible`.

### Quotes

Show the user what they'll pay and get, then hold the session to it. Live
keys get quotes from SEP-38 anchors (such as testanchor.stellar.org); test
keys get the sandbox's, which are deterministic. Every quote has the same
shape: `provider`, `type` (`indicative` or `firm`), `sell_asset` and
`buy_asset` as SEP-38 ids (`iso4217:USD`, `stellar:USDC:G...`), the amounts,
`price`, `total_price`, `fee`, and for firm quotes `expires_at` and
`provider_quote_id`. Fields a provider doesn't supply are `null`.

Before creating a session, `quotes.pairs()` says what can be quoted and
whether a quote for each pair reaches the provider's flow:

```ts
const { data: pairs } = await ramp.quotes.pairs();   // or { anchor_domain: "testanchor.stellar.org" }
pairs.find((p) => p.direction === "ON" && p.asset === "USDC" && p.fiat_currency === "USD");
// { provider: "ANCHOR", anchor_domain: "testanchor.stellar.org", sell_asset: "iso4217:USD",
//   buy_asset: "stellar:USDC:G...", quote_id_supported: true, note: null, ... }
```

```ts
import { pickQuote, quoteProblems, selectBestQuote } from "@rampart/sdk";

const session = await ramp.sessions.create({
  direction: "ON", provider: "ANCHOR", anchor_domain: "testanchor.stellar.org",
  wallet_address, fiat_currency: "USD", fiat_amount: 10,
});

const { data, errors } = await ramp.quotes.list({ session_id: session.id });
const best = pickQuote(data, { session });          // most bought per unit sold, among those that fit
if (best) await ramp.sessions.selectQuote(session.id, best);   // send it exactly as received

// Or in one call; throws no_usable_quote, with each quote's problems, if none fits.
await selectBestQuote(ramp, session);

quoteProblems(data[0], { session });  // e.g. ["its fiat amount is 12, the session's 10"]
```

Rampart refuses a quote that was altered (`quote_altered`), has expired
(`quote_expired`), belongs to another project or session
(`quote_wrong_project`, `quote_wrong_session`, `quote_already_bound`), or
doesn't fit the session (`quote_provider_mismatch`, `quote_asset_mismatch`,
`quote_amount_mismatch`). `quoteProblems` catches all but the first before
you ask.

When the wallet signs in to the anchor, Rampart gets a firm quote for the
selected one, reads it back from the anchor to confirm it, and passes its
`quote_id` into the SEP-24 flow, if the anchor takes it. The session says
what happened:

```ts
const authed = await ramp.sessions.submitAnchorAuth(session.id, signedChallenge);
authed.quote;                       // { type: "firm", status: "USED", sep24_quote_id: "…", note: null }
await ramp.sessions.quote(session.id);   // the firm quote, its expiry, and the quote as selected
```

When no `quote_id` could be passed, `sep24_quote_id` is `null` and `note`
says why; the deposit or withdrawal starts without it.

### Cross-border payouts (SEP-31)

A SEP-31 payout sends from the wallet to someone else, paid in their currency
by a receiving anchor. List what each anchor pays out, then create the
session as an off-ramp with `anchor_flow: "sep31"`:

```ts
const { data: corridors } = await ramp.payouts.corridors({ anchor_domain: "anchor.example" });
// [{ asset: "USDC", min_amount: 1, max_amount: 10000, sender_types: ["sep31-sender"], receiver_types: ["sep31-receiver"], fiat_currencies: ["BRL"], ... }]

const session = await ramp.sessions.create({
  direction: "OFF", provider: "ANCHOR", anchor_domain: "anchor.example", anchor_flow: "sep31",
  wallet_address, crypto_amount: 50, fiat_currency: "BRL",
});
```

After the wallet signs in, `next_action` is `provide_parties` when the anchor
still needs the sender or the receiver: `parties` lists each role, its
SEP-12 customer type and the SEP-9 fields it asks for. Send them, together
or one at a time:

```ts
await ramp.sessions.provideParties(session.id, {
  sender: { first_name: "Ada", last_name: "Lovelace" },
  receiver: { first_name: "Grace", last_name: "Hopper", bank_account_number: "…" },
});
```

Rampart passes the fields to the anchor and keeps only its customer ids, in
`session.payout` (`sender_id`, `receiver_id`). Pass them on the next payout to
skip the forms. Then the session asks for `sign_payment`, like any off-ramp.

## Browser

```ts
import { RampRunner, stellarWalletsKitSigner } from "@rampart/sdk/browser";
import { StellarWalletsKit } from "@creit.tech/stellar-wallets-kit";

const runner = new RampRunner({
  sessionId,
  clientSecret,
  baseUrl: "https://ramp.example.com",
  signTransaction: stellarWalletsKitSigner(StellarWalletsKit, walletAddress), // needed for off-ramps and anchors
  stripe: { publishableKey: "pk_test_…", element: "#onramp" },              // needed for Stripe on-ramps
  onUpdate: (s) => render(s.status, s.next_action),
});

const final = await runner.start(); // resolves at COMPLETED, FAILED, EXPIRED or REFUNDED
```

| `next_action` | What the runner does |
|---|---|
| `open_url` | Opens the provider or anchor page in a popup (or your `openUrl`) |
| `stripe_onramp` | Loads Stripe's onramp scripts and mounts the widget in `stripe.element` |
| `sign_sep10_challenge` | Wallet signs the anchor's challenge; submitted to the session |
| `sign_payment` | Wallet signs the exact off-ramp payment (destination, amount, memo); submitted |
| `deposit_instructions` · `provide_customer_info` · `provide_parties` | Nothing: they need your UI (bank details, KYC forms). Show them in `onUpdate` and keep the runner going; for SEP-31, send the form with `runner.provideParties({ sender, receiver })` |
| `none` | Waits for the next status |

Pass `onAction(action, session)` to handle any action yourself (return `true`). Browsers block popups that aren't started by a click, so for `open_url` you may prefer to render a button in `openUrl`. If the user declines to sign, `start()` rejects; call it again to retry.

## Test mode

Use an `rk_test_` key and every session runs on the **sandbox**: no cards, no KYC, nothing on-chain. Pick a scenario to test how your integration handles each failure:

```ts
const s = await ramp.sessions.create({ direction: "OFF", wallet_address, crypto_amount: 10, sandbox_scenario: "late_webhook" });
await ramp.sandbox.runToEnd(s.id);       // skip the waiting
```

| `sandbox_scenario` | What happens |
|---|---|
| `success` (default) | Every step succeeds; webhooks on time |
| `missing_webhooks` | No webhooks; polling finds every step |
| `out_of_order_webhooks` | Webhooks arrive newest-first; stale ones are ignored |
| `late_webhook` | A stale PROCESSING webhook after completion; ignored |
| `completed_not_delivered` | Provider says COMPLETED, nothing arrives: `onchain_verified: false` |
| `kyc_rejected` | Ends FAILED |
| `expired` | Ends EXPIRED |
| `refunded` | COMPLETED, then REFUNDED |

Off-ramps pause at `AWAITING_PAYMENT` until the wallet signs the payment (the sandbox checks it exactly like an anchor would, but never submits it), so `runToEnd` returns `reason: "waiting_for_payment"` there.
