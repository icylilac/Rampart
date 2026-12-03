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

export type OnboardingExpectation = {
  sponsor: string;
  wallet: string;
  asset: AssetRef;
  createAccount: boolean;
  /** The sequence number the transaction must carry. */
  sequence: string;
  /** The fee ceiling, in stroops, for the whole transaction. */
  maxFeeStroops: number;
  /** When known, the exact fee the transaction was prepared with. */
  feeStroops?: number;
  /** When known, the exact maxTime it was prepared with (Unix seconds). */
  maxTime?: number;
};

/**
 * Checks a sponsored onboarding transaction operation by operation. Returns
 * what is wrong with it, in words; an empty list means it is exactly the
 * onboarding expected and nothing more. Anything unexpected is a problem: an
 * extra or missing operation, another source account, another asset or
 * trust limit, a different sequence number, a fee above the ceiling, a memo,
 * or preconditions beyond a time limit.
 */
export function checkSponsoredOnboarding(tx: Transaction, expected: OnboardingExpectation): string[] {
  const problems: string[] = [];
  const { sponsor, wallet } = expected;

  if (tx.source !== sponsor) problems.push(`transaction source is ${tx.source}, expected the sponsor ${sponsor}`);
  if (tx.sequence !== expected.sequence) problems.push(`sequence number is ${tx.sequence}, expected ${expected.sequence}`);

  const fee = Number(tx.fee);
  if (!Number.isInteger(fee) || fee > expected.maxFeeStroops) {
    problems.push(`fee is ${tx.fee} stroops, above the ceiling of ${expected.maxFeeStroops}`);
  } else if (expected.feeStroops !== undefined && fee !== expected.feeStroops) {
    problems.push(`fee is ${tx.fee} stroops, expected ${expected.feeStroops}`);
  }

  if (tx.memo.type !== "none") problems.push("unexpected memo");
  const tb = tx.timeBounds;
  if (!tb || Number(tb.maxTime) === 0) problems.push("the transaction has no time limit");
  else {
    if (Number(tb.minTime) !== 0) problems.push("unexpected minTime");
    if (expected.maxTime !== undefined && Number(tb.maxTime) !== expected.maxTime) {
      problems.push(`maxTime is ${tb.maxTime}, expected ${expected.maxTime}`);
    }
  }
  if (tx.ledgerBounds || tx.minAccountSequence || Number(tx.minAccountSequenceAge ?? 0) || tx.minAccountSequenceLedgerGap || tx.extraSigners?.length) {
    problems.push("unexpected preconditions");
  }

  const want = expected.createAccount
    ? ["beginSponsoringFutureReserves", "createAccount", "changeTrust", "endSponsoringFutureReserves"]
    : ["beginSponsoringFutureReserves", "changeTrust", "endSponsoringFutureReserves"];
  const got = tx.operations.map((op) => op.type);
  if (got.join() !== want.join()) {
    problems.push(`operations are [${got.join(", ")}], expected [${want.join(", ")}]`);
    return problems;
  }

  const source = (op: { source?: string }) => op.source ?? tx.source;
  for (const op of tx.operations) {
    switch (op.type) {
      case "beginSponsoringFutureReserves":
        if (source(op) !== sponsor) problems.push(`beginSponsoringFutureReserves source is ${source(op)}, expected the sponsor`);
        if (op.sponsoredId !== wallet) problems.push(`beginSponsoringFutureReserves sponsors ${op.sponsoredId}, expected ${wallet}`);
        break;
      case "createAccount":
        if (source(op) !== sponsor) problems.push(`createAccount source is ${source(op)}, expected the sponsor`);
        if (op.destination !== wallet) problems.push(`createAccount creates ${op.destination}, expected ${wallet}`);
        if (Number(op.startingBalance) !== 0) problems.push(`createAccount starting balance is ${op.startingBalance}, expected 0`);
        break;
      case "changeTrust": {
        if (source(op) !== wallet) problems.push(`changeTrust source is ${source(op)}, expected the wallet`);
        const line = op.line as { getCode?: () => string; getIssuer?: () => string; isNative?: () => boolean };
        const ok = typeof line.getCode === "function" && !line.isNative?.() && line.getCode() === expected.asset.code && line.getIssuer?.() === expected.asset.issuer;
        if (!ok) problems.push(`changeTrust is not for ${expected.asset.code} issued by ${expected.asset.issuer}`);
        if (op.limit !== DEFAULT_TRUST_LIMIT) problems.push(`changeTrust limit is ${op.limit}, expected the default`);
        break;
      }
      case "endSponsoringFutureReserves":
        if (source(op) !== wallet) problems.push(`endSponsoringFutureReserves source is ${source(op)}, expected the wallet`);
        break;
    }
  }
  return problems;
}
