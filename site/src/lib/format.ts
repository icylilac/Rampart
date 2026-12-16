/** The parts of a ramp its amounts come from. */
type Traded = { direction: "ON" | "OFF"; fiat_amount: string | null; fiat_currency: string | null; crypto_amount: string | null; asset: { code: string } };

export const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** What a ramp trades: "25 USD → 24.5 USDC". */
export function amount(s: Traded): string {
  const fiat = s.fiat_amount ? `${Number(s.fiat_amount)} ${s.fiat_currency ?? ""}`.trim() : null;
  const crypto = s.crypto_amount ? `${Number(s.crypto_amount)} ${s.asset.code}` : s.asset.code;
  return s.direction === "ON" ? `${fiat ?? "?"} → ${crypto}` : `${crypto} → ${fiat ?? s.fiat_currency ?? "fiat"}`;
}

/** 0.9432 → "94.3%". Never rounds up to 100% while something failed, nor down to 0% while something worked. */
export function percent(rate: number | null): string {
  if (rate === null) return "–";
  if (rate === 0 || rate === 1) return `${rate * 100}%`;
  const shown = Math.min(99.9, Math.max(0.1, Math.round(rate * 1000) / 10));
  return `${shown}%`;
}

/** 95 → "1m 35s"; two units at most. */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const units: [number, string][] = [
    [86_400, "d"],
    [3600, "h"],
    [60, "m"],
    [1, "s"],
  ];
  const at = units.findIndex(([size]) => s >= size);
  if (at === -1) return "0s";
  const [size, name] = units[at]!;
  const next = units[at + 1];
  const rest = next ? Math.floor((s % size) / next[0]) : 0;
  return `${Math.floor(s / size)}${name}${next && rest > 0 ? ` ${rest}${next[1]}` : ""}`;
}

export const since = (iso: string, now = Date.now()) => duration((now - new Date(iso).getTime()) / 1000);

/** "2026-12-16" is a UTC day, so it is written as one wherever the reader is. */
export const dayLabel = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });

/** A round top for an axis of whole numbers, and its middle when that is whole too. */
export function axisTicks(max: number): number[] {
  if (max <= 1) return [0, 1];
  const step = 10 ** Math.floor(Math.log10(max));
  const top = [1, 2, 4, 5, 10].map((m) => m * step).find((t) => t >= max)!;
  return top % 2 === 0 ? [0, top / 2, top] : [0, top];
}
