import { Account, Asset, Keypair, Memo, Networks, Operation, TransactionBuilder, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { RampartSponsorshipError } from "../src/errors";
import { checkSponsoredOnboarding, signSponsoredOnboarding, TESTNET_USDC_ISSUER, verifySponsoredOnboarding } from "../src/sponsor";

const sponsorKey = Keypair.random();
const sponsor = sponsorKey.publicKey();
const walletKey = Keypair.random();
const wallet = walletKey.publicKey();
const USDC = new Asset("USDC", TESTNET_USDC_ISSUER);

const begin = (source = sponsor, sponsoredId = wallet) => Operation.beginSponsoringFutureReserves({ sponsoredId, source });
const create = (source = sponsor, startingBalance = "0", destination = wallet) => Operation.createAccount({ destination, startingBalance, source });
const trust = (source = wallet, asset = USDC, limit?: string) => Operation.changeTrust({ asset, source, limit });
const end = (source = wallet) => Operation.endSponsoringFutureReserves({ source });

/** An onboarding as Rampart prepares it, or a variation of one. */
function onboarding(
  ops: xdr.Operation[] = [begin(), create(), trust(), end()],
  opts: { source?: string; sequence?: string; feePerOp?: number; memo?: Memo; validFor?: number; passphrase?: string } = {},
): string {
  const b = new TransactionBuilder(new Account(opts.source ?? sponsor, String(BigInt(opts.sequence ?? "501") - 1n)), {
    fee: String(opts.feePerOp ?? 100),
    networkPassphrase: opts.passphrase ?? Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + (opts.validFor ?? 900) },
  });
  for (const op of ops) b.addOperation(op);
  if (opts.memo) b.addMemo(opts.memo);
  return b.build().toXDR();
}

const expected = { sponsor, wallet, sequence: "501" };

describe("signSponsoredOnboarding", () => {
  it("signs the expected onboarding with the sponsor key, keeping the wallet's signature", () => {
    const tx = TransactionBuilder.fromXDR(onboarding(), Networks.TESTNET) as Transaction;
    tx.sign(walletKey);
    const signed = TransactionBuilder.fromXDR(signSponsoredOnboarding(tx.toXDR(), sponsorKey.secret(), { wallet, sequence: "501" }), Networks.TESTNET) as Transaction;
    expect(signed.signatures).toHaveLength(2);
    const hash = signed.hash();
    expect(sponsorKey.verify(hash, signed.signatures[1].signature.toBytes())).toBe(true);
    expect(walletKey.verify(hash, signed.signatures[0].signature.toBytes())).toBe(true);
  });

  it("signs a trustline-only onboarding", () => {
    expect(() => signSponsoredOnboarding(onboarding([begin(), trust(), end()]), sponsorKey, { wallet, createAccount: false })).not.toThrow();
  });

  it("refuses a key that isn't the expected sponsor's", () => {
    expect(() => signSponsoredOnboarding(onboarding(), Keypair.random(), { sponsor, wallet })).toThrow(RampartSponsorshipError);
  });

  it("signs nothing it refuses", () => {
    const xdrIn = onboarding([begin(), create(sponsor, "100"), trust(), end()]);
    let error: unknown;
    try {
      signSponsoredOnboarding(xdrIn, sponsorKey, { wallet });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(RampartSponsorshipError);
    expect((error as RampartSponsorshipError).problems).toEqual(["createAccount starting balance is 100.0000000, expected 0"]);
  });
});

describe("checkSponsoredOnboarding refuses", () => {
  it("nothing about the expected onboarding", () => {
    expect(checkSponsoredOnboarding(onboarding(), expected)).toEqual([]);
    expect(() => verifySponsoredOnboarding(onboarding(), expected)).not.toThrow();
  });

  it("a fee above the ceiling, at the boundary", () => {
    const atCeiling = onboarding(undefined, { feePerOp: 2500 }); // 10,000 stroops
    expect(checkSponsoredOnboarding(atCeiling, expected)).toEqual([]);
    expect(checkSponsoredOnboarding(atCeiling, { ...expected, maxFeeStroops: 9_999 })).toEqual(["fee is 10000 stroops, above your ceiling of 9999"]);
    expect(checkSponsoredOnboarding(onboarding(undefined, { feePerOp: 2501 }), expected)).toEqual(["fee is 10004 stroops, above your ceiling of 10000"]);
  });

  it("an unexpected sequence number", () => {
    expect(checkSponsoredOnboarding(onboarding(undefined, { sequence: "777" }), expected)).toEqual(["sequence number is 777, expected 501"]);
  });

  it("an unexpected transaction source", () => {
    const other = Keypair.random().publicKey();
    expect(checkSponsoredOnboarding(onboarding(undefined, { source: other }), expected)).toContain(`transaction source is ${other}, expected your sponsor ${sponsor}`);
  });

  it("unexpected operation sources", () => {
    const other = Keypair.random().publicKey();
    expect(checkSponsoredOnboarding(onboarding([begin(other), create(other), trust(other), end(other)]), expected)).toHaveLength(4);
  });

  it("an extra operation that pays out of the sponsor", () => {
    const drain = Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "9000", source: sponsor });
    expect(checkSponsoredOnboarding(onboarding([begin(), create(), trust(), end(), drain]), expected)[0]).toMatch(/^operations are/);
    const merge = Operation.accountMerge({ destination: Keypair.random().publicKey(), source: sponsor });
    expect(checkSponsoredOnboarding(onboarding([begin(), create(), trust(), end(), merge]), expected)[0]).toMatch(/^operations are/);
  });

  it("another wallet than the one in your records", () => {
    const other = Keypair.random().publicKey();
    expect(checkSponsoredOnboarding(onboarding([begin(sponsor, other), create(sponsor, "0", other), trust(), end()]), expected)).toEqual([
      `beginSponsoringFutureReserves sponsors ${other}, expected ${wallet}`,
      `createAccount creates ${other}, expected ${wallet}`,
    ]);
  });

  it("an unexpected asset, issuer or limit", () => {
    const fake = new Asset("USDC", Keypair.random().publicKey());
    expect(checkSponsoredOnboarding(onboarding([begin(), create(), trust(wallet, fake), end()]), expected)).toEqual([
      `changeTrust is not for USDC issued by ${TESTNET_USDC_ISSUER}`,
    ]);
    expect(checkSponsoredOnboarding(onboarding([begin(), create(), trust(wallet, USDC, "5"), end()]), expected)).toEqual([
      "changeTrust limit is 5.0000000, expected the default",
    ]);
  });

  it("a memo, a long-lived or expired transaction", () => {
    expect(checkSponsoredOnboarding(onboarding(undefined, { memo: Memo.text("x") }), expected)).toEqual(["unexpected memo"]);
    expect(checkSponsoredOnboarding(onboarding(undefined, { validFor: 86_400 }), expected)).toEqual(["the transaction stays valid for too long"]);
    expect(checkSponsoredOnboarding(onboarding(undefined, { validFor: -5 }), expected)).toEqual(["the transaction has expired"]);
  });

  it("a fee bump, garbage, another network and mainnet", () => {
    const inner = TransactionBuilder.fromXDR(onboarding(), Networks.TESTNET) as Transaction;
    const bump = TransactionBuilder.buildFeeBumpTransaction(sponsorKey, "1000", inner, Networks.TESTNET).toXDR();
    expect(checkSponsoredOnboarding(bump, expected)).toEqual(["fee-bump transactions are not onboardings"]);
    expect(checkSponsoredOnboarding("not xdr", expected)).toEqual(["the XDR does not parse"]);
    expect(checkSponsoredOnboarding(onboarding(), { ...expected, networkPassphrase: Networks.PUBLIC })).toEqual(["sponsored onboarding is for testnet only"]);
  });

  it("a createAccount when only a trustline was expected", () => {
    expect(checkSponsoredOnboarding(onboarding(), { ...expected, createAccount: false })[0]).toMatch(/^operations are/);
  });
});
