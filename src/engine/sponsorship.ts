import type { Project, RampSession } from "@prisma/client";
import { StrKey } from "@stellar/stellar-sdk";
import { config } from "../config";
import { TERMINAL } from "../domain/status";
import { ApiError, badRequest } from "../lib/errors";
import { usdc } from "../stellar/network";

/**
 * Sponsored onboarding (testnet): a project's sponsor account pays the
 * reserves for a wallet's account and USDC trustline so the wallet can
 * receive a SEP-24 deposit without holding any XLM. Rampart prepares and
 * checks the transaction; the project signs it with its sponsor key on its
 * own server. See src/stellar/sponsorship.ts for the transaction itself.
 */

export type SponsorshipLimits = {
  /** Sponsored onboardings one wallet may ever get. */
  perWallet: number;
  /** Sponsorship requests one IP address may make per rolling hour. */
  perIpPerHour: number;
  /** Sponsored onboardings per UTC day. */
  perDay: number;
  /** Fee ceiling per sponsored transaction, in stroops. */
  maxFeeStroops: number;
};

export const DEFAULT_LIMITS: SponsorshipLimits = { perWallet: 1, perIpPerHour: 5, perDay: 20, maxFeeStroops: 10_000 };

export function limitsOf(project: Project): SponsorshipLimits {
  return {
    perWallet: project.sponsorWalletLimit,
    perIpPerHour: project.sponsorIpHourlyLimit,
    perDay: project.sponsorDailyLimit,
    maxFeeStroops: project.sponsorMaxFeeStroops,
  };
}

/** Midnight UTC at the start of `now`'s day. */
export function utcDayStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

const notEligible = (reason: string, message: string) => new ApiError(422, "session_not_eligible", message, { reason });

/**
 * Sponsorship is for one thing only: a live SEP-24 USDC deposit on testnet
 * that hasn't finished, to the wallet the session was opened for, by a
 * project that has named its sponsor account.
 */
export function assertEligible(caller: { project: Project; livemode: boolean }, session: RampSession, wallet: string): string {
  if (config().STELLAR_NETWORK !== "TESTNET") {
    throw new ApiError(403, "sponsorship_testnet_only", "Sponsored onboarding is only available on testnet.");
  }
  const sponsor = caller.project.sponsorAccount;
  if (!sponsor || !StrKey.isValidEd25519PublicKey(sponsor)) {
    throw badRequest("sponsor_not_configured", "Set the project's sponsor account before asking for sponsorships.");
  }
  if (!session.livemode || session.provider === "SANDBOX") {
    throw notEligible("test_mode", "Test-mode sessions run on the sandbox and need no onboarding.");
  }
  if (session.provider !== "ANCHOR" || session.direction !== "ON") {
    throw notEligible("not_anchor_deposit", "Only SEP-24 deposits (ANCHOR on-ramps) can be sponsored.");
  }
  const asset = usdc();
  if (session.assetCode !== asset.code || session.assetIssuer !== asset.issuer) {
    throw notEligible("not_usdc", "Only USDC deposits can be sponsored.");
  }
  if (TERMINAL.has(session.status) || session.status === "PROCESSING") {
    throw notEligible("session_closed", `The session is ${session.status}; onboarding has to happen before the deposit.`);
  }
  if (session.expiresAt <= new Date()) {
    throw notEligible("session_expired", "The session has expired.");
  }
  if (session.walletAddress !== wallet) {
    throw notEligible("wallet_mismatch", "The wallet is not the one the session was opened for.");
  }
  if (wallet === sponsor) {
    throw notEligible("wallet_is_sponsor", "The sponsor account can't sponsor itself.");
  }
  return sponsor;
}
