import { Prisma, type Project, type RampSession, type Sponsorship } from "@prisma/client";
import { FeeBumpTransaction, Keypair, StrKey, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { config } from "../config";
import { TERMINAL } from "../domain/status";
import { db } from "../lib/db";
import { ApiError, badRequest, conflict, upstream } from "../lib/errors";
import { networkPassphrase, usdc } from "../stellar/network";
import { preflight, type PreflightResult } from "../stellar/preflight";
import {
  buildSponsoredOnboarding,
  checkSponsoredOnboarding,
  defaultFeeStroops,
  onboardingOperationCount,
  sponsoredReserveXlm,
} from "../stellar/sponsorship";
import { getSession, horizonClient, type Caller } from "./sessions";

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

/** How long the wallet and the project have to sign and submit a prepared onboarding. */
export const SPONSORSHIP_TTL_SECONDS = 15 * 60;

/** The network's minimum fee per operation, in stroops. */
const MIN_FEE_PER_OP = 100;

/** Sponsorships that hold (or may yet hold) the sponsor's reserves. */
const holding = (now: Date): Prisma.SponsorshipWhereInput => ({
  OR: [{ status: { in: ["SUBMITTED", "CONFIRMED"] } }, { status: "PREPARED", expiresAt: { gt: now } }],
});

const limitError = (status: number, code: string, message: string, details: Record<string, unknown>) =>
  new ApiError(status, code, message, details);

/** Locks the project's row for the rest of the transaction, so its limits are counted one request at a time. */
const lockProject = (tx: Prisma.TransactionClient, projectId: string) =>
  tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`;

export type PrepareInput = { sessionId: string; wallet: string; ip: string; feeStroops?: number };

/**
 * Pre-flight with a sponsored onboarding: checks the session and the
 * project's limits, then prepares the transaction that creates the wallet's
 * account and USDC trustline with the sponsor's reserves. Returns no
 * sponsorship when the wallet already has both.
 *
 * Every request counts toward the per-IP limit, granted or not. Onboardings
 * count toward the per-wallet and per-day limits from the moment they are
 * prepared, until they expire unsubmitted or fail.
 */
export async function prepareSponsorship(
  caller: Caller,
  input: PrepareInput,
  now = new Date(),
): Promise<{ preflight: PreflightResult; sponsorship: Sponsorship | null }> {
  if (!StrKey.isValidEd25519PublicKey(input.wallet)) {
    throw badRequest("invalid_wallet", "wallet_address must be a Stellar account (G...).");
  }
  const project = caller.project;
  const limits = limitsOf(project);

  // Per IP: record the request, then count this hour's. This comes first so
  // that refused requests (wrong session, closed session...) count as well.
  const hourAgo = new Date(now.getTime() - 3600_000);
  const ipCount = await db().$transaction(async (tx) => {
    await lockProject(tx, project.id);
    await tx.sponsorshipRequest.create({ data: { projectId: project.id, ip: input.ip, createdAt: now } });
    return tx.sponsorshipRequest.count({ where: { projectId: project.id, ip: input.ip, createdAt: { gt: hourAgo } } });
  });
  if (ipCount > limits.perIpPerHour) {
    throw limitError(429, "sponsorship_ip_limit", `This IP address has made ${limits.perIpPerHour} sponsorship requests in the last hour.`, {
      limit: limits.perIpPerHour,
    });
  }

  const session = await getSession(caller, input.sessionId);
  const sponsor = assertEligible(caller, session, input.wallet);
  const asset = usdc();
  const pf = await preflight(horizonClient(), { wallet: input.wallet, asset, direction: "ON", sponsored: true });
  if (!pf.onboarding) return { preflight: pf, sponsorship: null };
  const createAccount = pf.onboarding.create_account;

  const fee = input.feeStroops ?? Math.min(defaultFeeStroops(createAccount), limits.maxFeeStroops);
  if (fee > limits.maxFeeStroops) {
    throw badRequest("fee_above_ceiling", `fee_stroops is above the project's ceiling of ${limits.maxFeeStroops} stroops.`, {
      limit: limits.maxFeeStroops,
    });
  }
  const ops = onboardingOperationCount(createAccount);
  if (fee < MIN_FEE_PER_OP * ops) {
    throw badRequest("fee_too_low", `The transaction has ${ops} operations and needs a fee of at least ${MIN_FEE_PER_OP * ops} stroops.`);
  }

  const sponsorAcct = await horizonClient().account(sponsor);
  if (!sponsorAcct) throw upstream("sponsor_account_not_found", "The project's sponsor account does not exist on Stellar.");
  const reserve = sponsoredReserveXlm(createAccount);
  const native = sponsorAcct.balances.find((b) => b.asset_type === "native");
  const sponsoring = (sponsorAcct.num_sponsoring ?? 0) - (sponsorAcct.num_sponsored ?? 0);
  const sponsorMinimum = (2 + sponsorAcct.subentry_count + sponsoring) * 0.5;
  const spare = Number(native?.balance ?? 0) - Number(native?.selling_liabilities ?? 0) - sponsorMinimum;
  if (spare < reserve + fee / 1e7) {
    throw new ApiError(422, "sponsor_insufficient_xlm", `The sponsor account needs ${reserve} XLM of spare balance for the reserves, plus the fee.`, {
      spare: spare.toFixed(7),
    });
  }

  const prepared = buildSponsoredOnboarding({
    sponsor,
    sponsorSequence: sponsorAcct.sequence,
    wallet: input.wallet,
    asset,
    createAccount,
    feeStroops: fee,
    timeoutSeconds: SPONSORSHIP_TTL_SECONDS,
    now,
  });

  const sponsorship = await db().$transaction(async (tx) => {
    await lockProject(tx, project.id);
    const forWallet = await tx.sponsorship.count({ where: { projectId: project.id, walletAddress: input.wallet, ...holding(now) } });
    if (forWallet >= limits.perWallet) {
      throw limitError(409, "sponsorship_wallet_limit", `This wallet has already had ${limits.perWallet} sponsored onboarding${limits.perWallet === 1 ? "" : "s"}.`, {
        limit: limits.perWallet,
      });
    }
    const dayStart = utcDayStart(now);
    const today = await tx.sponsorship.count({ where: { projectId: project.id, createdAt: { gte: dayStart }, ...holding(now) } });
    if (today >= limits.perDay) {
      throw limitError(429, "sponsorship_daily_limit", `The project has used its ${limits.perDay} sponsored onboardings for today (UTC).`, {
        limit: limits.perDay,
        resets_at: new Date(dayStart.getTime() + 86400_000).toISOString(),
      });
    }
    return tx.sponsorship.create({
      data: {
        projectId: project.id,
        sessionId: session.id,
        walletAddress: input.wallet,
        sponsorAccount: sponsor,
        ip: input.ip,
        createAccount,
        assetCode: asset.code,
        assetIssuer: asset.issuer!,
        sequence: prepared.sequence,
        feeStroops: prepared.feeStroops,
        reserveXlm: reserve,
        xdr: prepared.xdr,
        txHash: prepared.hash,
        expiresAt: prepared.expiresAt,
        createdAt: now,
      },
    });
  });
  return { preflight: pf, sponsorship };
}

/** Did `account`'s master key sign the transaction? */
function signedBy(tx: Transaction, account: string): boolean {
  const kp = Keypair.fromPublicKey(account);
  const hint = kp.signatureHint();
  const hash = tx.hash();
  return tx.signatures.some((sig) => Buffer.from(sig.hint.toBytes()).equals(Buffer.from(hint)) && kp.verify(hash, sig.signature));
}

export async function getSponsorship(caller: Caller, id: string): Promise<Sponsorship> {
  const s = await db().sponsorship.findFirst({ where: { id, projectId: caller.project.id } });
  if (!s) throw new ApiError(404, "not_found", "Sponsorship not found.");
  return s;
}

/**
 * Submits a sponsored onboarding signed by the wallet and the sponsor. It is
 * checked again first, operation by operation, against what was prepared:
 * Rampart submits nothing signed with a sponsor key that isn't exactly the
 * onboarding it prepared.
 */
export async function submitSponsorship(caller: Caller, id: string, signedXdr: string, now = new Date()): Promise<Sponsorship> {
  const s = await getSponsorship(caller, id);
  if (s.status !== "PREPARED") throw conflict("sponsorship_not_pending", `This sponsorship is ${s.status}, not waiting to be submitted.`);
  if (s.expiresAt <= now) {
    await db().sponsorship.update({ where: { id }, data: { status: "FAILED", failureReason: "expired before it was submitted" } });
    throw conflict("sponsorship_expired", "This sponsorship expired before it was submitted. Ask for a new one.");
  }
  // The session must still be open and the project's sponsor unchanged.
  const session = await getSession(caller, s.sessionId);
  if (assertEligible(caller, session, s.walletAddress) !== s.sponsorAccount) {
    throw conflict("sponsor_changed", "The project's sponsor account changed after this sponsorship was prepared.");
  }

  let tx: Transaction;
  try {
    const parsed = TransactionBuilder.fromXDR(signedXdr, networkPassphrase());
    if (parsed instanceof FeeBumpTransaction) throw new Error("fee bump");
    tx = parsed;
  } catch {
    throw badRequest("invalid_xdr", "signed_xdr is not a transaction for this network.");
  }
  const problems = checkSponsoredOnboarding(tx, {
    sponsor: s.sponsorAccount,
    wallet: s.walletAddress,
    asset: { code: s.assetCode, issuer: s.assetIssuer },
    createAccount: s.createAccount,
    sequence: s.sequence,
    maxFeeStroops: limitsOf(caller.project).maxFeeStroops,
    feeStroops: s.feeStroops,
    maxTime: Math.floor(s.expiresAt.getTime() / 1000),
  });
  if (problems.length === 0 && Buffer.from(tx.hash()).toString("hex") !== s.txHash) {
    problems.push("the transaction is not the one prepared");
  }
  if (problems.length) {
    throw badRequest("sponsorship_mismatch", "The signed transaction is not the onboarding that was prepared.", problems);
  }
  const missing = [
    ...(signedBy(tx, s.sponsorAccount) ? [] : ["sponsor"]),
    ...(signedBy(tx, s.walletAddress) ? [] : ["wallet"]),
  ];
  if (missing.length) {
    throw badRequest("missing_signature", `The transaction still needs the ${missing.join(" and the ")}'s signature.`, { missing });
  }

  // Claim it, so two submissions can't both go out.
  const claimed = await db().sponsorship.updateMany({ where: { id, status: "PREPARED" }, data: { status: "SUBMITTED", submittedAt: now } });
  if (claimed.count === 0) throw conflict("sponsorship_not_pending", "This sponsorship is already being submitted.");

  let result: Awaited<ReturnType<ReturnType<typeof horizonClient>["submit"]>>;
  try {
    result = await horizonClient().submit(signedXdr);
  } catch {
    // Unknown outcome: it stays SUBMITTED and keeps holding its place.
    throw upstream("stellar_unavailable", "Could not reach Stellar. The transaction may still be applied; check the sponsorship again.");
  }
  if (!result.successful) {
    const codes = (result.extras as { result_codes?: unknown } | undefined)?.result_codes;
    const updated = await db().sponsorship.update({
      where: { id },
      data: { status: "FAILED", failureReason: `Stellar rejected it: ${JSON.stringify(codes ?? "unknown")}` },
    });
    throw upstream("stellar_submit_failed", "Stellar rejected the onboarding transaction.", { sponsorship: serializeSponsorship(updated), result_codes: codes });
  }
  return db().sponsorship.update({ where: { id }, data: { status: "CONFIRMED", confirmedAt: new Date() } });
}

export function serializeSponsorship(s: Sponsorship) {
  return {
    id: s.id,
    object: "sponsorship" as const,
    status: s.status,
    session_id: s.sessionId,
    wallet_address: s.walletAddress,
    sponsor_account: s.sponsorAccount,
    create_account: s.createAccount,
    asset: { code: s.assetCode, issuer: s.assetIssuer },
    sequence: s.sequence,
    fee_stroops: s.feeStroops,
    reserve_xlm: s.reserveXlm.toFixed(7),
    xdr: s.xdr,
    network_passphrase: networkPassphrase(),
    tx_hash: s.txHash,
    expires_at: s.expiresAt.toISOString(),
    submitted_at: s.submittedAt?.toISOString() ?? null,
    confirmed_at: s.confirmedAt?.toISOString() ?? null,
    failure_reason: s.failureReason,
    created_at: s.createdAt.toISOString(),
  };
}

/**
 * Worker step: settles sponsorships nobody will finish. Prepared ones past
 * their expiry can never be applied, so they fail. Submitted ones whose
 * outcome was unknown (Stellar didn't answer) are looked up by hash:
 * confirmed if the transaction is on the ledger, failed if it isn't and
 * can no longer be.
 */
export async function settleSponsorships(now = new Date()): Promise<{ expired: number; settled: number }> {
  const expired = await db().sponsorship.updateMany({
    where: { status: "PREPARED", expiresAt: { lte: now } },
    data: { status: "FAILED", failureReason: "expired before it was submitted" },
  });
  let settled = 0;
  const pending = await db().sponsorship.findMany({ where: { status: "SUBMITTED" }, take: 50, orderBy: { submittedAt: "asc" } });
  for (const s of pending) {
    const tx = await horizonClient().transaction(s.txHash);
    if (tx?.successful) {
      await db().sponsorship.update({ where: { id: s.id }, data: { status: "CONFIRMED", confirmedAt: now } });
      settled++;
    } else if (tx || s.expiresAt <= new Date(now.getTime() - 60_000)) {
      const reason = tx ? "the transaction failed on Stellar" : "never reached the ledger before it expired";
      await db().sponsorship.update({ where: { id: s.id }, data: { status: "FAILED", failureReason: reason } });
      settled++;
    }
  }
  return { expired: expired.count, settled };
}
