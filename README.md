<p align="center">
  <img src="site/public/icon.svg" width="88" alt="Rampart logo">
</p>

<h1 align="center">Rampart</h1>

<p align="center">
  <b>Reliable, non-custodial fiat on/off-ramps for Stellar.</b><br>
  One API over Stripe, MoonPay, Transak and SEP-24/SEP-6/SEP-31 anchors, including cross-border payouts, with every delivery verified on Stellar and recorded in a public contract.
</p>

<p align="center">
  <a href="#how-it-works">How it works</a> ·
  <a href="#the-receipts-contract">Receipts contract</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="docs/reference.md">Reference</a>
</p>

---

## The problem

Getting money into and out of a Stellar wallet should be simple, but ramps fail
in production in the same ways again and again:

- the wallet isn't funded or has no trustline, so the payment bounces;
- a webhook is lost and the session sits on "pending" forever;
- a provider says "completed", but the funds never arrived;
- every provider has its own API, statuses and edge cases.

Each project ends up rebuilding the same fragile glue code.

## What Rampart does

Rampart sits between your app and the ramp providers. Your app makes one call;
Rampart checks the wallet, runs the session with the right provider, follows it
to the end, verifies the result on Stellar and writes a public receipt.

| | |
|---|---|
| **One API** | Stripe Crypto Onramp, MoonPay, Transak and any SEP-24 or SEP-6 anchor behind one session API and one status lifecycle. |
| **Cross-border payouts** | SEP-31: the wallet pays a receiving anchor, which pays someone else in their currency. Sender and receiver KYC pass through to the anchor, and their ids can be reused on the next payout. |
| **Best route** | One quote call asks every anchor and card provider at once and ranks them by what the user actually gets. |
| **Checks before paying** | Pre-flight catches unfunded accounts and missing trustlines and returns the fix as a transaction to sign. |
| **Sponsored onboarding** | A project can pay a new wallet's account and trustline reserves, so users start with zero XLM. |
| **Quotes** | SEP-38 prices from anchors in one shape, bound to the session so they can't be swapped, expired or altered. |
| **Never stuck** | A reconciler polls providers, so a missed webhook can't strand a session. |
| **Verified deliveries** | Every "completed" is checked on Stellar: transaction, destination, asset, amount and memo. |
| **Public receipts** | Verified deliveries are recorded in a Soroban contract that anyone can check. |
| **Operations dashboard** | Success rates, why ramps fail, which ones are stuck and what to do, and a timeline of everything that happened to each. |
| **Stuck alerts and metrics** | A ramp left in one state too long sends a `ramp_session.stuck` webhook and an email, once per stuck spell, with limits you set per status. Counters for Prometheus at `/v1/metrics`. |
| **Nightly testnet run** | Every night a full SEP-24 deposit goes through testanchor.stellar.org, is checked on Horizon and gets its receipt on testnet, so anchor changes fail CI first. |
| **Webhook log** | Every webhook to your server with its payload and the answer it got. Resend one or all failed, or send a test event. |
| **Non-custodial** | Rampart never holds keys or funds. Wallets sign; Rampart builds and checks. |

## How it works

```mermaid
flowchart LR
  App["Your app"] -- "API key" --> R["Rampart"]
  R -- "pre-flight" --> W["User's wallet"]
  R --> P["Stripe · MoonPay · Transak · SEP-24 / SEP-6 / SEP-31 anchors"]
  P -- "webhooks + polling" --> R
  R -- "verify delivery" --> H["Stellar"]
  R -- "record receipt" --> C["ramp-receipts contract"]
  R -- "signed webhooks" --> App
```

1. **Create a session.** Your backend asks for an on- or off-ramp. Rampart checks
   the wallet first and, if needed, returns what to fix or sponsor.
2. **The user pays.** KYC and payment happen with the licensed provider; the SDK
   walks the user through each step. Before it starts, one call compares every
   route's price, and for anchors the chosen quote can be locked in.
3. **Rampart follows through.** It tracks the session until it ends, confirms the
   funds really landed on Stellar, records a receipt on-chain and notifies your
   backend.

## The receipts contract

Every delivery Rampart verifies is written to **`ramp-receipts`**, a Soroban
smart contract on Stellar. It turns "the provider says it's done" into a public,
permanent record that anyone can check without trusting Rampart.

| | |
|---|---|
| **Network** | Stellar testnet |
| **Contract** | [`CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT`](https://stellar.expert/explorer/testnet/contract/CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT) |
| **Source** | [`contracts/ramp-receipts`](contracts/README.md) (Rust, Soroban SDK) |
| **Holds funds?** | No. It only stores records and moves no money. |

**What a receipt says:** which wallet received or sent funds, the direction
(on/off-ramp), the provider, the asset, the amount Stellar actually saw, the
delivery transaction and when it was recorded.

**What the contract guarantees:**

- only attesters approved by the admin can write receipts;
- each receipt is written once and can't be edited;
- one Stellar transaction can back only one receipt, so a payment can't be claimed twice;
- a receipt can only move from `Delivered` to `Refunded`.

**Look one up in your browser:** the
[receipts explorer](https://rampartpay.xyz/receipts?q=44a12070-a5d7-4fa3-9a10-af8dc923c1fc)
finds receipts by wallet, session id, delivery transaction or receipt id. Your
browser reads them from the contract over Soroban RPC and confirms each
delivery on Horizon, with links to stellar.expert, so the page doesn't have to
be trusted either. (A contract can't list a wallet's receipts by itself, so
wallet searches gather leads from the contract's recent events and Rampart's
`GET /v1/receipts`, then keep only what the contract confirms.)

**Verify one:** `https://rampartpay.xyz/r/<id>` answers **verified**,
**mismatched**, **not found** or **temporarily unavailable** for a receipt id,
session id or delivery transaction, for anyone, signed in or not. Besides
reading the contract, it checks that the delivery moved the receipt's asset and
amount to the wallet, and links each record on Stellar Expert. Try the
[known testnet receipt](https://rampartpay.xyz/r/21f8bf4d3c7a6239f313b1861d5405b0078e6a5c8d4241ce1b3d32c2b7d046f0).
In code, `verifyReceipt` from `@rampart/sdk/receipts` gives the same answer. See
[Verifying a receipt](docs/verify-receipts.md).

**Or from a terminal:** no key or account needed.

```sh
pnpm run receipt:check CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT <session id | tx hash | receipt id | wallet>
```

This reads the receipt from the contract and confirms its transaction on Horizon.
Sessions and webhooks also carry the receipt (`contract_id`, `receipt_id`,
`tx_hash`), so your app can link straight to it, for example to
`https://rampartpay.xyz/r/<receipt id>`.

## Quick start

Requires Node.js 22.12+ and PostgreSQL 14+.

```sh
pnpm run setup          # .env, dependencies, Prisma client
pnpm run db:migrate
pnpm run dev            # API at http://localhost:8080
```

Create a project to get live and test API keys, from the dashboard
(`cd site && pnpm install && pnpm run dev`) or with
`pnpm run project:create --name "My app"`. Or run everything with
`docker compose up -d --build`.

```ts
import { Rampart } from "@rampart/sdk";

const ramp = new Rampart("rk_test_...", { baseUrl: "http://localhost:8080" });
const session = await ramp.sessions.create({
  direction: "ON",
  wallet_address: "G...",
  asset: "USDC",
  fiat_amount: 25,
});
```

`rk_test_` keys run on a sandbox that simulates real failures, so you can build
against Rampart without moving money.

## Providers

| Provider | On-ramp | Off-ramp | Assets |
|---|:-:|:-:|---|
| Stripe Crypto Onramp | ✓ | | USDC, XLM |
| MoonPay | ✓ | ✓ | USDC, XLM |
| Transak | ✓ | ✓ | USDC, XLM |
| SEP-24 anchors (with SEP-38 quotes) | ✓ | ✓ | Per anchor |
| SEP-6 anchors (no popup, SEP-12 KYC passed through, with SEP-38 quotes) | ✓ | ✓ | Per anchor |
| SEP-31 anchors (cross-border payouts to a receiver, with SEP-38 quotes) | | ✓ | Per anchor |

`GET /v1/quotes` asks all of them at once and answers best first, with
`best_quote_id` and how far each route trails it. Card providers' quotes are
for comparing; anchors' can be bound to the session.

### Cross-border payouts (SEP-31)

Send USDC from a wallet to someone abroad, paid out by a receiving anchor in
their currency:

```ts
const payout = await ramp.sessions.create({
  direction: "OFF",
  provider: "ANCHOR",
  anchor_domain: "anchor.example",
  anchor_flow: "sep31",
  wallet_address: "G...",
  crypto_amount: 50,
  fiat_currency: "BRL", // what the receiver gets
});
// After the wallet signs in, next_action may be provide_parties:
await ramp.sessions.provideParties(payout.id, {
  sender: { first_name: "Ada", last_name: "Lovelace" },
  receiver: { first_name: "Grace", last_name: "Hopper", bank_account_number: "..." },
});
// Then sign_payment: the wallet pays the anchor, the anchor pays the receiver.
```

The fields go straight to the anchor's SEP-12 server; Rampart keeps only the
customer ids (`session.payout`), which skip the forms on the next payout.
`GET /v1/payouts/corridors` lists what each anchor pays out. See the
[reference](docs/reference.md#cross-border-payouts-sep-31).

## Repository

| Path | What |
|---|---|
| `src/` | API, session engine, reconciler, provider adapters, Stellar checks |
| `packages/sdk/` | `@rampart/sdk` for server and browser ([docs](packages/sdk/README.md)) |
| `contracts/ramp-receipts/` | The Soroban receipts contract ([docs](contracts/README.md)) |
| `site/` | Website, dashboard with operations pages, and receipts explorer (React + Vite) |
| `docs/reference.md` | Full reference: API, flows, statuses, data model, security, config |

## Status

- **Built:** pre-flight checks, Stripe, MoonPay, Transak, SEP-24 and SEP-6
  adapters, the session API, webhooks in and out, the reconciler, test mode,
  the SDK, Docker, the receipts contract (live on testnet), sponsored
  onboarding, SEP-38 quotes (firm quotes confirmed with the anchor before
  their `quote_id` goes into SEP-24, or into SEP-6's deposit-exchange and
  withdraw-exchange) and route comparison across anchors,
  Stripe, MoonPay and Transak, and SEP-31 cross-border payouts (sender and
  receiver passed through SEP-12, firm quotes, payout corridors), the
  operations dashboard, and a webhook log with resend.
- **Next:** mainnet receipts.

## Compliance

Rampart is non-custodial. KYC, fiat handling and payouts are done by the
licensed providers. Check the rules for your jurisdiction before going live.
