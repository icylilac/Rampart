import type { AssetRef } from "../stellar/network";

/**
 * SEP-38 asset identifiers (`<scheme>:<identifier>`) and exact decimal
 * arithmetic for quote amounts.
 *
 *   stellar:USDC:GBBD...LA5    a Stellar asset (SEP-11 form)
 *   stellar:native             XLM
 *   iso4217:USD                a fiat currency
 *
 * Amounts stay decimal strings end to end: anchors send strings, and
 * comparing them as floats would let 10.0000001 pass for 10.
 */

export type AssetId = string;

export type ParsedAssetId =
  | { scheme: "stellar"; code: string; issuer: string | null }
  | { scheme: "iso4217"; code: string };

export function stellarAssetId(asset: AssetRef): AssetId {
  return asset.issuer ? `stellar:${asset.code}:${asset.issuer}` : "stellar:native";
}

export function fiatAssetId(currency: string): AssetId {
  return `iso4217:${currency.toUpperCase()}`;
}

export function parseAssetId(id: string): ParsedAssetId | null {
  const parts = id.split(":");
  if (parts[0] === "iso4217" && parts.length === 2 && /^[A-Z]{3}$/.test(parts[1])) {
    return { scheme: "iso4217", code: parts[1] };
  }
  if (parts[0] === "stellar") {
    if (parts.length === 2 && parts[1] === "native") return { scheme: "stellar", code: "native", issuer: null };
    if (parts.length === 3 && /^[A-Za-z0-9]{1,12}$/.test(parts[1]) && /^G[A-Z2-7]{55}$/.test(parts[2])) {
      return { scheme: "stellar", code: parts[1], issuer: parts[2] };
    }
  }
  return null;
}

/** Whether a SEP-38 asset id names the given Stellar asset. */
export function isStellarAsset(id: AssetId, asset: AssetRef): boolean {
  return id === stellarAssetId(asset);
}

/** Decimal places an amount of the asset is quoted in: 2 for fiat, 7 on Stellar. */
export const decimalsOf = (id: AssetId) => (id.startsWith("iso4217:") ? 2 : 7);

// ------------------------------------------------------------------ decimals

/** Fixed-point scale for quote arithmetic: 10^7, Stellar's precision. */
export const SCALE = 7;
const ONE = 10n ** BigInt(SCALE);

const DECIMAL = /^(\d+)(?:\.(\d+))?$/;

export const isDecimal = (v: string) => DECIMAL.test(v);

/** "12.5" → 125000000n (units of 10^-7). Throws on more than 7 decimals or anything not a plain decimal. */
export function toUnits(value: string): bigint {
  const m = DECIMAL.exec(value.trim());
  if (!m) throw new Error(`Not a decimal amount: ${value}`);
  const frac = (m[2] ?? "").replace(/0+$/, "");
  if (frac.length > SCALE) throw new Error(`More than ${SCALE} decimal places: ${value}`);
  return BigInt(m[1]) * ONE + BigInt(frac.padEnd(SCALE, "0") || "0");
}

/** 125000000n → "12.5". Trailing zeros are dropped, so equal amounts print the same. */
export function fromUnits(units: bigint): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const whole = abs / ONE;
  const frac = (abs % ONE).toString().padStart(SCALE, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** The canonical form of a decimal amount ("10.50" → "10.5"), or null if it isn't one we can hold exactly. */
export function canonicalAmount(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const s = typeof value === "number" ? value.toFixed(SCALE) : value;
  try {
    return fromUnits(toUnits(s));
  } catch {
    return null;
  }
}

/** Exact equality of two decimal amounts. */
export function sameAmount(a: string | number | null | undefined, b: string | number | null | undefined): boolean {
  const ca = canonicalAmount(a);
  return ca !== null && ca === canonicalAmount(b);
}

/** Rounds units to `decimals` places, down or up. */
export function roundUnits(units: bigint, decimals: number, mode: "down" | "up"): bigint {
  const step = 10n ** BigInt(SCALE - decimals);
  const rem = units % step;
  if (rem === 0n) return units;
  return mode === "down" ? units - rem : units - rem + step;
}

/** a × b, both in units, rounded down. */
export const mulUnits = (a: bigint, b: bigint) => (a * b) / ONE;

/** a ÷ b, both in units, rounded down. */
export const divUnits = (a: bigint, b: bigint) => (a * ONE) / b;
