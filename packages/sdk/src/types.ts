/** Mirrors the Rampart API objects (snake_case, amounts as decimal strings). */

export type Direction = "ON" | "OFF";
export type Provider = "STRIPE" | "MOONPAY" | "TRANSAK" | "ANCHOR" | "SANDBOX";

/** Providers that quote: anchors over SEP-38, the sandbox, and the card providers' published prices. */
export type QuoteProvider = "ANCHOR" | "SANDBOX" | "STRIPE" | "MOONPAY" | "TRANSAK";
export type SessionStatus =
  | "CREATED"
  | "AWAITING_USER"
  | "AWAITING_PAYMENT"
  | "PROCESSING"
  | "COMPLETED"
  | "FAILED"
  | "EXPIRED"
  | "REFUNDED";

export const TERMINAL_STATUSES: readonly SessionStatus[] = ["COMPLETED", "FAILED", "EXPIRED", "REFUNDED"];

export const SANDBOX_SCENARIOS = [
  "success",
  "missing_webhooks",
  "out_of_order_webhooks",
  "late_webhook",
  "completed_not_delivered",
  "kyc_rejected",
  "expired",
  "refunded",
] as const;
export type SandboxScenario = (typeof SANDBOX_SCENARIOS)[number];

export type Asset = { code: string; issuer: string | null };

/** What the user or wallet must do next. */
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
      asset: Asset;
      memo: string | null;
      memo_type: string | null;
    }
  /** SEP-6 deposit: show the user where to send the fiat. */
  | {
      type: "deposit_instructions";
      instructions: { key: string; value: string; description: string | null }[];
      how: string | null;
      eta_seconds: number | null;
      message: string | null;
    }
  /** SEP-6: the anchor needs these SEP-9 fields (`sessions.provideCustomerInfo`), or is reviewing them. */
  | { type: "provide_customer_info"; fields: string[]; status: string | null; more_info_url: string | null }
  /** SEP-31: the receiving anchor needs the sender and/or receiver (`sessions.provideParties`), or is reviewing them. */
  | { type: "provide_parties"; parties: PartyRequest[]; message: string | null }
  | { type: "none" };

/** A SEP-31 party the receiving anchor still needs, with the SEP-9 fields it asks for. */
export type PartyRequest = {
  role: "sender" | "receiver";
  customer_type: string;
  fields: { name: string; description: string | null; optional: boolean; choices: string[] | null }[];
  /** Null when fields are needed; PROCESSING (or another SEP-12 status) while the anchor reviews them. */
  status: string | null;
  customer_id: string | null;
};

/** SEP-31 payouts: where the payout goes, and the anchor's ids for the parties (pass them as sender_id and receiver_id next time). */
export type Payout = { destination_asset: string; sender_id: string | null; receiver_id: string | null; quote_id: string | null };

export type OnchainCheck = {
  verified: boolean;
  reason: string;
  txHash: string;
  ledger?: number;
  deliveredAmount?: string;
  memo?: string | null;
  simulated?: boolean;
};

/**
 * A delivery's receipt in the ramp-receipts contract. Look it up on Stellar
 * with the contract's `get(receipt_id)` to check it without trusting the service.
 */
export type OnchainReceipt = {
  contract_id: string;
  /** SHA-256 of the session id, hex: the key the contract stores it under. */
  receipt_id: string;
  status: "DELIVERED" | "REFUNDED";
  /** The Stellar transaction that recorded it (null if another worker recorded it). */
  tx_hash: string | null;
  recorded_at: string | null;
  refunded_at: string | null;
};

export type RampSession = {
  id: string;
  object: "ramp_session";
  livemode: boolean;
  direction: Direction;
  provider: Provider;
  status: SessionStatus;
  provider_status: string | null;
  wallet_address: string;
  asset: Asset;
  fiat_currency: string | null;
  fiat_amount: string | null;
  crypto_amount: string | null;
  external_reference: string | null;
  anchor_domain: string | null;
  /** ANCHOR sessions: "sep24" (interactive), "sep6" (non-interactive) or "sep31" (a cross-border payout). Null for other providers. */
  anchor_flow: "sep24" | "sep6" | "sep31" | null;
  /** SEP-31 payouts only. */
  payout: Payout | null;
  next_action: NextAction;
  stellar_tx_hash: string | null;
  onchain_verified: boolean | null;
  onchain_check: OnchainCheck | null;
  failure_reason: string | null;
  /** Set while the ramp is flagged as stuck (see StuckEvent); null otherwise. */
  stuck: { kind: StuckKind; alerted_at: string | null } | null;
  /** The delivery's on-chain receipt, once recorded (live sessions, when the service has receipts on). */
  receipt: OnchainReceipt | null;
  sandbox?: { scenario: SandboxScenario; simulating: Provider | null };
  /** The selected quote, once used: the quote_id the anchor's SEP-24 flow got, or why it got none. */
  quote: SessionQuoteSummary | null;
  expires_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  /** Only on the response that created the session. Give it to the browser. */
  client_secret?: string;
};

export type CreateSessionParams = {
  direction: Direction;
  /** Required with a live key. With a test key it is optional and only recorded. */
  provider?: Provider;
  wallet_address: string;
  /** "USDC" (default) or "XLM". */
  asset?: string;
  fiat_currency?: string;
  fiat_amount?: number | string;
  crypto_amount?: number | string;
  /** Your own id for this ramp. Sending the same one again returns the same session. */
  external_reference?: string;
  anchor_domain?: string;
  /**
   * ANCHOR only: "sep24" (interactive, default), "sep6" (non-interactive:
   * deposit instructions, no popup) or "sep31" (a cross-border payout: the
   * wallet pays the anchor, the anchor pays the receiver in `fiat_currency`).
   */
  anchor_flow?: "sep24" | "sep6" | "sep31";
  /** SEP-31: customer ids the anchor gave on an earlier payout (`session.payout`), to skip KYC. */
  sender_id?: string;
  receiver_id?: string;
  redirect_url?: string;
  customer_ip?: string;
  lang?: string;
  /** Test mode only. */
  sandbox_scenario?: SandboxScenario;
  skip_preflight?: boolean;
  /**
   * The wallet's account and USDC trustline will come from a sponsored
   * onboarding (testnet, ANCHOR deposits): their absence doesn't fail pre-flight.
   */
  sponsored_onboarding?: boolean;
};

export type ListSessionsParams = {
  status?: SessionStatus;
  provider?: Provider;
  wallet_address?: string;
  external_reference?: string;
  limit?: number;
  starting_after?: string;
};

export type List<T> = { object: "list"; data: T[]; has_more: boolean };

export type SessionEvents = {
  object: "list";
  status_changes: { object: "status_change"; from: SessionStatus; to: SessionStatus; source: string; detail: string | null; at: string }[];
  provider_events: { object: "provider_event"; id: string; type: string; received_at: string }[];
};

export type PreflightParams = {
  wallet_address: string;
  asset?: string;
  direction?: Direction;
  crypto_amount?: number | string;
  /**
   * Prepare a sponsored onboarding (account + USDC trustline) for this
   * session's wallet, paid for by your project's sponsor account. Testnet,
   * USDC on-ramps through an anchor only.
   */
  sponsor?: {
    session_id: string;
    /** The end user's IP, for the per-IP limit. Defaults to your server's. */
    customer_ip?: string;
    /** Total fee in stroops; at most your project's ceiling (default 10,000). */
    fee_stroops?: number;
  };
};

export type PreflightIssue =
  | { code: "account_not_found"; message: string }
  | { code: "insufficient_xlm"; message: string; available: string; required: string }
  | { code: "missing_trustline"; message: string; xdr: string }
  | { code: "trustline_not_authorized"; message: string }
  | { code: "trustline_limit"; message: string; room: string }
  | { code: "insufficient_balance"; message: string; available: string };

export type PreflightResult = {
  ready: boolean;
  wallet: string;
  asset: Asset;
  xlm: { balance: string; minimum: string; spendable: string } | null;
  assetBalance: string | null;
  issues: PreflightIssue[];
  /** What a sponsored onboarding would add for a USDC on-ramp; null when nothing. */
  onboarding: { create_account: boolean; add_trustline: boolean } | null;
  /** Only when `sponsor` was sent: the prepared onboarding, or null when none is needed. */
  sponsorship?: Sponsorship | null;
};

export type SponsorshipStatus = "PREPARED" | "SUBMITTED" | "CONFIRMED" | "FAILED";

/**
 * A sponsored onboarding: one transaction in which your sponsor account pays
 * the reserves (1.5 XLM, or 0.5 for a trustline alone) for a wallet's account
 * and USDC trustline. The wallet and your sponsor key both sign `xdr`; check
 * it with `signSponsoredOnboarding` from `@rampart/sdk/sponsor` first.
 */
export type Sponsorship = {
  id: string;
  object: "sponsorship";
  status: SponsorshipStatus;
  session_id: string;
  wallet_address: string;
  sponsor_account: string;
  /** true: creates the account and its trustline; false: the trustline only. */
  create_account: boolean;
  asset: Asset;
  /** The transaction's sequence number (the sponsor's + 1). */
  sequence: string;
  fee_stroops: number;
  reserve_xlm: string;
  /** The unsigned transaction. */
  xdr: string;
  network_passphrase: string;
  tx_hash: string;
  /** After this the transaction can no longer be applied. */
  expires_at: string;
  submitted_at: string | null;
  confirmed_at: string | null;
  failure_reason: string | null;
  created_at: string;
};

// ------------------------------------------------------------------ quotes

/** Indicative: a price to show, not a promise. Firm: held by the provider until `expires_at`. */
export type QuoteType = "indicative" | "firm";

export type QuoteFee = {
  total: string;
  /** SEP-38 asset identifier, e.g. "iso4217:USD" or "stellar:USDC:G...". */
  asset: string;
  details: { name: string; description: string | null; amount: string }[] | null;
};

/**
 * A quote from a SEP-38 anchor or the sandbox, in one shape, signed by
 * Rampart for your project. Select it for a session exactly as received:
 * any change to it is refused as `quote_altered`. Fields the provider
 * doesn't supply are null.
 */
export type Quote = {
  object: "quote";
  /** Rampart's id for this quote (rq_...). */
  id: string;
  provider: QuoteProvider;
  anchor_domain: string | null;
  type: QuoteType;
  direction: Direction;
  /** SEP-38 asset identifiers: "iso4217:USD", "stellar:USDC:G...", "stellar:native". */
  sell_asset: string;
  buy_asset: string;
  sell_amount: string;
  buy_amount: string;
  /** Units of sell_asset per unit of buy_asset, without fees. */
  price: string | null;
  /** Units of sell_asset per unit of buy_asset, fees included. */
  total_price: string | null;
  fee: QuoteFee | null;
  /** Firm quotes only. */
  expires_at: string | null;
  /** Firm quotes only: the provider's id (the SEP-38 quote id). */
  provider_quote_id: string | null;
  livemode: boolean;
  project_id: string;
  /** The session it was asked for, if any; only that session can select it. */
  session_id: string | null;
  issued_at: string;
  /** Select it before this: expires_at for a firm quote, five minutes for an indicative one. */
  selectable_until: string;
  signature: string;
  /** The provider's response as received. */
  raw: unknown;
};

export type ListQuotesParams =
  | { session_id: string; type?: QuoteType }
  | {
      direction: Direction;
      /** "USDC" (default) or "XLM". */
      asset?: string;
      /** Default "USD". */
      fiat_currency?: string;
      /** One of the two. */
      fiat_amount?: number | string;
      crypto_amount?: number | string;
      provider?: Provider;
      anchor_domain?: string;
      /** Default "indicative". Live firm quotes come from the anchor when the wallet signs in. */
      type?: QuoteType;
    };

/** Where a quote stands among the others for the same trade. */
export type QuoteRanking = {
  quote_id: string;
  provider: QuoteProvider;
  anchor_domain: string | null;
  /** 1 is the best. */
  rank: number;
  /** How much less it buys (amount sold fixed) or more it costs (amount bought fixed) than the best, at the amount asked. */
  shortfall: string;
  /** The asset the shortfall is in. */
  shortfall_asset: string;
};

export type QuoteList = {
  object: "list";
  /** Best first. */
  data: Quote[];
  /** Providers that couldn't quote, and why. */
  errors: { provider: QuoteProvider; anchor_domain: string | null; code: string; message: string }[];
  /** The best quote's id, or null when there is none. */
  best_quote_id: string | null;
  ranking: QuoteRanking[];
};

/**
 * A trade a provider quotes, from `quotes.pairs()`: a Stellar asset against
 * a fiat currency, in one direction. `quote_id_supported` says whether a
 * quote selected for it reaches the provider's flow (for anchors, as
 * SEP-24's `quote_id`); `note` says why not when it doesn't.
 */
export type QuotePair = {
  object: "quote_pair";
  provider: QuoteProvider;
  anchor_domain: string | null;
  direction: Direction;
  /** "USDC" or "XLM", as sessions take it. */
  asset: string;
  fiat_currency: string;
  sell_asset: string;
  buy_asset: string;
  /** Whether a selected quote reaches the anchor's SEP-24 flow as quote_id; `note` says why not. */
  quote_id_supported: boolean;
  note: string | null;
  /** Anchors only: whether a quote reaches SEP-6 (deposit-exchange / withdraw-exchange), for sessions with anchor_flow "sep6". */
  sep6?: { quote_id_supported: boolean; note: string | null };
};

export type QuotePairList = {
  object: "list";
  data: QuotePair[];
  /** Anchors that couldn't say what they quote, and why. */
  errors: QuoteList["errors"];
};

/** A quote selected for a session and bound to it. */
export type SessionQuote = {
  object: "session_quote";
  id: string;
  session_id: string;
  /** SELECTED until the provider's flow starts with it, then USED. */
  status: "SELECTED" | "USED";
  quote_id: string;
  provider: Provider;
  anchor_domain: string | null;
  /** An anchor's indicative quote becomes firm when the wallet signs in. */
  type: QuoteType;
  direction: Direction;
  sell_asset: string;
  buy_asset: string;
  sell_amount: string;
  buy_amount: string;
  price: string | null;
  total_price: string | null;
  fee: QuoteFee | null;
  expires_at: string | null;
  provider_quote_id: string | null;
  /**
   * The quote_id sent to the anchor (in SEP-24's interactive request, SEP-6's
   * deposit-exchange or withdraw-exchange, or SEP-31's transaction), or a
   * note on why none was. Named after SEP-24, where it started.
   */
  sep24: { quote_id: string | null; note: string | null };
  used_at: string | null;
  created_at: string;
  raw: unknown;
};

export type SessionQuoteSummary = {
  id: string;
  quote_id: string;
  type: QuoteType;
  status: "SELECTED" | "USED";
  /** The quote_id the anchor received, whatever its flow (SEP-24, SEP-6 or SEP-31); null with a `note` when none was sent. */
  sep24_quote_id: string | null;
  note: string | null;
};

export type ProviderCapabilities = {
  provider: Provider;
  enabled: boolean;
  directions: Direction[];
  assets: string[];
  fiat: string[];
  notes?: string;
};

export type ProvidersResponse = {
  network: "TESTNET" | "PUBLIC";
  usdc: Asset;
  providers: ProviderCapabilities[];
  test_mode: ProviderCapabilities & { scenarios: { id: SandboxScenario; description: string }[] };
};

export type AdvanceResult = { advanced: boolean; reason: "waiting_for_payment" | "scenario_finished" | null; session: RampSession };

type WebhookEventBase = { id: string; object: "event"; created: number; livemode: boolean };

/** A session changed. */
export type SessionUpdatedEvent = WebhookEventBase & { type: "ramp_session.updated"; data: { object: RampSession } };

/** Sent from the dashboard to check your endpoint. There is no ramp behind it: answer 2xx and do nothing. */
export type WebhookTestEvent = WebhookEventBase & {
  type: "webhook.test";
  data: { object: { object: "webhook_test"; project_id: string; message: string } };
};

/** Why a ramp counts as stuck. */
export type StuckKind = "not_delivered_yet" | "unverified" | "receipt_failed" | "overdue" | "waiting_for_payment";

/**
 * A ramp stayed in one state longer than its threshold. Sent once per stuck
 * spell; if the ramp moves on and later gets stuck again, it is sent again.
 * `severity: "high"` means the user's money may be in limbo.
 */
export type StuckEvent = WebhookEventBase & {
  type: "ramp_session.stuck";
  data: { object: RampSession; stuck: { kind: StuckKind; severity: "high" | "low"; since: string; title: string; advice: string } };
};

/** The event Rampart POSTs to your webhook endpoint. Check `type` before reading `data`. */
export type WebhookEvent = SessionUpdatedEvent | StuckEvent | WebhookTestEvent;

/** One counter or gauge from GET /v1/metrics?format=json. */
export type Metric = { name: string; type: "counter" | "gauge"; help: string; samples: { labels: Record<string, string>; value: number }[] };
export type MetricsResponse = { object: "metrics"; livemode: boolean; generated_at: string; metrics: Metric[] };

/** One asset an anchor pays out over SEP-31 (GET /v1/payouts/corridors). */
export type PayoutCorridor = {
  object: "payout_corridor";
  anchor_domain: string;
  asset: string;
  enabled: boolean;
  min_amount: number | null;
  max_amount: number | null;
  quotes_supported: boolean;
  quotes_required: boolean;
  sender_types: string[];
  receiver_types: string[];
  /** Null when the anchor publishes no SEP-38 quote server to say. */
  fiat_currencies: string[] | null;
};

export type PayoutCorridorList = {
  object: "list";
  data: PayoutCorridor[];
  errors: { anchor_domain: string; code: string; message: string }[];
};
