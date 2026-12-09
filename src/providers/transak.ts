import { config, transakUrls } from "../config";
import { fromTransak } from "../domain/status";
import { badRequest } from "../lib/errors";
import type { FetchLike } from "../stellar/horizon";
import type { Capabilities, CreateInput, CreateResult, RampProvider, SessionContext, StatusUpdate } from "./types";

/** A Transak order, as its webhooks and order API give it. */
export type TransakOrder = {
  id: string;
  partnerOrderId?: string | null;
  status: string;
  statusReason?: string | null;
  isBuyOrSell?: "BUY" | "SELL";
  fiatAmount?: number | null;
  cryptoAmount?: number | null;
  transactionHash?: string | null;
  walletAddress?: string | null;
  updatedAt?: string;
};

/**
 * Transak widget: buy (on-ramp) and sell (off-ramp) of USDC and XLM on
 * Stellar. The session id goes in as `partnerOrderId`, so webhooks map
 * straight back to it, and the wallet address is locked in the widget.
 */
export class TransakProvider implements RampProvider {
  readonly id = "TRANSAK" as const;

  // Looked up on each call, so tests can stand in for the API with a stubbed global fetch.
  constructor(protected readonly fetchImpl: FetchLike = (url, init) => fetch(url, init)) {}

  capabilities(): Capabilities {
    const cfg = config();
    return {
      provider: "TRANSAK",
      enabled: !!(cfg.TRANSAK_API_KEY && cfg.TRANSAK_API_SECRET),
      directions: ["ON", "OFF"],
      assets: ["USDC", "XLM"],
      fiat: ["USD", "EUR", "GBP"],
      notes: "Sell orders show the Stellar deposit address and memo inside the widget. Countries and payment methods depend on the Transak account.",
    };
  }

  async create(input: CreateInput): Promise<CreateResult> {
    const cfg = config();
    if (!cfg.TRANSAK_API_KEY || !cfg.TRANSAK_API_SECRET) throw badRequest("provider_disabled", "Transak is not configured.");
    const params = new URLSearchParams({
      apiKey: cfg.TRANSAK_API_KEY,
      productsAvailed: input.direction === "ON" ? "BUY" : "SELL",
      cryptoCurrencyCode: input.asset.code.toUpperCase(),
      network: cfg.TRANSAK_NETWORK,
      partnerOrderId: input.sessionId,
      walletAddress: input.wallet,
      disableWalletAddressForm: "true",
      fiatCurrency: (input.fiatCurrency ?? "USD").toUpperCase(),
    });
    if (input.direction === "ON" && input.fiatAmount !== undefined) params.set("fiatAmount", String(input.fiatAmount));
    else if (input.cryptoAmount !== undefined) params.set("cryptoAmount", String(input.cryptoAmount));
    if (input.redirectUrl) params.set("redirectURL", input.redirectUrl);
    return {
      status: "AWAITING_USER",
      providerStatus: "widget_created",
      nextAction: { type: "open_url", url: `${transakUrls().widget}?${params}` },
    };
  }

  async poll(_session: SessionContext): Promise<StatusUpdate | null> {
    return null;
  }
}

/** A Transak order as a session update. */
export function transakUpdate(order: TransakOrder): StatusUpdate {
  const status = fromTransak(order.status) ?? "AWAITING_USER";
  return {
    status,
    providerStatus: order.status,
    providerRef: order.id,
    stellarTxHash: order.transactionHash ?? undefined,
    fiatAmount: order.fiatAmount ?? undefined,
    cryptoAmount: order.cryptoAmount ?? undefined,
    failureReason: status === "FAILED" ? (order.statusReason ?? `Transak reported ${order.status}.`) : undefined,
    nextAction: status === "AWAITING_USER" || status === "AWAITING_PAYMENT" ? undefined : { type: "none" },
  };
}
