import type { Prisma, Provider, RampSession, SessionStatus } from "@prisma/client";
import type { Outcome } from "../../domain/outcome";
import { db } from "../../lib/db";
import { badRequest } from "../../lib/errors";
import { OPEN, type Scope } from "./scope";

export type SessionFilter = {
  outcome?: Outcome;
  /** The exact status, finer than an outcome. */
  status?: SessionStatus;
  provider?: Provider;
  /** The end user's Stellar account (G...). */
  wallet?: string;
  /** Created at or after this time. */
  from?: Date;
  /** Created before this time. */
  to?: Date;
  /** Only ramps flagged as stuck right now. */
  stuck?: boolean;
  search?: string;
  limit: number;
  startingAfter?: string;
};

const OUTCOME_WHERE: Record<Outcome, Prisma.RampSessionWhereInput> = {
  delivered: { status: "COMPLETED", OR: [{ onchainVerified: null }, { onchainVerified: true }] },
  failed: { OR: [{ status: { in: ["FAILED", "REFUNDED"] } }, { status: "COMPLETED", onchainVerified: false }] },
  abandoned: { status: "EXPIRED" },
  open: { status: { in: OPEN } },
};

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** What someone pasted from a support ticket: a session, a wallet, a transaction, or their own or the provider's reference. */
function searchWhere(text: string): Prisma.RampSessionWhereInput {
  if (UUID.test(text)) return { OR: [{ id: text.toLowerCase() }, { externalReference: text }, { providerRef: text }] };
  if (/^G[A-Z2-7]{55}$/.test(text)) return { walletAddress: text };
  if (/^[0-9a-f]{64}$/i.test(text)) return { stellarTxHash: text.toLowerCase() };
  return { OR: [{ externalReference: text }, { providerRef: text }] };
}

/** The project's ramps, newest first, narrowed by what the operator is looking for. */
export async function findSessions(scope: Scope, f: SessionFilter): Promise<{ rows: RampSession[]; hasMore: boolean }> {
  const and: Prisma.RampSessionWhereInput[] = [scope];
  if (f.outcome) and.push(OUTCOME_WHERE[f.outcome]);
  if (f.status) and.push({ status: f.status });
  if (f.provider) and.push({ provider: f.provider });
  if (f.wallet) and.push({ walletAddress: f.wallet });
  if (f.from || f.to) and.push({ createdAt: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lt: f.to } : {}) } });
  if (f.stuck) and.push({ stuckKind: { not: null } });
  if (f.search) and.push(searchWhere(f.search));
  if (f.startingAfter) {
    const cursor = await db().rampSession.findFirst({ where: { id: f.startingAfter, projectId: scope.projectId } });
    if (!cursor) throw badRequest("invalid_cursor", "starting_after does not match a session.");
    and.push({ OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] });
  }
  const rows = await db().rampSession.findMany({ where: { AND: and }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: f.limit + 1 });
  return { rows: rows.slice(0, f.limit), hasMore: rows.length > f.limit };
}
