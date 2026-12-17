import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { encrypt } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { app, operator } from "./operator-fixture";

export const SECRET = "whsec_log";

/** A signed-in owner whose project has a webhook URL, and a way to put deliveries in its log. */
export async function webhooks() {
  const { token, project, get } = await operator();
  await db().project.update({ where: { id: project.id }, data: { webhookUrl: "https://project.example/hooks", webhookSecretEnc: encrypt(SECRET) } });
  const post = (path: string, payload: object = {}, as = token) =>
    app.inject({ method: "POST", url: `/v1/dashboard/projects/${project.id}${path}`, headers: { authorization: `Bearer ${as}` }, payload });
  const delivery = (over: Partial<Prisma.WebhookDeliveryUncheckedCreateInput> = {}) =>
    db().webhookDelivery.create({
      data: {
        projectId: project.id,
        sessionId: randomUUID(),
        livemode: true,
        eventType: "ramp_session.updated",
        payload: { id: `evt_${randomUUID().replace(/-/g, "")}`, type: "ramp_session.updated" },
        status: "DELIVERED",
        attempts: 1,
        deliveredAt: over.status && over.status !== "DELIVERED" ? null : new Date(),
        ...over,
      },
    });
  const reload = (id: string) => db().webhookDelivery.findUniqueOrThrow({ where: { id } });
  return { token, project, get, post, delivery, reload };
}
