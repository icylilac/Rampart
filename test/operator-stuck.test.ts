import { describe, expect, it } from "vitest";
import { stuckSessions } from "../src/engine/operator/stuck";
import { db } from "../src/lib/db";
import { ago, MINUTE, operator } from "./operator-fixture";

describe("stuck ramps", () => {
  it("lists what needs a look, by how long it has been in its status", async () => {
    const { project, get, ramp } = await operator();
    const stuck = await ramp({ status: "PROCESSING", createdAt: ago(300 * MINUTE) });
    const moved = await ramp({ status: "PROCESSING", createdAt: ago(300 * MINUTE) });
    await db().sessionTransition.create({ data: { sessionId: moved.id, fromStatus: "AWAITING_PAYMENT", toStatus: "PROCESSING", source: "poll", createdAt: ago(5 * MINUTE) } });
    const unconfirmed = await ramp({ completedAt: ago(90 * MINUTE), createdAt: ago(100 * MINUTE) });
    await ramp({ completedAt: ago(90 * MINUTE), onchainVerified: true });
    await ramp({ status: "PROCESSING", createdAt: ago(300 * MINUTE), livemode: false });

    const res = (await get("/stuck?mode=live")).json();
    expect(res.total).toBe(2);
    expect(res.data.map((r: { session: { id: string }; stuck: { kind: string } }) => [r.session.id, r.stuck.kind])).toEqual([
      [stuck.id, "not_delivered_yet"],
      [unconfirmed.id, "unverified"],
    ]);
    expect((await get("/overview?mode=live")).json().stuck).toBe(2);
    const one = await stuckSessions({ projectId: project.id, livemode: true }, 1);
    expect([one.total, one.rows.length]).toEqual([2, 1]);
  });
});
