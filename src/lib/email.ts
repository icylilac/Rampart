import { config } from "../config";
import type { FetchLike } from "../stellar/horizon";

export type Email = { to: string; subject: string; text: string; html: string };
export type EmailResult = { status: "sent" | "failed" | "skipped_not_configured"; error?: string; id?: string };

const RESEND_URL = "https://api.resend.com/emails";

/**
 * Sends one email through Resend's HTTP API. With RESEND_API_KEY or
 * ALERT_EMAIL_FROM unset it sends nothing and says so; it never throws, so a
 * mail outage can't stop the reconciler.
 */
export async function sendEmail(email: Email, fetchImpl: FetchLike = fetch): Promise<EmailResult> {
  const { RESEND_API_KEY: key, ALERT_EMAIL_FROM: from } = config();
  if (!key || !from) return { status: "skipped_not_configured" };
  try {
    const res = await fetchImpl(RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [email.to], subject: email.subject, text: email.text, html: email.html }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
    if (!res.ok) return { status: "failed", error: `HTTP ${res.status}${body.message ? `: ${body.message}` : ""}`.slice(0, 500) };
    return { status: "sent", id: body.id };
  } catch (e) {
    return { status: "failed", error: (e as Error).message.slice(0, 500) };
  }
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** For text that goes into an email's HTML. */
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
