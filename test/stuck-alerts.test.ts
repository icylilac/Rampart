import { afterEach, describe, expect, it } from "vitest";
import { resetConfig } from "../src/config";
import { reconcileOnce } from "../src/engine/reconciler";
import { detectStuck } from "../src/engine/stuck-alerts";
import { db } from "../src/lib/db";
import { ago, MINUTE, operator } from "./operator-fixture";

type Sent = { to: string[]; subject: string; text: string };

/** Resend, faked: records what would have been emailed. */
function mailbox() {
  const sent: Sent[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: `em_${sent.length}` }), { status: 200 });
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

async function stuckProject(over: { webhookUrl?: string | null; alertEmail?: string | null } = {}) {
  const op = await operator();
  await db().project.update({ where: { id: op.project.id }, data: { webhookUrl: "https://hooks.example.com/rampart", ...over } });
  return op;
}

const alertsFor = (projectId: string) => db().stuckAlert.findMany({ where: { projectId }, orderBy: { createdAt: "asc" } });
const stuckEvents = (projectId: string) => db().webhookDelivery.findMany({ where: { projectId, eventType: "ramp_session.stuck" } });

describe("stuck-session alerts", () => {
  afterEach(() => {
    for (const k of ["RESEND_API_KEY", "ALERT_EMAIL_FROM", "STUCK_PROCESSING_MINUTES"]) delete process.env[k];
    resetConfig();
  });
  const emailOn = () => {
    process.env.RESEND_API_KEY = "re_test";
    process.env.ALERT_EMAIL_FROM = "Rampart alerts <alerts@example.com>";
    resetConfig();
  };

  it("flags a stuck ramp once: a ramp_session.stuck webhook, one email, one logged alert", async () => {
    emailOn();
    const { project, ramp } = await stuckProject();
    const s = await ramp({ status: "PROCESSING", createdAt: ago(300 * MINUTE) });
    const box = mailbox();

    await detectStuck(new Date(), box.fetchImpl);
    const [event] = await stuckEvents(project.id);
    expect(event!.sessionId).toBe(s.id);
    expect(event!.payload).toMatchObject({ type: "ramp_session.stuck", livemode: true, data: { object: { id: s.id, status: "PROCESSING" }, stuck: { kind: "not_delivered_yet", severity: "high" } } });
    const mine = box.sent.filter((m) => m.text.includes(s.id));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.subject).toMatch(/1 stuck ramp in Ops \(1 with money in limbo\)/);
    expect(mine[0]!.text).toContain(`/dashboard/projects/${project.id}/ramps/${s.id}`);
    const [alert] = await alertsFor(project.id);
    expect(alert).toMatchObject({ sessionId: s.id, kind: "not_delivered_yet", severity: "high", status: "PROCESSING", emailStatus: "sent", webhookDeliveryId: event!.id });
    expect((await db().rampSession.findUniqueOrThrow({ where: { id: s.id } })).stuckKind).toBe("not_delivered_yet");

    await detectStuck(new Date(), box.fetchImpl);
    expect(await stuckEvents(project.id)).toHaveLength(1);
    expect(await alertsFor(project.id)).toHaveLength(1);
    expect(box.sent.filter((m) => m.text.includes(s.id))).toHaveLength(1);
  });

  it("clears the flag when the ramp moves on, and alerts again if it gets stuck again", async () => {
    const { project, ramp } = await stuckProject();
    const s = await ramp({ status: "PROCESSING", createdAt: ago(300 * MINUTE) });
    await detectStuck();
    await db().rampSession.update({ where: { id: s.id }, data: { status: "COMPLETED", completedAt: new Date(), onchainVerified: true } });
    await db().sessionTransition.create({ data: { sessionId: s.id, fromStatus: "PROCESSING", toStatus: "COMPLETED", source: "poll" } });
    const pass = await detectStuck();
    expect(pass.cleared).toBeGreaterThanOrEqual(1);
    expect((await db().rampSession.findUniqueOrThrow({ where: { id: s.id } })).stuckKind).toBeNull();

    await db().rampSession.update({ where: { id: s.id }, data: { onchainVerified: true, receiptError: "tx_already_used" } });
    await detectStuck();
    expect((await alertsFor(project.id)).map((a) => a.kind)).toEqual(["not_delivered_yet", "receipt_failed"]);
  });

  it("emails the alert address over the owner, and says when there is no one to email", async () => {
    emailOn();
    const routed = await stuckProject({ alertEmail: "oncall@example.com" });
    await routed.ramp({ status: "PROCESSING", createdAt: ago(300 * MINUTE) });
    const box = mailbox();
    await detectStuck(new Date(), box.fetchImpl);
    expect(box.sent.some((m) => m.to[0] === "oncall@example.com")).toBe(true);

    const nobody = await stuckProject({ webhookUrl: null });
    await db().project.update({ where: { id: nobody.project.id }, data: { ownerId: null } });
    await nobody.ramp({ status: "PROCESSING", createdAt: ago(300 * MINUTE) });
    await detectStuck(new Date(), box.fetchImpl);
    const [alert] = await alertsFor(nobody.project.id);
    expect(alert).toMatchObject({ emailStatus: "skipped_no_recipient", webhookDeliveryId: null });
  });

  it("logs that email is off when Resend isn't configured", async () => {
    const { project, ramp } = await stuckProject();
    await ramp({ status: "AWAITING_PAYMENT", createdAt: ago(2 * 24 * 60 * MINUTE) });
    await detectStuck();
    expect((await alertsFor(project.id))[0]).toMatchObject({ kind: "waiting_for_payment", severity: "low", emailStatus: "skipped_not_configured" });
  });

  it("uses the configured threshold for each status", async () => {
    const { project, ramp } = await stuckProject();
    const s = await ramp({ status: "PROCESSING", createdAt: ago(10 * MINUTE) });
    await detectStuck();
    expect(await alertsFor(project.id)).toHaveLength(0);
    process.env.STUCK_PROCESSING_MINUTES = "5";
    resetConfig();
    await detectStuck();
    expect((await alertsFor(project.id)).map((a) => a.sessionId)).toEqual([s.id]);
  });

  it("ignores archived projects, and two workers at once alert only once", async () => {
    const archived = await stuckProject();
    await archived.ramp({ status: "PROCESSING", createdAt: ago(300 * MINUTE) });
    await db().project.update({ where: { id: archived.project.id }, data: { archivedAt: new Date() } });
    const busy = await stuckProject();
    await busy.ramp({ status: "PROCESSING", createdAt: ago(300 * MINUTE) });
    await Promise.all([detectStuck(), detectStuck()]);
    expect(await alertsFor(archived.project.id)).toHaveLength(0);
    expect(await alertsFor(busy.project.id)).toHaveLength(1);
    expect(await stuckEvents(busy.project.id)).toHaveLength(1);
  });

  it("runs as part of a reconciler pass", async () => {
    const { project, ramp } = await stuckProject({ webhookUrl: null });
    // Delivered and verified, but the receipt was refused: nothing else in the pass touches it.
    const s = await ramp({ completedAt: ago(60 * MINUTE), onchainVerified: true, receiptError: "tx_already_used" });
    await reconcileOnce(new Date(), () => {});
    expect((await alertsFor(project.id)).map((a) => [a.sessionId, a.kind])).toEqual([[s.id, "receipt_failed"]]);
  });
});
