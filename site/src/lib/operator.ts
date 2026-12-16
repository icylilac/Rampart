import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, setToken, type RampSession } from "./api";
import { navigate } from "./router";

/** What the operator pages get from /v1/dashboard/projects/:id/... */
export type Mode = "live" | "test";
export type Outcome = "delivered" | "failed" | "abandoned" | "open";
export type OutcomeCounts = Record<Outcome, number>;
export type Day = OutcomeCounts & { day: string };
export type ProviderReport = { provider: string; total: number; outcomes: OutcomeCounts; success_rate: number | null; median_seconds: number | null };
export type FailureReport = { kind: string; title: string; hint: string; count: number; providers: string[]; example: string | null };

export type Overview = {
  mode: Mode;
  days: number;
  total: number;
  outcomes: OutcomeCounts;
  success_rate: number | null;
  previous: { total: number; success_rate: number | null };
  delivery_seconds: { median: number; slowest_10_percent: number } | null;
  daily: Day[];
  providers: ProviderReport[];
  failures: FailureReport[];
  volume: { asset: string; amount: string; count: number }[];
  webhooks: { delivered: number; pending: number; failed: number };
  stuck: number;
};

export type Stuck = { kind: string; severity: "high" | "low"; since: string; title: string; advice: string };
export type StuckList = { total: number; data: { session: RampSession; stuck: Stuck }[] };

export type TimelineEntry = { at: string; kind: string; title: string; detail: string | null; tone: "good" | "bad" | "wait" | "plain" };
export type SessionReport = {
  session: RampSession;
  outcome: Outcome;
  failure: { kind: string; title: string; hint: string } | null;
  stuck: Stuck | null;
  provider_ref: string | null;
  receipt_error: string | null;
  last_checked_at: string | null;
  timeline: TimelineEntry[];
};

export const OUTCOMES: Outcome[] = ["delivered", "failed", "abandoned", "open"];
export const OUTCOME_LABEL: Record<Outcome, string> = { delivered: "Delivered", failed: "Failed", abandoned: "Abandoned", open: "In progress" };

const PROVIDER_LABEL: Record<string, string> = { STRIPE: "Stripe", MOONPAY: "MoonPay", TRANSAK: "Transak", ANCHOR: "Anchors", SANDBOX: "Sandbox" };
export const providerLabel = (p: string) => PROVIDER_LABEL[p] ?? p;

export const opsPath = (projectId: string) => `/dashboard/projects/${projectId}`;
export const rampPath = (projectId: string, sessionId: string) => `${opsPath(projectId)}/ramps/${sessionId}`;

/** The session ended elsewhere, or expired: back to sign-in, then here again. */
export function toSignIn() {
  setToken(null);
  navigate(`/login?next=${encodeURIComponent(window.location.pathname)}&expired=1`, { replace: true });
}

export type Loaded<T> = { data: T | null; error: string | null; busy: boolean; reload: () => void; set: (data: T) => void };

/**
 * Loads a dashboard path, and again whenever it or `refresh` changes. The last answer stays
 * up while the next one loads, and an answer that arrives late is dropped.
 */
export function useDashboard<T>(path: string, refresh = 0): Loaded<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const latest = useRef(0);

  const reload = useCallback(() => {
    const ask = ++latest.current;
    setBusy(true);
    api<T>(path)
      .then((next) => {
        if (ask !== latest.current) return;
        setData(next);
        setError(null);
      })
      .catch((err: unknown) => {
        if (ask !== latest.current) return;
        if (err instanceof ApiError && err.status === 401) return toSignIn();
        setError(err instanceof Error ? err.message : "Could not load this.");
      })
      .finally(() => {
        if (ask === latest.current) setBusy(false);
      });
  }, [path]);

  useEffect(() => {
    reload();
    return () => void latest.current++;
  }, [reload, refresh]);

  return { data, error, busy, reload, set: setData };
}
