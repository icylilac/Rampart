import {
  Account,
  BASE_FEE,
  FeeBumpTransaction,
  Memo,
  Operation,
  Transaction,
  TransactionBuilder,
  WebAuth,
  type MemoType,
} from "@stellar/stellar-sdk";
import { anchorDomains } from "../config";
import { ApiError, badRequest, upstream } from "../lib/errors";
import { fiatAssetId, parseAssetId, quoteDifferences, stellarAssetId, type NormalizedQuote, type QuotePair } from "../domain/quote";
import { fromSep24, fromSep31 } from "../domain/status";
import { fromSep38Price, fromSep38Quote, quotesPair, Sep38Client } from "./sep38";
import { amountRefusal, memoTypeOf, partyTypes, receiveInfo, receiverMemo, Sep12Client, Sep31Client, type CustomerRef } from "./sep31";
import { HorizonClient, type FetchLike } from "../stellar/horizon";
import { networkPassphrase, resolveAsset, toSdkAsset, type AssetRef } from "../stellar/network";
import type {
  Capabilities,
  CreateInput,
  CreateResult,
  NextAction,
  PartyRequest,
  QuoteIntent,
  QuoteOutcome,
  RampProvider,
  SessionContext,
  StatusUpdate,
} from "./types";

/** The parts of an anchor's stellar.toml (SEP-1) that the ramp needs. */
export type AnchorInfo = {
  domain: string;
  transferServer: string;
  webAuthEndpoint: string;
  signingKey: string;
  /** SEP-38 quote server (ANCHOR_QUOTE_SERVER), when the anchor publishes one. */
  quoteServer: string | null;
  /** SEP-6 transfer server (TRANSFER_SERVER), for non-interactive deposits and withdrawals. */
  sep6Server?: string | null;
  /** SEP-12 KYC server (KYC_SERVER), where SEP-6 customer information goes; SEP-12 falls back to the SEP-6 server without one. */
  kycServer?: string | null;
  /** SEP-31 direct payment server (DIRECT_PAYMENT_SERVER), for cross-border payouts. */
  sep31Server?: string | null;
};

/** One asset a receiving anchor pays out over SEP-31, as GET /v1/payouts/corridors lists it. */
export type PayoutCorridor = {
  anchor_domain: string;
  asset: string;
  enabled: boolean;
  min_amount: number | null;
  max_amount: number | null;
  quotes_supported: boolean;
  quotes_required: boolean;
  /** SEP-12 customer types the anchor wants for each party; empty when it needs none. */
  sender_types: string[];
  receiver_types: string[];
  /** Currencies the receiver can get, from the anchor's SEP-38 /info; null when it publishes no quote server. */
  fiat_currencies: string[] | null;
};

/** What a SEP-31 session keeps between steps: who the parties are, and what the anchor opened. Never their KYC fields. */
export type Sep31Meta = {
  /** The receiver's currency as a SEP-38 asset (iso4217:BRL). */
  destinationAsset: string;
  /** The anchor's SEP-12 customer ids, once known. */
  senderId: string | null;
  receiverId: string | null;
  /** The id memo the receiver is registered under (see receiverMemo). */
  receiverMemo: string;
  /** The SEP-12 types the anchor asked for, read from SEP-31 /info at sign-in. */
  senderType?: string | null;
  receiverType?: string | null;
  /** The firm quote and amount the payout opens with, when one is bound. */
  quoteId?: string | null;
  amount?: string | null;
};

/** How an anchor ramp runs: SEP-24's interactive popup, SEP-6's API-only flow, or a SEP-31 payout to someone else. */
export type AnchorFlow = "sep24" | "sep6" | "sep31";

type Sep24Transaction = {
  id: string;
  kind: "deposit" | "withdrawal";
  status: string;
  message?: string;
  more_info_url?: string;
  amount_in?: string;
  amount_out?: string;
  stellar_transaction_id?: string | null;
  withdraw_anchor_account?: string;
  withdraw_memo?: string;
  withdraw_memo_type?: "text" | "id" | "hash";
};

const TOML_KEYS = ["TRANSFER_SERVER_SEP0024", "TRANSFER_SERVER", "KYC_SERVER", "WEB_AUTH_ENDPOINT", "SIGNING_KEY", "ANCHOR_QUOTE_SERVER", "DIRECT_PAYMENT_SERVER"] as const;

/** Reads top-level `KEY = "value"` pairs; enough for the SEP-1 keys used here. */
export function parseStellarToml(toml: string): Partial<Record<(typeof TOML_KEYS)[number], string>> {
  const out: Record<string, string> = {};
  for (const line of toml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break; // stop at the first table; the keys we need are top-level
    const m = /^\s*([A-Z0-9_]+)\s*=\s*"([^"]*)"/.exec(line);
    if (m && (TOML_KEYS as readonly string[]).includes(m[1])) out[m[1]] = m[2];
  }
  return out;
}

/**
 * SEP-24 anchors: deposit (on-ramp) and withdraw (off-ramp) through the
 * anchor's interactive flow.
 *
 *   create()          SEP-1 discovery + SEP-10 challenge for the wallet to sign
 *   completeAuth()    exchange the signed challenge for a JWT, start SEP-24
 *   poll()            GET /transaction; for withdrawals, build the payment
 *   submitPayment()   check the wallet-signed payment and submit it
 *
 * The service never holds user keys: the wallet signs the challenge and the
 * payment. Only anchors on the ANCHOR_DOMAINS allowlist are contacted.
 */
export class AnchorProvider implements RampProvider {
  readonly id = "ANCHOR" as const;

  constructor(
    // Looked up on each call, so tests can stand in for the anchor with a stubbed global fetch.
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly horizon = new HorizonClient(),
  ) {}

  capabilities(): Capabilities {
    return {
      provider: "ANCHOR",
      enabled: anchorDomains().length > 0,
      directions: ["ON", "OFF"],
      assets: ["USDC"],
      fiat: [],
      notes: `SEP-24, SEP-6 and SEP-31 anchors: ${anchorDomains().join(", ")}. Fiat currencies, payout countries and KYC depend on the anchor.`,
    };
  }

  /** SEP-1 discovery. The flow decides which transfer server the anchor must publish: SEP-24's (default) or SEP-6's. */
  async discover(domain: string, flow: AnchorFlow = "sep24"): Promise<AnchorInfo> {
    const normalized = domain.trim().toLowerCase();
    if (!anchorDomains().includes(normalized)) {
      throw badRequest("anchor_not_allowed", `Anchor ${domain} is not on this deployment's ANCHOR_DOMAINS allowlist.`);
    }
    const res = await this.fetchImpl(`https://${normalized}/.well-known/stellar.toml`);
    if (!res.ok) throw upstream("anchor_toml_unavailable", `Could not load stellar.toml from ${normalized}.`);
    const toml = parseStellarToml(await res.text());
    if (!toml.WEB_AUTH_ENDPOINT || !toml.SIGNING_KEY) {
      throw upstream(flow === "sep24" ? "anchor_not_sep24" : `anchor_not_${flow}`, `${normalized} does not publish a SEP-10 endpoint and signing key.`);
    }
    if (flow === "sep24" && !toml.TRANSFER_SERVER_SEP0024) {
      throw upstream("anchor_not_sep24", `${normalized} does not publish SEP-24 and SEP-10 endpoints.`);
    }
    if (flow === "sep6" && !toml.TRANSFER_SERVER) {
      throw upstream("anchor_not_sep6", `${normalized} does not publish a SEP-6 transfer server (TRANSFER_SERVER).`);
    }
    if (flow === "sep31" && (!toml.DIRECT_PAYMENT_SERVER || !toml.KYC_SERVER)) {
      throw upstream("anchor_not_sep31", `${normalized} does not publish a SEP-31 direct payment server and a SEP-12 KYC server (DIRECT_PAYMENT_SERVER, KYC_SERVER).`);
    }
    const trim = (v: string | undefined) => (v ? v.replace(/\/+$/, "") : null);
    return {
      domain: normalized,
      transferServer: trim(toml.TRANSFER_SERVER_SEP0024) ?? "",
      webAuthEndpoint: toml.WEB_AUTH_ENDPOINT,
      signingKey: toml.SIGNING_KEY,
      quoteServer: trim(toml.ANCHOR_QUOTE_SERVER),
      sep6Server: trim(toml.TRANSFER_SERVER),
      kycServer: trim(toml.KYC_SERVER),
      sep31Server: trim(toml.DIRECT_PAYMENT_SERVER),
    };
  }

  /** The anchor's SEP-38 quote server, or an error saying it has none. */
  quoteClient(anchor: AnchorInfo): Sep38Client {
    if (!anchor.quoteServer) {
      throw badRequest("anchor_quotes_not_supported", `${anchor.domain} does not publish a SEP-38 quote server (ANCHOR_QUOTE_SERVER).`);
    }
    return new Sep38Client(anchor.quoteServer, this.fetchImpl);
  }

  /**
   * An indicative quote (SEP-38 GET /price) for a pair the anchor lists in
   * its SEP-38 /info. Give exactly one of the amounts.
   */
  async indicativeQuote(
    domain: string,
    req: { sellAsset: string; buyAsset: string; sellAmount?: string; buyAmount?: string },
  ): Promise<NormalizedQuote> {
    const anchor = await this.discover(domain);
    const client = this.quoteClient(anchor);
    if (!quotesPair(await client.info(), req.sellAsset, req.buyAsset)) {
      throw badRequest("anchor_pair_not_quoted", `${anchor.domain} does not quote ${req.sellAsset} → ${req.buyAsset}.`);
    }
    const priceReq = { sell_asset: req.sellAsset, buy_asset: req.buyAsset, sell_amount: req.sellAmount, buy_amount: req.buyAmount, context: "sep6" as const };
    return fromSep38Price(await client.price(priceReq), priceReq, anchor.domain);
  }

  /**
   * The pairs this anchor quotes that Rampart can ramp: each Stellar asset
   * sessions take (USDC, XLM) that its SEP-38 /info lists, against each fiat
   * currency it lists, both ways; with whether a quote for the pair can go
   * into SEP-24 as quote_id, read from its SEP-24 /info, and into SEP-6's
   * exchange endpoints, read from its SEP-6 /info.
   */
  async quotePairs(domain: string): Promise<QuotePair[]> {
    const anchor = await this.discover(domain);
    const info = await this.quoteClient(anchor).info();
    const sep24 = await this.sep24Info(anchor);
    const sep6 = anchor.sep6Server ? await this.sep6Info(anchor) : null;
    const listed = new Set(info.assets.map((a) => a.asset));
    const fiat = info.assets.map((a) => parseAssetId(a.asset)).filter((a) => a?.scheme === "iso4217").map((a) => a!.code);
    const pairs: QuotePair[] = [];
    for (const code of ["USDC", "XLM"]) {
      const crypto = stellarAssetId(resolveAsset(code));
      if (!listed.has(crypto)) continue;
      for (const currency of fiat) {
        for (const direction of ["ON", "OFF"] as const) {
          const kind = direction === "ON" ? "deposit" : "withdraw";
          const [sell_asset, buy_asset] = direction === "ON" ? [fiatAssetId(currency), crypto] : [crypto, fiatAssetId(currency)];
          const note = sep24 ? sep24QuoteRefusal(sep24, anchor.domain, kind, code) : `Could not read ${anchor.domain}'s SEP-24 /info.`;
          const sep6Note = !anchor.sep6Server
            ? `${anchor.domain} publishes no SEP-6 transfer server.`
            : sep6
              ? sep6QuoteRefusal(sep6, anchor.domain, kind, code)
              : `Could not read ${anchor.domain}'s SEP-6 /info.`;
          pairs.push({
            provider: "ANCHOR",
            anchor_domain: anchor.domain,
            direction,
            asset: code,
            fiat_currency: currency,
            sell_asset,
            buy_asset,
            quote_id_supported: note === null,
            note,
            sep6: { quote_id_supported: sep6Note === null, note: sep6Note },
          });
        }
      }
    }
    return pairs;
  }

  /**
   * Can this anchor take a SEP-38 quote_id in a SEP-24 deposit or withdraw
   * of the asset? It must publish a quote server that lists the pair, and its
   * SEP-24 /info must have the asset enabled for that direction. SEP-24's
   * /info has no standard quote flag; an anchor that sets
   * `quotes_supported: false` on the asset is taken at its word.
   */
  async sep24QuoteSupport(
    anchor: AnchorInfo,
    req: { kind: "deposit" | "withdraw"; assetCode: string; sellAsset: string; buyAsset: string },
  ): Promise<{ supported: true; client: Sep38Client } | { supported: false; reason: string }> {
    if (!anchor.quoteServer) return { supported: false, reason: `${anchor.domain} publishes no SEP-38 quote server.` };
    const info = await this.sep24Info(anchor);
    if (!info) return { supported: false, reason: `Could not read ${anchor.domain}'s SEP-24 /info.` };
    const refusal = sep24QuoteRefusal(info, anchor.domain, req.kind, req.assetCode);
    if (refusal) return { supported: false, reason: refusal };
    const client = new Sep38Client(anchor.quoteServer, this.fetchImpl);
    try {
      if (!quotesPair(await client.info(), req.sellAsset, req.buyAsset)) {
        return { supported: false, reason: `${anchor.domain}'s quote server doesn't list ${req.sellAsset} → ${req.buyAsset}.` };
      }
    } catch (e) {
      return { supported: false, reason: e instanceof ApiError ? e.message : `${anchor.domain}'s quote server didn't answer.` };
    }
    return { supported: true, client };
  }

  /**
   * Can this anchor take a SEP-38 quote over SEP-6? Quotes go through the
   * separate deposit-exchange and withdraw-exchange endpoints, so the anchor's
   * SEP-6 /info must have the asset enabled there, and its quote server must
   * list the pair.
   */
  async sep6QuoteSupport(
    anchor: AnchorInfo,
    req: { kind: "deposit" | "withdraw"; assetCode: string; sellAsset: string; buyAsset: string },
  ): Promise<{ supported: true; client: Sep38Client } | { supported: false; reason: string }> {
    if (!anchor.quoteServer) return { supported: false, reason: `${anchor.domain} publishes no SEP-38 quote server.` };
    const info = await this.sep6Info(anchor);
    if (!info) return { supported: false, reason: `Could not read ${anchor.domain}'s SEP-6 /info.` };
    const refusal = sep6QuoteRefusal(info, anchor.domain, req.kind, req.assetCode);
    if (refusal) return { supported: false, reason: refusal };
    const client = new Sep38Client(anchor.quoteServer, this.fetchImpl);
    try {
      if (!quotesPair(await client.info(), req.sellAsset, req.buyAsset)) {
        return { supported: false, reason: `${anchor.domain}'s quote server doesn't list ${req.sellAsset} → ${req.buyAsset}.` };
      }
    } catch (e) {
      return { supported: false, reason: e instanceof ApiError ? e.message : `${anchor.domain}'s quote server didn't answer.` };
    }
    return { supported: true, client };
  }

  /** The anchor's SEP-24 /info, or null when it can't be read. */
  async sep24Info(anchor: AnchorInfo): Promise<Sep24Info | null> {
    const res = await this.fetchImpl(`${anchor.transferServer}/info`).catch(() => null);
    return res?.ok ? ((await res.json().catch(() => null)) as Sep24Info | null) : null;
  }

  async create(input: CreateInput): Promise<CreateResult> {
    if (!input.anchorDomain) throw badRequest("anchor_domain_required", "anchor_domain is required for the ANCHOR provider.");
    const flow: AnchorFlow = input.anchorFlow ?? "sep24";
    if (flow === "sep31") {
      if (input.direction !== "OFF") throw badRequest("sep31_requires_off", "A SEP-31 payout sends from the wallet: use direction OFF.");
      if (!input.fiatCurrency) throw badRequest("fiat_currency_required", "fiat_currency is required for a SEP-31 payout: the currency the receiver gets.");
    }
    const anchor = await this.discover(input.anchorDomain, flow);

    const url = new URL(anchor.webAuthEndpoint);
    url.searchParams.set("account", input.wallet);
    url.searchParams.set("home_domain", anchor.domain);
    const res = await this.fetchImpl(url.toString());
    if (!res.ok) throw upstream("anchor_auth_failed", `SEP-10 challenge request failed (HTTP ${res.status}).`);
    const { transaction, network_passphrase } = (await res.json()) as { transaction: string; network_passphrase?: string };

    const passphrase = networkPassphrase();
    if (network_passphrase && network_passphrase !== passphrase) {
      throw upstream("anchor_network_mismatch", "The anchor is on a different Stellar network.");
    }
    // Refuse to hand the wallet anything that isn't a genuine challenge from this anchor.
    const challenge = this.readChallenge(transaction, anchor, passphrase);
    if (challenge.clientAccountID !== input.wallet) {
      throw upstream("anchor_challenge_invalid", "The SEP-10 challenge is for a different account.");
    }

    return {
      status: "AWAITING_USER",
      providerStatus: "sep10_challenge",
      metadata: {
        anchor,
        anchorFlow: flow,
        challengeHash: Buffer.from(challenge.tx.hash()).toString("hex"),
        ...(flow === "sep31"
          ? {
              sep31: {
                destinationAsset: fiatAssetId(input.fiatCurrency!.toUpperCase()),
                senderId: input.senderId ?? null,
                receiverId: input.receiverId ?? null,
                receiverMemo: receiverMemo(input.sessionId),
              } satisfies Sep31Meta,
            }
          : {}),
      },
      nextAction: { type: "sign_sep10_challenge", xdr: transaction, network_passphrase: passphrase },
    };
  }

  private readChallenge(xdr: string, anchor: AnchorInfo, passphrase: string) {
    try {
      return WebAuth.readChallengeTx(xdr, anchor.signingKey, passphrase, anchor.domain, new URL(anchor.webAuthEndpoint).host);
    } catch (e) {
      throw upstream("anchor_challenge_invalid", `The anchor's SEP-10 challenge is invalid: ${(e as Error).message}`);
    }
  }

  /**
   * The firm quote to start the SEP-24 flow with, now that the wallet has a
   * SEP-10 token: the bound quote if it is already firm (read back from the
   * anchor and checked again), otherwise a new POST /quote for the bound
   * pair and amount, checked by `intent.accept` and confirmed against the
   * anchor's own copy (GET /quote/:id).
   * Never throws: when there is no quote to pass, the outcome says why and
   * the flow starts without one.
   */
  private async firmQuoteFor(anchor: AnchorInfo, kind: "deposit" | "withdraw", assetCode: string, token: string, intent: QuoteIntent): Promise<QuoteOutcome> {
    const none = (note: string): QuoteOutcome => ({ quoteId: null, note, firm: null });
    const support = await this.sep24QuoteSupport(anchor, { kind, assetCode, sellAsset: intent.sellAsset, buyAsset: intent.buyAsset });
    if (!support.supported) return none(support.reason);
    return this.firmQuoteIn(support.client, intent, token, anchor.domain, "sep24");
  }

  /**
   * The firm quote for a flow whose support was checked: the bound one when
   * it is already firm, otherwise a new POST /quote with the flow's context,
   * checked by `intent.accept` and confirmed against the anchor's own copy.
   * Never throws: when there is no quote to pass, the outcome says why.
   */
  private async firmQuoteIn(client: Sep38Client, intent: QuoteIntent, token: string, domain: string, context: "sep6" | "sep24" | "sep31"): Promise<QuoteOutcome> {
    const none = (note: string): QuoteOutcome => ({ quoteId: null, note, firm: null });
    if (intent.type === "firm" && intent.providerQuoteId) return this.boundFirmQuote(client, intent, token, domain);
    let firm: NormalizedQuote;
    try {
      const q = await client.createQuote(
        { sell_asset: intent.sellAsset, buy_asset: intent.buyAsset, sell_amount: intent.sellAmount, buy_amount: intent.buyAmount, context },
        token,
      );
      firm = fromSep38Quote(q, domain);
    } catch (e) {
      return none(`${domain} gave no firm quote: ${e instanceof ApiError ? e.message : "its quote server failed"}`);
    }
    try {
      intent.accept(firm);
    } catch (e) {
      return none(`${domain}'s firm quote was refused: ${e instanceof ApiError ? e.message : String(e)}`);
    }
    const unconfirmed = await this.confirmFirmQuote(client, firm, token, domain);
    if (unconfirmed) return none(unconfirmed);
    return { quoteId: firm.provider_quote_id, note: null, firm };
  }

  /**
   * A bound quote that is already firm with this anchor: read back by its id
   * and checked against the session like a new one, since Rampart has only
   * the anchor's word for what the id stands for.
   */
  private async boundFirmQuote(client: Sep38Client, intent: QuoteIntent, token: string, domain: string): Promise<QuoteOutcome> {
    const none = (note: string): QuoteOutcome => ({ quoteId: null, note, firm: null });
    let firm: NormalizedQuote;
    try {
      firm = fromSep38Quote(await client.getQuote(intent.providerQuoteId!, token), domain);
    } catch (e) {
      return none(`${domain} couldn't confirm the bound firm quote: ${e instanceof ApiError ? e.message : "its quote server failed"}`);
    }
    if (firm.provider_quote_id !== intent.providerQuoteId) return none(`${domain} answered for another quote than ${intent.providerQuoteId}.`);
    try {
      intent.accept(firm);
    } catch (e) {
      return none(`${domain}'s bound firm quote was refused: ${e instanceof ApiError ? e.message : String(e)}`);
    }
    return { quoteId: firm.provider_quote_id, note: null, firm };
  }

  /**
   * The firm quote to send with a SEP-6 deposit-exchange or withdraw-exchange,
   * asked with context sep6. Never throws: when the anchor can't take one,
   * the outcome says why and the plain SEP-6 deposit or withdrawal is used.
   */
  private async sep6FirmQuote(anchor: AnchorInfo, kind: "deposit" | "withdraw", assetCode: string, token: string, intent: QuoteIntent): Promise<QuoteOutcome> {
    const support = await this.sep6QuoteSupport(anchor, { kind, assetCode, sellAsset: intent.sellAsset, buyAsset: intent.buyAsset });
    if (!support.supported) return { quoteId: null, note: support.reason, firm: null };
    return this.firmQuoteIn(support.client, intent, token, anchor.domain, "sep6");
  }

  /**
   * Reads a firm quote back from the anchor (SEP-38 GET /quote/:id) and
   * compares it field by field with the copy Rampart holds, so the id passed
   * into SEP-24 names exactly the quote that was checked. Returns why it
   * can't be confirmed, or null when it is.
   */
  private async confirmFirmQuote(client: Sep38Client, firm: NormalizedQuote, token: string, domain: string): Promise<string | null> {
    let stored: NormalizedQuote;
    try {
      stored = fromSep38Quote(await client.getQuote(firm.provider_quote_id!, token), domain);
    } catch (e) {
      return `${domain} couldn't confirm its firm quote: ${e instanceof ApiError ? e.message : "its quote server failed"}`;
    }
    const differ = quoteDifferences(firm, stored);
    return differ.length ? `${domain}'s copy of its firm quote differs in ${differ.join(", ")}.` : null;
  }

  /** Exchange the wallet-signed challenge for a JWT and open the SEP-24 flow, with the bound quote's id when the anchor takes it. */
  async completeAuth(session: SessionContext, signedXdr: string, opts: { quote?: QuoteIntent } = {}): Promise<StatusUpdate & { quote?: QuoteOutcome }> {
    const meta = (session.metadata ?? {}) as { anchor?: AnchorInfo; anchorFlow?: AnchorFlow; challengeHash?: string };
    if (!meta.anchor || !meta.challengeHash) throw badRequest("no_pending_challenge", "This session has no pending SEP-10 challenge.");
    const passphrase = networkPassphrase();
    const signed = this.readChallenge(signedXdr, meta.anchor, passphrase);
    if (Buffer.from(signed.tx.hash()).toString("hex") !== meta.challengeHash) {
      throw badRequest("challenge_mismatch", "The signed transaction is not the challenge issued for this session.");
    }

    const authRes = await this.fetchImpl(meta.anchor.webAuthEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transaction: signedXdr }),
    });
    const auth = (await authRes.json().catch(() => ({}))) as { token?: string; error?: string };
    if (!authRes.ok || !auth.token) {
      throw badRequest("anchor_auth_rejected", auth.error ?? "The anchor rejected the signed challenge.");
    }

    if (meta.anchorFlow === "sep31") {
      const quote = opts.quote ? await this.sep31FirmQuote(meta.anchor, session, auth.token, opts.quote) : undefined;
      const update = await this.sep31Start(
        meta.anchor,
        session,
        auth.token,
        quote?.quoteId && quote.firm ? { quoteId: quote.quoteId, amount: quote.firm.sell_amount } : undefined,
      );
      return { ...update, secrets: { sep10Token: auth.token }, quote };
    }

    if (meta.anchorFlow === "sep6") {
      // A bound quote is made firm (context sep6) and sent through deposit-exchange or withdraw-exchange.
      const kind = session.direction === "ON" ? "deposit" : "withdraw";
      const quote = opts.quote ? await this.sep6FirmQuote(meta.anchor, kind, session.assetCode, auth.token, opts.quote) : undefined;
      const exchange = quote?.quoteId && quote.firm ? sep6ExchangeFor(session, quote.quoteId, quote.firm) : undefined;
      const update = await this.sep6Request(meta.anchor, session, auth.token, exchange);
      return {
        ...update,
        ...(exchange ? { metadata: { ...update.metadata, sep6Exchange: exchange } } : {}),
        secrets: { sep10Token: auth.token },
        quote,
      };
    }

    const kind = session.direction === "ON" ? "deposit" : "withdraw";
    const body: Record<string, string> = {
      asset_code: session.assetCode,
      account: session.walletAddress,
      lang: "en",
    };
    if (session.assetIssuer) body.asset_issuer = session.assetIssuer;
    if (session.cryptoAmount) body.amount = session.cryptoAmount.toString();
    if (session.direction === "ON") body.claimable_balance_supported = "true";

    let quote: QuoteOutcome | undefined;
    if (opts.quote) {
      quote = await this.firmQuoteFor(meta.anchor, kind, session.assetCode, auth.token, opts.quote);
      if (quote.quoteId) {
        // SEP-24: with quote_id, `amount` must be the quote's sell_amount, and the off-chain side must match it.
        body.quote_id = quote.quoteId;
        body.amount = quote.firm?.sell_amount ?? opts.quote.quotedSellAmount;
        if (kind === "deposit") body.source_asset = opts.quote.sellAsset;
        else body.destination_asset = opts.quote.buyAsset;
      }
    }

    const res = await this.fetchImpl(`${meta.anchor.transferServer}/transactions/${kind}/interactive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.token}` },
      body: JSON.stringify(body),
    });
    const started = (await res.json().catch(() => ({}))) as { type?: string; url?: string; id?: string; error?: string };
    if (!res.ok || !started.url || !started.id) {
      throw upstream("anchor_interactive_failed", started.error ?? `The anchor did not start the ${kind} (HTTP ${res.status}).`);
    }

    return {
      status: "AWAITING_USER",
      providerStatus: "incomplete",
      providerRef: started.id,
      secrets: { sep10Token: auth.token },
      nextAction: { type: "open_url", url: started.url },
      quote,
    };
  }

  /**
   * The SEP-6 deposit or withdraw request (GET /deposit, GET /withdraw), with
   * the SEP-10 token. A deposit answers with where to send the fiat; a
   * withdrawal with the account and memo to pay, which becomes the payment
   * for the wallet to sign. An anchor that wants customer information first
   * (SEP-12) answers 403, and the session asks for it.
   */
  async sep6Request(anchor: AnchorInfo, session: SessionContext, token: string, exchange?: Sep6Exchange): Promise<StatusUpdate> {
    if (!anchor.sep6Server) throw upstream("anchor_not_sep6", `${anchor.domain} does not publish a SEP-6 transfer server (TRANSFER_SERVER).`);
    const kind = session.direction === "ON" ? "deposit" : "withdraw";
    let endpoint: string = kind;
    let q: URLSearchParams;
    if (exchange?.expiresAt && Date.parse(exchange.expiresAt) <= Date.now()) {
      // Asking without the quote would change the price the user agreed to; the session stops here instead.
      return {
        status: "FAILED",
        providerStatus: "quote_expired",
        failureReason: `The firm quote ${exchange.quoteId} from ${anchor.domain} expired before the ${kind} could start. Start a new session for a new quote.`,
        nextAction: { type: "none" },
      };
    }
    if (exchange) {
      // SEP-6 with a SEP-38 quote: the exchange endpoints, with amount in the source asset equal to the quote's sell_amount.
      endpoint = `${kind}-exchange`;
      q = new URLSearchParams({
        source_asset: exchange.sourceAsset,
        destination_asset: exchange.destinationAsset,
        amount: exchange.amount,
        quote_id: exchange.quoteId,
        account: session.walletAddress,
        lang: "en",
      });
    } else {
      q = new URLSearchParams({ asset_code: sep24Code(session.assetCode), account: session.walletAddress, lang: "en" });
      if (session.cryptoAmount) q.set("amount", session.cryptoAmount.toString());
    }
    if (kind === "deposit") q.set("claimable_balance_supported", "true");
    else q.set("type", await this.sep6WithdrawType(anchor, session.assetCode, exchange ? "withdraw-exchange" : "withdraw"));

    const res = await this.fetchImpl(`${anchor.sep6Server}/${endpoint}?${q}`, { headers: { Authorization: `Bearer ${token}` } });
    const body = (await res.json().catch(() => ({}))) as Sep6Response;
    if (res.status === 403 && (body.type === "non_interactive_customer_info_needed" || body.type === "customer_info_status")) {
      return customerInfoUpdate(body, anchor.domain);
    }
    if (!res.ok) throw upstream("anchor_sep6_failed", body.error ?? `${anchor.domain} did not start the ${kind} (HTTP ${res.status}).`);
    if (!body.id) throw upstream("anchor_sep6_incomplete", `${anchor.domain} answered the ${kind} without a transaction id.`);

    if (kind === "deposit") {
      return {
        status: "AWAITING_PAYMENT",
        providerStatus: "pending_user_transfer_start",
        providerRef: body.id,
        nextAction: {
          type: "deposit_instructions",
          instructions: Object.entries(body.instructions ?? {}).map(([key, v]) => ({ key, value: String(v?.value ?? ""), description: v?.description ?? null })),
          how: body.how ?? null,
          eta_seconds: typeof body.eta === "number" ? body.eta : null,
          message: body.extra_info?.message ?? null,
        },
      };
    }
    // With a quote, the wallet pays exactly the quote's sell_amount of the Stellar asset.
    const amountIn = exchange ? exchange.amount : session.cryptoAmount?.toString();
    if (!body.account_id || !amountIn) throw upstream("anchor_withdraw_incomplete", "The anchor did not provide a withdraw account.");
    const tx: Sep24Transaction = {
      id: body.id,
      kind: "withdrawal",
      status: "pending_user_transfer_start",
      amount_in: amountIn,
      withdraw_anchor_account: body.account_id,
      withdraw_memo: body.memo,
      withdraw_memo_type: body.memo_type,
    };
    return this.toUpdate(session, tx);
  }

  /**
   * Sends the customer's SEP-9 fields to the anchor's SEP-12 server (PUT
   * /customer, form-encoded, with the SEP-10 token), then asks for the SEP-6
   * deposit or withdrawal again. Rampart passes the fields through and keeps
   * none of them.
   */
  async provideCustomerInfo(session: SessionContext, fields: Record<string, string>): Promise<StatusUpdate> {
    const meta = (session.metadata ?? {}) as { anchor?: AnchorInfo; anchorFlow?: AnchorFlow };
    const token = session.secrets.sep10Token;
    if (meta.anchorFlow !== "sep6" || !meta.anchor || !token || (session.nextAction as NextAction | null)?.type !== "provide_customer_info") {
      throw badRequest("no_pending_customer_info", "This session is not waiting for customer information.");
    }
    const server = meta.anchor.kycServer ?? meta.anchor.sep6Server;
    if (!server) throw upstream("anchor_no_kyc_server", `${meta.anchor.domain} publishes no KYC_SERVER.`);
    const form = new URLSearchParams({ account: session.walletAddress });
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    const res = await this.fetchImpl(`${server}/customer`, {
      method: "PUT",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Bearer ${token}` },
      body: form.toString(),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw badRequest("anchor_customer_rejected", body.error ?? `${meta.anchor.domain} refused the customer information (HTTP ${res.status}).`);
    }
    return this.sep6Request(meta.anchor, session, token, storedSep6Exchange(session));
  }

  // ------------------------------------------------------------------ SEP-31

  /**
   * What this anchor pays out over SEP-31: each Stellar asset it receives,
   * with its limits, whether it takes quotes, the customer types it wants
   * for each party, and the currencies it pays out (from its SEP-38 /info,
   * when it publishes a quote server; null when it doesn't say).
   */
  async payoutCorridors(domain: string): Promise<PayoutCorridor[]> {
    const anchor = await this.discover(domain, "sep31");
    const info = await this.sep31Clients(anchor).sep31.info();
    let currencies: string[] | null = null;
    if (anchor.quoteServer) {
      const quoted = await new Sep38Client(anchor.quoteServer, this.fetchImpl).info().catch(() => null);
      currencies = quoted ? quoted.assets.map((a) => parseAssetId(a.asset)).filter((a) => a?.scheme === "iso4217").map((a) => a!.code) : null;
    }
    return Object.entries(info.receive ?? {}).map(([code, entry]) => {
      const types = (t?: { types?: Record<string, unknown> }) => Object.keys(t?.types ?? {});
      return {
        anchor_domain: anchor.domain,
        asset: code === "native" ? "XLM" : code,
        enabled: entry.enabled !== false,
        min_amount: entry.min_amount ?? null,
        max_amount: entry.max_amount ?? null,
        quotes_supported: entry.quotes_supported ?? false,
        quotes_required: entry.quotes_required ?? false,
        sender_types: types(entry.sep12?.sender),
        receiver_types: types(entry.sep12?.receiver),
        fiat_currencies: currencies,
      };
    });
  }

  private sep31Clients(anchor: AnchorInfo): { sep31: Sep31Client; sep12: Sep12Client } {
    if (!anchor.sep31Server || !anchor.kycServer) {
      throw upstream("anchor_not_sep31", `${anchor.domain} does not publish a SEP-31 direct payment server and a SEP-12 KYC server.`);
    }
    return { sep31: new Sep31Client(anchor.sep31Server, this.fetchImpl), sep12: new Sep12Client(anchor.kycServer, this.fetchImpl) };
  }

  /**
   * Where the sender and the receiver stand with the anchor's SEP-12 server.
   * A party the anchor lists no customer type for needs nothing. Ids the
   * anchor gives back are kept, so the next step (and the next payout) can
   * name the customer instead of registering it again.
   */
  private async sep31Parties(
    anchor: AnchorInfo,
    meta: Sep31Meta,
    token: string,
  ): Promise<{ ready: true; meta: Sep31Meta } | { ready: false; update: StatusUpdate }> {
    const { sep12 } = this.sep31Clients(anchor);
    const next: Sep31Meta = { ...meta };
    const missing: PartyRequest[] = [];
    for (const role of ["sender", "receiver"] as const) {
      const type = role === "sender" ? meta.senderType : meta.receiverType;
      if (!type) continue;
      const ref: CustomerRef = role === "sender" ? { type, id: meta.senderId } : { type, id: meta.receiverId, memo: meta.receiverMemo };
      const customer = await sep12.getCustomer(ref, token);
      if (customer.id) {
        if (role === "sender") next.senderId = customer.id;
        else next.receiverId = customer.id;
      }
      if (customer.status === "ACCEPTED") continue;
      if (customer.status === "REJECTED") {
        return {
          ready: false,
          update: {
            status: "FAILED",
            providerStatus: "customer_info_denied",
            failureReason: `${anchor.domain} refused the ${role}${customer.message ? `: ${customer.message}` : "."}`,
            nextAction: { type: "none" },
            metadata: { sep31: next },
          },
        };
      }
      missing.push({ role, customer_type: type, fields: customer.fields, status: customer.status === "NEEDS_INFO" ? null : customer.status, customer_id: customer.id });
    }
    if (!missing.length) return { ready: true, meta: next };
    const needsInfo = missing.some((p) => p.status === null);
    return {
      ready: false,
      update: {
        status: "AWAITING_USER",
        providerStatus: needsInfo ? "customer_info_needed" : "customer_info_pending",
        nextAction: { type: "provide_parties", parties: missing, message: needsInfo ? null : `${anchor.domain} is reviewing the customer information.` },
        metadata: { sep31: next },
      },
    };
  }

  /**
   * After sign-in: reads the anchor's SEP-31 /info for the asset (limits and
   * the customer types it wants), then either asks for the parties it still
   * needs or opens the payout.
   */
  async sep31Start(anchor: AnchorInfo, session: SessionContext, token: string, quote?: { quoteId: string; amount: string }): Promise<StatusUpdate> {
    const { sep31 } = this.sep31Clients(anchor);
    const entry = receiveInfo(await sep31.info(token), anchor.domain, session.assetCode);
    const amount = quote?.amount ?? session.cryptoAmount?.toString();
    if (!amount) throw badRequest("crypto_amount_required", "crypto_amount is required for a SEP-31 payout.");
    const refusal = amountRefusal(entry, Number(amount), anchor.domain);
    if (refusal) throw badRequest("anchor_amount_refused", refusal);
    const types = partyTypes(entry);
    const meta: Sep31Meta = {
      ...sep31MetaOf(session),
      senderType: types.sender,
      receiverType: types.receiver,
      quoteId: quote?.quoteId ?? null,
      amount,
    };
    return this.sep31Continue(anchor, session, meta, token);
  }

  /**
   * The firm quote a SEP-31 payout opens with (SEP-38, context sep31), when
   * the anchor quotes the pair: the bound one read back if it's already firm,
   * otherwise a new one, checked by the intent and confirmed against the
   * anchor's copy. Never throws: without one the payout opens at the
   * anchor's own rate, and the outcome says why.
   */
  private async sep31FirmQuote(anchor: AnchorInfo, session: SessionContext, token: string, intent: QuoteIntent): Promise<QuoteOutcome> {
    const none = (note: string): QuoteOutcome => ({ quoteId: null, note, firm: null });
    if (!anchor.quoteServer) return none(`${anchor.domain} publishes no SEP-38 quote server.`);
    const client = new Sep38Client(anchor.quoteServer, this.fetchImpl);
    try {
      const entry = receiveInfo(await this.sep31Clients(anchor).sep31.info(token), anchor.domain, session.assetCode);
      if (entry.quotes_supported === false) return none(`${anchor.domain}'s SEP-31 /info says ${session.assetCode} payouts don't take quotes.`);
      if (!quotesPair(await client.info(), intent.sellAsset, intent.buyAsset)) return none(`${anchor.domain}'s quote server doesn't list ${intent.sellAsset} → ${intent.buyAsset}.`);
    } catch (e) {
      return none(e instanceof ApiError ? e.message : `${anchor.domain}'s quote server didn't answer.`);
    }
    return this.firmQuoteIn(client, intent, token, anchor.domain, "sep31");
  }

  /**
   * The sender's and the receiver's SEP-9 fields, for the parties the
   * session's provide_parties action lists: each goes to the anchor's SEP-12
   * server (the receiver under its own memo), then the payout carries on.
   * Rampart passes the fields through and keeps only the customer ids.
   */
  async provideParties(session: SessionContext, given: Partial<Record<"sender" | "receiver", Record<string, string>>>): Promise<StatusUpdate> {
    const meta = (session.metadata ?? {}) as { anchor?: AnchorInfo; anchorFlow?: AnchorFlow };
    const token = session.secrets.sep10Token;
    const action = session.nextAction as NextAction | null;
    if (meta.anchorFlow !== "sep31" || !meta.anchor || !token || action?.type !== "provide_parties") {
      throw badRequest("no_pending_parties", "This session is not waiting for the sender or receiver.");
    }
    const wanted = new Map(action.parties.map((p) => [p.role, p]));
    const roles = (["sender", "receiver"] as const).filter((r) => given[r]);
    if (!roles.length) throw badRequest("no_parties_given", "Give the sender's or the receiver's fields.");
    for (const role of roles) {
      if (!wanted.has(role)) throw badRequest("party_not_needed", `${meta.anchor.domain} isn't asking for the ${role}.`);
    }
    const sep31 = { ...sep31MetaOf(session) };
    const { sep12 } = this.sep31Clients(meta.anchor);
    for (const role of roles) {
      const party = wanted.get(role)!;
      const ref: CustomerRef =
        role === "sender" ? { type: party.customer_type, id: sep31.senderId } : { type: party.customer_type, id: sep31.receiverId, memo: sep31.receiverMemo };
      const id = await sep12.putCustomer(ref, given[role]!, token);
      if (role === "sender") sep31.senderId = id;
      else sep31.receiverId = id;
    }
    return this.sep31Continue(meta.anchor, session, sep31, token);
  }

  /** The payout as the anchor sees it now (GET /transactions/:id), or the parties again while they're missing. */
  private async sep31Poll(anchor: AnchorInfo, session: SessionContext, token: string): Promise<StatusUpdate | null> {
    const meta = sep31MetaOf(session);
    if (!session.providerRef) {
      // Waiting on the parties: ask again, which opens the payout once the anchor accepts them.
      if (session.providerStatus === "customer_info_needed" || session.providerStatus === "customer_info_pending") {
        return this.sep31Continue(anchor, session, meta, token);
      }
      return null;
    }
    const { status: http, transaction: tx } = await this.sep31Clients(anchor).sep31.getTransaction(session.providerRef, token);
    if (http === 401 || http === 403) {
      return {
        status: session.status,
        providerStatus: session.providerStatus ?? "unknown",
        failureReason: "The anchor session token expired; the user must sign in to the anchor again to refresh status.",
      };
    }
    if (!tx) throw upstream("anchor_status_failed", `Anchor status request failed (HTTP ${http}).`);
    const status = fromSep31(tx.status) ?? session.status;

    if (tx.status === "pending_sender" && !session.stellarTxHash) {
      const withdraw = ((session.metadata ?? {}) as { withdraw?: { destination: string; memo: string | null; memoType: string | null } }).withdraw;
      const account = tx.stellar_account_id ?? withdraw?.destination;
      if (!account) return { status, providerStatus: tx.status, providerRef: tx.id };
      const update = await this.toUpdate(session, {
        id: tx.id,
        kind: "withdrawal",
        status: "pending_user_transfer_start",
        amount_in: tx.amount_in ?? meta.amount ?? session.cryptoAmount?.toString(),
        withdraw_anchor_account: account,
        withdraw_memo: tx.stellar_memo ?? withdraw?.memo ?? undefined,
        withdraw_memo_type: memoTypeOf(tx.stellar_memo_type) ?? (withdraw?.memoType as "text" | "id" | "hash" | null) ?? undefined,
      });
      return { ...update, providerStatus: tx.status };
    }

    if (tx.status === "pending_customer_info_update") {
      const parties = await this.sep31Parties(anchor, meta, token);
      if (!parties.ready) return { ...parties.update, providerStatus: tx.status, providerRef: tx.id };
    }

    return {
      status,
      providerStatus: tx.status,
      providerRef: tx.id,
      stellarTxHash: tx.stellar_transaction_id ?? undefined,
      failureReason:
        status === "FAILED"
          ? (tx.status_message ?? `Anchor reported ${tx.status}.`)
          : status === "AWAITING_USER"
            ? (tx.required_info_message ?? `${anchor.domain} needs more information about the payout.`)
            : undefined,
      nextAction: status === "AWAITING_USER" || status === "PROCESSING" || TERMINAL_SEP31.has(tx.status) ? { type: "none" } : undefined,
    };
  }

  /** Asks for missing parties, or opens the payout once both are accepted. */
  private async sep31Continue(anchor: AnchorInfo, session: SessionContext, meta: Sep31Meta, token: string): Promise<StatusUpdate> {
    const parties = await this.sep31Parties(anchor, meta, token);
    if (!parties.ready) return parties.update;
    return this.sep31Open(anchor, session, parties.meta, token);
  }

  /** POST /transactions with the parties' ids, then the payment for the wallet to sign. */
  private async sep31Open(anchor: AnchorInfo, session: SessionContext, meta: Sep31Meta, token: string): Promise<StatusUpdate> {
    const { sep31 } = this.sep31Clients(anchor);
    const created = await sep31.createTransaction(
      {
        amount: meta.amount ?? session.cryptoAmount!.toString(),
        asset_code: sep31CodeOf(session.assetCode),
        ...(session.assetIssuer ? { asset_issuer: session.assetIssuer } : {}),
        destination_asset: meta.destinationAsset,
        ...(meta.quoteId ? { quote_id: meta.quoteId } : {}),
        ...(meta.senderId ? { sender_id: meta.senderId } : {}),
        ...(meta.receiverId ? { receiver_id: meta.receiverId } : {}),
        lang: "en",
      },
      token,
    );
    if (created.kind === "customer_info_needed") {
      return {
        status: "FAILED",
        providerStatus: "customer_info_needed",
        failureReason: `${anchor.domain} still wants customer information${created.customerType ? ` (${created.customerType})` : ""} after accepting both parties.`,
        nextAction: { type: "none" },
        metadata: { sep31: meta },
      };
    }
    if (!created.account) {
      // Newer anchors name the account to pay on GET /transactions/:id; the next poll builds the payment.
      return { status: "AWAITING_PAYMENT", providerStatus: "pending_sender", providerRef: created.id, metadata: { sep31: meta }, nextAction: { type: "none" } };
    }
    const update = await this.toUpdate(session, {
      id: created.id,
      kind: "withdrawal",
      status: "pending_user_transfer_start",
      amount_in: meta.amount ?? session.cryptoAmount!.toString(),
      withdraw_anchor_account: created.account,
      withdraw_memo: created.memo ?? undefined,
      withdraw_memo_type: created.memoType ?? undefined,
    });
    return { ...update, providerStatus: "pending_sender", metadata: { ...update.metadata, sep31: meta } };
  }

  /** The anchor's SEP-6 /info, or null when it can't be read. */
  async sep6Info(anchor: AnchorInfo): Promise<Sep6Info | null> {
    if (!anchor.sep6Server) return null;
    const res = await this.fetchImpl(`${anchor.sep6Server}/info`).catch(() => null);
    return res?.ok ? ((await res.json().catch(() => null)) as Sep6Info | null) : null;
  }

  /** The withdrawal type to ask for: the first the anchor's SEP-6 /info lists for the asset, else bank_account. */
  private async sep6WithdrawType(anchor: AnchorInfo, assetCode: string, section: "withdraw" | "withdraw-exchange" = "withdraw"): Promise<string> {
    const info = await this.sep6Info(anchor);
    const types = Object.keys(info?.[section]?.[sep24Code(assetCode)]?.types ?? {});
    return types.includes("bank_account") ? "bank_account" : (types[0] ?? "bank_account");
  }

  async poll(session: SessionContext): Promise<StatusUpdate | null> {
    const meta = (session.metadata ?? {}) as { anchor?: AnchorInfo; anchorFlow?: AnchorFlow };
    const token = session.secrets.sep10Token;
    if (!meta.anchor || !token) return null;
    if (meta.anchorFlow === "sep31") return this.sep31Poll(meta.anchor, session, token);
    const sep6 = meta.anchorFlow === "sep6";
    // SEP-6 waiting on KYC has no transaction yet: ask again, which starts it once the anchor accepts the customer.
    if (sep6 && !session.providerRef && (session.providerStatus === "customer_info_pending" || session.providerStatus === "customer_info_needed")) {
      return this.sep6Request(meta.anchor, session, token, storedSep6Exchange(session));
    }
    if (!session.providerRef) return null;

    // SEP-6 and SEP-24 share GET /transaction and its statuses; only the server differs.
    const server = sep6 ? meta.anchor.sep6Server : meta.anchor.transferServer;
    if (!server) return null;
    const res = await this.fetchImpl(`${server}/transaction?id=${encodeURIComponent(session.providerRef)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401 || res.status === 403) {
      return {
        status: session.status,
        providerStatus: session.providerStatus ?? "unknown",
        failureReason: "The anchor session token expired; the user must sign in to the anchor again to refresh status.",
      };
    }
    if (!res.ok) throw upstream("anchor_status_failed", `Anchor status request failed (HTTP ${res.status}).`);
    const { transaction } = (await res.json()) as { transaction: Sep24Transaction };
    return this.toUpdate(session, transaction);
  }

  private async toUpdate(session: SessionContext, tx: Sep24Transaction): Promise<StatusUpdate> {
    const status = fromSep24(tx.status) ?? session.status;
    let nextAction: NextAction | undefined;
    if (tx.status === "pending_user_transfer_start" && tx.kind === "withdrawal") {
      nextAction = await this.buildWithdrawPayment(session, tx);
    } else if (tx.status === "pending_trust") {
      nextAction = { type: "none" };
    } else if (tx.more_info_url && status !== "COMPLETED") {
      nextAction = { type: "open_url", url: tx.more_info_url };
    } else if (status === "COMPLETED" || status === "FAILED" || status === "REFUNDED" || status === "EXPIRED") {
      nextAction = { type: "none" };
    }
    return {
      status,
      providerStatus: tx.status,
      providerRef: tx.id,
      stellarTxHash: tx.stellar_transaction_id ?? undefined,
      cryptoAmount: tx.kind === "deposit" ? num(tx.amount_out) : num(tx.amount_in),
      failureReason: status === "FAILED" ? tx.message ?? `Anchor reported ${tx.status}.` : undefined,
      nextAction,
      metadata: tx.withdraw_anchor_account
        ? {
            withdraw: {
              destination: tx.withdraw_anchor_account,
              amount: tx.amount_in,
              memo: tx.withdraw_memo ?? null,
              memoType: tx.withdraw_memo_type ?? null,
            },
          }
        : undefined,
    };
  }

  /** The exact payment the anchor expects, for the wallet to sign. */
  private async buildWithdrawPayment(session: SessionContext, tx: Sep24Transaction): Promise<NextAction> {
    if (!tx.withdraw_anchor_account || !tx.amount_in) {
      throw upstream("anchor_withdraw_incomplete", "The anchor did not provide a withdraw account and amount.");
    }
    const acct = await this.horizon.account(session.walletAddress);
    if (!acct) throw badRequest("account_not_found", "The wallet's Stellar account does not exist.");
    const asset: AssetRef = { code: session.assetCode, issuer: session.assetIssuer };
    const builder = new TransactionBuilder(new Account(acct.id, acct.sequence), {
      fee: BASE_FEE,
      networkPassphrase: networkPassphrase(),
    })
      .addOperation(
        Operation.payment({ destination: tx.withdraw_anchor_account, asset: toSdkAsset(asset), amount: tx.amount_in }),
      )
      .setTimeout(600);
    const memo = toMemo(tx.withdraw_memo, tx.withdraw_memo_type);
    if (memo) builder.addMemo(memo);
    return {
      type: "sign_payment",
      xdr: builder.build().toXDR(),
      network_passphrase: networkPassphrase(),
      destination: tx.withdraw_anchor_account,
      amount: tx.amount_in,
      asset,
      memo: tx.withdraw_memo ?? null,
      memo_type: tx.withdraw_memo_type ?? null,
    };
  }

  /**
   * Validates a wallet-signed withdraw payment against what the anchor asked
   * for — destination, asset, amount and memo — then submits it. A payment
   * with the wrong memo is the classic way off-ramp funds get stuck.
   */
  async submitPayment(session: SessionContext, signedXdr: string): Promise<StatusUpdate> {
    const withdraw = ((session.metadata ?? {}) as { withdraw?: { destination: string; amount: string; memo: string | null; memoType: string | null } })
      .withdraw;
    if (session.direction !== "OFF" || !withdraw) {
      throw badRequest("no_pending_payment", "This session is not waiting for a withdraw payment.");
    }
    let tx: Transaction;
    try {
      const parsed = TransactionBuilder.fromXDR(signedXdr, networkPassphrase());
      if (parsed instanceof FeeBumpTransaction) throw new Error("fee bump");
      tx = parsed;
    } catch {
      throw badRequest("invalid_xdr", "signed_xdr is not a transaction for this network.");
    }
    const problems = checkWithdrawPayment(tx, {
      source: session.walletAddress,
      asset: { code: session.assetCode, issuer: session.assetIssuer },
      ...withdraw,
    });
    if (problems.length) throw badRequest("payment_mismatch", "The signed payment does not match the anchor's instructions.", problems);
    if (tx.signatures.length === 0) throw badRequest("unsigned", "The transaction is not signed.");

    const result = await this.horizon.submit(signedXdr);
    if (!result.successful) throw upstream("stellar_submit_failed", "Stellar rejected the payment.", result.extras);
    return { status: "PROCESSING", providerStatus: "pending_user_transfer_complete", stellarTxHash: result.hash, nextAction: { type: "none" } };
  }
}

const num = (v?: string | null) => (v ? Number(v) : undefined);

const TERMINAL_SEP31 = new Set(["completed", "refunded", "expired", "error"]);

/** SEP-31 calls XLM "native". */
const sep31CodeOf = (code: string) => (code === "XLM" ? "native" : code);

export function sep31MetaOf(session: Pick<SessionContext, "metadata">): Sep31Meta {
  const meta = ((session.metadata ?? {}) as { sep31?: Sep31Meta }).sep31;
  if (!meta) throw badRequest("not_sep31", "This session is not a SEP-31 payout.");
  return meta;
}

/** What SEP-6's GET /deposit and GET /withdraw answer, success or 403. */
/**
 * A SEP-6 request made with a firm SEP-38 quote: kept in the session's
 * metadata so that asking again (after KYC, or on refresh) sends the same
 * quote. Assets are as SEP-6 exchange endpoints take them: the Stellar asset
 * by code, the fiat side as an iso4217: identifier.
 */
export type Sep6Exchange = { quoteId: string; sourceAsset: string; destinationAsset: string; amount: string; expiresAt: string | null };

/** The SEP-6 exchange request for a firm quote: fiat in for a deposit, the Stellar asset in for a withdrawal. */
export function sep6ExchangeFor(session: Pick<SessionContext, "direction" | "assetCode">, quoteId: string, firm: NormalizedQuote): Sep6Exchange {
  const code = sep24Code(session.assetCode);
  return session.direction === "ON"
    ? { quoteId, sourceAsset: firm.sell_asset, destinationAsset: code, amount: firm.sell_amount, expiresAt: firm.expires_at }
    : { quoteId, sourceAsset: code, destinationAsset: firm.buy_asset, amount: firm.sell_amount, expiresAt: firm.expires_at };
}

/** The quoted SEP-6 request a session made at sign-in, if it made one. */
export function storedSep6Exchange(session: Pick<SessionContext, "metadata">): Sep6Exchange | undefined {
  const e = (session.metadata as { sep6Exchange?: Sep6Exchange } | null)?.sep6Exchange;
  return e && typeof e.quoteId === "string" ? e : undefined;
}

/** SEP-6 GET /info: per asset, whether each operation is enabled (and, for withdrawals, its types). */
export type Sep6Info = Partial<
  Record<"deposit" | "withdraw" | "deposit-exchange" | "withdraw-exchange", Record<string, { enabled?: boolean; types?: Record<string, unknown> }>>
>;

type Sep6Response = {
  id?: string;
  // deposit
  how?: string;
  instructions?: Record<string, { value?: string; description?: string }>;
  eta?: number;
  extra_info?: { message?: string };
  // withdraw
  account_id?: string;
  memo?: string;
  memo_type?: "text" | "id" | "hash";
  // 403
  type?: "non_interactive_customer_info_needed" | "customer_info_status";
  fields?: string[];
  status?: "pending" | "denied";
  more_info_url?: string;
  error?: string;
};

/** A SEP-6 403: the anchor wants SEP-9 fields, is reviewing them, or has refused the customer. */
function customerInfoUpdate(body: Sep6Response, domain: string): StatusUpdate {
  if (body.type === "customer_info_status" && body.status === "denied") {
    return { status: "FAILED", providerStatus: "customer_info_denied", failureReason: `${domain} refused the customer's KYC.`, nextAction: { type: "none" } };
  }
  const pending = body.type === "customer_info_status";
  return {
    status: "AWAITING_USER",
    providerStatus: pending ? "customer_info_pending" : "customer_info_needed",
    nextAction: { type: "provide_customer_info", fields: body.fields ?? [], status: pending ? (body.status ?? "pending") : null, more_info_url: body.more_info_url ?? null },
  };
}

type Sep24AssetInfo = { enabled?: boolean; min_amount?: number; max_amount?: number; quotes_supported?: boolean };

/** SEP-24 calls XLM "native". */
const sep24Code = (code: string) => (code === "XLM" ? "native" : code);

type Sep24Info = Partial<Record<"deposit" | "withdraw", Record<string, Sep24AssetInfo>>>;

/**
 * Why the anchor's SEP-24 /info rules out a quote_id for this asset and
 * direction, or null when it doesn't: the asset must be enabled for it, and
 * an asset marked `quotes_supported: false` is taken at its word.
 */
export function sep24QuoteRefusal(info: Sep24Info, domain: string, kind: "deposit" | "withdraw", assetCode: string): string | null {
  const code = sep24Code(assetCode);
  const entry = info[kind]?.[code];
  if (!entry?.enabled) return `${domain}'s SEP-24 /info doesn't offer ${code} for ${kind}.`;
  if (entry.quotes_supported === false) return `${domain}'s SEP-24 /info says ${code} ${kind}s don't take quotes.`;
  return null;
}

/**
 * Why this anchor's SEP-6 /info rules out a quote for the asset, or null
 * when it allows one: the exchange endpoint for the direction must list the
 * asset as enabled.
 */
export function sep6QuoteRefusal(info: Sep6Info, domain: string, kind: "deposit" | "withdraw", assetCode: string): string | null {
  const code = sep24Code(assetCode);
  const section = kind === "deposit" ? "deposit-exchange" : "withdraw-exchange";
  if (!info[section]?.[code]?.enabled) return `${domain}'s SEP-6 /info doesn't offer ${code} for ${section}, so a quote can't be sent.`;
  return null;
}

function toMemo(value?: string, type?: string): Memo | null {
  if (!value) return null;
  switch (type) {
    case "id":
      return Memo.id(value);
    case "hash":
      return Memo.hash(Buffer.from(value, "base64").toString("hex"));
    default:
      return Memo.text(value);
  }
}

function memoValue(tx: Transaction): { type: MemoType; value: string | null } {
  const memo = tx.memo;
  if (memo.type === "none") return { type: memo.type, value: null };
  if (memo.type === "hash" || memo.type === "return") {
    return { type: memo.type, value: Buffer.from(memo.value as Buffer).toString("base64") };
  }
  // A text memo parsed from XDR comes back as bytes, not a string.
  if (memo.type === "text" && typeof memo.value !== "string") {
    return { type: memo.type, value: Buffer.from(memo.value as Uint8Array).toString("utf8") };
  }
  return { type: memo.type, value: String(memo.value) };
}

/** Returns a list of human-readable mismatches (empty means the payment is correct). */
export function checkWithdrawPayment(
  tx: Transaction,
  expected: { source: string; destination: string; amount: string; asset: AssetRef; memo: string | null; memoType: string | null },
): string[] {
  const problems: string[] = [];
  if (tx.source !== expected.source) problems.push(`source is ${tx.source}, expected ${expected.source}`);
  const payments = tx.operations.filter((op) => op.type === "payment");
  if (tx.operations.length !== 1 || payments.length !== 1) {
    problems.push("expected exactly one payment operation");
    return problems;
  }
  const op = payments[0] as Operation.Payment;
  if (op.destination !== expected.destination) problems.push(`destination is ${op.destination}, expected ${expected.destination}`);
  const assetOk = expected.asset.issuer
    ? op.asset.getCode() === expected.asset.code && op.asset.getIssuer() === expected.asset.issuer
    : op.asset.isNative();
  if (!assetOk) problems.push(`asset does not match ${expected.asset.code}`);
  if (Number(op.amount) !== Number(expected.amount)) problems.push(`amount is ${op.amount}, expected ${expected.amount}`);
  const memo = memoValue(tx);
  if ((expected.memo ?? null) !== memo.value) {
    problems.push(expected.memo ? `memo is ${memo.value ?? "missing"}, expected ${expected.memo}` : "unexpected memo");
  } else if (expected.memo && expected.memoType && expected.memoType !== memo.type) {
    problems.push(`memo type is ${memo.type}, expected ${expected.memoType}`);
  }
  return problems;
}
