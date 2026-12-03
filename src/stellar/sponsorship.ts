import { Account, BASE_FEE, Operation, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { networkPassphrase, toSdkAsset, type AssetRef } from "./network";
import { BASE_RESERVE } from "./preflight";

/**
 * Sponsored onboarding: one transaction in which a project's sponsor account
 * pays the reserves for a wallet's new account and its USDC trustline, so a
 * wallet with no XLM at all can receive a SEP-24 deposit.
 *
 *   beginSponsoringFutureReserves   source: sponsor   sponsoredId: wallet
 *   createAccount                   source: sponsor   destination: wallet, startingBalance 0
 *   changeTrust                     source: wallet    USDC, default limit
 *   endSponsoringFutureReserves     source: wallet
 *
 * When the account already exists, createAccount is left out. The sponsor is
 * the transaction's source, so it pays the fee and supplies the sequence
 * number; both the sponsor and the wallet sign.
 */

/** A new account holds two base reserves; a trustline one more. */
export const sponsoredReserveXlm = (createAccount: boolean) => (createAccount ? 3 : 1) * BASE_RESERVE;

export const onboardingOperationCount = (createAccount: boolean) => (createAccount ? 4 : 3);

/** changeTrust without a limit sets the largest one; anything else is refused. */
export const DEFAULT_TRUST_LIMIT = "922337203685.4775807";

/** Default fee: the network's base fee for each operation. */
export const defaultFeeStroops = (createAccount: boolean) => Number(BASE_FEE) * onboardingOperationCount(createAccount);

export type OnboardingPlan = {
  sponsor: string;
  /** The sponsor account's current sequence number; the transaction uses the next one. */
  sponsorSequence: string;
  wallet: string;
  asset: AssetRef;
  createAccount: boolean;
  /** Total fee for the transaction, in stroops. */
  feeStroops: number;
  /** How long the wallet and the sponsor have to sign and submit it. */
  timeoutSeconds: number;
  now?: Date;
};

export type PreparedOnboarding = {
  xdr: string;
  hash: string;
  /** The transaction's own sequence number (the sponsor's + 1). */
  sequence: string;
  /** Total fee actually set: a multiple of the operation count. */
  feeStroops: number;
  expiresAt: Date;
};

export function buildSponsoredOnboarding(plan: OnboardingPlan): PreparedOnboarding {
  if (!plan.asset.issuer) throw new Error("Sponsored onboarding needs an issued asset.");
  const ops = onboardingOperationCount(plan.createAccount);
  const perOp = Math.floor(plan.feeStroops / ops);
  const maxTime = Math.floor((plan.now ?? new Date()).getTime() / 1000) + plan.timeoutSeconds;

  const builder = new TransactionBuilder(new Account(plan.sponsor, plan.sponsorSequence), {
    fee: String(perOp),
    networkPassphrase: networkPassphrase(),
    timebounds: { minTime: 0, maxTime },
  }).addOperation(Operation.beginSponsoringFutureReserves({ sponsoredId: plan.wallet, source: plan.sponsor }));
  if (plan.createAccount) {
    builder.addOperation(Operation.createAccount({ destination: plan.wallet, startingBalance: "0", source: plan.sponsor }));
  }
  const tx = builder
    .addOperation(Operation.changeTrust({ asset: toSdkAsset(plan.asset), source: plan.wallet }))
    .addOperation(Operation.endSponsoringFutureReserves({ source: plan.wallet }))
    .build();

  return {
    xdr: tx.toXDR(),
    hash: Buffer.from(tx.hash()).toString("hex"),
    sequence: tx.sequence,
    feeStroops: Number(tx.fee),
    expiresAt: new Date(maxTime * 1000),
  };
}
