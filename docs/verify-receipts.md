# Verifying a receipt

When Rampart sees a live delivery succeed on Stellar, it records a receipt in the
[ramp-receipts contract](../contracts/ramp-receipts). You don't have to take
Rampart's word for that receipt, or for what its dashboard shows. This guide covers
the three ways to check one yourself. None of them needs a key, an account or a
sign-in, and none asks Rampart's servers anything.

| Way | For | Where |
| --- | --- | --- |
| Public receipt page | anyone: users, support teams, auditors | `https://rampartpay.xyz/r/<id>` |
| SDK helper | your app or back office | `verifyReceipt` from `@rampart/sdk/receipts` |
| CLI script | developers, in a terminal | `pnpm run receipt:check <contract> <id>` |

All three run the same code (`src/stellar/receipt-reader.ts`). The page and the SDK
add a verdict on top of it (`src/stellar/receipt-verify.ts`). The deployed contract
isn't changed.

## What gets checked

`<id>` can be any of these:

- **a receipt id:** 64 hex characters, a session's `receipt.receipt_id`;
- **a session id:** Rampart's UUID, which is hashed (SHA-256) into the receipt id;
- **a delivery transaction hash:** the contract's `receipt_for_tx` gives its receipt.

Then:

1. **The receipt** is read from the contract over Soroban RPC (`get`), by simulating a read-only call.
2. **The delivery transaction** the receipt names is read from Horizon. It must exist and have succeeded.
3. **The delivery** must move the receipt's asset to the receipt's wallet (an on-ramp) or from it (an off-ramp).
   Payments, path payments, claimable balances the wallet can claim and Stellar Asset Contract transfers all
   count, the same way Rampart counted them before recording.
4. **The amount** moved must equal the receipt's amount, to the stroop.
5. **A refund**, if the receipt was marked refunded with a refund transaction, must exist on Horizon and have succeeded.
6. **What you expected**, if you passed it (a wallet, amount, asset, direction, delivery transaction or status), must match the contract.

## The four results

| Result | Means | What to do |
| --- | --- | --- |
| **verified** | The contract has the receipt, and Stellar shows the delivery it describes. | Nothing: it's real. |
| **mismatched** | The contract has the receipt, but a check failed: the delivery is missing, failed, paid someone else, moved a different amount or asset, or differs from what you expected. The reason names the first failed check. | Treat the delivery as unconfirmed. Send the page link to Rampart support. |
| **not found** | The contract has no receipt for this id. | Check the id. Receipts are written only for **live** deliveries, a little after the session completes. Test-mode sessions never get one. |
| **temporarily unavailable** | Soroban RPC or Horizon couldn't be read, so nothing was decided. | Try again in a moment. |

## Public receipt page

Open `https://rampartpay.xyz/r/<id>`, for example the
[known testnet receipt](https://rampartpay.xyz/r/21f8bf4d3c7a6239f313b1861d5405b0078e6a5c8d4241ce1b3d32c2b7d046f0).
The page shows the result, each check, the receipt as the contract stores it, and
links to [Stellar Expert](https://stellar.expert) for the contract, wallet, delivery
and refund transactions. Anyone can open it, signed in or not, and share the link.

To hold the receipt to what you were shown elsewhere, add query parameters. Each one
becomes a check:

```text
https://rampartpay.xyz/r/<id>?wallet=G...&amount=25.5&asset=XLM
```

The dashboard's **On-chain receipt** links do this with the session's wallet, amount
and asset. If the dashboard ever disagrees with the chain, the page says
**Mismatched**.

## SDK helper

```ts
import { verifyReceipt, receiptPageUrl } from "@rampart/sdk/receipts";

const session = await ramp.sessions.retrieve(id);
if (session.receipt) {
  const result = await verifyReceipt(session.receipt.receipt_id, {
    contractId: session.receipt.contract_id,
    expected: { wallet: session.wallet_address, amount: session.crypto_amount ?? undefined },
  });

  if (result.status === "verified") {
    // delivered, independently confirmed
  } else if (result.status === "temporarily_unavailable") {
    // retry later; nothing was decided
  } else {
    console.warn(result.reason, receiptPageUrl(result.id));
  }
}
```

- It never throws for an outage: that comes back as `temporarily_unavailable`, with `unavailable.source`.
- `result.checks` lists every check (`id`, `ok`, `label`, `detail`), and `result.links` holds the Stellar Expert pages.
- Options: `network` (`TESTNET`, the default, or `PUBLIC`), `rpcUrl` and `horizonUrl` to use your own nodes, and `fetch`.
- It works in Node 18+ and in browsers. It needs `@stellar/stellar-sdk` 17, a peer dependency.

## CLI script

```sh
pnpm run receipt:check CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT 44a12070-a5d7-4fa3-9a10-af8dc923c1fc
```

It prints the receipt and whether its delivery transaction succeeded on Horizon.
Passing a wallet (`G...`) instead of an id lists all of that wallet's receipts.

## Checking it by hand

If you'd rather not run any of Rampart's code:

1. Open the contract on Stellar Expert:
   [`CDJK4Y5O…WKUYT`](https://stellar.expert/explorer/testnet/contract/CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT)
   (testnet). Its events include `("receipt", "recorded", <receipt id>)` with the wallet and amount.
2. Call `get(<receipt id>)` on the contract with any Soroban client, such as `stellar contract invoke ... -- get --receipt_id <hex>`.
3. Open the delivery transaction on Stellar Expert or at `https://horizon-testnet.stellar.org/transactions/<hash>/operations`,
   and compare the payee, asset and amount.

## Testnet

Testnet is reset from time to time, which wipes the contract and every receipt in it.
After a reset, receipts recorded before it come back **not found**, and the contract
is redeployed at a new address.
