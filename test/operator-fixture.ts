import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll } from "vitest";
import { buildServer } from "../src/app";
import { sha256Hex } from "../src/lib/crypto";
import { db } from "../src/lib/db";

export let app: FastifyInstance;
beforeAll(async () => {
  app = buildServer();
  await app.ready();
});
const projects: string[] = [];
// The test files share a database: ramps left open here would be picked up by the reconciler's own tests.
afterAll(async () => {
  const mine = { session: { projectId: { in: projects } } };
  await db().stuckAlert.deleteMany({ where: { projectId: { in: projects } } });
  await db().sessionTransition.deleteMany({ where: mine });
  await db().providerEvent.deleteMany({ where: mine });
  await db().webhookDelivery.deleteMany({ where: { projectId: { in: projects } } });
  await db().rampSession.deleteMany({ where: { projectId: { in: projects } } });
  await app.close();
});

export const MINUTE = 60_000;
export const ago = (ms: number) => new Date(Date.now() - ms);

/** A signed-in owner with one project, and a way to put ramps in it. */
export async function operator() {
  const user = await db().user.create({ data: { email: `op-${randomUUID()}@example.com` } });
  const token = `rds_${randomUUID().replace(/-/g, "")}`;
  await db().userSession.create({ data: { userId: user.id, tokenHash: sha256Hex(token), method: "supabase", expiresAt: new Date(Date.now() + 86_400_000) } });
  const project = await db().project.create({ data: { name: "Ops", webhookSecretEnc: "unused", ownerId: user.id } });
  projects.push(project.id);
  const get = (path: string, as = token) => app.inject({ url: `/v1/dashboard/projects/${project.id}${path}`, headers: { authorization: `Bearer ${as}` } });
  const ramp = (over: Partial<Prisma.RampSessionUncheckedCreateInput> = {}) =>
    db().rampSession.create({
      data: {
        projectId: project.id,
        livemode: true,
        direction: "ON",
        provider: "STRIPE",
        status: "COMPLETED",
        walletAddress: Keypair.random().publicKey(),
        assetCode: "USDC",
        cryptoAmount: "10",
        expiresAt: new Date(Date.now() + 3600_000),
        ...over,
      },
    });
  return { token, project, get, ramp };
}
