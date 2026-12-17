import { beforeEach, describe, expect, it, vi } from "vitest";
import { deliverDue, RETRY_DELAYS_SECONDS } from "../src/engine/outbound";
import { hmacHex } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { ago, MINUTE } from "./operator-fixture";
import { SECRET, webhooks } from "./webhook-fixture";

/** The project's server: what it got, and what it answers. */
const server = vi.hoisted(() => ({ status: 200, got: [] as { url: string; headers: Record<string, string>; body: string }[] }));
vi.mock("../src/lib/webhook-target", async (original) => ({
  ...(await original<typeof import("../src/lib/webhook-target")>()),
  resolveHost: async () => ["93.184.216.34"],
  postPinned: async (url: string, _address: string, init: { headers: Record<string, string>; body: string }) => {
    server.got.push({ url, ...init });
    return { status: server.status, ok: server.status < 300 };
  },
}));
beforeEach(() => {
  server.status = 200;
  server.got = [];
});

describe("resending one", () => {
  it("sends a failed event again: same id and body, signed now", async () => {
    const { post, delivery } = await webhooks();
    const d = await delivery({ status: "FAILED", attempts: 9, lastStatusCode: 500, lastError: "HTTP 500" });
    const res = await post(`/webhooks/${d.id}/resend`);
    expect(res.json()).toMatchObject({ status: "DELIVERED", attempts: 10, last_status_code: 200, last_error: null });
    expect(res.json().delivered_at).not.toBeNull();
    expect(res.json().resent_at).not.toBeNull();

    expect(server.got).toHaveLength(1);
    const { headers, body } = server.got[0]!;
    expect(JSON.parse(body)).toEqual(d.payload);
    expect(headers["Rampart-Event-Id"]).toBe((d.payload as { id: string }).id);
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(headers["Rampart-Signature"]!)!;
    expect(Math.abs(Date.now() / 1000 - Number(t))).toBeLessThan(60);
    expect(v1).toBe(hmacHex(SECRET, `${t}.${body}`));
  });

  it("leaves a failed one failed when the server still refuses, with the new answer", async () => {
    const { post, delivery } = await webhooks();
    const d = await delivery({ status: "FAILED", attempts: 9, lastStatusCode: 500 });
    server.status = 404;
    expect((await post(`/webhooks/${d.id}/resend`)).json()).toMatchObject({ status: "FAILED", attempts: 10, last_status_code: 404, last_error: "HTTP 404", next_attempt_at: null });
  });

  it("never turns one that arrived into a failure", async () => {
    const { post, delivery } = await webhooks();
    const d = await delivery();
    server.status = 500;
    expect((await post(`/webhooks/${d.id}/resend`)).json()).toMatchObject({ status: "DELIVERED", delivered_at: d.deliveredAt!.toISOString(), last_error: "HTTP 500" });
  });

  it("gives a waiting one its next try early, and keeps the rest of its retries", async () => {
    const { post, delivery } = await webhooks();
    const d = await delivery({ status: "PENDING", attempts: 2, nextAttemptAt: new Date(Date.now() + 10 * MINUTE) });
    server.status = 503;
    const after = (await post(`/webhooks/${d.id}/resend`)).json();
    expect(after).toMatchObject({ status: "PENDING", attempts: 3 });
    expect(Date.parse(after.next_attempt_at) - Date.now()).toBeGreaterThan((RETRY_DELAYS_SECONDS[2]! - 60) * 1000);
  });

  it("goes to the project's current URL, and says so when there is none", async () => {
    const { post, delivery, project, reload } = await webhooks();
    const d = await delivery({ status: "FAILED", attempts: 9 });
    await db().project.update({ where: { id: project.id }, data: { webhookUrl: "https://moved.example/hooks" } });
    await post(`/webhooks/${d.id}/resend`);
    expect(server.got[0]!.url).toBe("https://moved.example/hooks");

    await db().project.update({ where: { id: project.id }, data: { webhookUrl: null } });
    for (const path of [`/webhooks/${d.id}/resend`, "/webhooks/test", "/webhooks/resend-failed"]) {
      const res = await post(path, { mode: "live" });
      expect([res.statusCode, res.json().error.code], path).toEqual([409, "no_webhook_url"]);
    }
    expect((await reload(d.id)).attempts).toBe(10);
  });
});

describe("a test event", () => {
  it("is signed, has its own type and no session, and is logged", async () => {
    const { get, post } = await webhooks();
    const res = await post("/webhooks/test", { mode: "live" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ type: "webhook.test", session_id: null, livemode: true, status: "DELIVERED", attempts: 1, resent_at: null });
    const event = JSON.parse(server.got[0]!.body);
    expect(event).toMatchObject({ type: "webhook.test", livemode: true, data: { object: { object: "webhook_test" } } });
    expect(event.data.object).not.toHaveProperty("status");
    expect((await get("/webhooks?mode=live")).json().data).toMatchObject([{ id: res.json().id }]);
  });

  it("isn't retried, and needs a mode", async () => {
    const { post } = await webhooks();
    server.status = 500;
    expect((await post("/webhooks/test", { mode: "test" })).json()).toMatchObject({ status: "FAILED", livemode: false, attempts: 1, last_error: "HTTP 500", next_attempt_at: null });
    expect((await post("/webhooks/test")).statusCode).toBe(400);
  });
});

describe("resending every failed one", () => {
  it("queues this mode's failures oldest first, for one more try each", async () => {
    const { post, delivery, reload } = await webhooks();
    const newer = await delivery({ status: "FAILED", attempts: 9, createdAt: ago(MINUTE) });
    const older = await delivery({ status: "FAILED", attempts: 9, createdAt: ago(2 * MINUTE) });
    const testMode = await delivery({ status: "FAILED", livemode: false });
    const testEvent = await delivery({ status: "FAILED", sessionId: null, eventType: "webhook.test" });
    const arrived = await delivery();

    const before = Date.now();
    expect((await post("/webhooks/resend-failed", { mode: "live" })).json()).toEqual({ object: "webhook_resend", queued: 2, remaining: 0 });
    for (const d of [testMode, testEvent, arrived]) expect((await reload(d.id)).status).toBe(d.status);
    const [first, second] = [await reload(older.id), await reload(newer.id)];
    expect([first.status, second.status]).toEqual(["PENDING", "PENDING"]);
    expect(second.nextAttemptAt.getTime() - first.nextAttemptAt.getTime()).toBe(250);
    // Due now, whatever time zone the database keeps.
    expect(Math.abs(first.nextAttemptAt.getTime() - before)).toBeLessThan(MINUTE);

    // The worker sends them; a server that still refuses fails them again, with no second round of retries.
    server.status = 500;
    const soon = new Date(Date.now() + 5000);
    for (let pass = 0; pass < 20 && (await reload(newer.id)).status === "PENDING"; pass++) await deliverDue(100, undefined, soon);
    expect(await reload(older.id)).toMatchObject({ status: "FAILED", attempts: 10 });
    expect(await reload(newer.id)).toMatchObject({ status: "FAILED", attempts: 10 });
    const mine = [older, newer].map((d) => (d.payload as { id: string }).id);
    expect(server.got.map((g) => g.headers["Rampart-Event-Id"]!).filter((id) => mine.includes(id))).toEqual(mine);
  });
});
