/**
 * Voids (slice 4b, D-57, D-101). A void needs a manager: a manager signed in on the phone voids
 * directly; a waiter asks, and a manager approves on their own phone (voidRequests.test.ts). A typed
 * manager PIN no longer approves anything.
 */
import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../src/cafe/protocol";
import { connect, ensureStaff, newCafe, seedMenu, seedTables, sql, staffHeaders, stationHeaders, type Cafe } from "./helpers";

let counter = 0;
const uid = (prefix: string) => `${prefix}-${++counter}`;

type Tablet = Awaited<ReturnType<typeof connect>>;

/** A café with an accepted item on Table 7, sent by `waiterId`, and a manager "abebe". */
async function setup(waiterId = "hana", waiterRole: "waiter" | "manager" = "waiter") {
  const cafe = newCafe();
  await seedMenu(cafe);
  await seedTables(cafe);
  await ensureStaff(cafe, "abebe", "manager");
  const waiter = await connect(cafe, staffHeaders(waiterId, waiterRole));
  const kitchen = await connect(cafe, stationHeaders("kitchen"));

  const sessionId = uid("session");
  waiter.send({ type: "session.open", idempotencyKey: uid("key"), sessionId, tableId: "table-7", guests: null });
  await waiter.ack();
  const itemId = uid("oi");
  waiter.send({
    type: "order.send",
    orderId: uid("order"),
    sessionId,
    tableId: "table-7",
    createdAt: Date.now(),
    queuedOffline: false,
    items: [{ id: itemId, menuItemId: "menu-shiro", qty: 1, note: null }],
  });
  await waiter.ack();
  kitchen.send({ type: "item.command", idempotencyKey: uid("key"), itemId, command: { type: "accept" } });
  await kitchen.ack();
  return { cafe, waiter, kitchen, itemId };
}

function voidMessage(itemId: string, extra: Record<string, unknown> = {}, key = uid("key")) {
  return { type: "item.command", idempotencyKey: key, itemId, command: { type: "void", reason: "customer changed mind", ...extra } };
}

async function result(tablet: Tablet, message: unknown) {
  tablet.send(message);
  return (await tablet.ack()).result as Record<string, unknown>;
}

const itemState = async (cafe: Cafe, itemId: string) =>
  (await sql<{ state: string }>(cafe, "SELECT state FROM order_items WHERE id = ?", itemId))[0]?.state;

const changes = (messages: ServerMessage[]) =>
  messages.filter((m): m is Extract<ServerMessage, { type: "void.request.changed" }> => m.type === "void.request.changed").map((m) => m.request);

describe("a manager signed in on the phone (D-57)", () => {
  it("voids directly; the manager is recorded as approver", async () => {
    const { cafe, waiter, itemId } = await setup("abebe", "manager");

    expect(await result(waiter, voidMessage(itemId))).toMatchObject({ ok: true, item: { state: "voided" } });

    const [event] = await sql<{ details: string }>(cafe, "SELECT details FROM order_events WHERE type = 'item.voided'");
    expect(JSON.parse(event!.details)).toMatchObject({ approvedBy: "abebe" });
  });

  it("a void sent twice is applied once", async () => {
    const { cafe, waiter, itemId } = await setup("abebe", "manager");
    const message = voidMessage(itemId);
    const first = await result(waiter, message);
    expect(await result(waiter, message)).toEqual(first);
    expect(await sql(cafe, "SELECT COUNT(*) AS n FROM order_events WHERE type = 'item.voided'")).toEqual([{ n: 1 }]);
  });
});

describe("a waiter cannot void alone", () => {
  it("without approval: MANAGER_APPROVAL_REQUIRED, nothing voided", async () => {
    const { cafe, waiter, itemId } = await setup();
    expect(await result(waiter, voidMessage(itemId))).toEqual({ ok: false, error: "MANAGER_APPROVAL_REQUIRED" });
    expect(await itemState(cafe, itemId)).toBe("accepted");
  });

  it("an old app's void with a manager PIN is refused the same way, and the PIN goes nowhere (D-101)", async () => {
    const { cafe, waiter, itemId } = await setup();

    expect(await result(waiter, voidMessage(itemId, { managerId: "abebe", managerPin: "123456" }))).toEqual({
      ok: false,
      error: "MANAGER_APPROVAL_REQUIRED",
    });

    expect(await itemState(cafe, itemId)).toBe("accepted");
    for (const table of ["processed_commands", "order_events"]) {
      expect(JSON.stringify(await sql(cafe, `SELECT * FROM ${table}`))).not.toContain("123456");
    }
  });

  it("approvedBy sent by the phone is an invalid message", async () => {
    const { waiter, itemId } = await setup();
    await waiter.drain(); // discard the pushes from setup
    waiter.send(voidMessage(itemId, { approvedBy: "abebe" }));
    expect(await waiter.next()).toEqual({ type: "error", error: "INVALID_MESSAGE" });
  });
});

describe("a waiting request ends when the item moves on (D-101)", () => {
  it.each(["delivered", "voided by a manager directly"])("dropped when the item is %s; a later approve voids nothing", async (how) => {
    const { cafe, waiter, kitchen, itemId } = await setup();
    const manager = await connect(cafe, staffHeaders("abebe", "manager"));
    expect(await result(waiter, { type: "void.request", idempotencyKey: uid("key"), requestId: "vr-d", itemId, reason: "spilled" })).toMatchObject({ ok: true });
    await waiter.drain();
    await manager.drain();

    if (how === "delivered") {
      kitchen.send({ type: "item.command", idempotencyKey: uid("key"), itemId, command: { type: "ready" } });
      await kitchen.ack();
      expect(await result(waiter, { type: "item.command", idempotencyKey: uid("key"), itemId, command: { type: "delivered" } })).toMatchObject({ ok: true });
    } else {
      expect(await result(manager, voidMessage(itemId))).toMatchObject({ ok: true });
    }

    expect(changes(await waiter.drain())).toMatchObject([{ id: "vr-d", status: "dropped" }]);
    expect(changes(await manager.drain())).toMatchObject([{ id: "vr-d", status: "dropped" }]);
    expect(await result(manager, { type: "void.decide", idempotencyKey: uid("key"), requestId: "vr-d", approve: true })).toEqual({
      ok: false,
      error: "REQUEST_DECIDED",
    });
    expect(await itemState(cafe, itemId)).toBe(how === "delivered" ? "delivered" : "voided");
  });
});
