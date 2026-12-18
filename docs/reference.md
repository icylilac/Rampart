# Rampart: technical reference

The full design and operations guide. For the overview, see the [README](../README.md).

## Contents

- [Why](#why)
- [What it does](#what-it-does)
- [Providers](#providers)
- [Architecture](#architecture)
- [Flows](#flows)
- [Unified session status](#unified-session-status)
- [API design](#api-design)
- [Dashboard and accounts](#dashboard-and-accounts)
- [Test mode and the sandbox](#test-mode-and-the-sandbox)
- [SDK](#sdk)
- [On-chain receipts](#on-chain-receipts)
- [Data model](#data-model)
- [Security](#security)
- [Getting started](#getting-started)
- [Self-hosting with Docker](#self-hosting-with-docker)
- [Scripts](#scripts)
- [Configuration](#configuration)
- [Repository layout](#repository-layout)
- [Roadmap](#roadmap)
- [Compliance note](#compliance-note)

---

## Why

Every project that touches real money on Stellar rebuilds the same fragile
integration, and hits the same failures:

| Failure | What happens | How Rampart handles it |
|---|---|---|
| **No USDC trustline** | The user pays by card, but USDC can't be delivered; the anchor parks it or the onramp fails. | Pre-flight detects it and returns an unsigned `changeTrust` transaction for the wallet to sign **before** payment. |
| **Unfunded account / XLM stuck in reserves** | The account can't hold the trustline or pay fees. | Pre-flight computes the real minimum balance (base reserve × subentries, sponsorships) and reports the shortfall. |
| **Wrong or missing memo on off-ramp** | Funds reach the anchor's pooled account but can't be matched to the user. | The service builds the exact payment (destination, asset, amount, memo) and **refuses to submit** a signed payment that differs. |
| **Status stuck at "pending"** | A webhook was missed and the user never sees completion. | Every session is also polled by a reconciler; the provider's current state wins. |
| **Out-of-order webhooks** | A late "pending" overwrites "completed". | One state machine: webhooks can't move a session backwards, and finished sessions stay finished. |
| **"Completed" but nothing arrived** | Provider says done; the wallet disagrees. | Deliveries are independently verified on Stellar (transaction, destination, asset, amount, memo). |
| **Five providers, five status vocabularies** | Every project maps statuses by hand. | Stripe, MoonPay, Transak, SEP-24 and SEP-6 statuses map to one lifecycle. |

## What it does

- **One API over several providers:** Stripe Crypto Onramp, SEP-24 anchors and MoonPay.
- **Non-custodial:** it never holds user keys. Wallets sign the SEP-10 challenge, trustlines and withdraw payments; the service builds and checks them.
- **Pre-flight wallet checks** before any money moves.
- **Anchor safety:** it only contacts allow-listed anchors, validates SEP-10 challenges before a wallet signs them, and checks memos on withdrawals.
- **On-chain verification** of every delivery via Horizon, including claimable balances.
- **On-chain receipts:** each verified live delivery can be recorded in a Soroban contract, so anyone can check it without trusting the service.
- **Verified inbound webhooks** (Stripe and MoonPay signatures, timestamp tolerance, deduplication).
- **Signed outbound webhooks** to each project's backend, with retries.
- **Multi-tenant:** each project gets an API key, a webhook endpoint and its own sessions.

## Providers

| Provider | On-ramp | Off-ramp | Assets | Fiat | Integration |
|---|:-:|:-:|---|---|---|
| **Stripe Crypto Onramp** | ✓ | — | USDC, XLM | USD, EUR | `POST /v1/crypto/onramp_sessions` with `destination_network=stellar`; embedded widget via `client_secret`; `crypto.onramp_session.updated` webhooks |
| **SEP-24 anchors** | ✓ | ✓ | USDC (per anchor) | Per anchor | SEP-1 discovery → SEP-10 auth (wallet signs) → SEP-24 interactive deposit/withdraw → `GET /transaction` |
| **SEP-6 anchors** (`anchor_flow: "sep6"`) | ✓ | ✓ | USDC (per anchor) | Per anchor | SEP-1 discovery → SEP-10 auth → SEP-6 `GET /deposit` (bank instructions) or `GET /withdraw` (payment to sign), or `/deposit-exchange` and `/withdraw-exchange` with a bound SEP-38 quote, SEP-12 `PUT /customer` when KYC is asked for → `GET /transaction` |
| **MoonPay** | ✓ | ✓ | USDC, XLM | USD, EUR, GBP, … | Signed widget URLs (buy/sell), `externalTransactionId` = session id, `Moonpay-Signature-V2` webhooks |
| **Transak** | ✓ | ✓ | USDC, XLM | USD, EUR, GBP, … | Widget URL with `partnerOrderId` = session id and the wallet locked; webhooks are an HS256 JWT under the partner access token; `GET /partners/api/v2/order/:id` |

Notes:
- Stripe's Onramp API is in public preview, needs Stripe approval, and serves US (excluding Hawaii) and EU customers.
- MoonPay requires a **memo** on Stellar deposits. Currency codes (`usdc_xlm`, `xlm`) are configurable; confirm them against your MoonPay account.
- Transak's access token comes from `POST /partners/api/v2/refresh-token` with the API secret. Rampart keeps it in memory, refreshes it five minutes before it expires or when Transak refuses it, and uses it both to read orders and to verify webhooks (a webhook that doesn't verify under the held token is tried once more under a fresh one). Transak names the order in its first webhook; until then a Transak session has nothing to poll. The network name (`stellar`) is configurable; confirm it against your Transak account.
- SEP-24 anchors decide their own fiat rails, KYC and limits. `pnpm run anchor:check` shows what an anchor supports.

## Architecture

```mermaid
flowchart LR
  subgraph Project["Your project"]
    FE["App / wallet"]
    BE["Project backend"]
  end

  subgraph Ramp["Rampart"]
    API["REST API<br/>/v1/preflight · /v1/sessions"]
    CORE["Session engine<br/>unified state machine"]
    PF["Stellar pre-flight<br/>account · reserves · trustline"]
    VER["On-chain verifier"]
    REC["Reconciler<br/>polls open sessions"]
    OUT["Outbound webhooks<br/>signed + retried"]
    DB[("PostgreSQL")]
  end

  RCPT["ramp-receipts<br/>Soroban contract"]

  subgraph Providers
    STR[Stripe Crypto Onramp]
    MP[MoonPay]
    ANC["SEP-24 anchors<br/>SEP-1 · SEP-10 · SEP-24"]
  end

  HZ["Stellar Horizon"]

  FE -- signed XDR --> BE
  BE -- API key --> API
  API --> CORE --> DB
  CORE --> PF --> HZ
  CORE --> STR & MP & ANC
  STR -- webhooks --> API
  MP -- webhooks --> API
  REC --> STR & MP & ANC
  REC --> CORE
  CORE --> VER --> HZ
  CORE --> OUT --> BE
  REC -- verified deliveries --> RCPT
```

## Flows

### On-ramp: card → USDC (Stripe)

```mermaid
sequenceDiagram
  autonumber
  participant P as Project backend
  participant R as Rampart
  participant H as Horizon
  participant S as Stripe
  participant U as User

  P->>R: POST /v1/sessions {direction: ON, provider: STRIPE, wallet, asset: USDC, fiat 50 USD}
  R->>H: pre-flight (account, reserves, USDC trustline)
  alt trustline missing
    R-->>P: 422 preflight_failed + unsigned changeTrust XDR
  end
  R->>S: create onramp session (stellar, usdc, locked wallet)
  R-->>P: next_action: stripe_onramp {client_secret}
  P->>U: mount Stripe onramp widget
  U->>S: KYC + card payment
  S-->>R: webhook crypto.onramp_session.updated (verified)
  R->>H: verify USDC arrived at the wallet
  R-->>P: webhook ramp_session.updated {COMPLETED, onchain_verified: true}
```

### Off-ramp: USDC → bank (SEP-24 anchor)

```mermaid
sequenceDiagram
  autonumber
  participant P as Project / wallet
  participant R as Rampart
  participant A as Anchor
  participant H as Horizon

  P->>R: POST /v1/sessions {direction: OFF, provider: ANCHOR, anchor_domain, wallet, 100 USDC}
  R->>A: stellar.toml (SEP-1), GET /auth?account=… (SEP-10)
  R->>R: validate challenge (anchor signing key, home domain)
  R-->>P: next_action: sign_sep10_challenge {xdr}
  P->>R: POST /v1/sessions/:id/anchor/auth {signed xdr}
  R->>A: POST /auth → JWT (stored encrypted)
  R->>A: POST /transactions/withdraw/interactive
  R-->>P: next_action: open_url (anchor KYC + bank details)
  loop reconciler
    R->>A: GET /transaction?id=…
  end
  A-->>R: pending_user_transfer_start (account, amount, memo)
  R-->>P: next_action: sign_payment {xdr with exact memo}
  P->>R: POST /v1/sessions/:id/transactions {signed xdr}
  R->>R: check destination, asset, amount, memo
  R->>H: submit payment
  A-->>R: completed (bank payout sent)
```

The same anchor flow handles deposits (on-ramp). The anchor delivers USDC
directly, or as a claimable balance if the trustline is missing.

### Non-interactive anchors (SEP-6)

Some anchors run the whole ramp over their API, with no popup. Create the
session with `"provider": "ANCHOR", "anchor_flow": "sep6"`; the anchor must
publish `TRANSFER_SERVER` (and, for KYC, `KYC_SERVER`) in its stellar.toml.
testanchor.stellar.org publishes both. The session starts the same way as a
SEP-24 one, with a SEP-10 challenge for the wallet, and `anchor_flow` says
which flow it uses (`"sep24"` by default).

```mermaid
sequenceDiagram
  autonumber
  participant P as Project
  participant R as Rampart
  participant A as Anchor (SEP-10 / 6 / 12)
  participant W as Wallet

  P->>R: POST /v1/sessions {provider: ANCHOR, anchor_flow: sep6, direction: ON}
  R-->>P: next_action sign_sep10_challenge
  W->>R: signed challenge (POST /v1/sessions/:id/anchor/auth)
  R->>A: SEP-10 token, then SEP-6 GET /deposit
  alt anchor needs KYC
    A-->>R: 403 non_interactive_customer_info_needed {fields}
    R-->>P: next_action provide_customer_info {fields}
    P->>R: POST /v1/sessions/:id/anchor/customer {fields}
    R->>A: SEP-12 PUT /customer, then GET /deposit again
  end
  A-->>R: {id, instructions}
  R-->>P: next_action deposit_instructions (AWAITING_PAYMENT)
  R->>A: GET /transaction (reconciler)
```

| Anchor answers | Session |
|---|---|
| Deposit: `200 {id, instructions, how, eta}` | `AWAITING_PAYMENT`, `next_action: {type: "deposit_instructions", instructions: [{key, value, description}], how, eta_seconds, message}` |
| Withdraw: `200 {id, account_id, memo, memo_type}` | `AWAITING_PAYMENT`, `next_action: sign_payment` to the anchor's account with its memo, checked on submit like SEP-24's |
| `403 non_interactive_customer_info_needed {fields}` | `AWAITING_USER`, `next_action: {type: "provide_customer_info", fields, status: null}` |
| `403 customer_info_status {status: "pending"}` | `AWAITING_USER`, `provide_customer_info` with `status: "pending"`; each reconciler pass asks again until the anchor accepts |
| `403 customer_info_status {status: "denied"}` | `FAILED` |

- **Customer fields pass through.** `POST /v1/sessions/:id/anchor/customer`
  (or `/v1/client/...` with the client secret) takes `{"fields": {...}}` with
  SEP-9 names (`first_name`, `email_address`, `bank_account_number`, …) and
  sends them form-encoded to the anchor's SEP-12 `PUT /customer` with the
  wallet's SEP-10 token. Rampart stores none of them.
- **Withdrawal type.** Rampart asks for `bank_account` when the anchor's SEP-6
  `/info` lists it for the asset, otherwise the first type listed.
- **Quotes.** A bound quote is made firm at sign-in with SEP-38
  `POST /quote` and `context: "sep6"`, checked against the session and read
  back from the anchor (`GET /quote/:id`), then sent with SEP-6's
  `GET /deposit-exchange` or `GET /withdraw-exchange`: `source_asset` and
  `destination_asset` (fiat as `iso4217:`, the Stellar asset by code),
  `amount` equal to the quote's `sell_amount`, and `quote_id`. A withdrawal's
  payment is then for exactly that amount. Repeating the request after KYC
  sends the same quote; if it has expired by then, the session fails with
  `provider_status: "quote_expired"` rather than going ahead at another price.
  When the anchor's SEP-6 `/info` doesn't list the asset under
  `deposit-exchange` or `withdraw-exchange`, the plain endpoint is used and
  the session's `quote.note` says why. `GET /v1/quotes/pairs` tells in advance
  with each anchor pair's `sep6.quote_id_supported` and `sep6.note`.
- **Statuses.** SEP-6 and SEP-24 share `GET /transaction` and its statuses,
  so both map through the same table.

### Cross-border payouts (SEP-31)

A SEP-31 payout sends money to **someone else, in another country**: the
wallet pays USDC on Stellar to a receiving anchor, and the anchor pays the
receiver in their currency (a bank transfer, mobile money, …). Create the
session as an off-ramp with `"provider": "ANCHOR", "anchor_flow": "sep31"`,
the amount in `crypto_amount` and the receiver's currency in
`fiat_currency`. The anchor must publish `DIRECT_PAYMENT_SERVER` and
`KYC_SERVER` in its stellar.toml.

Rampart plays the sending client, and stays non-custodial: the wallet signs
the SEP-10 challenge and the payment, and the anchor pays out.

```mermaid
sequenceDiagram
  autonumber
  participant P as Project
  participant R as Rampart
  participant A as Receiving anchor (SEP-10 / 12 / 31)
  participant W as Wallet

  P->>R: POST /v1/sessions {anchor_flow: sep31, direction: OFF, crypto_amount, fiat_currency}
  R-->>P: next_action sign_sep10_challenge
  W->>R: signed challenge (POST /v1/sessions/:id/anchor/auth)
  R->>A: SEP-10 token, SEP-31 GET /info (limits, customer types)
  R->>A: SEP-12 GET /customer for the sender and the receiver
  alt a party is missing
    R-->>P: next_action provide_parties {parties: [{role, customer_type, fields}]}
    P->>R: POST /v1/sessions/:id/anchor/parties {sender, receiver}
    R->>A: SEP-12 PUT /customer (the receiver under its own memo)
  end
  R->>A: SEP-31 POST /transactions {amount, destination_asset, sender_id, receiver_id, quote_id?}
  A-->>R: {id, stellar_account_id, stellar_memo}
  R-->>P: next_action sign_payment (AWAITING_PAYMENT)
  W->>R: signed payment (POST /v1/sessions/:id/transactions)
  R->>A: GET /transactions/:id (reconciler) until completed
```

- **The parties.** After sign-in, Rampart reads the anchor's SEP-31 `/info`
  for the asset: its limits, and the SEP-12 customer type it wants for the
  sender and for the receiver (the first it lists for each; a party with no
  type needs nothing). It then asks the KYC server about each. Any party the
  anchor doesn't accept yet comes back in `next_action: {type:
  "provide_parties", parties: [{role, customer_type, fields: [{name,
  description, optional, choices}], status, customer_id}]}`, required fields
  first. Send them with `POST /v1/sessions/:id/anchor/parties` (or
  `/v1/client/...`) as `{"sender": {...}, "receiver": {...}}`, together or
  one at a time. Each goes form-encoded to SEP-12 `PUT /customer` with the
  wallet's token; **Rampart stores none of the fields**, only the ids the
  anchor gives back.
- **Two customers on one account.** The sender and the receiver are both
  registered under the wallet's SEP-10 account, so the receiver gets an id
  memo derived from the session (`memo`, `memo_type: id`), as SEP-12 allows,
  and the two records never mix.
- **Reusing parties.** The session's `payout` shows `destination_asset`,
  `sender_id` and `receiver_id`. Pass the ids as `sender_id` and
  `receiver_id` on the next payout and the anchor's accepted customers are
  used straight away, with no forms.
- **Opening the payout.** Once both parties are accepted, Rampart calls
  `POST /transactions` with the amount, `destination_asset`
  (`iso4217:BRL`), the customer ids and, when bound, the firm quote's
  `quote_id`. The answer's `stellar_account_id` and memo become a
  `sign_payment` action, checked on submit like any withdrawal. Anchors that
  only name the account on `GET /transactions/:id` get the payment built on
  the next poll.
- **Quotes.** A bound [quote](#quotes-sep-38) is made firm at sign-in with
  SEP-38 `context: "sep31"` (or read back if already firm), checked, and its
  id opens the payout, with the quote's sell amount as `amount`. The
  session's `quote` says which `quote_id` was used, or why none was.
- **Limits.** An amount outside the anchor's `min_amount`/`max_amount` is
  refused at sign-in (`anchor_amount_refused`).
- **Verification and receipts** are the same as any off-ramp: the payment to
  the anchor's account, with its memo, is checked on Stellar, and the
  verified delivery is recorded in the receipts contract.

| Anchor answers | Session |
|---|---|
| SEP-12 customer `NEEDS_INFO` | `AWAITING_USER`, `customer_info_needed`, `provide_parties` with its fields |
| SEP-12 customer `PROCESSING` | `AWAITING_USER`, `customer_info_pending`, `provide_parties` with `status: "PROCESSING"`; each reconciler pass asks again |
| SEP-12 customer `REJECTED` | `FAILED`, with the anchor's message |
| `POST /transactions` → `{id, stellar_account_id, stellar_memo}` | `AWAITING_PAYMENT`, `pending_sender`, `next_action: sign_payment` |
| `pending_customer_info_update` | `AWAITING_USER`, `provide_parties` for the party to update |
| `pending_stellar`, `pending_receiver`, `pending_external` | `PROCESSING` |
| `completed` / `refunded` / `expired` / `error` | `COMPLETED` / `REFUNDED` / `EXPIRED` / `FAILED` |

`GET /v1/payouts/corridors[?anchor_domain=]` lists what each allowed anchor
pays out: per asset its limits, whether it takes quotes, the customer types
for each party and the currencies the receiver can get (from SEP-38 `/info`).
Some anchors (testanchor.stellar.org among them) list their SEP-31 assets
only to a signed-in sender, so an empty list there isn't proof of none; the
session reads `/info` again with the wallet's token.

### Sponsored onboarding (testnet)

A wallet that has never existed can't hold USDC: it needs an account (1 XLM
of reserves) and a USDC trustline (0.5 XLM more). On testnet, a project can
pay for both from its own **sponsor account**, so a brand-new wallet can
receive a SEP-24 deposit without holding any XLM. Rampart prepares and checks
the transaction; the sponsor's secret key stays on the project's server.

```mermaid
sequenceDiagram
  autonumber
  participant W as Wallet (browser)
  participant P as Project server (sponsor key)
  participant R as Rampart
  participant H as Horizon

  P->>R: POST /v1/sessions {provider: ANCHOR, direction: ON, USDC, sponsored_onboarding: true}
  P->>R: POST /v1/preflight {wallet_address, sponsor: {session_id, customer_ip}}
  R->>R: session eligible? per-IP, per-wallet, per-day limits, fee ceiling
  R->>H: wallet account, sponsor account (sequence, spare XLM)
  R-->>P: sponsorship {xdr, sequence, fee_stroops, reserve_xlm, expires_at}
  P->>W: xdr
  W-->>P: signed by the wallet
  P->>P: signSponsoredOnboarding(xdr, sponsorKey, {wallet, sequence}) from @rampart/sdk/sponsor
  P->>R: POST /v1/sponsorships/:id/submit {signed_xdr}
  R->>R: same checks again, same hash, both signatures
  R->>H: submit
  R-->>P: sponsorship CONFIRMED
  Note over W,R: the deposit continues as usual: SEP-10, the anchor's form, USDC to the wallet
```

The transaction has the sponsor as its source (it pays the fee and supplies the
sequence number) and exactly these operations:

| # | Operation | Source | |
|---|---|---|---|
| 1 | `beginSponsoringFutureReserves` | sponsor | `sponsoredId`: the wallet |
| 2 | `createAccount` | sponsor | the wallet, starting balance **0** (left out if the account exists) |
| 3 | `changeTrust` | wallet | USDC (Circle's testnet issuer), default limit |
| 4 | `endSponsoringFutureReserves` | wallet | |

The sponsor commits 1.5 XLM of reserves per onboarding (0.5 for a trustline
alone). The transaction expires 15 minutes after it is prepared.

**Limits.** Each project has its own, set in the dashboard
(`PATCH /v1/dashboard/projects/:id` with `sponsorship`):

| Limit | Default | Refusal |
|---|---|---|
| Sponsored onboardings per wallet, ever | 1 | `409 sponsorship_wallet_limit` |
| Sponsorship requests per IP, per rolling hour | 5 | `429 sponsorship_ip_limit` |
| Sponsored onboardings per project, per UTC day | 20 (20 × 1.5 = **30 XLM** of reserves a day at most) | `429 sponsorship_daily_limit` |
| Fee per sponsored transaction | 10,000 stroops (0.001 XLM) | `400 fee_above_ceiling` |

Every request counts toward the per-IP limit, granted or not. A prepared
onboarding holds its place in the per-wallet and per-day limits until it
expires unsubmitted or fails; a confirmed one holds it for good. Limits are
counted with the project's row locked, so parallel requests can't slip past.

**Eligibility.** Only a live SEP-24 USDC deposit (`ANCHOR`, `ON`) on testnet
that is still open (not processing, finished or expired), for the session's own
wallet, from a project with a sponsor account. Otherwise
`422 session_not_eligible` with a `reason` (`test_mode`, `not_anchor_deposit`,
`not_usdc`, `session_closed`, `session_expired`, `wallet_mismatch`,
`wallet_is_sponsor`), `403 sponsorship_testnet_only` or
`400 sponsor_not_configured`.

**What is refused at submit** (`400 sponsorship_mismatch`, with the list of
problems): any operation added, removed or reordered; another transaction or
operation source; another wallet, asset, issuer or trust limit; a starting
balance; a different sequence number, fee or time limit; a memo or other
preconditions; a fee-bump wrapper. A transaction missing the sponsor's or the
wallet's signature is `400 missing_signature`; an expired one
`409 sponsorship_expired`. The SDK helper runs the same checks before the
sponsor key signs, against the project's own records rather than Rampart's
response.

### Quotes (SEP-38)

Before a ramp starts, a project can show the user what they'll pay and get,
then hold the session to that quote. Live keys get quotes from allow-listed
anchors that publish `ANCHOR_QUOTE_SERVER` in their stellar.toml
(testanchor.stellar.org does, next to `TRANSFER_SERVER_SEP0024`); test keys
get the sandbox's.

```mermaid
sequenceDiagram
  autonumber
  participant P as Project server
  participant R as Rampart
  participant A as Anchor (SEP-10 / 24 / 38)
  participant W as Wallet

  P->>R: POST /v1/sessions {provider: ANCHOR, direction: ON, fiat_amount: 10, fiat_currency: USD}
  P->>R: GET /v1/quotes?session_id=...
  R->>A: SEP-38 GET /info, GET /price (indicative)
  R-->>P: quotes, each signed for the project and the session
  P->>R: POST /v1/sessions/:id/quote {quote}
  R->>R: signature, expiry, project, session, provider, assets, amounts
  R-->>P: session_quote SELECTED
  W->>R: signed SEP-10 challenge (POST /v1/sessions/:id/anchor/auth)
  R->>R: bound quote checked again (digest, expiry, fit)
  R->>A: SEP-10 token, then SEP-38 POST /quote (firm, context sep24)
  R->>A: SEP-24 POST /transactions/deposit/interactive {quote_id, amount, source_asset}
  R-->>P: session.quote {sep24_quote_id} and session_quote USED, now firm
```

**The quote.** Every provider's answer is normalized to one shape. SEP-38's
price formulas hold (`sell_amount = total_price × buy_amount`; `price`
excludes the fee); fields a provider doesn't supply are `null`.

| Field | |
|---|---|
| `id` | Rampart's id (`rq_...`), derived from the signature |
| `provider`, `anchor_domain` | `ANCHOR` (and the anchor) or `SANDBOX` |
| `type` | `indicative` (a price to show) or `firm` (held until `expires_at`) |
| `direction` | `ON` (fiat sold for a Stellar asset) or `OFF` |
| `sell_asset`, `buy_asset` | SEP-38 identifiers: `iso4217:USD`, `stellar:USDC:G...`, `stellar:native` |
| `sell_amount`, `buy_amount` | Decimal strings |
| `price`, `total_price` | Sell units per buy unit, without and with fees, as the provider wrote them |
| `fee` | `{total, asset, details: [{name, description, amount}]}` |
| `expires_at`, `provider_quote_id` | Firm quotes only: the provider's expiry and its SEP-38 quote id |
| `project_id`, `livemode`, `session_id`, `issued_at`, `selectable_until` | Who it was given to, and until when it can be selected (five minutes for an indicative quote, `expires_at` for a firm one) |
| `signature` | HMAC-SHA256 over every field but `raw` |
| `raw` | The provider's response as received |

`GET /v1/quotes` takes either `session_id` (the trade comes from the session)
or `direction`, `asset`, `fiat_currency` (default `USD`) and one of
`fiat_amount` or `crypto_amount`; plus `type` and, for live keys,
`anchor_domain`. An on-ramp sells fiat, an off-ramp sells the Stellar asset;
the amount given is fixed and the other is quoted. Anchors that can't quote
are listed under `errors` (`anchor_quotes_not_supported`,
`anchor_pair_not_quoted`, `anchor_quote_failed`, ...) beside the others'
quotes. SEP-38's `GET /price` only defines the `sep6` and `sep31` contexts
(testanchor.stellar.org refuses `sep24` there), so indicative prices are
asked with `sep6`; firm quotes use `sep24`.

**What can be quoted.** `GET /v1/quotes/pairs` (optionally `anchor_domain`)
lists the pairs a caller can get quotes for: with a test key, the sandbox's
(USDC and XLM against USD and EUR, both ways); with a live key, each
allow-listed anchor's, read from its SEP-38 `/info` (each Stellar asset
sessions take that it lists, against each fiat currency it lists, both
ways). Each pair says whether a quote selected for it can reach the flow
(`quote_id_supported`), read from the anchor's SEP-24 `/info`, and if not
why (`note`). For testanchor.stellar.org that is USDC and XLM against USD
and CAD, every one taking a `quote_id`. Anchors that can't say are listed
under `errors`.

```json
{ "object": "quote_pair", "provider": "ANCHOR", "anchor_domain": "testanchor.stellar.org",
  "direction": "ON", "asset": "USDC", "fiat_currency": "USD",
  "sell_asset": "iso4217:USD", "buy_asset": "stellar:USDC:GBBD...LA5",
  "quote_id_supported": true, "note": null }
```

**Firm quotes.** An anchor gives a firm quote (SEP-38 `POST /quote`) only to
an authenticated account, and the account here is the user's wallet, whose
SEP-10 token Rampart only has once the wallet signs in. So live firm quotes
aren't listed (`400 firm_quote_needs_wallet`): the project selects an
indicative quote, and at sign-in Rampart asks the anchor for a firm one with
the same assets and the same fixed amount, checks it against the session,
reads it back from the anchor (SEP-38 `GET /quote/:id`) and compares the
copies field by field (id, assets, amounts, prices, fee, expiry), and passes
its id into the SEP-24 interactive request (`quote_id`, with
`amount` set to the quote's `sell_amount` and `source_asset` or
`destination_asset` set as SEP-24 requires). The session quote then becomes
`firm`, with the anchor's id and expiry; what was selected is kept.

The quote_id is only passed when the anchor can take it: it publishes a
quote server that lists the pair, and its SEP-24 `/info` has the asset
enabled for the direction (an asset marked `quotes_supported: false` is
taken at its word; SEP-24 defines no such flag). When it isn't passed, the
SEP-24 flow starts without it, and the session says why in
`quote.note` (e.g. the anchor gave no firm quote, the firm quote moved the
fixed amount, or the anchor's own copy of it differs or can't be found). A
bound quote that is already firm is read back the same way, and checked
against the session again, before its id is passed. For an off-ramp the
fiat paid out goes in as `destination_asset`. The anchor's transaction then carries the `quote_id`, as
testanchor.stellar.org's does.

**The sandbox's quotes** are deterministic, so tests and demos replay
exactly: USDC = USD 1, XLM = USD 0.25, EUR = USD 1.10; the fee is 1% of the
amount sold plus the equivalent of USD 0.50, taken in the asset sold. A firm
sandbox quote's id and expiry come from its inputs and the 5-minute window
it was asked in (it expires 15 minutes after the window starts), never from
randomness. Sandbox quotes are used at the session's first
`POST /v1/sandbox/sessions/:id/advance`, the test-mode stand-in for the user
starting the provider's flow.

**Binding.** `POST /v1/sessions/:id/quote` with the quote exactly as it was
listed binds it to the project, the session, the provider (and anchor), the
assets and the amounts, stored with an HMAC digest over those fields. It is
refused when:

| Refusal | When |
|---|---|
| `400 quote_altered` | Any signed field, the id or the signature changed |
| `403 quote_wrong_project` | Another project's quote |
| `422 quote_wrong_mode` | A test-mode quote on a live key, or the reverse |
| `422 quote_wrong_session` | Asked for another session (`session_id`) |
| `409 quote_already_bound` | Already bound to another session |
| `409 quote_expired` | Past `selectable_until`, or a firm quote past `expires_at` |
| `422 quote_provider_mismatch` | From another provider or anchor than the session's |
| `422 quote_asset_mismatch` | Another direction, Stellar asset or fiat currency |
| `422 quote_amount_mismatch` | `fiat_amount` or `crypto_amount` differs from the session's (exactly; details name the field) |
| `409 quote_too_late` | The session's flow has started (for anchors: the wallet has signed in) |

Selecting again replaces the quote until it is used. When it is used (anchor
sign-in, or the sandbox's first advance) it is checked again before the
anchor is contacted: a changed row is `409 quote_altered`, an expired firm
quote `409 quote_expired`, and the session must still fit it.

#### Comparing routes

Without `provider` or `anchor_domain`, a live `GET /v1/quotes` asks every
allow-listed anchor and every configured card provider that ramps the trade,
all at once, and answers best first:

| Provider | Where the price comes from | Fees |
|---|---|---|
| Anchors | SEP-38 `GET /price` | As the anchor states them |
| Stripe | Onramp Quotes API, `GET /v1/crypto/onramp/quotes` (Stellar line) | Added on top: the quote sells `source_total_amount` |
| MoonPay | `GET /v3/currencies/:code/buy_quote` (fees included) or `sell_quote` | Network and partner fees itemised |
| Transak | Public pricing API, `GET /api/v1/pricing/public/quotes` | `totalFee`, with its breakdown |

```json
{
  "object": "list",
  "data": [{ "id": "rq_…", "provider": "ANCHOR", … }, { "id": "rq_…", "provider": "STRIPE", … }],
  "errors": [{ "provider": "TRANSAK", "anchor_domain": null, "code": "provider_cannot_quote", "message": "…" }],
  "best_quote_id": "rq_…",
  "ranking": [
    { "quote_id": "rq_…", "provider": "ANCHOR", "anchor_domain": "testanchor.stellar.org", "rank": 1, "shortfall": "0", "shortfall_asset": "stellar:USDC:G…" },
    { "quote_id": "rq_…", "provider": "STRIPE", "anchor_domain": null, "rank": 2, "shortfall": "0.7196864", "shortfall_asset": "stellar:USDC:G…" }
  ]
}
```

- **Ranked by rate.** Quotes are ordered by what each unit sold buys, compared
  exactly (cross-multiplied in 10⁻⁷ units). Stripe adds its fee on top of the
  amount asked, so its quote sells a little more than the others; comparing
  rates keeps that fair. `shortfall` is how much less a quote buys (amount
  sold fixed) or more it costs (amount bought fixed) than the best, at the
  best quote's amount.
- **One failure hides nothing.** A provider that errors, or can't price the
  trade, goes under `errors`; the request still succeeds. Providers that
  don't ramp the direction or currency aren't asked (and are only listed
  under `errors` when named with `provider`).
- **Card quotes compare, anchors bind.** Stripe, MoonPay and Transak price
  again inside their checkout, so their quotes are indicative only, can only
  be selected for a session on the same provider, and never reach the
  checkout. `GET /v1/quotes/pairs` lists their pairs with
  `quote_id_supported: false`. A firm quote from them is `400
  firm_quote_needs_wallet`.
- **Narrowing.** `provider=STRIPE` (or `MOONPAY`, `TRANSAK`, `ANCHOR`) asks
  only that provider; `anchor_domain` asks only that anchor; `session_id`
  asks only the session's provider.

In the SDK, `bestQuote(list)` returns the quote Rampart ranked first and
`quotesFrom(list, "STRIPE")` one provider's.

### MoonPay (buy or sell)

The service returns a **signed** widget URL with `externalTransactionId` set to
the session id. MoonPay webhooks and polling (`/v1/transactions/ext/:id`,
`/v3/sell_transactions/ext/:id`) map straight back to the session.

## Unified session status

```mermaid
stateDiagram-v2
  direction LR
  [*] --> CREATED
  CREATED --> AWAITING_USER: widget / KYC / anchor auth
  AWAITING_USER --> AWAITING_PAYMENT
  AWAITING_PAYMENT --> PROCESSING
  PROCESSING --> COMPLETED
  AWAITING_USER --> FAILED
  AWAITING_PAYMENT --> FAILED
  PROCESSING --> FAILED
  AWAITING_USER --> EXPIRED
  COMPLETED --> REFUNDED
```

| Unified | Stripe | MoonPay | SEP-24 / SEP-6 | SEP-31 |
|---|---|---|---|---|
| `AWAITING_USER` | `initialized` | `waitingAuthorization` | `incomplete`, `pending_user`, `pending_trust` | `pending_customer_info_update`, `pending_transaction_info_update` |
| `AWAITING_PAYMENT` | `requires_payment` | `waitingPayment`, `waitingForDeposit` | `pending_user_transfer_start` | `pending_sender` |
| `PROCESSING` | `fulfillment_processing` | `pending` | `pending_user_transfer_complete`, `pending_external`, `pending_anchor`, `pending_stellar` | `pending_stellar`, `pending_receiver`, `pending_external` |
| `COMPLETED` | `fulfillment_complete` | `completed` | `completed` | `completed` |
| `FAILED` | `rejected` | `failed` | `error`, `no_market`, `too_small`, `too_large` | `error` |
| `EXPIRED` / `REFUNDED` | — | — | `expired` / `refunded` | `expired` / `refunded` |

The rules are in [`src/domain/status.ts`](../src/domain/status.ts):

- Terminal states are final, except `COMPLETED → REFUNDED`.
- Webhooks can't move a session backwards.
- Polls can, because some anchors legitimately ask the user for more information.

## API design

Projects authenticate with `Authorization: Bearer <project API key>`. Each
project has a **live** key (`rk_live_...`, real providers) and a **test** key
(`rk_test_...`, [sandbox](#test-mode-and-the-sandbox) only); live and test
sessions never see each other. Amounts are decimal strings.

Creating a session also returns a **client secret** (`rcs_...`). A browser uses
it on the `/v1/client` endpoints to follow that one session and submit wallet
signatures, so the API key never leaves the project's server.

| Method | Path | Purpose | Status |
|---|---|---|---|
| `GET` | `/health` | Liveness | ✅ |
| `GET` | `/v1/providers` | Enabled providers, directions, assets, fiat; test-mode scenarios | ✅ |
| `POST` | `/v1/preflight` | Wallet readiness + unsigned fix-up transactions; with `sponsor`, prepares a [sponsored onboarding](#sponsored-onboarding-testnet) | ✅ |
| `POST` | `/v1/sessions` | Start a ramp (`direction`, `provider`, `wallet_address`, `asset`, amounts, `external_reference` for idempotency, `sandbox_scenario` in test mode). Returns `client_secret` once | ✅ |
| `GET` | `/v1/sessions/:id` | Status, `next_action`, tx hash, on-chain verification | ✅ |
| `GET` | `/v1/sessions` | List/filter a project's sessions (`status`, `provider`, `wallet_address`, `external_reference`; cursor `starting_after`) | ✅ |
| `GET` | `/v1/sessions/:id/events` | Status history and the provider events received | ✅ |
| `POST` | `/v1/sessions/:id/anchor/auth` | Submit the wallet-signed SEP-10 challenge; passes the bound [quote](#quotes-sep-38)'s `quote_id` to SEP-24 when the anchor takes it | ✅ |
| `POST` | `/v1/sessions/:id/anchor/customer` | SEP-6: send the customer's SEP-9 fields to the anchor's SEP-12 server (passed through, not stored), then ask for the deposit or withdrawal again | ✅ |
| `POST` | `/v1/sessions/:id/anchor/parties` | SEP-31: send the sender's and/or receiver's SEP-9 fields to the anchor's SEP-12 server (passed through, not stored), then open the payout | ✅ |
| `POST` | `/v1/sessions/:id/transactions` | Submit the wallet-signed withdraw payment | ✅ |
| `POST` | `/v1/sessions/:id/refresh` | Poll the provider now | ✅ |
| `GET` | `/v1/quotes` | Normalized, signed [quotes](#quotes-sep-38) for a trade or a session: SEP-38 anchors (live) or the sandbox (test) | ✅ |
| `GET` | `/v1/quotes/pairs` | The pairs that can be quoted (sandbox or each allowed anchor), and whether a quote for each reaches the flow as `quote_id` | ✅ |
| `GET` | `/v1/payouts/corridors` | SEP-31: what each allowed anchor pays out (assets, limits, quotes, party types, currencies) | ✅ |
| `POST` | `/v1/sessions/:id/quote` | Select a quote for the session: checked, then bound to it | ✅ |
| `GET` | `/v1/sessions/:id/quote` | The session's bound quote, and the `quote_id` its anchor got | ✅ |
| `GET` | `/v1/sponsorships/:id` | A sponsored onboarding and its status | ✅ |
| `POST` | `/v1/sponsorships/:id/submit` | Submit the onboarding signed by the wallet and the sponsor; checked again first | ✅ |
| `POST` | `/v1/sandbox/sessions/:id/advance` | Test mode: jump to the scenario's next step | ✅ |
| `GET` · `POST` | `/v1/client/sessions/:id` · `.../anchor/auth` · `.../anchor/customer` · `.../anchor/parties` · `.../transactions` | Browser endpoints, authenticated with the session's client secret (CORS enabled) | ✅ |
| `GET` | `/v1/receipts?wallet=G…` | Public, no key: a wallet's recorded on-chain receipts, for the [receipts explorer](#receipts-explorer) (CORS enabled) | ✅ |
| `POST` | `/webhooks/stripe` · `/webhooks/moonpay` · `/webhooks/transak` | Inbound provider webhooks (verified, deduplicated) | ✅ |

`next_action` tells the project what the user or wallet has to do next:

| `type` | Meaning |
|---|---|
| `stripe_onramp` | Mount Stripe's widget with `client_secret` |
| `open_url` | Open the provider or anchor URL (MoonPay widget, anchor KYC, more info) |
| `sign_sep10_challenge` | Wallet signs `xdr` to authenticate with the anchor |
| `sign_payment` | Wallet signs the withdraw payment (destination, amount, memo included) |
| `deposit_instructions` | SEP-6: show where to send the fiat |
| `provide_customer_info` | SEP-6: collect the anchor's SEP-9 fields |
| `provide_parties` | SEP-31: collect the sender's and/or receiver's SEP-9 fields |
| `none` | Nothing to do; wait for status updates |

Outbound webhooks (`ramp_session.updated`) are signed with
`Rampart-Signature: t=<unix>,v1=<hex HMAC-SHA256(project secret, "t.body")>`
and retried with backoff (30 s up to 12 h, 9 attempts). The SDK's
`Rampart.webhooks.constructEvent()` verifies them. An event can arrive more
than once, always with the same id (`id` in the body and the
`Rampart-Event-Id` header), so skip ids you have handled. The dashboard's
[webhook log](#webhook-log) shows every event and can send it again; its test
button sends a `webhook.test` event, which has no session behind it.

## Dashboard and accounts

The site (`site/`) has sign-in, sign-up and a dashboard where users create
projects and manage their API keys. Every account is a **Supabase Auth** user,
so all of them appear under Authentication → Users, with Rampart's own row in
the `users` table linked by `auth_user_id`. There are two ways in:

1. **Supabase Auth: email + password, Google or GitHub.** The site signs in
   with supabase-js (PKCE; new email accounts confirm by email first), then
   sends the Supabase access token to `POST /v1/auth/supabase`. The API asks
   Supabase whose token it is, then signs in that user's account, creating it
   on first use. The Supabase session in the browser is then dropped.
2. **Or a Stellar wallet** (Varial, formerly Freighter). The API issues a
   one-time challenge (stateless, HMAC-signed, valid 5 minutes), the wallet
   signs it with SEP-53 (no transaction, no fee), and the API verifies the
   signature against the address. Supabase Auth has no Stellar sign-in, so on
   the wallet's first sign-in the API creates its Supabase user itself with the
   service-role key: placeholder email `g...@wallet.rampartpay.xyz` (confirmed,
   never mailed) and the address in its metadata. If Supabase is down the
   sign-in still works and the next one links it.

Either way the API returns a session token (`rds_...`, 30 days by default)
that the dashboard sends as `Authorization: Bearer`. Only its SHA-256 is
stored, and signing out revokes it.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/auth/supabase` | Sign in with a Supabase Auth access token (`access_token`) |
| `POST` | `/v1/auth/wallet/challenge` | Message for the wallet to sign (`address`) |
| `POST` | `/v1/auth/wallet` | Sign in with the signed challenge (`address`, `token`, `signature`) |
| `GET` | `/v1/auth/me` | The signed-in user, with its `supabase_user_id` |
| `POST` | `/v1/auth/logout` | End the session |
| `POST` | `/v1/auth/logout-all` | End every session of the account |
| `POST` | `/v1/account/wallet` | Link a wallet to the signed-in account (`address`, `token`, `signature` from a wallet challenge); refused if the wallet has its own account |
| `GET` | `/v1/dashboard/projects` | The user's projects and their keys (prefixes only) |
| `POST` | `/v1/dashboard/projects` | New project (`name`, optional `webhook_url`); returns the live key, test key and webhook secret once |
| `PATCH` | `/v1/dashboard/projects/:id` | Rename (`name`) or change the `webhook_url` (`null` removes it) |
| `DELETE` | `/v1/dashboard/projects/:id` | Delete: archives it, revokes its keys and stops webhooks; its ramps are kept |
| `POST` | `/v1/dashboard/projects/:id/keys` | New `live` or `test` key, returned once |
| `DELETE` | `/v1/dashboard/projects/:id/keys/:keyId` | Revoke a key; it stops working immediately |
| `GET` | `/v1/dashboard/projects/:id/sessions` | The project's ramps, newest first (`mode` `test` or `live`, `outcome`, `provider`, `search`, `limit`, cursor `starting_after`) |
| `GET` | `/v1/dashboard/projects/:id/sessions/:sessionId` | One ramp: its timeline, why it failed or is stuck, the provider's reference |
| `POST` | `/v1/dashboard/projects/:id/sessions/:sessionId/recheck` | Ask the provider (or Stellar) about it now, then the same answer |
| `GET` | `/v1/dashboard/projects/:id/overview` | Totals, success rate, speed, failures and providers (`mode`, `days` 7, 30 or 90) |
| `GET` | `/v1/dashboard/projects/:id/stuck` | Ramps that need a look, most urgent first (`mode`, `limit`) |
| `GET` | `/v1/dashboard/projects/:id/webhooks` | Webhooks sent to the project's server, newest first (`mode`, `status`, `search` by session or event id, `limit`, cursor `starting_after`), and how many `failed` in all |
| `GET` | `/v1/dashboard/projects/:id/webhooks/:deliveryId` | One webhook with its payload |
| `POST` | `/v1/dashboard/projects/:id/webhooks/:deliveryId/resend` | Send it again now; answers with how it went |
| `POST` | `/v1/dashboard/projects/:id/webhooks/resend-failed` | Queue every failed webhook of a `mode` again; returns `queued` and `remaining` |
| `POST` | `/v1/dashboard/projects/:id/webhooks/test` | Send a signed `webhook.test` event for a `mode`; answers with how it went |

Projects made with `pnpm run project:create` have no owner and don't appear in
anyone's dashboard. The site calls the API set in `VITE_RAMPART_API_URL` at
build time (default `http://localhost:8080`).

### Operations

**Operations** on a project opens `/dashboard/projects/<id>`: how its ramps are
doing, what is stuck, why ramps fail, and a search over all of them. Each ramp
has its own page with everything that happened to it. The filters live in the
URL, so a view can be bookmarked or sent to a colleague with access.

**Outcomes.** Every number counts ramps by what became of them
(`src/domain/outcome.ts`), by the UTC day they were created:

| Outcome | Which ramps |
|---|---|
| Delivered | `COMPLETED`, unless Stellar contradicts it |
| Failed | `FAILED`, `REFUNDED`, and `COMPLETED` ramps whose funds aren't on Stellar as they should be |
| Abandoned | `EXPIRED`: the user never finished |
| In progress | Everything still open |

The **success rate** is delivered out of delivered plus failed. Abandoned and
open ramps are left out, as they don't say whether ramps work. With nothing
finished there is no rate, rather than 0%. **Typical delivery** is the median
time from creating the session to its delivery.

**Needs a look** (`src/domain/stuck.ts`) is not tied to the chosen period. Each
limit can be changed per status with `STUCK_PROCESSING_MINUTES`,
`STUCK_PROCESSING_ANCHOR_MINUTES`, `STUCK_AWAITING_PAYMENT_MINUTES`,
`STUCK_OVERDUE_MINUTES` and `STUCK_UNVERIFIED_MINUTES`; the defaults are:

| Shown when | After | Urgent |
|---|---|:-:|
| Paid, but the provider hasn't delivered | 1 hour; 24 hours for anchors, whose bank transfers are slow | ✓ |
| Completed, but not confirmed on Stellar | 45 minutes | ✓ |
| Waiting for the user's payment | 24 hours | |
| Past its expiry, but still open (is the worker running?) | 10 minutes | |
| Delivered, but the receipts contract refused the receipt | at once | |

**Filters.** The ramp list narrows by outcome, exact status, provider, the
wallet, the day it was created (from and to, in UTC; `created_to` includes that
whole day), "stuck only", and a pasted id. The same filters work on
`GET /v1/dashboard/projects/:id/sessions` as `outcome`, `status`, `provider`,
`wallet`, `created_from`, `created_to`, `stuck=true` and `search`.

**Failures** are sorted into kinds from the provider's status and message
(`src/domain/failures.ts`): identity or risk check, payment declined, amount or
market not supported, couldn't start, completed but not on Stellar, refunded,
and other. Each shows its most common message in the provider's own words.

**A ramp's timeline** joins its status changes (and whether a webhook or a poll
found them), provider webhooks, sponsored setup, the check on Stellar, the
receipt, and webhooks to your server. Provider payloads aren't returned, as
they can hold what the user told the provider.

### Stuck alerts

Every reconciler pass ends with the stuck detector (`src/engine/stuck-alerts.ts`),
after polling, expiry and verification have had their chance to move a ramp
on. A ramp past its limit above is flagged once:

- its stuck kind is saved on the session (the session's `stuck` field), and
  the dashboard shows it on the ramp and under **Stuck only**;
- a signed **`ramp_session.stuck`** webhook is queued, with the session and
  `stuck: { kind, severity, since, title, advice }`. It goes out in the same pass;
- the project gets **one email per pass** listing every newly stuck ramp, most
  urgent first, each linking to its page. It goes to the project's alert email
  (set it next to the webhook URL; empty means the owner's account email),
  through Resend when `RESEND_API_KEY` and `ALERT_EMAIL_FROM` are set;
- the alert is logged in `stuck_alerts`, with what happened to its webhook and
  its email (`sent`, `failed`, `skipped_not_configured`, `skipped_no_recipient`).

A ramp alerts once per stuck spell. When it moves on the flag is cleared, and
if it gets stuck again later (say, paid and then not confirmed on Stellar) it
alerts again with the new kind. The flag is claimed with a conditional update,
so two workers never alert twice. Archived projects are skipped.

### Metrics

`GET /v1/metrics`, with an API key, gives the counters for the key's project
and mode, read from the database on each scrape (so every instance agrees):

| Metric | Type | Labels |
|---|---|---|
| `rampart_sessions` | gauge | `status`, `provider` |
| `rampart_sessions_stuck` | gauge | `kind`, `severity` |
| `rampart_stuck_alerts_total` | counter | `kind`, `email` |
| `rampart_webhook_deliveries_total` | counter | `event_type`, `status` |
| `rampart_webhook_resends_total` | counter | |
| `rampart_receipts_recorded_total` | counter | |

It answers in the Prometheus text format, or JSON with `?format=json` (the
SDK's `ramp.metrics()`). A Prometheus job scrapes it with the key as a bearer
token:

```yaml
- job_name: rampart
  metrics_path: /v1/metrics
  scheme: https
  authorization: { credentials: rk_live_... }
  static_configs: [{ targets: ["api.rampartpay.xyz"] }]
```

### Webhook log

**Webhook log** on a project's operations opens
`/dashboard/projects/<id>/webhooks`: every webhook sent to the project's
server, what the server answered, how many tries it took, and the payload.

- **Resend** sends one now and shows the answer. A failed webhook gets one try
  and stays failed if that fails too. One that had already arrived still counts
  as received, whatever the server answers this time. For one still waiting,
  **Send now** makes its next scheduled try early.
- **Resend all failed** queues the mode's failed webhooks for the worker,
  oldest first and 250 ms apart, up to 1,000 at a time. Each gets one more try.
  With the worker running once a minute (as on Vercel) 25 go out per pass.
- **Send test event** sends a signed `webhook.test` event, once. Test events
  are in the log, but not in the failed count or in "resend all".

A resent event is the one first sent: same id, same body, with the session as
it was then, and a new signature. It goes to the project's current webhook URL,
so a wrong URL can be fixed first. With no URL set, sending answers 409
`no_webhook_url`. Sending is limited to 30 requests a minute per IP address.

To set up Supabase Auth:

1. **API:** `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY`
   (server only; it's what creates wallet users). **Site:** `VITE_SUPABASE_URL`
   and `VITE_SUPABASE_ANON_KEY`. Without them only wallets can sign in.
2. **Authentication → URL Configuration:** the site URL, and
   `https://<site>/auth/callback` and `https://<site>/auth/reset` (password
   reset links) in the redirect URLs.
3. **Authentication → Sign In / Providers:** Email is on by default. For Google
   and GitHub, add each one's OAuth client ID and secret; their callback URL is
   `https://<ref>.supabase.co/auth/v1/callback`.

## Test mode and the sandbox

Every request made with an `rk_test_` key runs on the **SANDBOX** provider:
no cards, no KYC, nothing sent on Stellar. Each session follows a scripted
scenario chosen with `sandbox_scenario`, so a project can prove its
integration handles the failures in [Why](#why) before going live.

| `sandbox_scenario` | What happens |
|---|---|
| `success` (default) | Every step succeeds and every webhook arrives on time |
| `missing_webhooks` | No webhooks; only the reconciler's polling discovers each step |
| `out_of_order_webhooks` | Webhooks arrive newest-first; the stale ones must not move the session backwards |
| `late_webhook` | A stale `PROCESSING` webhook arrives after completion and is ignored |
| `completed_not_delivered` | The provider says `COMPLETED`, nothing arrives: `onchain_verified: false` |
| `kyc_rejected` | Identity check fails: `FAILED` |
| `expired` | The user never finishes: `EXPIRED` |
| `refunded` | `COMPLETED`, then `REFUNDED` |

How it stays honest: polling reports the scenario's true state, as a real
provider's status API would, while its webhooks go through the **same
ingestion path and state machine** as Stripe's and MoonPay's. Off-ramps pause
at `AWAITING_PAYMENT` with a `sign_payment` action; the wallet's signed
payment is checked exactly like an anchor withdrawal (destination, asset,
amount, memo, signature) but never submitted.

Steps advance on their own every `SANDBOX_STEP_SECONDS` (default 3).
`POST /v1/sandbox/sessions/:id/advance` (or `ramp.sandbox.advance()` /
`runToEnd()` in the SDK) skips ahead, which keeps tests fast and deterministic.
Sessions created with a test key may still name a `provider`; it is recorded
as `sandbox.simulating`.

## SDK

[`@rampart/sdk`](../packages/sdk/README.md) (in `packages/sdk`, no runtime dependencies):

- **Server** (`@rampart/sdk`): typed client for every endpoint above, retries for safe requests, `listAll()` pagination, `Rampart.webhooks.constructEvent()`, and sandbox helpers.
- **Quotes** (`@rampart/sdk`): `ramp.quotes.list()`, `ramp.quotes.pairs()`, `ramp.sessions.selectQuote()` and `ramp.sessions.quote()`, plus `quoteProblems()` (would Rampart refuse it for this session?), `pickQuote()` and `selectBestQuote()`.
- **Browser** (`@rampart/sdk/browser`): `RampRunner` follows a session with its client secret and performs each `next_action`: opens the provider page, mounts Stripe's onramp widget, or has the wallet sign (`stellarWalletsKitSigner` adapts Stellar Wallets Kit: Varial (formerly Freighter), xBull, Albedo and others).

```ts
// server
const session = await ramp.sessions.create({ direction: "OFF", provider: "ANCHOR", anchor_domain, wallet_address, crypto_amount: 100 });
// browser
const final = await new RampRunner({ sessionId: session.id, clientSecret, baseUrl, signTransaction }).start();
```

## On-chain receipts

[`contracts/ramp-receipts`](../contracts/README.md) is a Soroban contract that
keeps a public, append-only record of deliveries the service has verified. It
holds no funds and moves none, so the ramp stays non-custodial.

```mermaid
sequenceDiagram
  autonumber
  participant P as Provider
  participant R as Rampart
  participant H as Horizon
  participant C as ramp-receipts
  participant A as Anyone

  P-->>R: completed (webhook or poll)
  R->>H: verify the delivery (tx, destination, asset, amount, memo)
  R->>C: record(session, wallet, asset, amount, tx), signed by the attester
  R-->>R: session.receipt = contract_id, receipt_id, tx_hash
  A->>C: get(receipt_id)
  A->>H: look up the delivery tx it names
```

- **What's recorded:** for each live session that is `COMPLETED` and verified on
  Horizon: the wallet, direction, provider, asset (its Stellar Asset Contract
  address), the amount Horizon saw (in stroops) and the delivery transaction.
  The key is the SHA-256 of the session id. Test-mode sessions never touch the chain.
- **Rules the contract enforces:** only attesters the admin added can write; a
  receipt is written once; it can only move from `Delivered` to `Refunded`
  (refunded sessions are marked automatically); one Stellar transaction can
  back only one session's receipt, so a payment can't be claimed twice.
- **How the service uses it:** a reconciler step records receipts and retries
  network errors. A receipt that's already on-chain is adopted, so several
  workers are safe. A permanent refusal (e.g. the tx already backs another
  session) is saved as `receipt_error` and not retried.
- **What projects see:** sessions and `ramp_session.updated` webhooks carry
  `receipt: {contract_id, receipt_id, status, tx_hash, recorded_at, refunded_at}`.
- **Checking one:** the [receipts explorer](#receipts-explorer) at
  [`/receipts`](https://rampartpay.xyz/receipts) on the site, or
  `pnpm run receipt:check <contract> <session id | tx hash | receipt id | wallet>`,
  read the receipt straight from the contract and confirm its transaction on
  Horizon. Neither needs a key or an account.
- **Verifying one:** the public receipt page at
  [`/r/<id>`](https://rampartpay.xyz/r/21f8bf4d3c7a6239f313b1861d5405b0078e6a5c8d4241ce1b3d32c2b7d046f0)
  and `verifyReceipt` from `@rampart/sdk/receipts` answer **verified**,
  **mismatched**, **not found** or **temporarily unavailable**: they also check
  that the delivery moved the receipt's asset and amount to (or from) its
  wallet. See [Verifying a receipt](verify-receipts.md).

Turn it on with `RECEIPTS_CONTRACT_ID` and `RECEIPTS_ATTESTER_SECRET`; it's off
when they're unset. Testnet deployment: [`CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT`](https://stellar.expert/explorer/testnet/contract/CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT).

```text
$ pnpm run receipt:check CDJK4Y5O…WKUYT 44a12070-a5d7-4fa3-9a10-af8dc923c1fc
Receipt:      21f8bf4d3c7a6239f313b1861d5405b0078e6a5c8d4241ce1b3d32c2b7d046f0
Status:       DELIVERED
Wallet:       GDMKEHJKZSDTINH5DUYMULJIFRECVA7CJYWXGHWFTP2KYOKTL23TSPYG
Direction:    ON via STRIPE
Amount:       25.5 XLM
Delivery tx:  6f4ff6af43841f7caaa57ce60bfc01dbca33c6eab3fa45835cdecdcf72304975
Recorded:     2026-10-19T08:49:32.000Z by GACZV7NOIP7KGN3QPAVC3NOTML6K4T7QKUCNY4QQOAVEXZDYCMJUDOBY
Public page:  https://rampartpay.xyz/r/21f8bf4d3c7a6239f313b1861d5405b0078e6a5c8d4241ce1b3d32c2b7d046f0
✓ Delivery transaction succeeded in ledger 5275234 at 2026-10-19T08:49:17.000Z.
```

### Receipts explorer

The site's `/receipts` page looks receipts up for anyone, with a shareable
address (`/receipts?q=<search>`). The browser does the reading, so the page
doesn't ask anyone to trust Rampart: it calls Soroban RPC's
`simulateTransaction` with read-only `get` and `receipt_for_tx` calls, and
Horizon for the delivery transaction. The code is shared with
`receipt:check` ([`src/stellar/receipt-codec.ts`](../src/stellar/receipt-codec.ts)
for encoding and decoding, [`receipt-reader.ts`](../src/stellar/receipt-reader.ts)
for the reads, over plain `fetch`).

What you can search by is worked out from its format:

| Search | Format | How it's found |
|---|---|---|
| Session id | UUID | `get(SHA-256(session id))` |
| Delivery transaction | 64 hex characters (or `0x…`) | `receipt_for_tx(tx_hash)`, then `get` |
| Receipt id | 64 hex characters | `get(receipt_id)`, when no receipt uses it as a delivery tx |
| Wallet | `G…` account | leads from the sources below, each read again with `get` |

A contract can't be asked for "every receipt of this wallet", so wallet
searches gather leads and the contract decides. Only receipts `get` returns
for that wallet are listed; any lead it contradicts is shown as such.

| Source | Covers | Where |
|---|---|---|
| Soroban RPC `getEvents` | The contract's `receipt recorded` / `refunded` events, filtered by contract and topic. RPC nodes keep a limited window (SDF's: 120,960 ledgers, about 7 days) | Browser and CLI |
| `GET /v1/receipts?wallet=` on the Rampart API | Receipts the service recorded, from its database | Browser and CLI (`leadSources`) |
| stellar.expert's event index | The contract's whole event history | CLI only: its API refuses requests from other sites' pages |

A receipt shows its status and direction, provider, wallet, asset (the Stellar
Asset Contract address, named USDC or XLM when it's one of the network's), the
amount (stroops, shown as a decimal), the delivery transaction and Horizon's
check of it (succeeded, ledger, time), when it was recorded and by which
attester, and the receipt id and contract, each linked to stellar.expert. The
contract stores no refund time, so "refunded at" comes from the refund event
when a source has it. The network and contract come from the site's build
settings: `VITE_STELLAR_NETWORK` (`TESTNET` or `PUBLIC`),
`VITE_RECEIPTS_CONTRACT_ID`, and optionally `VITE_SOROBAN_RPC_URL` and
`VITE_HORIZON_URL`. The dashboard links each ramp that has a receipt to it.

`GET /v1/receipts?wallet=G…[&limit=1..100]` needs no key and is rate-limited
per IP like the other routes. It lists live sessions whose receipt is recorded,
newest first, with only what the chain already shows or what points at it:

```json
{
  "object": "list",
  "network": "TESTNET",
  "contract_id": "CDJK4Y5O…WKUYT",
  "data": [
    {
      "object": "receipt",
      "contract_id": "CDJK4Y5O…WKUYT",
      "receipt_id": "21f8bf4d…7d046f0",
      "wallet_address": "GDMKEHJK…TSPYG",
      "tx_hash": "6f4ff6af…72304975",
      "receipt_tx_hash": "d7ee4c84…9b82381b",
      "status": "DELIVERED",
      "recorded_at": "2026-10-19T08:49:32.000Z",
      "refunded_at": null
    }
  ],
  "has_more": false
}
```

No session ids, projects, references or fiat amounts. With receipts turned off
it returns an empty list and `contract_id: null`.

### Public receipt page

`/r/<id>` checks one receipt for anyone, signed in or not. `<id>` is a receipt
id, session id or delivery transaction hash. As in the explorer, the browser
reads the contract and Horizon itself. The page then gives one result:

| Result | When |
|---|---|
| `verified` | the contract has the receipt; its delivery exists, succeeded and moved the receipt's asset and amount to (on-ramp) or from (off-ramp) its wallet; a recorded refund transaction succeeded |
| `mismatched` | the contract has the receipt but one of those checks failed, or it differs from `?wallet=`, `?amount=` or `?asset=` on the link |
| `not_found` | the contract has no receipt for the id |
| `temporarily_unavailable` | Soroban RPC or Horizon couldn't be read; nothing was decided |

It lists every check and links the contract, wallet, delivery and refund on
Stellar Expert. The verdict is
[`src/stellar/receipt-verify.ts`](../src/stellar/receipt-verify.ts), on top of the
same reads as the explorer and `receipt:check`; `@rampart/sdk/receipts` ships a
copy (synced by `packages/sdk/scripts/sync-receipts.mjs`, and a test fails if
they drift). The dashboard links each session's receipt here with its wallet,
amount and asset. Guide: [Verifying a receipt](verify-receipts.md).

## Data model

Defined in [`prisma/schema.prisma`](../prisma/schema.prisma).

```mermaid
erDiagram
  USER ||--o{ PROJECT : manages
  USER ||--o{ USER_SESSION : "signs in with"
  PROJECT ||--o{ API_KEY : "has"
  PROJECT ||--o{ RAMP_SESSION : owns
  PROJECT ||--o{ WEBHOOK_DELIVERY : receives
  RAMP_SESSION ||--o{ SESSION_TRANSITION : "audited by"
  RAMP_SESSION ||--o{ PROVIDER_EVENT : "updated by"
  RAMP_SESSION ||--o| SESSION_QUOTE : "held to"

  PROJECT {
    uuid id PK
    string name
    string webhook_url
    string webhook_secret_enc "AES-256-GCM"
  }
  API_KEY {
    enum mode "LIVE | TEST"
    string key_hash "SHA-256, key shown once"
    string prefix
    datetime revoked_at
  }
  RAMP_SESSION {
    uuid id PK
    bool livemode "false = test mode"
    enum direction "ON | OFF"
    enum provider "STRIPE | MOONPAY | ANCHOR | SANDBOX"
    enum status "unified lifecycle"
    string provider_status "raw"
    string wallet_address
    string asset_code
    decimal fiat_amount
    decimal crypto_amount
    string stellar_tx_hash
    bool onchain_verified
    json next_action
    string secrets_enc "e.g. SEP-10 JWT"
    string external_reference "idempotency, per project and mode"
    string client_secret_hash "SHA-256 of rcs_ secret"
    string receipt_tx_hash "on-chain receipt"
    datetime receipt_recorded_at
    datetime receipt_refunded_at
  }
  SESSION_TRANSITION {
    enum from_status
    enum to_status
    string source "webhook | poll | submit | ..."
  }
  PROVIDER_EVENT {
    string event_id "unique per provider"
    json payload
  }
  SESSION_QUOTE {
    string quote_id "rq_, one session per quote"
    enum type "INDICATIVE | FIRM"
    enum status "SELECTED | USED"
    string sell_asset "SEP-38 id"
    string buy_asset "SEP-38 id"
    decimal sell_amount
    decimal buy_amount
    datetime expires_at "firm only"
    string provider_quote_id "SEP-38 quote id"
    string digest "HMAC over the bound fields"
    string sep24_quote_id "what the anchor got"
  }
  WEBHOOK_DELIVERY {
    string session_id "null for a test event"
    boolean livemode
    string event_type
    enum status "PENDING | DELIVERED | FAILED"
    int attempts
    datetime next_attempt_at
    datetime resent_at
  }
```

## Security

- **No user keys, ever.** Wallets sign; the service builds unsigned XDR and validates what comes back.
- **Anchor allowlist.** Only domains in `ANCHOR_DOMAINS` are contacted, over HTTPS, which prevents SSRF.
- **Webhook targets.** Webhook URLs must be public https URLs. Private, loopback and link-local addresses (including cloud metadata at `169.254.169.254`) are refused when the URL is saved and again before every delivery, after resolving the hostname. Redirects are not followed. `localhost` is allowed only with `NODE_ENV=development`.
- **SEP-10 validation.** A challenge is checked against the anchor's `SIGNING_KEY` and home domain before the wallet sees it, and the signed challenge must be the one issued for that session.
- **Webhook verification.** Stripe (`Stripe-Signature`, `v1`) and MoonPay (`Moonpay-Signature-V2`) signatures are HMAC-SHA256 with constant-time comparison and a 5-minute timestamp window. Events are deduplicated by provider event id.
- **Secrets at rest.** SEP-10 tokens and project webhook secrets are AES-256-GCM encrypted (`ENCRYPTION_KEY`); API keys and session client secrets are stored as SHA-256 hashes.
- **Scoped browser access.** A session's client secret can read that one session and submit wallet signatures for it, nothing else. An unknown secret and another session's id return the same 404.
- **Test mode is isolated.** `rk_test_` keys only ever reach the sandbox, and live and test sessions are invisible to each other.
- **Dashboard sign-in.** Passwords are scrypt-hashed and session tokens stored as SHA-256. Wallet sign-in needs a SEP-53 signature of a one-time, server-signed challenge, so an address alone never opens an account. Sign-in endpoints have their own per-IP limit (10 a minute by default). Users only ever see and change their own projects.
- **Abuse limits.** Requests are rate-limited per API key, client secret or IP; return URLs must be https; responses carry `nosniff`, `no-referrer` and frame-deny headers, and the sandbox page a strict CSP.
- **Signed URLs.** MoonPay widget URLs are signed server-side, so wallet addresses and amounts can't be tampered with.
- **Sponsor keys stay with the project.** Rampart stores only the sponsor's public key. It prepares the onboarding, and checks it again operation by operation before submitting anything the sponsor signed; the SDK's `signSponsoredOnboarding` checks it before signing, so neither side has to trust the other. Sponsorship is testnet only and capped per wallet, per IP, per project per day and per transaction fee.
- **Receipts contract.** The attester key can only write receipts (no funds, no transfers). The admin adds and removes attesters, and changing the admin needs both the old and the new account's signature.
- **Public receipt lookups.** `GET /v1/receipts` returns only what is on-chain anyway (receipt id, delivery and recording transactions, status, times) for live sessions, never session ids, projects or amounts in fiat, and is rate-limited per IP. The explorer treats it as a lead and reads every receipt from the contract itself.

## Getting started

Prerequisites: Node.js **22.12+** and PostgreSQL **14+**.

```sh
pnpm run setup         # .env with a fresh ENCRYPTION_KEY, install, Prisma client
# edit .env: DATABASE_URL, provider keys
pnpm run db:migrate    # create tables
pnpm run project:create --name "My app" --webhook-url https://my-app.example/hooks/ramp
pnpm run dev           # http://localhost:8080/health (also runs the worker)
```

`project:create` prints a live key, a test key and a webhook secret once (or
sign up in the [dashboard](#dashboard-and-accounts) and create the project
there). Try the sandbox straight away:

```sh
curl -s localhost:8080/v1/sessions -H "Authorization: Bearer rk_test_..." \
  -H "Content-Type: application/json" \
  -d '{"direction":"ON","wallet_address":"G...","fiat_amount":25,"sandbox_scenario":"late_webhook"}'
```

## Self-hosting with Docker

```sh
pnpm run setup                   # creates .env with ENCRYPTION_KEY (fill in provider keys)
docker compose up -d --build     # Postgres, migrations, API on :8080, worker
docker compose run --rm api node dist/cli/project-create.js --name "My app"
```

The image runs the API by default (`node dist/main.js`) or the worker
(`node dist/worker.js`). In compose they are separate containers
(`WORKER_IN_PROCESS=false`); several workers can run at once because
webhook deliveries are claimed atomically.

### Hosting the API on Vercel

The hosted API (`https://rampart-api.vercel.app`) runs on Vercel with a Supabase
Postgres database, both on free plans:

- `api/index.js` is the function; `vercel.json` sends every path to it. The
  build ([`scripts/vercel-build.sh`](../scripts/vercel-build.sh)) bundles
  `src/vercel.ts` with esbuild and, on production deploys only, runs
  `prisma migrate deploy` over `DIRECT_URL`.
- Database: from the Supabase project's **Connect** panel, `DATABASE_URL` is
  the transaction pooler (port 6543) with `?pgbouncer=true&connection_limit=1`
  appended, which serverless functions need; `DIRECT_URL` is the session
  pooler (port 5432), which migrations need. The direct `db.<ref>.supabase.co`
  host is IPv6-only, so Vercel builds can't reach it. Keep `regions` in
  `vercel.json` next to the Supabase project's region.
- Environment: `DATABASE_URL`, `DIRECT_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `CRON_SECRET`, `ENCRYPTION_KEY`, `PUBLIC_BASE_URL`, `TRUST_PROXY=true`,
  `WORKER_IN_PROCESS=false` and `NODEJS_HELPERS=0`. The site's Vercel project
  sets `VITE_RAMPART_API_URL` to the API's URL.
- Only the HTTP API runs there, so the worker (sandbox steps, polling,
  expiry, verification, webhook delivery) runs one pass per minute instead:
  Supabase's `pg_cron` calls `POST /internal/reconcile` through `pg_net` with
  `Authorization: Bearer <CRON_SECRET>`. Without `CRON_SECRET` set the
  endpoint answers 404. A long-running `pnpm run worker` against the same
  database does the same job every 2 seconds, if you'd rather run one.

  ```sql
  create extension if not exists pg_cron;
  create extension if not exists pg_net;
  select cron.schedule('rampart-reconcile', '* * * * *', $$
    select net.http_post(
      url := 'https://rampart-api.vercel.app/internal/reconcile',
      headers := jsonb_build_object('Authorization', 'Bearer <CRON_SECRET>'),
      timeout_milliseconds := 25000)
  $$);
  ```

## Scripts

| Command | What it does |
|---|---|
| `pnpm run setup` | First-time setup: `.env` with a generated `ENCRYPTION_KEY`, dependencies, Prisma client |
| `pnpm run dev` | Start the API with reload (runs the worker in-process) |
| `pnpm run build` / `pnpm start` | Production build and run |
| `pnpm run worker` / `pnpm run dev:worker` | Run the reconciler and webhook delivery as a separate process |
| `pnpm run project:create --name ... [--webhook-url ...]` | Create a project with live and test keys and a webhook secret |
| `pnpm run typecheck` / `pnpm test` | TypeScript check / tests (integration tests use `TEST_DATABASE_URL`, or start an embedded Postgres if unset) |
| `RAMPART_TESTNET=1 pnpm test test/testnet-sponsorship.test.ts` | Sponsored onboarding and a SEP-24 deposit on the real testnet, with Friendbot and testanchor.stellar.org, plus the refusals there |
| `RAMPART_TESTNET=1 pnpm test test/testnet-quotes.test.ts` | Quotes from testanchor.stellar.org: its quote pairs, an indicative price, a firm quote at sign-in, and its `quote_id` on the anchor's SEP-24 deposit, plus the refusals |
| `pnpm run sdk:build` / `pnpm run sdk:test` | Build / test the SDK |
| `pnpm run db:migrate` | Apply database migrations |
| `pnpm run preflight <G…> [USDC\|XLM] [ON\|OFF] [amount]` | Check whether a wallet can ramp; prints the trustline transaction to sign if one is missing |
| `pnpm run anchor:check <domain> [amount]` | Verify an anchor's SEP-1/10/24 setup and list its deposit/withdraw assets and limits; with SEP-38, the assets it quotes, which pairs' `quote_id` reaches SEP-24, and an indicative price |
| `pnpm run nightly:sep24` | One complete SEP-24 deposit through Rampart on testanchor.stellar.org, verified on Horizon, with its receipt recorded and verified on testnet (needs a database and `RECEIPTS_*`; `scripts/nightly-contract.sh` deploys a fresh receipts contract). GitHub Actions runs it every night |
| `pnpm run receipt:check <C…> <session id \| tx hash \| receipt id \| wallet> [TESTNET\|PUBLIC]` | Read on-chain receipts and confirm their delivery transactions (no key needed); a wallet lists its receipts from the contract's events |
| `cd contracts && cargo test` | Contract tests (`stellar contract build` for the WASM) |

Example on testnet:

```text
$ pnpm run preflight GC2ITVMY…MPGLNO USDC ON 25
XLM:     9998.8780074 (minimum 1.5000000, spendable 9997.8780074)
✗ Not ready:
  - [missing_trustline] The account has no trustline for USDC, so USDC cannot be delivered to it.
    Sign and submit this XDR to add the trustline: AAAAAgAAAAC0idWY…

$ pnpm run anchor:check testanchor.stellar.org
SEP-10 auth:     https://testanchor.stellar.org/auth
SEP-24 server:   https://testanchor.stellar.org/sep24
deposit          SRT (1–10), native (1–10), USDC (1–10)
withdraw         SRT (1–10), native (1–10), USDC (1–10)
SEP-38 server:   https://testanchor.stellar.org/sep38
  quotes         stellar:SRT:GCDNJUBQSX7AJWLJACMJ7I4BC3Z47BQUTMHEICZLE6MU4KQBRYG5JY6B
  quotes         stellar:USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
  quotes         stellar:native
  quotes         iso4217:USD (countries US, via WIRE)
  quotes         iso4217:CAD (countries CA, via WIRE)
  quote_id       deposit  USDC/USD  passed to SEP-24
  quote_id       withdraw USDC/USD  passed to SEP-24
  quote_id       deposit  USDC/CAD  passed to SEP-24
  quote_id       withdraw USDC/CAD  passed to SEP-24
  quote_id       deposit  XLM/USD   passed to SEP-24
  quote_id       withdraw XLM/USD   passed to SEP-24
  quote_id       deposit  XLM/CAD   passed to SEP-24
  quote_id       withdraw XLM/CAD   passed to SEP-24
Indicative:      10 iso4217:USD → 8.8235 stellar:USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
                 price 1.0200034, total price 1.1333371111, fee 1 iso4217:USD
```

## Configuration

All settings are environment variables validated at startup ([`src/config.ts`](../src/config.ts)); see [`.env.example`](../.env.example).

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL |
| `ENCRYPTION_KEY` | yes | 32-byte base64 key for secrets at rest |
| `STELLAR_NETWORK` | | `TESTNET` (default) or `PUBLIC` |
| `HORIZON_URL`, `USDC_ISSUER` | | Overrides; default to SDF Horizon and Circle's issuer |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | for Stripe | Onramp API + webhook signing secret |
| `MOONPAY_PUBLISHABLE_KEY`, `MOONPAY_SECRET_KEY`, `MOONPAY_WEBHOOK_KEY` | for MoonPay | Widget, URL signing, webhook verification |
| `TRANSAK_API_KEY`, `TRANSAK_API_SECRET` | for Transak (both or neither) | Widget and quotes; the secret only reaches Transak's token endpoint |
| `TRANSAK_ENV` | `STAGING` | `STAGING` (global-stg / api-stg.transak.com) or `PRODUCTION`; `TRANSAK_WIDGET_URL` and `TRANSAK_API_URL` override the hosts |
| `TRANSAK_NETWORK` | `stellar` | Transak's network name for Stellar |
| `MOONPAY_BUY_URL`, `MOONPAY_SELL_URL` | | Sandbox by default |
| `MOONPAY_CURRENCY_USDC`, `MOONPAY_CURRENCY_XLM` | | MoonPay currency codes for Stellar assets |
| `ANCHOR_DOMAINS` | for anchors | Comma-separated allowlist (default `testanchor.stellar.org`) |
| `SESSION_TTL_MINUTES`, `RECONCILE_INTERVAL_SECONDS` | | Session expiry and polling cadence |
| `STUCK_PROCESSING_MINUTES`, `STUCK_PROCESSING_ANCHOR_MINUTES`, `STUCK_AWAITING_PAYMENT_MINUTES`, `STUCK_OVERDUE_MINUTES`, `STUCK_UNVERIFIED_MINUTES` | | When a ramp counts as stuck, per status (defaults in `src/domain/stuck.ts`) |
| `RESEND_API_KEY`, `ALERT_EMAIL_FROM` | for alert emails | Email stuck-ramp alerts through Resend; unset, alerts are webhooks only |
| `SANDBOX_ENABLED`, `SANDBOX_STEP_SECONDS` | | Test mode on/off (default on) and the sandbox's step length |
| `WORKER_IN_PROCESS` | | Run the reconciler inside the API (default `true`; `false` with a separate worker) |
| `RECEIPTS_CONTRACT_ID`, `RECEIPTS_ATTESTER_SECRET` | for receipts | Record verified deliveries on-chain; set both or neither |
| `RATE_LIMIT_PER_MINUTE` | | Requests per minute per API key, client secret or IP (default 300, `0` = off); health checks and provider webhooks are exempt |
| `AUTH_RATE_LIMIT_PER_MINUTE` | | Sign-up, sign-in and wallet-challenge requests per minute per IP (default 10, `0` = off) |
| `USER_SESSION_DAYS` | | How long a dashboard sign-in lasts (default 30) |
| `TRUST_PROXY` | | Behind a reverse proxy, so client IPs come from `X-Forwarded-For`: the number of proxies in front (e.g. `1`), or `true` if the proxy overwrites the header, as Vercel does |
| `SOROBAN_RPC_URL` | | Soroban RPC override; defaults to SDF's testnet RPC (or a mainnet RPC on `PUBLIC`) |

## Repository layout

```text
.
├── Dockerfile · docker-compose.yml
├── contracts/ramp-receipts/    # Soroban contract: on-chain receipts of verified deliveries
├── prisma/schema.prisma        # projects, API keys, users, sessions, transitions, provider events, webhook deliveries
├── packages/sdk/               # @rampart/sdk: server client, webhook verification, browser runner
├── scripts/
│   ├── setup.sh                # first-time setup
│   ├── preflight.ts            # wallet readiness CLI
│   ├── check-anchor.ts         # anchor capability CLI
│   └── check-receipt.ts        # look receipts up in the contract (no key)
├── test/                       # sandbox unit tests, API and SDK end-to-end tests
└── src/
    ├── main.ts · app.ts        # HTTP server and routes
    ├── worker.ts               # standalone reconciler / webhook worker
    ├── cli/project-create.ts   # create a project and its keys
    ├── config.ts               # validated environment
    ├── domain/status.ts        # unified lifecycle + provider status mappings
    ├── domain/outcome.ts · failures.ts · stuck.ts · timeline.ts  # what the operations pages count and say
    ├── domain/quote.ts         # the normalized quote, SEP-38 asset ids, exact decimals
    ├── engine/
    │   ├── sessions.ts         # create, apply updates (state machine), verify, actions
    │   ├── inbound.ts          # provider webhook ingestion + deduplication
    │   ├── outbound.ts         # signed webhooks to projects: retries, resends, test events
    │   ├── reconciler.ts       # polling, expiry, verification retries, sandbox
    │   ├── receipts.ts         # record / refund on-chain receipts
    │   ├── quotes.ts           # list, sign, select and bind quotes; check them before use
    │   ├── operator/           # the operations pages' queries: overview, stuck, search, one ramp, webhook log
    │   └── serialize.ts        # public JSON shapes
    ├── http/                   # API key / client secret auth, sandbox checkout page
    ├── providers/
    │   ├── types.ts            # RampProvider interface, next_action types
    │   ├── stripe.ts           # Stripe Crypto Onramp (+ webhook verification)
    │   ├── moonpay.ts          # MoonPay buy/sell (URL signing + webhook verification)
    │   ├── anchor.ts           # SEP-1/10/24 (challenge validation, withdraw payment checks)
    │   ├── sep38.ts            # SEP-38 client (info, price, prices, quote) and parsers
    │   ├── sandbox.ts          # simulated provider for test mode
    │   ├── sandbox-quotes.ts   # deterministic sandbox quotes
    │   └── registry.ts
    ├── stellar/
    │   ├── network.ts          # network, Horizon, USDC issuers
    │   ├── horizon.ts          # minimal Horizon client
    │   ├── preflight.ts        # account, reserves, trustline checks
    │   ├── verify.ts           # on-chain delivery verification
    │   ├── receipts.ts         # Soroban client for the receipts contract
    │   ├── receipt-codec.ts    # receipt ids, amounts, assets, XDR decoding (also runs in the browser)
    │   └── receipt-reader.ts   # fetch-only reads: get, receipt_for_tx, events, Horizon (CLI and explorer)
    └── lib/                    # crypto (AES-GCM, HMAC), errors, db
```

## Roadmap

**Phase 1: foundation (this scaffold)**
- [x] Data model and migrations setup
- [x] Validated configuration
- [x] Stellar pre-flight (account, reserves, trustline) with unsigned fix-up XDR
- [x] On-chain delivery verification (payments, path payments, claimable balances, Stellar Asset Contract transfers, memo)
- [x] Unified status model and transition rules
- [x] Provider adapters: Stripe onramp, MoonPay buy/sell, SEP-24 anchors
- [x] Webhook signature verification (Stripe, MoonPay)
- [x] Setup, pre-flight and anchor-check scripts

**Phase 2: session API, test mode and SDK**
- [x] Project API keys, live and test (`project:create` CLI), and auth
- [x] `/v1/preflight` and `/v1/sessions` routes with idempotency (`external_reference`)
- [x] Anchor auth + withdraw payment routes, and browser (`/v1/client`) routes with per-session client secrets
- [x] Inbound webhook routes with event deduplication
- [x] Outbound signed webhooks with exponential backoff
- [x] Reconciler worker (poll open sessions, expire stale ones, retry verification)
- [x] Sandbox provider with failure scenarios (test mode)
- [x] `@rampart/sdk` SDK: server client, webhook verification, browser `next_action` runner
- [x] Dashboard: Supabase Auth (email + password, Google, GitHub) or wallet sign-in, projects and API keys
- [x] Docker image and docker-compose for self-hosting
- [x] Unit, integration and SDK end-to-end tests; CI
- [x] `ramp-receipts` Soroban contract: on-chain receipts of verified deliveries (testnet)
- [x] Public receipts explorer on the site: lookups by wallet, session, transaction or receipt id, read from the chain in the browser
- [ ] React component on top of the browser runner
- [ ] Sponsored reserves and fee bumps for unfunded wallets

**Phase 3: production**
- [x] SEP-38 quotes from anchors and the sandbox, bound to sessions, with `quote_id` passed to SEP-24
- [x] Quote comparison across anchors, Stripe and MoonPay (and Transak), ranked best first
- [x] Transak adapter: buy and sell widget, JWT-signed webhooks, order polling and quotes
- [x] SEP-6 (non-interactive) anchors, with SEP-12 KYC passed through
- [x] SEP-31 cross-border payouts: parties through SEP-12, firm quotes (context sep31), payout corridors
- [x] SEP-6 quotes: firm quotes (context sep6) sent through `deposit-exchange` and `withdraw-exchange`
- [x] Dashboard for project operators: success rates, failures, stuck ramps, and a timeline per ramp
- [x] Webhook delivery log with resend and test events
- [x] Stuck-session alerts (`ramp_session.stuck` webhook and email), configurable per status, and `/v1/metrics`
- [x] Nightly testnet run: a full SEP-24 deposit on testanchor.stellar.org with its receipt on testnet
- [ ] Receipts contract on mainnet, with the admin on a multisig

## Compliance note

Rampart is designed to be **non-custodial**: fiat handling, KYC/AML and
payouts are performed by the licensed providers (Stripe, MoonPay, anchors),
and the service never holds user funds or keys. Confirm the regulatory
position for your jurisdictions and use case with counsel before going live.
