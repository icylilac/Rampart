import { afterEach, describe, expect, it } from "vitest";
import { resetConfig } from "../src/config";
import { escapeHtml, sendEmail } from "../src/lib/email";

const email = { to: "ops@example.com", subject: "Stuck", text: "t", html: "<p>t</p>" };
type Call = { url: string; init: RequestInit };

function fakeFetch(status: number, body: unknown, calls: Call[]) {
  return (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
}

describe("sendEmail", () => {
  afterEach(() => {
    delete process.env.RESEND_API_KEY;
    delete process.env.ALERT_EMAIL_FROM;
    resetConfig();
  });

  it("sends nothing until it is configured", async () => {
    resetConfig();
    const calls: Call[] = [];
    expect(await sendEmail(email, fakeFetch(200, {}, calls))).toEqual({ status: "skipped_not_configured" });
    expect(calls).toHaveLength(0);
  });

  it("posts to Resend with the key and the From address", async () => {
    process.env.RESEND_API_KEY = "re_test";
    process.env.ALERT_EMAIL_FROM = "Rampart <alerts@example.com>";
    resetConfig();
    const calls: Call[] = [];
    expect(await sendEmail(email, fakeFetch(200, { id: "em_1" }, calls))).toEqual({ status: "sent", id: "em_1" });
    expect(calls[0]!.url).toBe("https://api.resend.com/emails");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer re_test");
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ from: "Rampart <alerts@example.com>", to: ["ops@example.com"], subject: "Stuck" });
  });

  it("reports a refusal or an outage instead of throwing", async () => {
    process.env.RESEND_API_KEY = "re_test";
    process.env.ALERT_EMAIL_FROM = "alerts@example.com";
    resetConfig();
    expect(await sendEmail(email, fakeFetch(422, { message: "domain not verified" }, []))).toEqual({ status: "failed", error: "HTTP 422: domain not verified" });
    const down = (async () => { throw new Error("getaddrinfo ENOTFOUND"); }) as unknown as typeof fetch;
    expect(await sendEmail(email, down)).toEqual({ status: "failed", error: "getaddrinfo ENOTFOUND" });
  });

  it("escapes text for HTML", () => {
    expect(escapeHtml(`<a href="x">&'`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
  });
});
