import { describe, expect, it } from "vitest";
import { bestQuote, canonicalAmount, pickQuote, quotesFrom, quoteProblems, Rampart, RampartError, selectBestQuote, stellarAssetId, type Quote, type RampSession } from "../src/index";

const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC = `stellar:USDC:${ISSUER}`;
const NOW = new Date("2026-12-05T10:00:00Z");
const SESSION_ID = "22222222-2222-4222-8222-222222222222";

const session: Pick<RampSession, "id" | "provider" | "anchor_domain" | "direction" | "asset" | "fiat_currency" | "fiat_amount" | "crypto_amount"> = {
  id: SESSION_ID,
  provider: "ANCHOR",
  anchor_domain: "testanchor.stellar.org",
  direction: "ON",
  asset: { code: "USDC", issuer: ISSUER },
  fiat_currency: "USD",
  fiat_amount: "10.00",
  crypto_amount: null,
};

function quote(over: Partial<Quote> = {}): Quote {
  return {
    object: "quote",
    id: "rq_00000000000000000000000000000001",
    provider: "ANCHOR",
    anchor_domain: "testanchor.stellar.org",
    type: "indicative",
    direction: "ON",
    sell_asset: "iso4217:USD",
    buy_asset: USDC,
    sell_amount: "10",
    buy_amount: "8.8235",
    price: "1.0200034",
    total_price: "1.1333371111",
    fee: { total: "1", asset: "iso4217:USD", details: null },
    expires_at: null,
    provider_quote_id: null,
    livemode: true,
    project_id: "p",
    session_id: SESSION_ID,
    issued_at: "2026-12-05T09:59:00.000Z",
    selectable_until: "2026-12-05T10:04:00.000Z",
    signature: "a".repeat(64),
    raw: {},
    ...over,
  };
}

describe("quote helpers", () => {
  it("writes SEP-38 asset ids and compares amounts exactly", () => {
    expect(stellarAssetId({ code: "USDC", issuer: ISSUER })).toBe(USDC);
    expect(stellarAssetId({ code: "XLM", issuer: null })).toBe("stellar:native");
    expect(canonicalAmount("10.00")).toBe("10");
    expect(canonicalAmount("010.50")).toBe("10.5");
    expect(canonicalAmount("1e3")).toBeNull();
  });

  it("finds nothing wrong with a quote that fits the session", () => {
    expect(quoteProblems(quote(), { session, now: NOW })).toEqual([]);
  });

  it("names every reason Rampart would refuse a quote", () => {
    const problems = (q: Partial<Quote>, extra = {}) => quoteProblems(quote(q), { session, now: NOW, ...extra });
    expect(problems({ selectable_until: "2026-12-05T09:59:59Z" })).toEqual(["it has expired"]);
    expect(problems({ selectable_until: "2026-12-05T10:00:05Z" })).toEqual(["it can only be selected for 5s more"]);
    expect(problems({ type: "firm", expires_at: "2026-12-05T09:00:00Z" })).toContain("the provider's firm quote has expired");
    expect(problems({ session_id: "other" })).toEqual(["it was asked for another session"]);
    expect(problems({ anchor_domain: "other.example" })[0]).toMatch(/is from other.example/);
    expect(problems({ provider: "SANDBOX", anchor_domain: null })[0]).toMatch(/is from SANDBOX/);
    expect(problems({ buy_asset: "stellar:native" })[0]).toMatch(/trades iso4217:USD for stellar:native/);
    expect(problems({ sell_amount: "11" })).toEqual(["its fiat amount is 11, the session's 10.00"]);
    expect(problems({}, { type: "firm" })).toEqual(["it is indicative, not firm"]);
  });

  it("checks an off-ramp's crypto amount on the sell side", () => {
    const off = { ...session, direction: "OFF" as const, fiat_amount: null, crypto_amount: "50" };
    const q = quote({ direction: "OFF", sell_asset: USDC, buy_asset: "iso4217:USD", sell_amount: "50", buy_amount: "47.6" });
    expect(quoteProblems(q, { session: off, now: NOW })).toEqual([]);
    expect(quoteProblems({ ...q, sell_amount: "49" }, { session: off, now: NOW })).toEqual(["its crypto amount is 49, the session's 50"]);
  });

  it("picks the quote that buys the most, skipping ones that don't fit", () => {
    const cheap = quote({ id: "rq_cheap", buy_amount: "9.5" });
    const dear = quote({ id: "rq_dear", buy_amount: "8" });
    const expired = quote({ id: "rq_expired", buy_amount: "9.9", selectable_until: "2026-12-05T09:00:00Z" });
    expect(pickQuote([dear, expired, cheap], { session, now: NOW })?.id).toBe("rq_cheap");
    expect(pickQuote([expired], { session, now: NOW })).toBeNull();
  });

  it("prefers firm quotes when asked to", () => {
    const indicative = quote({ id: "rq_i", buy_amount: "9.5" });
    const firm = quote({ id: "rq_f", type: "firm", buy_amount: "9", expires_at: "2026-12-05T10:15:00Z", selectable_until: "2026-12-05T10:15:00Z" });
    expect(pickQuote([indicative, firm], { session, now: NOW })?.id).toBe("rq_i");
    expect(pickQuote([indicative, firm], { session, now: NOW, preferFirm: true })?.id).toBe("rq_f");
  });
});

describe("quotes through the client", () => {
  function client(responses: Record<string, unknown>) {
    const calls: { method: string; url: string; body: unknown }[] = [];
    const ramp = new Rampart("rk_live_x", {
      baseUrl: "https://ramp.example",
      maxRetries: 0,
      fetch: async (url, init) => {
        calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        const key = `${init?.method} ${new URL(url).pathname}`;
        const body = responses[key];
        return new Response(JSON.stringify(body ?? { error: { code: "not_found", message: "no" } }), { status: body ? 200 : 404 });
      },
    });
    return { ramp, calls };
  }

  it("lists quotes with the trade in the query, and selects one as received", async () => {
    const q = quote();
    const { ramp, calls } = client({
      "GET /v1/quotes": { object: "list", data: [q], errors: [] },
      [`POST /v1/sessions/${SESSION_ID}/quote`]: { object: "session_quote", quote_id: q.id, status: "SELECTED" },
      [`GET /v1/sessions/${SESSION_ID}/quote`]: { object: "session_quote", quote_id: q.id, status: "USED" },
    });
    const list = await ramp.quotes.list({ direction: "ON", fiat_amount: 10, asset: "USDC" });
    expect(Object.fromEntries(new URL(calls[0].url).searchParams)).toEqual({ direction: "ON", fiat_amount: "10", asset: "USDC" });
    const selected = await ramp.sessions.selectQuote(SESSION_ID, list.data[0]);
    expect(calls[1].body).toEqual({ quote: q });
    expect(selected.status).toBe("SELECTED");
    expect((await ramp.sessions.quote(SESSION_ID)).status).toBe("USED");
  });

  it("lists the pairs that can be quoted, for every anchor or one", async () => {
    const pair = {
      object: "quote_pair",
      provider: "ANCHOR",
      anchor_domain: "testanchor.stellar.org",
      direction: "ON",
      asset: "USDC",
      fiat_currency: "USD",
      sell_asset: "iso4217:USD",
      buy_asset: USDC,
      quote_id_supported: true,
      note: null,
    };
    const { ramp, calls } = client({ "GET /v1/quotes/pairs": { object: "list", data: [pair], errors: [] } });
    const all = await ramp.quotes.pairs();
    expect(all.data[0]).toEqual(pair);
    expect(new URL(calls[0].url).search).toBe("");
    await ramp.quotes.pairs({ anchor_domain: "testanchor.stellar.org" });
    expect(new URL(calls[1].url).searchParams.get("anchor_domain")).toBe("testanchor.stellar.org");
  });

  it("selects the best quote for a session in one call", async () => {
    const good = quote({ id: "rq_good", buy_amount: "9" });
    const other = quote({ id: "rq_other", sell_amount: "12" });
    const { ramp, calls } = client({
      "GET /v1/quotes": { object: "list", data: [other, good], errors: [] },
      [`POST /v1/sessions/${SESSION_ID}/quote`]: { object: "session_quote", quote_id: "rq_good", status: "SELECTED" },
    });
    const { quote: picked, selected } = await selectBestQuote(ramp, session, { now: NOW });
    expect(picked.id).toBe("rq_good");
    expect(selected.quote_id).toBe("rq_good");
    expect(new URL(calls[0].url).searchParams.get("session_id")).toBe(SESSION_ID);
  });

  it("says why no quote fits, without selecting any", async () => {
    const { ramp, calls } = client({
      "GET /v1/quotes": { object: "list", data: [quote({ sell_amount: "12" })], errors: [{ provider: "ANCHOR", anchor_domain: "x", code: "anchor_quotes_not_supported", message: "m" }] },
    });
    const err = (await selectBestQuote(ramp, session, { now: NOW }).catch((e) => e)) as RampartError;
    expect(err.code).toBe("no_usable_quote");
    expect(err.details).toMatchObject({ quotes: [{ problems: ["its fiat amount is 12, the session's 10.00"] }], errors: [{ code: "anchor_quotes_not_supported" }] });
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });
});

describe("bestQuote and quotesFrom", () => {
  const anchor = quote({ id: "rq_anchor", provider: "ANCHOR", anchor_domain: "testanchor.stellar.org" });
  const stripe = quote({ id: "rq_stripe", provider: "STRIPE", anchor_domain: null });
  const list = { data: [anchor, stripe], best_quote_id: "rq_anchor" };

  it("returns the quote Rampart ranked best", () => {
    expect(bestQuote(list)?.id).toBe("rq_anchor");
    expect(bestQuote({ data: [], best_quote_id: null })).toBeNull();
  });

  it("filters by provider, and by anchor domain when given", () => {
    expect(quotesFrom(list, "STRIPE").map((q) => q.id)).toEqual(["rq_stripe"]);
    expect(quotesFrom(list, "ANCHOR", "other.example")).toEqual([]);
  });
});
