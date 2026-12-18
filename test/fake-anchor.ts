import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, Networks, WebAuth } from "@stellar/stellar-sdk";

/**
 * A stand-in for testanchor.stellar.org, for tests that run the anchor flow
 * without the network: stellar.toml, SEP-10, SEP-24 and SEP-38, answering
 * with the responses recorded in test/fixtures/testanchor. Install it with
 * vi.stubGlobal("fetch", anchor.fetch). Each test can change what it says.
 * Firm quotes it gives can be read back with GET /sep38/quote/:id.
 * SEP-6 (/sep6, including deposit-exchange and withdraw-exchange, which
 * refuse a quote_id it never issued) and SEP-12 (/sep12) are faked too, with KYC that can be
 * required, pending or denied, and Horizon answers for any account, so a
 * SEP-6 withdrawal can build its payment.
 * SEP-31 (/sep31) is faked as a receiving anchor: /info with sender and
 * receiver customer types, SEP-12 customers by type and memo whose status
 * each test can set, POST /transactions and GET /transactions/:id.
 */

const fixtures = join(__dirname, "fixtures", "testanchor");
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(fixtures, name), "utf8"));

export const ANCHOR_DOMAIN = "testanchor.stellar.org";

type Json = Record<string, unknown>;

export function fakeAnchor() {
  const signer = Keypair.random();
  const state = {
    /** Publish ANCHOR_QUOTE_SERVER in stellar.toml. */
    quoteServer: true,
    sep24Info: fixture("sep24-info.json") as Json,
    sep38Info: fixture("sep38-info.json") as Json,
    /** GET /price answers; by default the recorded deposit price, scaled to the amount asked. */
    price: null as ((query: URLSearchParams) => { status: number; body: unknown }) | null,
    /** POST /quote answers; by default a firm quote for exactly what was asked. */
    quote: null as ((body: Json) => { status: number; body: unknown }) | null,
    /** GET /quote/:id answers; by default the quote as POST /quote gave it, or 404. */
    readBack: null as ((id: string, issued: Json | undefined) => { status: number; body: unknown }) | null,
    /** Every firm quote given, by id, as GET /quote/:id returns it. */
    issued: new Map<string, Json>(),
    /** Every GET /quote/:id asked, in order. */
    quoteReads: [] as string[],
    /** Every POST /quote body and interactive request body, in order. */
    quoteRequests: [] as Json[],
    interactiveRequests: [] as Json[],
    quotesIssued: 0,
    /** SEP-6: what GET /deposit and /withdraw say about the customer. "accepted" lets them through. */
    kyc: "accepted" as "needed" | "pending" | "denied" | "accepted",
    /** The SEP-9 fields asked for while KYC is "needed". */
    kycFields: ["first_name", "last_name", "email_address"],
    /** What KYC becomes after a PUT /customer. */
    kycAfterPut: "accepted" as "pending" | "accepted",
    /** SEP-6 /info: what it offers for deposit, withdraw, deposit-exchange and withdraw-exchange. */
    sep6Info: {
      deposit: { USDC: { enabled: true } },
      withdraw: { USDC: { enabled: true, types: { bank_account: { fields: {} } } } },
      "deposit-exchange": { USDC: { enabled: true } },
      "withdraw-exchange": { USDC: { enabled: true, types: { bank_account: { fields: {} } } } },
    } as Json,
    /** GET /sep6/deposit-exchange and /withdraw-exchange answers; by default like /deposit and /withdraw. */
    sep6Exchange: null as ((kind: string, query: URLSearchParams) => { status: number; body: unknown } | null) | null,
    /** Every SEP-6 request (kind and query) and SEP-12 PUT body, in order. */
    sep6Requests: [] as { kind: string; query: Json }[],
    customerPuts: [] as Json[],
    /** GET /sep6/transaction answers, by id; by default pending_user_transfer_start. */
    sep6Transaction: null as ((id: string) => Json) | null,
    withdrawAccount: Keypair.random().publicKey(),
    /** SEP-31 /info. */
    sep31Info: {
      receive: {
        USDC: {
          enabled: true,
          quotes_supported: true,
          min_amount: 0.1,
          max_amount: 1000,
          sep12: { sender: { types: { "sep31-sender": { description: "Senders" } } }, receiver: { types: { "sep31-receiver": { description: "Receivers" } } } },
        },
      },
    } as Json,
    /** SEP-12 customers registered for SEP-31, keyed by type and memo. */
    customers: new Map<string, { id: string; type: string; memo: string | null; status: string; fields: Json }>(),
    /** What a SEP-31 customer's status becomes after a PUT /customer. */
    sep31AfterPut: "ACCEPTED" as "ACCEPTED" | "PROCESSING" | "REJECTED",
    /** Every SEP-31 POST /transactions body, in order. */
    sep31Requests: [] as Json[],
    /** POST /sep31/transactions answers; by default a payout to sep31Account with an id memo. */
    sep31Create: null as ((body: Json) => { status: number; body: unknown }) | null,
    /** GET /sep31/transactions/:id answers, by id; by default pending_sender. */
    sep31Transaction: null as ((id: string) => Json) | null,
    sep31Account: Keypair.random().publicKey(),
  };

  const toml = () =>
    [
      `SIGNING_KEY = "${signer.publicKey()}"`,
      `NETWORK_PASSPHRASE = "${Networks.TESTNET}"`,
      `WEB_AUTH_ENDPOINT = "https://${ANCHOR_DOMAIN}/auth"`,
      `TRANSFER_SERVER_SEP0024 = "https://${ANCHOR_DOMAIN}/sep24"`,
      `TRANSFER_SERVER = "https://${ANCHOR_DOMAIN}/sep6"`,
      `KYC_SERVER = "https://${ANCHOR_DOMAIN}/sep12"`,
      `DIRECT_PAYMENT_SERVER = "https://${ANCHOR_DOMAIN}/sep31"`,
      ...(state.quoteServer ? [`ANCHOR_QUOTE_SERVER = "https://${ANCHOR_DOMAIN}/sep38"`] : []),
    ].join("\n");

  /** A firm quote for what was asked, priced like the recorded one: USD 1 fee, 1.02 per unit. */
  function firm(body: Json) {
    state.quotesIssued++;
    const sell = Number(body.sell_amount ?? 0);
    const buy = body.buy_amount !== undefined ? Number(body.buy_amount) : (sell - 1) / 1.02;
    return {
      id: `00000000-0000-4000-8000-${String(state.quotesIssued).padStart(12, "0")}`,
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      price: "1.02",
      total_price: (sell / buy).toFixed(10),
      sell_asset: body.sell_asset,
      sell_amount: body.sell_amount ?? (buy * 1.02 + 1).toFixed(2),
      buy_asset: body.buy_asset,
      buy_amount: body.buy_amount ?? buy.toFixed(4),
      fee: { total: "1.00", asset: body.sell_asset, details: [{ name: "Sell fee", amount: "1.00" }] },
    };
  }

  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.hostname === "horizon-testnet.stellar.org") {
      const account = /^\/accounts\/(G[A-Z2-7]{55})$/.exec(url.pathname);
      return account ? json(200, { id: account[1], sequence: "1", balances: [] }) : json(404, { error: "no fake for horizon" });
    }
    if (url.hostname !== ANCHOR_DOMAIN) return json(404, { error: `no fake for ${url.hostname}` });
    const raw = init?.body ? String(init.body) : "";
    let body: Json = {};
    try {
      body = raw ? (JSON.parse(raw) as Json) : {};
    } catch {
      body = Object.fromEntries(new URLSearchParams(raw));
    }
    const authed = Boolean((init?.headers as Record<string, string> | undefined)?.Authorization);
    switch (`${init?.method ?? "GET"} ${url.pathname}`) {
      case "GET /.well-known/stellar.toml":
        return new Response(toml(), { status: 200 });
      case "GET /auth": {
        const account = url.searchParams.get("account")!;
        return json(200, {
          transaction: WebAuth.buildChallengeTx(signer, account, ANCHOR_DOMAIN, 300, Networks.TESTNET, ANCHOR_DOMAIN),
          network_passphrase: Networks.TESTNET,
        });
      }
      case "POST /auth":
        return json(200, { token: "fake-sep10-jwt" });
      case "GET /sep24/info":
        return json(200, state.sep24Info);
      case "GET /sep38/info":
        return json(200, state.sep38Info);
      case "GET /sep38/price": {
        if (state.price) {
          const r = state.price(url.searchParams);
          return json(r.status, r.body);
        }
        const sell = url.searchParams.get("sell_amount");
        const quoted = firm(Object.fromEntries(url.searchParams));
        state.quotesIssued--;
        return json(200, { price: quoted.price, total_price: quoted.total_price, sell_amount: sell ?? quoted.sell_amount, buy_amount: quoted.buy_amount, fee: quoted.fee });
      }
      case "POST /sep38/quote": {
        if (init?.headers && !(init.headers as Record<string, string>).Authorization) return json(403, { error: "authentication required" });
        state.quoteRequests.push(body);
        const r = state.quote ? state.quote(body) : { status: 201, body: firm(body) };
        const given = r.body as Json | null;
        if (r.status < 300 && given && typeof given.id === "string") state.issued.set(given.id, given);
        return json(r.status, r.body);
      }
      case "POST /sep24/transactions/deposit/interactive":
      case "POST /sep24/transactions/withdraw/interactive":
        state.interactiveRequests.push(body);
        return json(200, { type: "interactive_customer_info_needed", url: `https://${ANCHOR_DOMAIN}/interactive?n=${state.interactiveRequests.length}`, id: "tx-1" });
    }
    switch (`${init?.method ?? "GET"} ${url.pathname}`) {
      case "GET /sep6/info":
        return json(200, state.sep6Info);
      case "GET /sep6/deposit":
      case "GET /sep6/withdraw":
      case "GET /sep6/deposit-exchange":
      case "GET /sep6/withdraw-exchange": {
        if (!authed) return json(403, { type: "authentication_required" });
        const endpoint = url.pathname.slice("/sep6/".length);
        const kind = endpoint.startsWith("deposit") ? "deposit" : "withdraw";
        state.sep6Requests.push({ kind: endpoint, query: Object.fromEntries(url.searchParams) });
        if (endpoint.endsWith("-exchange")) {
          const quoteId = url.searchParams.get("quote_id");
          if (quoteId && !state.issued.has(quoteId)) return json(400, { error: `unknown quote_id ${quoteId}` });
          const custom = state.sep6Exchange?.(endpoint, url.searchParams);
          if (custom) return json(custom.status, custom.body);
        }
        if (state.kyc === "needed") return json(403, { type: "non_interactive_customer_info_needed", fields: state.kycFields });
        if (state.kyc === "pending" || state.kyc === "denied") {
          return json(403, { type: "customer_info_status", status: state.kyc, more_info_url: `https://${ANCHOR_DOMAIN}/kyc-status` });
        }
        const id = `sep6-${kind}-${state.sep6Requests.length}`;
        if (kind === "deposit") {
          return json(200, {
            id,
            instructions: {
              "organization.bank_number": { value: "121122676", description: "US bank routing number" },
              "organization.bank_account_number": { value: "13719713158835300", description: "US bank account number" },
            },
            how: "Make a payment to Bank: 121122676 Account: 13719713158835300",
            eta: 3600,
            extra_info: { message: "Use the transaction id as the reference." },
          });
        }
        return json(200, { id, account_id: state.withdrawAccount, memo_type: "id", memo: "48151623" });
      }
      case "GET /sep6/transaction": {
        if (!authed) return json(403, { type: "authentication_required" });
        const id = url.searchParams.get("id")!;
        return json(200, { transaction: state.sep6Transaction ? state.sep6Transaction(id) : { id, kind: "deposit", status: "pending_user_transfer_start" } });
      }
      case "GET /sep12/customer": {
        if (!authed) return json(403, { error: "authentication required" });
        const type = url.searchParams.get("type") ?? "";
        const id = url.searchParams.get("id");
        const memo = url.searchParams.get("memo");
        const known = id ? [...state.customers.values()].find((c) => c.id === id) : state.customers.get(`${type}|${memo ?? ""}`);
        if (id && !known) return json(404, { error: "customer not found" });
        if (known && known.status !== "NEEDS_INFO") return json(200, { id: known.id, status: known.status, ...(known.status === "REJECTED" ? { message: "Sanctions match" } : {}) });
        return json(200, {
          ...(known ? { id: known.id } : {}),
          status: "NEEDS_INFO",
          fields: {
            first_name: { type: "string", description: "First name" },
            last_name: { type: "string", description: "Last name" },
            ...(type === "sep31-receiver" ? { bank_account_number: { type: "string", description: "Receiver's bank account" } } : {}),
            email_address: { type: "string", description: "Email", optional: true },
          },
        });
      }
      case "PUT /sep12/customer":
        if (!authed) return json(403, { error: "authentication required" });
        state.customerPuts.push(body);
        if (typeof body.type === "string" && body.type.startsWith("sep31")) {
          const key = `${body.type}|${(body.memo as string | undefined) ?? ""}`;
          const id = (body.id as string | undefined) ?? state.customers.get(key)?.id ?? `customer-${state.customers.size + 1}`;
          state.customers.set(key, { id, type: body.type, memo: (body.memo as string | undefined) ?? null, status: state.sep31AfterPut, fields: body });
          return json(202, { id });
        }
        state.kyc = state.kycAfterPut;
        return json(202, { id: "customer-1" });
    }
    switch (`${init?.method ?? "GET"} ${url.pathname}`) {
      case "GET /sep31/info":
        return json(200, state.sep31Info);
      case "POST /sep31/transactions": {
        if (!authed) return json(403, { error: "authentication required" });
        state.sep31Requests.push(body);
        if (state.sep31Create) {
          const r = state.sep31Create(body);
          return json(r.status, r.body);
        }
        const accepted = (id: unknown) => [...state.customers.values()].some((c) => c.id === id && c.status === "ACCEPTED");
        if (!accepted(body.sender_id)) return json(400, { error: "customer_info_needed", type: "sep31-sender" });
        if (!accepted(body.receiver_id)) return json(400, { error: "customer_info_needed", type: "sep31-receiver" });
        return json(201, { id: `sep31-${state.sep31Requests.length}`, stellar_account_id: state.sep31Account, stellar_memo: "271828", stellar_memo_type: "id" });
      }
    }
    const sep31Tx = /^\/sep31\/transactions\/([^/]+)$/.exec(url.pathname);
    if ((init?.method ?? "GET") === "GET" && sep31Tx) {
      if (!authed) return json(403, { error: "authentication required" });
      const id = decodeURIComponent(sep31Tx[1]);
      return json(200, {
        transaction: state.sep31Transaction
          ? state.sep31Transaction(id)
          : { id, status: "pending_sender", amount_in: "50", stellar_account_id: state.sep31Account, stellar_memo: "271828", stellar_memo_type: "id" },
      });
    }
    const read = /^\/sep38\/quote\/([^/]+)$/.exec(url.pathname);
    if ((init?.method ?? "GET") === "GET" && read) {
      const id = decodeURIComponent(read[1]);
      state.quoteReads.push(id);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (!headers.Authorization) return json(403, { error: "authentication required" });
      if (state.readBack) {
        const r = state.readBack(id, state.issued.get(id));
        return json(r.status, r.body);
      }
      const issued = state.issued.get(id);
      return issued ? json(200, issued) : json(404, { error: "quote not found" });
    }
    return json(404, { error: `no fake for ${url.pathname}` });
  };

  return { state, signer, fetch: fetchImpl };
}
