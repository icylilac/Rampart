import { Account, Asset, Keypair, Memo, Operation, TransactionBuilder, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { networkPassphrase, usdc } from "../src/stellar/network";
import {
  buildSponsoredOnboarding,
  checkSponsoredOnboarding,
  defaultFeeStroops,
  sponsoredReserveXlm,
  type OnboardingExpectation,
} from "../src/stellar/sponsorship";

const sponsor = Keypair.random().publicKey();
const wallet = Keypair.random().publicKey();
const parse = (x: string) => TransactionBuilder.fromXDR(x, networkPassphrase()) as Transaction;

function expectation(over: Partial<OnboardingExpectation> = {}): OnboardingExpectation {
  return { sponsor, wallet, asset: usdc(), createAccount: true, sequence: "101", maxFeeStroops: 10_000, ...over };
}

/** A hand-made transaction, for shapes the builder would never produce. */
function custom(
  ops: xdr.Operation[],
  opts: { source?: string; sequence?: string; feePerOp?: number; memo?: Memo; maxTime?: number } = {},
): Transaction {
  const b = new TransactionBuilder(new Account(opts.source ?? sponsor, String(BigInt(opts.sequence ?? "101") - 1n)), {
    fee: String(opts.feePerOp ?? 100),
    networkPassphrase: networkPassphrase(),
    timebounds: { minTime: 0, maxTime: opts.maxTime ?? Math.floor(Date.now() / 1000) + 600 },
  });
  for (const op of ops) b.addOperation(op);
  if (opts.memo) b.addMemo(opts.memo);
  return b.build();
}

const begin = (source = sponsor) => Operation.beginSponsoringFutureReserves({ sponsoredId: wallet, source });
const create = (source = sponsor, startingBalance = "0") => Operation.createAccount({ destination: wallet, startingBalance, source });
const trust = (source = wallet, asset: Asset = new Asset("USDC", usdc().issuer!), limit?: string) => Operation.changeTrust({ asset, source, limit });
const end = (source = wallet) => Operation.endSponsoringFutureReserves({ source });

describe("buildSponsoredOnboarding", () => {
  it("creates the account and trustline, sponsored, with the next sequence number", () => {
    const p = buildSponsoredOnboarding({
      sponsor,
      sponsorSequence: "100",
      wallet,
      asset: usdc(),
      createAccount: true,
      feeStroops: defaultFeeStroops(true),
      timeoutSeconds: 900,
      now: new Date("2026-12-04T00:00:00Z"),
    });
    const tx = parse(p.xdr);
    expect(tx.operations.map((o) => o.type)).toEqual(["beginSponsoringFutureReserves", "createAccount", "changeTrust", "endSponsoringFutureReserves"]);
    expect(p.sequence).toBe("101");
    expect(p.feeStroops).toBe(400);
    expect(p.expiresAt.toISOString()).toBe("2026-12-04T00:15:00.000Z");
    expect(checkSponsoredOnboarding(tx, expectation({ feeStroops: 400, maxTime: p.expiresAt.getTime() / 1000 }))).toEqual([]);
    expect(sponsoredReserveXlm(true)).toBe(1.5);
  });

  it("adds only the trustline to an account that exists", () => {
    const p = buildSponsoredOnboarding({ sponsor, sponsorSequence: "100", wallet, asset: usdc(), createAccount: false, feeStroops: 300, timeoutSeconds: 60 });
    const tx = parse(p.xdr);
    expect(tx.operations.map((o) => o.type)).toEqual(["beginSponsoringFutureReserves", "changeTrust", "endSponsoringFutureReserves"]);
    expect(checkSponsoredOnboarding(tx, expectation({ createAccount: false }))).toEqual([]);
    expect(sponsoredReserveXlm(false)).toBe(0.5);
  });

  it("never sets a fee above the one asked for", () => {
    const p = buildSponsoredOnboarding({ sponsor, sponsorSequence: "1", wallet, asset: usdc(), createAccount: true, feeStroops: 10_001, timeoutSeconds: 60 });
    expect(p.feeStroops).toBe(10_000);
  });
});

describe("checkSponsoredOnboarding refuses", () => {
  const ok = () => custom([begin(), create(), trust(), end()]);

  it("nothing about the expected transaction", () => {
    expect(checkSponsoredOnboarding(ok(), expectation())).toEqual([]);
  });

  it("a fee one stroop above the ceiling (and accepts it at the ceiling)", () => {
    const tx = custom([begin(), create(), trust(), end()], { feePerOp: 2500 }); // 10,000 stroops
    expect(checkSponsoredOnboarding(tx, expectation({ maxFeeStroops: 10_000 }))).toEqual([]);
    expect(checkSponsoredOnboarding(tx, expectation({ maxFeeStroops: 9_999 }))).toEqual([
      "fee is 10000 stroops, above the ceiling of 9999",
    ]);
  });

  it("a fee other than the one prepared", () => {
    expect(checkSponsoredOnboarding(ok(), expectation({ feeStroops: 300 }))).toEqual(["fee is 400 stroops, expected 300"]);
  });

  it("an extra operation", () => {
    const drain = Operation.payment({ destination: wallet, asset: Asset.native(), amount: "100", source: sponsor });
    const problems = checkSponsoredOnboarding(custom([begin(), create(), trust(), drain, end()]), expectation());
    expect(problems[0]).toMatch(/^operations are \[.*payment.*\]/);
  });

  it("a missing or reordered operation", () => {
    expect(checkSponsoredOnboarding(custom([begin(), create(), trust()]), expectation())[0]).toMatch(/^operations are/);
    expect(checkSponsoredOnboarding(custom([create(), begin(), trust(), end()]), expectation())[0]).toMatch(/^operations are/);
  });

  it("a createAccount when only a trustline was expected", () => {
    expect(checkSponsoredOnboarding(ok(), expectation({ createAccount: false }))[0]).toMatch(/^operations are/);
  });

  it("an unexpected transaction source", () => {
    const tx = custom([begin(), create(), trust(), end()], { source: wallet });
    expect(checkSponsoredOnboarding(tx, expectation())).toContain(`transaction source is ${wallet}, expected the sponsor ${sponsor}`);
  });

  it("unexpected operation sources", () => {
    const other = Keypair.random().publicKey();
    const problems = checkSponsoredOnboarding(custom([begin(other), create(other), trust(sponsor), end(sponsor)]), expectation());
    expect(problems).toEqual([
      `beginSponsoringFutureReserves source is ${other}, expected the sponsor`,
      `createAccount source is ${other}, expected the sponsor`,
      `changeTrust source is ${sponsor}, expected the wallet`,
      `endSponsoringFutureReserves source is ${sponsor}, expected the wallet`,
    ]);
  });

  it("a sponsorship or account for another wallet", () => {
    const other = Keypair.random().publicKey();
    const tx = custom([
      Operation.beginSponsoringFutureReserves({ sponsoredId: other, source: sponsor }),
      Operation.createAccount({ destination: other, startingBalance: "0", source: sponsor }),
      trust(),
      end(),
    ]);
    expect(checkSponsoredOnboarding(tx, expectation())).toEqual([
      `beginSponsoringFutureReserves sponsors ${other}, expected ${wallet}`,
      `createAccount creates ${other}, expected ${wallet}`,
    ]);
  });

  it("an unexpected asset", () => {
    const fake = new Asset("USDC", Keypair.random().publicKey());
    const problems = checkSponsoredOnboarding(custom([begin(), create(), trust(wallet, fake), end()]), expectation());
    expect(problems).toEqual([`changeTrust is not for USDC issued by ${usdc().issuer}`]);
    const other = new Asset("EURC", usdc().issuer!);
    expect(checkSponsoredOnboarding(custom([begin(), create(), trust(wallet, other), end()]), expectation())).toHaveLength(1);
  });

  it("a trust limit", () => {
    const problems = checkSponsoredOnboarding(custom([begin(), create(), trust(wallet, undefined, "1000"), end()]), expectation());
    expect(problems).toEqual(["changeTrust limit is 1000.0000000, expected the default"]);
  });

  it("a starting balance paid by the sponsor", () => {
    const problems = checkSponsoredOnboarding(custom([begin(), create(sponsor, "5"), trust(), end()]), expectation());
    expect(problems).toEqual(["createAccount starting balance is 5.0000000, expected 0"]);
  });

  it("an unexpected sequence number", () => {
    const tx = custom([begin(), create(), trust(), end()], { sequence: "102" });
    expect(checkSponsoredOnboarding(tx, expectation())).toEqual(["sequence number is 102, expected 101"]);
  });

  it("a memo", () => {
    const tx = custom([begin(), create(), trust(), end()], { memo: Memo.text("hi") });
    expect(checkSponsoredOnboarding(tx, expectation())).toEqual(["unexpected memo"]);
  });

  it("a different time limit", () => {
    const tx = custom([begin(), create(), trust(), end()], { maxTime: 2_000_000_000 });
    expect(checkSponsoredOnboarding(tx, expectation({ maxTime: 1_999_999_999 }))).toEqual(["maxTime is 2000000000, expected 1999999999"]);
  });
});
