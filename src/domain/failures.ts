import type { SessionStatus } from "@prisma/client";

/** Why a ramp failed, in groups an operator can act on. Providers each word it their own way. */
export const FAILURE_KINDS = {
  not_delivered: {
    title: "Completed, but not on Stellar",
    hint: "The provider says it finished, but the delivery isn't on Stellar as expected. Contact the provider with the transaction.",
  },
  identity: {
    title: "Identity or risk check",
    hint: "The provider turned the user down. Rampart can't change that; another provider may accept them.",
  },
  payment: {
    title: "Payment declined or cancelled",
    hint: "The card, bank or wallet payment didn't go through. The user can try again or pay another way.",
  },
  amount: {
    title: "Amount or market not supported",
    hint: "Check the provider's limits before creating the session.",
  },
  not_started: {
    title: "Couldn't start with the provider",
    hint: "The provider refused the session or couldn't be reached. Check its keys and status first.",
  },
  refunded: {
    title: "Refunded",
    hint: "The provider gave the money back after taking it.",
  },
  other: {
    title: "Other provider failure",
    hint: "Open a ramp to see the provider's own words.",
  },
} as const;

export type FailureKind = keyof typeof FAILURE_KINDS;

export type FailureFacts = {
  status: SessionStatus;
  providerStatus: string | null;
  failureReason: string | null;
};

const IDENTITY = /\bkyc\b|\baml\b|identity|sanction|fraud|verification failed|refused the (sender|receiver|customer)|customer[ _]info/i;
const AMOUNT = /too[_ ](small|large|low|high)|no_market|\b(minimum|maximum|limit)\b/i;
const PAYMENT = /declin|insufficient|cancel|chargeback|\bcard\b|payment (failed|rejected|expired)/i;

/**
 * Sorts a failed ramp into one kind. The provider's status code is read along
 * with its message, since some (SEP-24's too_small, no_market) say more in the code.
 */
export function failureKind(f: FailureFacts): FailureKind {
  if (f.status === "COMPLETED") return "not_delivered";
  if (f.status === "REFUNDED") return "refunded";
  if (f.providerStatus === "create_failed") return "not_started";
  const words = `${f.providerStatus ?? ""} ${f.failureReason ?? ""}`;
  if (IDENTITY.test(words)) return "identity";
  if (AMOUNT.test(words)) return "amount";
  if (PAYMENT.test(words)) return "payment";
  return "other";
}

const CHECKS: Record<string, string> = {
  transaction_not_found: "The delivery transaction isn't on Stellar.",
  transaction_failed: "The delivery transaction failed on Stellar.",
  memo_mismatch: "The payment carried the wrong memo.",
  no_matching_payment: "The transaction doesn't pay this wallet in this asset.",
  amount_short: "The transaction paid less than it should have.",
};

/** What the on-chain check found, in words. */
export const checkText = (reason: string | null | undefined): string | null =>
  reason ? (CHECKS[reason] ?? `The check on Stellar answered ${reason}.`) : null;
