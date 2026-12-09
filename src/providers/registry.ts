import type { Provider } from "@prisma/client";
import { AnchorProvider } from "./anchor";
import { MoonpayProvider } from "./moonpay";
import { SandboxProvider } from "./sandbox";
import { StripeProvider } from "./stripe";
import { TransakProvider } from "./transak";
import type { QuotingProvider, RampProvider } from "./types";

export type LiveProvider = Exclude<Provider, "SANDBOX">;

const live: Record<LiveProvider, RampProvider> = {
  STRIPE: new StripeProvider(),
  MOONPAY: new MoonpayProvider(),
  TRANSAK: new TransakProvider(),
  ANCHOR: new AnchorProvider(),
};

export const sandbox = new SandboxProvider();

/** Real providers, as listed by GET /v1/providers. */
export const allProviders = () => Object.values(live);

export function provider(id: Provider): RampProvider {
  return id === "SANDBOX" ? sandbox : live[id];
}

export const anchorProvider = () => live.ANCHOR as AnchorProvider;

/** The providers that publish prices for their own checkout, by id. */
export function quotingProviders(): (RampProvider & QuotingProvider)[] {
  return Object.values(live).filter((p): p is RampProvider & QuotingProvider => "indicativeQuote" in p && p.id !== "ANCHOR");
}
