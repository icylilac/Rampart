import { describe, expect, it } from "vitest";
import { toPrometheus } from "../src/engine/metrics";
import { detectStuck } from "../src/engine/stuck-alerts";
import { db } from "../src/lib/db";
import { newApiKey } from "../src/lib/keys";
import { ago, app, MINUTE, operator } from "./operator-fixture";

async function keyed() {
  const op = await operator();
  const live = newApiKey("LIVE");
  const test = newApiKey("TEST");
  await db().apiKey.createMany({ data: [
    { projectId: op.project.id, mode: "LIVE", keyHash: live.hash, prefix: live.prefix },
    { projectId: op.project.id, mode: "TEST", keyHash: test.hash, prefix: test.prefix },
  ] });
  await db().project.update({ where: { id: op.project.id }, data: { webhookUrl: "https://hooks.example.com/r" } });
  const metrics = (key: string, query = "", accept?: string) =>
    app.inject({ url: `/v1/metrics${query}`, headers: { authorization: `Bearer ${key}`, ...(accept ? { accept } : {}) } });
  return { ...op, live: live.key, test: test.key, metrics };
}

describe("GET /v1/metrics", () => {
  it("counts the key's project and mode in Prometheus text", async () => {
    const { ramp, live, metrics } = await keyed();
    await ramp({ status: "PROCESSING", createdAt: ago(300 * MINUTE) });
    await ramp({ provider: "ANCHOR", receiptTxHash: "ab".repeat(32) });
    await ramp({ status: "FAILED", livemode: false });
    await detectStuck();

    const res = await metrics(live);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/plain; version=0\.0\.4/);
    const body = res.body;
    expect(body).toContain("# TYPE rampart_sessions gauge");
    expect(body).toContain('rampart_sessions{provider="STRIPE",status="PROCESSING"} 1');
    expect(body).toContain('rampart_sessions{provider="ANCHOR",status="COMPLETED"} 1');
    expect(body).not.toContain('status="FAILED"'); // test mode stays out of a live key's counts
    expect(body).toContain('rampart_sessions_stuck{kind="not_delivered_yet",severity="high"} 1');
    expect(body).toContain('rampart_stuck_alerts_total{email="skipped_not_configured",kind="not_delivered_yet"} 1');
    expect(body).toContain('rampart_webhook_deliveries_total{event_type="ramp_session.stuck",status="PENDING"} 1');
    expect(body).toContain("rampart_receipts_recorded_total 1");
  });

  it("answers in JSON when asked, and only with an API key", async () => {
    const { test, metrics, token } = await keyed();
    const json = await metrics(test, "?format=json");
    expect(json.json()).toMatchObject({ object: "metrics", livemode: false });
    expect((await metrics(test, "", "application/json")).json().object).toBe("metrics");
    expect((await metrics(token)).statusCode).toBe(401); // a dashboard sign-in is not an API key
    expect((await app.inject({ url: "/v1/metrics" })).statusCode).toBe(401);
  });

  it("escapes label values", () => {
    expect(toPrometheus([{ name: "m", type: "gauge", help: "h", samples: [{ labels: { a: 'x"\\\ny' }, value: 2 }] }])).toBe('# HELP m h\n# TYPE m gauge\nm{a="x\\"\\\\\\ny"} 2\n');
  });
});
