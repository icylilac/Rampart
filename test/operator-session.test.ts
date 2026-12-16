import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { db } from "../src/lib/db";
import { ago, app, MINUTE, operator } from "./operator-fixture";

describe("one ramp", () => {
  it("comes with its timeline, its failure in words, and no provider payloads", async () => {
    const { get, ramp, project } = await operator();
    const s = await ramp({ status: "FAILED", failureReason: "card_declined", providerRef: "pi_1" });
    await db().sessionTransition.create({ data: { sessionId: s.id, fromStatus: "AWAITING_PAYMENT", toStatus: "FAILED", source: "webhook" } });
    await db().providerEvent.create({ data: { provider: "STRIPE", eventId: randomUUID(), sessionId: s.id, type: "session.updated", payload: { email: "ada@example.com" } } });
    await db().webhookDelivery.create({ data: { projectId: project.id, sessionId: s.id, eventType: "ramp_session.updated", payload: {}, status: "FAILED", attempts: 9, lastError: "HTTP 500" } });
    const res = await get(`/sessions/${s.id}`);
    expect(res.json()).toMatchObject({ outcome: "failed", failure: { kind: "payment" }, stuck: null, provider_ref: "pi_1" });
    const titles = res.json().timeline.map((e: { title: string }) => e.title);
    expect(titles).toContain("Failed");
    expect(titles).toContain("Your server never got this webhook");
    expect(res.body).not.toContain("ada@example.com");
    expect(res.body).not.toContain("client_secret");
  });

  it("can be checked again, and a settled one is left alone", async () => {
    const { token, project, ramp } = await operator();
    const recheck = (id: string) =>
      app.inject({ method: "POST", url: `/v1/dashboard/projects/${project.id}/sessions/${id}/recheck`, headers: { authorization: `Bearer ${token}` }, payload: {} });
    // A sandbox ramp whose webhook was lost: asking again finds where it really is.
    const lost = await ramp({ livemode: false, provider: "SANDBOX", status: "AWAITING_USER", createdAt: ago(60 * MINUTE), metadata: { sandbox: { scenario: "success", offsetMs: 0, simulating: null } } });
    const after = (await recheck(lost.id)).json();
    expect(after.session.status).toBe("COMPLETED");
    expect(after.outcome).toBe("delivered");
    expect(after.last_checked_at).not.toBeNull();

    const settled = await ramp({ status: "FAILED" });
    expect((await recheck(settled.id)).json()).toMatchObject({ session: { status: "FAILED" }, last_checked_at: null });
  });
});

it("keeps all of it to the project's owner", async () => {
  const alice = await operator();
  const bob = await operator();
  const s = await alice.ramp();
  for (const path of ["/overview", "/stuck", "/sessions", `/sessions/${s.id}`]) {
    expect((await alice.get(path, bob.token)).statusCode, path).toBe(404);
    expect((await app.inject({ url: `/v1/dashboard/projects/${alice.project.id}${path}` })).statusCode, path).toBe(401);
  }
  // Nor can Bob read Alice's ramp through his own project.
  expect((await bob.get(`/sessions/${s.id}`)).statusCode).toBe(404);
  const theirs = await app.inject({ method: "POST", url: `/v1/dashboard/projects/${bob.project.id}/sessions/${s.id}/recheck`, headers: { authorization: `Bearer ${bob.token}` }, payload: {} });
  expect(theirs.statusCode).toBe(404);
});
