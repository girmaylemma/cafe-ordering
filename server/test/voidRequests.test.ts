/**
 * Void approvals on the manager's phone (D-101): a waiter asks, any signed-in manager approves or
 * declines on their own phone, and the request waits until someone answers. No PIN is typed.
 */
import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../src/cafe/protocol";
import { connect, ensureStaff, newCafe, seedMenu, seedTables, sql, staffHeaders, stationHeaders, type Cafe } from "./helpers";

let counter = 0;
const uid = (prefix: string) => `${prefix}-${++counter}`;

type Tablet = Awaited<ReturnType<typeof connect>>;

/** A café with an accepted Shiro on Table 7 (Hana's), managers Abebe and Meron, waiter Abel. */
async function setup() {
  const cafe = newCafe();
  await seedMenu(cafe);
  await seedTables(cafe);
  await ensureStaff(cafe, "abebe", "manager");
  const waiter = await connect(cafe, staffHeaders("hana"));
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
    items: [{ id: itemId, menuItemId: "menu-shiro", qty: 2, note: null }],
  });
  await waiter.ack();
  kitchen.send({ type: "item.command", idempotencyKey: uid("key"), itemId, command: { type: "accept" } });
  await kitchen.ack();
  return { cafe, waiter, kitchen, itemId, sessionId };
}

async function command(tablet: Tablet, message: Record<string, unknown>) {
  tablet.send({ idempotencyKey: uid("key"), ...message });
  return (await tablet.ack()).result as Record<string, unknown>;
}

const ask = (tablet: Tablet, itemId: string, requestId = uid("vr"), reason = "customer changed mind") =>
  command(tablet, { type: "void.request", requestId, itemId, reason });

const changes = (messages: ServerMessage[]) =>
  messages.filter((m): m is Extract<ServerMessage, { type: "void.request.changed" }> => m.type === "void.request.changed").map((m) => m.request);

const itemState = async (cafe: Cafe, itemId: string) => (await sql<{ state: string }>(cafe, "SELECT state FROM order_items WHERE id = ?", itemId))[0]?.state;

describe("a waiter asks a manager to void (D-101)", () => {
  it("managers and the asker are told, the kitchen is not; the item is unchanged", async () => {
    const { cafe, waiter, kitchen, itemId } = await setup();
    const manager = await connect(cafe, staffHeaders("abebe", "manager"));

    expect(await ask(waiter, itemId, "vr-1")).toMatchObject({ ok: true });

    const [seen] = changes(await manager.drain());
    expect(seen).toMatchObject({
      id: "vr-1",
      itemId,
      tableId: "table-7",
      tableName: "Table 7",
      waiterId: "hana",
      waiterName: "Hana",
      nameEn: "Shiro",
      qty: 2,
      reason: "customer changed mind",
      status: "waiting",
      decidedBy: null,
    });
    expect(changes(await waiter.drain())).toMatchObject([{ id: "vr-1", status: "waiting" }]);
    expect((await kitchen.drain()).filter((m) => m.type.startsWith("void."))).toEqual([]);
    expect(await itemState(cafe, itemId)).toBe("accepted");
  });

  it("a manager approves: voided with the asker as actor and the manager as approver; both are told", async () => {
    const { cafe, waiter, itemId } = await setup();
    const manager = await connect(cafe, staffHeaders("abebe", "manager"));
    await ask(waiter, itemId, "vr-2");
    await manager.drain();
    await waiter.drain();

    expect(await command(manager, { type: "void.decide", requestId: "vr-2", approve: true })).toMatchObject({ ok: true });

    expect(await itemState(cafe, itemId)).toBe("voided");
    const [event] = await sql<{ actor: string; details: string }>(cafe, "SELECT actor, details FROM order_events WHERE type = 'item.voided'");
    expect(JSON.parse(event!.actor)).toEqual({ kind: "staff", userId: "hana" });
    expect(JSON.parse(event!.details)).toMatchObject({ approvedBy: "abebe", reason: "customer changed mind" });
    expect(changes(await waiter.drain())).toMatchObject([{ id: "vr-2", status: "approved", decidedBy: "abebe", decidedByName: "Abebe" }]);
    expect(changes(await manager.drain())).toMatchObject([{ id: "vr-2", status: "approved" }]);
    const audit = await sql<{ type: string }>(cafe, "SELECT type FROM order_events WHERE type LIKE 'void.%' ORDER BY seq");
    expect(audit.map((e) => e.type)).toEqual(["void.requested", "void.approved"]);
  });

  it("a manager declines: nothing is voided; both are told", async () => {
    const { cafe, waiter, itemId } = await setup();
    const manager = await connect(cafe, staffHeaders("abebe", "manager"));
    await ask(waiter, itemId, "vr-3");
    await waiter.drain();

    expect(await command(manager, { type: "void.decide", requestId: "vr-3", approve: false })).toMatchObject({ ok: true });

    expect(await itemState(cafe, itemId)).toBe("accepted");
    expect(changes(await waiter.drain())).toMatchObject([{ id: "vr-3", status: "declined", decidedBy: "abebe" }]);
  });

  it("the asker can cancel while it waits; another waiter cannot", async () => {
    const { cafe, waiter, itemId } = await setup();
    const abel = await connect(cafe, staffHeaders("abel"));
    await ask(waiter, itemId, "vr-4");

    expect(await command(abel, { type: "void.request.cancel", requestId: "vr-4" })).toEqual({ ok: false, error: "REQUEST_NOT_FOUND" });
    expect(await command(waiter, { type: "void.request.cancel", requestId: "vr-4" })).toMatchObject({ ok: true });
    expect(await command(waiter, { type: "void.request.cancel", requestId: "vr-4" })).toEqual({ ok: false, error: "REQUEST_DECIDED" });
    const [row] = await sql<{ status: string }>(cafe, "SELECT status FROM void_requests WHERE id = 'vr-4'");
    expect(row!.status).toBe("cancelled");
  });

  it("two managers decide at once: one void, the other is told it was already answered", async () => {
    const { cafe, waiter, itemId } = await setup();
    await ensureStaff(cafe, "meron", "manager");
    const abebe = await connect(cafe, staffHeaders("abebe", "manager"));
    const meron = await connect(cafe, staffHeaders("meron", "manager"));
    await ask(waiter, itemId, "vr-5");

    abebe.send({ type: "void.decide", idempotencyKey: uid("key"), requestId: "vr-5", approve: true });
    meron.send({ type: "void.decide", idempotencyKey: uid("key"), requestId: "vr-5", approve: true });
    const results = [(await abebe.ack()).result, (await meron.ack()).result];

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, error: "REQUEST_DECIDED" }]);
    expect(await sql(cafe, "SELECT seq FROM order_events WHERE type = 'item.voided'")).toHaveLength(1);
  });

  it("a waiter's phone cannot approve (no forged approvals)", async () => {
    const { cafe, waiter, itemId } = await setup();
    await ask(waiter, itemId, "vr-6");

    expect(await command(waiter, { type: "void.decide", requestId: "vr-6", approve: true })).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(await itemState(cafe, itemId)).toBe("accepted");
  });

  it("a manager who was offline gets the waiting request after sync; a waiter only their own", async () => {
    const { cafe, waiter, itemId } = await setup();
    await ask(waiter, itemId, "vr-7");
    const manager = await connect(cafe, staffHeaders("abebe", "manager"));
    const abel = await connect(cafe, staffHeaders("abel"));

    manager.send({ type: "sync", since: Number.MAX_SAFE_INTEGER });
    expect((await manager.next()).type).toBe("sync.result");
    const list = await manager.next();
    expect(list).toMatchObject({ type: "void.requests", requests: [{ id: "vr-7", status: "waiting" }] });

    waiter.send({ type: "sync", since: Number.MAX_SAFE_INTEGER });
    await waiter.drain(); // the waiter's sync.result, then their own request
    expect(await waiter.next()).toMatchObject({ type: "void.requests", requests: [{ id: "vr-7" }] });

    expect((await abel.drain()).filter((m) => m.type.startsWith("void."))).toEqual([]); // nothing for Abel
  });

  it.each([
    ["a manager asks (managers void directly)", "manager", "MANAGER_VOIDS_DIRECTLY"],
    ["not your table", "other-waiter", "NOT_YOUR_TABLE"],
    ["no reason", "no-reason", "VOID_NEEDS_REASON"],
    ["a second request for the same item", "twice", "VOID_REQUEST_EXISTS"],
  ])("refuses %s", async (_label, kind, error) => {
    const { cafe, waiter, itemId } = await setup();
    let result: Record<string, unknown>;
    if (kind === "manager") result = await ask(await connect(cafe, staffHeaders("abebe", "manager")), itemId);
    else if (kind === "other-waiter") result = await ask(await connect(cafe, staffHeaders("abel")), itemId);
    else if (kind === "no-reason") result = await ask(waiter, itemId, uid("vr"), "   ");
    else {
      await ask(waiter, itemId);
      result = await ask(waiter, itemId);
    }
    expect(result).toEqual({ ok: false, error });
  });

  it("refuses an item the kitchen has not accepted (cancel it instead)", async () => {
    const { waiter, sessionId } = await setup();
    const fresh = uid("oi");
    waiter.send({
      type: "order.send",
      orderId: uid("order"),
      sessionId,
      tableId: "table-7",
      createdAt: Date.now(),
      queuedOffline: false,
      items: [{ id: fresh, menuItemId: "menu-shiro", qty: 1, note: null }],
    });
    await waiter.ack();
    expect(await ask(waiter, fresh)).toEqual({ ok: false, error: "NOT_ALLOWED_FROM_STATE" });
  });

  it("the same request sent twice (same key) makes one request", async () => {
    const { cafe, waiter, itemId } = await setup();
    const message = { type: "void.request", idempotencyKey: "same-key", requestId: "vr-8", itemId, reason: "spilled" };
    waiter.send(message);
    expect((await waiter.ack()).result).toMatchObject({ ok: true });
    waiter.send(message);
    expect((await waiter.ack()).result).toMatchObject({ ok: true });
    expect(await sql(cafe, "SELECT id FROM void_requests")).toHaveLength(1);
  });
});
