import { FeeBumpTransaction, Keypair, Networks, StrKey, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { RampartSponsorshipError } from "./errors.js";

/**
 * Server-side helpers for sponsored onboarding (testnet). Your sponsor
 * account's secret key stays on your server: Rampart prepares the
 * transaction, you check it here and sign it, then submit it with
 * `ramp.sponsorships.submit`.
 *
 *   import { signSponsoredOnboarding } from "@rampart/sdk/sponsor";
 *
 *   const { sponsorship } = await ramp.preflight({ wallet_address, sponsor: { session_id, customer_ip } });
 *   const walletSigned = await askTheWalletToSign(sponsorship.xdr);
 *   const signed = signSponsoredOnboarding(walletSigned, process.env.SPONSOR_SECRET!, {
 *     wallet: wallet_address,          // from your own records, not from the response
 *     sequence: sponsorship.sequence,
 *   });
 *   await ramp.sponsorships.submit(sponsorship.id, signed);
 *
 * Never sign anything with the sponsor key that hasn't passed this check:
 * the sponsor is the transaction's source, so an extra operation could pay
 * out of its balance.
 *
 * Needs `@stellar/stellar-sdk` 17 (a peer dependency).
 */

/** Circle's USDC on testnet. */
export const TESTNET_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const DEFAULT_MAX_FEE_STROOPS = 10_000;
/** Rampart's onboardings expire 15 minutes after they are prepared. */
export const DEFAULT_MAX_VALIDITY_SECONDS = 15 * 60;
const DEFAULT_TRUST_LIMIT = "922337203685.4775807";

export type SponsoredOnboardingExpectation = {
  /** Your sponsor account (G...). Taken from the key when signing. */
  sponsor: string;
  /** The wallet being onboarded, from your own records. */
  wallet: string;
  /** Defaults to testnet; sponsored onboarding is testnet only. */
  networkPassphrase?: string;
  usdcIssuer?: string;
  /** The sequence number the transaction must carry, e.g. the sponsorship's `sequence`. */
  sequence?: string;
  /** Your fee ceiling for the whole transaction, in stroops. Default 10,000. */
  maxFeeStroops?: number;
  /** Whether the account is created too; either shape is accepted when omitted. */
  createAccount?: boolean;
  /** The longest the transaction may stay valid from now. Default 15 minutes. */
  maxValiditySeconds?: number;
  now?: Date;
};

function parse(xdr: string, passphrase: string): Transaction {
  let parsed;
  try {
    parsed = TransactionBuilder.fromXDR(xdr, passphrase);
  } catch {
    throw new RampartSponsorshipError("The XDR is not a transaction.", ["the XDR does not parse"]);
  }
  if (parsed instanceof FeeBumpTransaction) {
    throw new RampartSponsorshipError("Refusing to sign a fee-bump transaction.", ["fee-bump transactions are not onboardings"]);
  }
  return parsed;
}

/**
 * Everything about the transaction that isn't the expected onboarding, in
 * words. An empty list means it is exactly
 *
 *   beginSponsoringFutureReserves  (sponsor → wallet)
 *   createAccount                  (sponsor; wallet, starting balance 0)   [new accounts only]
 *   changeTrust                    (wallet; USDC, default limit)
 *   endSponsoringFutureReserves    (wallet)
 *
 * from the sponsor as source, with the expected sequence number, a fee
 * within the ceiling, no memo and a short time limit.
 */
export function checkSponsoredOnboarding(xdr: string, expected: SponsoredOnboardingExpectation): string[] {
  const passphrase = expected.networkPassphrase ?? Networks.TESTNET;
  if (passphrase === Networks.PUBLIC) return ["sponsored onboarding is for testnet only"];
  for (const [name, key] of [["sponsor", expected.sponsor], ["wallet", expected.wallet]] as const) {
    if (!StrKey.isValidEd25519PublicKey(key)) return [`expected ${name} is not a Stellar account`];
  }
  let tx: Transaction;
  try {
    tx = parse(xdr, passphrase);
  } catch (e) {
    return (e as RampartSponsorshipError).problems;
  }

  const { sponsor, wallet } = expected;
  const issuer = expected.usdcIssuer ?? TESTNET_USDC_ISSUER;
  const maxFee = expected.maxFeeStroops ?? DEFAULT_MAX_FEE_STROOPS;
  const problems: string[] = [];

  if (tx.source !== sponsor) problems.push(`transaction source is ${tx.source}, expected your sponsor ${sponsor}`);
  if (expected.sequence !== undefined && tx.sequence !== expected.sequence) {
    problems.push(`sequence number is ${tx.sequence}, expected ${expected.sequence}`);
  }
  const fee = Number(tx.fee);
  if (!Number.isInteger(fee) || fee > maxFee) problems.push(`fee is ${tx.fee} stroops, above your ceiling of ${maxFee}`);
  if (tx.memo.type !== "none") problems.push("unexpected memo");

  const now = Math.floor((expected.now ?? new Date()).getTime() / 1000);
  const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
  if (!maxTime) problems.push("the transaction has no time limit");
  else if (maxTime > now + (expected.maxValiditySeconds ?? DEFAULT_MAX_VALIDITY_SECONDS)) problems.push("the transaction stays valid for too long");
  else if (maxTime <= now) problems.push("the transaction has expired");
  if (Number(tx.timeBounds?.minTime ?? 0) !== 0) problems.push("unexpected minTime");
  if (tx.ledgerBounds || tx.minAccountSequence || Number(tx.minAccountSequenceAge ?? 0) || tx.minAccountSequenceLedgerGap || tx.extraSigners?.length) {
    problems.push("unexpected preconditions");
  }

  const got = tx.operations.map((op) => op.type);
  const full = ["beginSponsoringFutureReserves", "createAccount", "changeTrust", "endSponsoringFutureReserves"];
  const trustOnly = ["beginSponsoringFutureReserves", "changeTrust", "endSponsoringFutureReserves"];
  const allowed = expected.createAccount === undefined ? [full, trustOnly] : [expected.createAccount ? full : trustOnly];
  if (!allowed.some((want) => want.join() === got.join())) {
    problems.push(`operations are [${got.join(", ")}], expected [${allowed[0].join(", ")}]`);
    return problems;
  }

  const source = (op: { source?: string }) => op.source ?? tx.source;
  for (const op of tx.operations) {
    switch (op.type) {
      case "beginSponsoringFutureReserves":
        if (source(op) !== sponsor) problems.push(`beginSponsoringFutureReserves source is ${source(op)}, expected your sponsor`);
        if (op.sponsoredId !== wallet) problems.push(`beginSponsoringFutureReserves sponsors ${op.sponsoredId}, expected ${wallet}`);
        break;
      case "createAccount":
        if (source(op) !== sponsor) problems.push(`createAccount source is ${source(op)}, expected your sponsor`);
        if (op.destination !== wallet) problems.push(`createAccount creates ${op.destination}, expected ${wallet}`);
        if (Number(op.startingBalance) !== 0) problems.push(`createAccount starting balance is ${op.startingBalance}, expected 0`);
        break;
      case "changeTrust": {
        if (source(op) !== wallet) problems.push(`changeTrust source is ${source(op)}, expected the wallet`);
        const line = op.line as { getCode?: () => string; getIssuer?: () => string; isNative?: () => boolean };
        const ok = typeof line.getCode === "function" && !line.isNative?.() && line.getCode() === "USDC" && line.getIssuer?.() === issuer;
        if (!ok) problems.push(`changeTrust is not for USDC issued by ${issuer}`);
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

/** Throws RampartSponsorshipError, listing every problem, unless the transaction is exactly the expected onboarding. */
export function verifySponsoredOnboarding(xdr: string, expected: SponsoredOnboardingExpectation): Transaction {
  const problems = checkSponsoredOnboarding(xdr, expected);
  if (problems.length) throw new RampartSponsorshipError("Refusing to sign: this is not the expected sponsored onboarding.", problems);
  return parse(xdr, expected.networkPassphrase ?? Networks.TESTNET);
}

/**
 * Checks the onboarding and, only if it passes, signs it with your sponsor
 * key. Signatures already on it (the wallet's) are kept. Returns the signed XDR.
 */
export function signSponsoredOnboarding(
  xdr: string,
  sponsorKey: Keypair | string,
  expected: Omit<SponsoredOnboardingExpectation, "sponsor"> & { sponsor?: string },
): string {
  const keypair = typeof sponsorKey === "string" ? Keypair.fromSecret(sponsorKey) : sponsorKey;
  if (expected.sponsor !== undefined && expected.sponsor !== keypair.publicKey()) {
    throw new RampartSponsorshipError("The key is not the expected sponsor's.", ["the signing key does not match the expected sponsor"]);
  }
  const tx = verifySponsoredOnboarding(xdr, { ...expected, sponsor: keypair.publicKey() });
  tx.sign(keypair);
  return tx.toXDR();
}
