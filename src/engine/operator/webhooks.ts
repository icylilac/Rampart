import type { DeliveryStatus, Prisma, WebhookDelivery } from "@prisma/client";
import { db } from "../../lib/db";
import { badRequest } from "../../lib/errors";
import { failedDeliveries } from "../outbound";
import type { Scope } from "./scope";

export type DeliveryFilter = { status?: DeliveryStatus; search?: string; limit: number; startingAfter?: string };

/** A session id, or an event id from the project's own server logs (evt_..., also in the Rampart-Event-Id header). */
const searchWhere = (text: string): Prisma.WebhookDeliveryWhereInput =>
  text.startsWith("evt_") ? { payload: { path: ["id"], equals: text } } : { sessionId: text.toLowerCase() };

/** The webhooks sent to the project's server, newest first, and how many failed in all. */
export async function findDeliveries(scope: Scope, f: DeliveryFilter): Promise<{ rows: WebhookDelivery[]; hasMore: boolean; failed: number }> {
  const and: Prisma.WebhookDeliveryWhereInput[] = [scope];
  if (f.status) and.push({ status: f.status });
  if (f.search) and.push(searchWhere(f.search));
  if (f.startingAfter) {
    const cursor = await db().webhookDelivery.findFirst({ where: { id: f.startingAfter, projectId: scope.projectId } });
    if (!cursor) throw badRequest("invalid_cursor", "starting_after does not match a webhook.");
    and.push({ OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] });
  }
  const [rows, failed] = await Promise.all([
    db().webhookDelivery.findMany({ where: { AND: and }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: f.limit + 1 }),
    db().webhookDelivery.count({ where: failedDeliveries(scope.projectId, scope.livemode) }),
  ]);
  return { rows: rows.slice(0, f.limit), hasMore: rows.length > f.limit, failed };
}
