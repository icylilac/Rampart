import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ago, MINUTE } from "./operator-fixture";
import { webhooks } from "./webhook-fixture";

describe("the webhook log", () => {
  it("lists one mode at a time, newest first, without payloads", async () => {
    const { get, delivery } = await webhooks();
    const old = await delivery({ createdAt: ago(2 * MINUTE) });
    const recent = await delivery({ status: "FAILED", attempts: 9, lastStatusCode: 500, lastError: "HTTP 500" });
    const test = await delivery({ livemode: false });
    const live = (await get("/webhooks?mode=live")).json();
    expect(live.data.map((d: { id: string }) => d.id)).toEqual([recent.id, old.id]);
    expect(live.data[0]).toMatchObject({ object: "webhook_delivery", status: "FAILED", attempts: 9, last_status_code: 500, last_error: "HTTP 500", next_attempt_at: null });
    expect(live.data[0]).not.toHaveProperty("payload");
    expect((await get("/webhooks?mode=test")).json().data).toMatchObject([{ id: test.id }]);
  });

  it("filters by status, and finds a session's or an event's", async () => {
    const { get, delivery } = await webhooks();
    const failed = await delivery({ status: "FAILED" });
    const fine = await delivery();
    const ids = async (qs: string) => ((await get(`/webhooks?mode=live&${qs}`)).json().data as { id: string }[]).map((d) => d.id);
    expect(await ids("status=FAILED")).toEqual([failed.id]);
    expect(await ids(`search=${fine.sessionId!.toUpperCase()}`)).toEqual([fine.id]);
    expect(await ids(`search=${(fine.payload as { id: string }).id}`)).toEqual([fine.id]);
    expect(await ids("search=evt_unknown")).toEqual([]);
    expect((await get("/webhooks?status=nope")).statusCode).toBe(400);
  });

  it("counts every failure of the mode, whatever the filter, but not test events", async () => {
    const { get, delivery } = await webhooks();
    for (let i = 0; i < 3; i++) await delivery({ status: "FAILED" });
    await delivery({ status: "FAILED", sessionId: null, eventType: "webhook.test" });
    await delivery({ status: "FAILED", livemode: false });
    expect((await get("/webhooks?mode=live&status=DELIVERED&limit=1")).json()).toMatchObject({ data: [], failed: 3 });
  });

  it("pages through a filtered list", async () => {
    const { get, delivery } = await webhooks();
    const all = [];
    for (let i = 0; i < 3; i++) all.push((await delivery({ status: "FAILED", createdAt: ago((3 - i) * MINUTE) })).id);
    await delivery();
    const first = (await get("/webhooks?mode=live&status=FAILED&limit=2")).json();
    expect(first).toMatchObject({ has_more: true, data: [{ id: all[2] }, { id: all[1] }] });
    expect((await get(`/webhooks?mode=live&status=FAILED&limit=2&starting_after=${all[1]}`)).json()).toMatchObject({ has_more: false, data: [{ id: all[0] }] });
    expect((await get(`/webhooks?mode=live&starting_after=${randomUUID()}`)).statusCode).toBe(400);
  });

  it("shows one with the payload that was sent", async () => {
    const { get, delivery } = await webhooks();
    const d = await delivery();
    expect((await get(`/webhooks/${d.id}`)).json()).toMatchObject({ id: d.id, event_id: (d.payload as { id: string }).id, payload: d.payload });
    expect((await get(`/webhooks/${randomUUID()}`)).statusCode).toBe(404);
  });
});

it("keeps the log, and sending, to the project's owner", async () => {
  const alice = await webhooks();
  const bob = await webhooks();
  const d = await alice.delivery({ status: "FAILED" });
  for (const path of ["/webhooks", `/webhooks/${d.id}`]) expect((await alice.get(path, bob.token)).statusCode, path).toBe(404);
  for (const path of ["/webhooks/test", "/webhooks/resend-failed", `/webhooks/${d.id}/resend`]) {
    expect((await alice.post(path, { mode: "live" }, bob.token)).statusCode, path).toBe(404);
    expect((await alice.post(path, { mode: "live" }, "rds_nobody")).statusCode, path).toBe(401);
  }
  // Nor through Bob's own project.
  expect((await bob.get(`/webhooks/${d.id}`)).statusCode).toBe(404);
  expect((await bob.post(`/webhooks/${d.id}/resend`)).statusCode).toBe(404);
  expect(await alice.reload(d.id)).toMatchObject({ status: "FAILED", attempts: d.attempts });
});
