import type { Direction, Provider, RampSession, SessionStatus } from "@prisma/client";
import type { NormalizedQuote, QuoteType } from "../domain/quote";
import type { AssetRef } from "../stellar/network";
import type { OnchainCheck } from "../stellar/verify";

/** What the end user or wallet must do next. Returned to the project as `next_action`. */
export type NextAction =
  | { type: "open_url"; url: string }
  | { type: "stripe_onramp"; client_secret: string; stripe_session_id: string }
  | { type: "sign_sep10_challenge"; xdr: string; network_passphrase: string }
  | {
      type: "sign_payment";
      xdr: string;
      network_passphrase: string;
      destination: string;
      amount: string;
      asset: AssetRef;
      memo: string | null;
      memo_type: string | null;
    }
  /** SEP-6 deposit: the user sends fiat to the anchor with these details (bank account, reference, ...). */
  | {
      type: "deposit_instructions";
      instructions: { key: string; value: string; description: string | null }[];
      /** SEP-6's older free-text form, when the anchor still sends it. */
      how: string | null;
      eta_seconds: number | null;
      message: string | null;
    }
  /** SEP-6: the anchor needs these SEP-9 customer fields first (POST /v1/sessions/:id/anchor/customer), or is reviewing them. */
  | { type: "provide_customer_info"; fields: string[]; status: string | null; more_info_url: string | null }
  /**
   * SEP-31: the receiving anchor needs to know who sends and who receives the
   * payout (SEP-12 customers). Send their fields with POST
   * /v1/sessions/:id/anchor/parties; only the parties listed are missing.
   */
  | { type: "provide_parties"; parties: PartyRequest[]; message: string | null }
  | { type: "none" };

/** One SEP-31 party the receiving anchor still needs, with the SEP-9 fields it asks for. */
export type PartyRequest = {
  role: "sender" | "receiver";
  /** The SEP-12 customer type the anchor asked for (e.g. sep31-sender, sep31-receiver). */
  customer_type: string;
  fields: PartyField[];
  /** SEP-12 status when the customer exists but isn't accepted yet: NEEDS_INFO, PROCESSING. */
  status: string | null;
  /** The anchor's id for the customer, once it has one. */
  customer_id: string | null;
};

export type PartyField = { name: string; description: string | null; optional: boolean; choices: string[] | null };

export type CreateInput = {
  sessionId: string;
  direction: Direction;
  wallet: string;
  asset: AssetRef;
  fiatCurrency?: string;
  fiatAmount?: number;
  cryptoAmount?: number;
  redirectUrl?: string;
  customerIp?: string;
  anchorDomain?: string;
  /** Anchors: SEP-24's interactive flow (default), SEP-6's API-only one, or a SEP-31 cross-border payout. */
  anchorFlow?: "sep24" | "sep6" | "sep31";
  /** SEP-31: customer ids the receiving anchor already knows (from an earlier payout), to skip KYC. */
  senderId?: string;
  receiverId?: string;
  lang?: string;
  /** Sandbox only: which scripted scenario to run. */
  sandboxScenario?: string;
  /** Sandbox only: the provider a test-mode session stands in for. */
  simulating?: Provider | null;
};

/** A normalized view of the provider's state. Undefined fields mean "unchanged". */
export type StatusUpdate = {
  status: SessionStatus;
  providerStatus: string;
  providerRef?: string;
  stellarTxHash?: string | null;
  fiatAmount?: number | null;
  cryptoAmount?: number | null;
  failureReason?: string | null;
  nextAction?: NextAction;
  metadata?: Record<string, unknown>;
  secrets?: Record<string, string>;
};

export type CreateResult = StatusUpdate & { nextAction: NextAction };

export type ParsedWebhook = {
  eventId: string;
  type: string;
  /** How to find the session: our id (preferred) or the provider's reference. */
  sessionId?: string;
  providerRef?: string;
  update?: StatusUpdate;
};

export type Capabilities = {
  provider: Provider;
  enabled: boolean;
  directions: Direction[];
  assets: string[];
  fiat: string[];
  notes?: string;
};

export type SessionContext = RampSession & { secrets: Record<string, string> };

/** The quote bound to a session, as the provider needs it to start its flow with it. */
export type QuoteIntent = {
  type: QuoteType;
  sellAsset: string;
  buyAsset: string;
  /** The fixed side: exactly one is set. */
  sellAmount?: string;
  buyAmount?: string;
  /** The bound quote's sell amount, which SEP-24's `amount` must equal. */
  quotedSellAmount: string;
  /** Set when the bound quote is already firm with this provider. */
  providerQuoteId: string | null;
  /** Checks a firm quote the provider gave before its id is used; throws an ApiError to refuse it. */
  accept(firm: NormalizedQuote): void;
};

/** What happened to the bound quote: the id passed to the provider, or why none was. */
export type QuoteOutcome = { quoteId: string | null; note: string | null; firm: NormalizedQuote | null };

export interface RampProvider {
  readonly id: Provider;
  capabilities(): Capabilities;
  create(input: CreateInput): Promise<CreateResult>;
  /** Current state from the provider (source of truth for the reconciler). */
  poll(session: SessionContext): Promise<StatusUpdate | null>;
  /** Verify and parse an inbound webhook. Throws on a bad signature. Async for providers whose key must be fetched (Transak). */
  parseWebhook?(rawBody: string, headers: Record<string, string | string[] | undefined>): ParsedWebhook | null | Promise<ParsedWebhook | null>;
  /**
   * Exchange a wallet-signed SEP-10 challenge for provider access (anchors).
   * With `quote`, the session's bound quote goes into the flow if the
   * provider can take it.
   */
  completeAuth?(session: SessionContext, signedXdr: string, opts?: { quote?: QuoteIntent }): Promise<StatusUpdate & { quote?: QuoteOutcome }>;
  /** Check and submit a wallet-signed payment the provider asked for (off-ramp). */
  submitPayment?(session: SessionContext, signedXdr: string): Promise<StatusUpdate>;
  /**
   * Confirm the delivery on-chain. Real providers leave this undefined and the
   * engine checks Horizon; the sandbox simulates it.
   */
  verify?(session: SessionContext): Promise<OnchainCheck>;
}

/** A trade to price, in SEP-38 terms: exactly one of the amounts is set, the side that is fixed. */
export type QuoteAsk = {
  direction: "ON" | "OFF";
  asset: AssetRef;
  fiatCurrency: string;
  sellAsset: string;
  buyAsset: string;
  sellAmount?: string;
  buyAmount?: string;
};

/**
 * A provider that publishes indicative prices for its own checkout (Stripe,
 * MoonPay, Transak). Its quotes are for comparison: they can be selected for
 * a session on the same provider, but the provider prices again at checkout.
 */
export interface QuotingProvider {
  /** Whether it can price this trade at all: configured, and the direction and asset are ones it ramps. */
  quotes(ask: QuoteAsk): boolean;
  indicativeQuote(ask: QuoteAsk): Promise<NormalizedQuote>;
}

export class WebhookSignatureError extends Error {}
