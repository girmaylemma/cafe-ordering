/**
 * Void approvals on the manager's phone (D-101). A waiter asks; any signed-in manager approves or
 * declines from their own phone; the request waits, with no timer, until someone answers. Approving
 * runs the normal void (the item rules are untouched: a request is not an item state).
 *
 * Who hears about it: every manager (tag "managers") and the asker ("waiter:<id>"). Never a station.
 * The audit events carry the item id in their details, NOT in order_item_id: catch-up replays every
 * event joined to an item, and the kitchen must never receive a request.
 *
 * Synchronous SQL only (D-37): each function runs inside one command transaction, so two managers
 * deciding at once give one winner.
 */
import type { ConnectionIdentity } from "./connection";
import { insertEvent, type EventActor, type Handled, type Notice } from "./events";
import { handleItemCommand } from "./items";
import type { ServerMessage } from "./protocol";

export type VoidRequestStatus = "waiting" | "approved" | "declined" | "cancelled" | "dropped";

export interface VoidRequestWire {
  id: string;
  itemId: string;
  tableId: string;
  tableName: string;
  waiterId: string;
  waiterName: string;
  nameEn: string;
  nameAm: string | null;
  qty: number;
  priceSantim: number;
  reason: string;
  status: VoidRequestStatus;
  decidedBy: string | null;
  decidedByName: string | null;
}

export type VoidRequestResult =
  | { ok: true; request: VoidRequestWire }
  | {
      ok: false;
      error:
        | "ITEM_NOT_FOUND"
        | "NOT_YOUR_TABLE"
        | "NOT_ALLOWED_FROM_STATE"
        | "VOID_NEEDS_REASON"
        | "VOID_REQUEST_EXISTS"
        | "MANAGER_VOIDS_DIRECTLY"
        | "REQUEST_NOT_FOUND"
        | "REQUEST_DECIDED"
        | "FORBIDDEN"
        | "ITEM_CHANGED";
    };

const WIRE_SELECT = `
  SELECT r.id, r.item_id AS itemId, s.table_id AS tableId, t.name AS tableName, r.requested_by AS waiterId,
         w.name AS waiterName, i.name AS nameEn, i.name_am AS nameAm, i.qty, i.price_santim AS priceSantim,
         r.reason, r.status, r.decided_by AS decidedBy, d.name AS decidedByName
    FROM void_requests r
    JOIN order_items i ON i.id = r.item_id
    JOIN orders o ON o.id = i.order_id
    JOIN table_sessions s ON s.id = o.session_id
    JOIN tables t ON t.id = s.table_id
    JOIN staff w ON w.id = r.requested_by
    LEFT JOIN staff d ON d.id = r.decided_by`;

function wire(sql: SqlStorage, requestId: string): VoidRequestWire | null {
  return sql.exec<VoidRequestWire & Record<string, SqlStorageValue>>(`${WIRE_SELECT} WHERE r.id = ?`, requestId).toArray()[0] ?? null;
}

const isManager = (sql: SqlStorage, venueId: string, userId: string) =>
  sql.exec("SELECT 1 FROM staff WHERE id = ? AND venue_id = ? AND active = 1 AND role = 'manager'", userId, venueId).toArray().length > 0;

/** The pushed change, to every manager and to the asker. */
function changed(request: VoidRequestWire): Notice {
  const message: ServerMessage = { type: "void.request.changed", request };
  return { tags: ["managers", `waiter:${request.waiterId}`], message };
}

function audit(sql: SqlStorage, venueId: string, type: string, actor: EventActor, now: number, details: Record<string, unknown>) {
  insertEvent(sql, { venueId, type, actor, at: now, details });
}

const staff = (userId: string): EventActor => ({ kind: "staff", userId });

const refused = (error: Extract<VoidRequestResult, { ok: false }>["error"], store = true): Handled => ({
  result: { ok: false, error },
  events: [],
  store,
});

/** A waiter asks for a void of an accepted or ready item on a table they hold. */
export function requestVoid(
  sql: SqlStorage,
  venueId: string,
  waiterId: string,
  msg: { requestId: string; itemId: string; reason: string },
  now: number,
): Handled {
  if (isManager(sql, venueId, waiterId)) return refused("MANAGER_VOIDS_DIRECTLY");
  const item = sql
    .exec<{ state: string; waiter_id: string }>(
      `SELECT i.state, s.waiter_id FROM order_items i JOIN orders o ON o.id = i.order_id JOIN table_sessions s ON s.id = o.session_id
        WHERE i.id = ? AND i.venue_id = ?`,
      msg.itemId,
      venueId,
    )
    .toArray()[0];
  // Not stored: the item may simply not have arrived yet (as for item commands, D-39).
  if (item === undefined) return refused("ITEM_NOT_FOUND", false);
  if (item.waiter_id !== waiterId) return refused("NOT_YOUR_TABLE");
  if (item.state !== "accepted" && item.state !== "ready") return refused("NOT_ALLOWED_FROM_STATE");
  const reason = msg.reason.trim();
  if (reason === "") return refused("VOID_NEEDS_REASON");
  const waiting = sql.exec("SELECT 1 FROM void_requests WHERE item_id = ? AND status = 'waiting'", msg.itemId).toArray();
  if (waiting.length > 0) return refused("VOID_REQUEST_EXISTS");
  if (sql.exec("SELECT 1 FROM void_requests WHERE id = ?", msg.requestId).toArray().length > 0) return refused("VOID_REQUEST_EXISTS");

  sql.exec(
    "INSERT INTO void_requests (id, venue_id, item_id, requested_by, reason, status, created_at) VALUES (?, ?, ?, ?, ?, 'waiting', ?)",
    msg.requestId,
    venueId,
    msg.itemId,
    waiterId,
    reason,
    now,
  );
  audit(sql, venueId, "void.requested", staff(waiterId), now, { requestId: msg.requestId, itemId: msg.itemId, reason });
  const request = wire(sql, msg.requestId)!;
  return { result: { ok: true, request }, events: [], store: true, notices: [changed(request)] };
}

/** The asker takes back their own waiting request. */
export function cancelVoidRequest(sql: SqlStorage, venueId: string, waiterId: string, msg: { requestId: string }, now: number): Handled {
  const row = sql
    .exec<{ status: VoidRequestStatus; item_id: string }>(
      "SELECT status, item_id FROM void_requests WHERE id = ? AND venue_id = ? AND requested_by = ?",
      msg.requestId,
      venueId,
      waiterId,
    )
    .toArray()[0];
  if (row === undefined) return refused("REQUEST_NOT_FOUND");
  if (row.status !== "waiting") return refused("REQUEST_DECIDED");
  return finish(sql, venueId, msg.requestId, "cancelled", null, staff(waiterId), now);
}

/** A manager approves (the void happens now) or declines a waiting request. */
export function decideVoidRequest(
  sql: SqlStorage,
  venueId: string,
  managerId: string,
  msg: { idempotencyKey: string; requestId: string; approve: boolean },
  now: number,
): Handled {
  if (!isManager(sql, venueId, managerId)) return refused("FORBIDDEN");
  const row = sql
    .exec<{ status: VoidRequestStatus; item_id: string; requested_by: string; reason: string }>(
      "SELECT status, item_id, requested_by, reason FROM void_requests WHERE id = ? AND venue_id = ?",
      msg.requestId,
      venueId,
    )
    .toArray()[0];
  if (row === undefined) return refused("REQUEST_NOT_FOUND");
  if (row.status !== "waiting") return refused("REQUEST_DECIDED");
  if (!msg.approve) return finish(sql, venueId, msg.requestId, "declined", managerId, staff(managerId), now);

  // The void as the asker would have sent it, approved by this manager (D-57's record shape).
  const voided = handleItemCommand(
    sql,
    {
      venueId,
      idempotencyKey: msg.idempotencyKey,
      itemId: row.item_id,
      command: { type: "void", reason: row.reason, approvedBy: managerId },
      actor: { kind: "staff", userId: row.requested_by },
    },
    now,
  );
  const result = voided.result as { ok: boolean; alreadyDone?: boolean };
  if (!result.ok || result.alreadyDone === true) {
    // The item moved on (delivered, voided another way): nothing is voided, and both sides hear it.
    const dropped = finish(sql, venueId, msg.requestId, "dropped", null, staff(managerId), now);
    return { ...dropped, result: { ok: false, error: "ITEM_CHANGED" } };
  }
  const done = finish(sql, venueId, msg.requestId, "approved", managerId, staff(managerId), now);
  return { ...done, events: voided.events, notices: [...(voided.notices ?? []), ...(done.notices ?? [])] };
}

/**
 * End a waiting request of this item, if the item can no longer be voided (delivered, voided
 * directly by a manager, a kitchen undo back to "sent"). Called after every item change; returns
 * the pushes to send.
 */
export function dropIfNotVoidable(sql: SqlStorage, venueId: string, itemId: string, actor: EventActor, now: number): Notice[] {
  const row = sql
    .exec<{ id: string }>(
      `SELECT r.id FROM void_requests r JOIN order_items i ON i.id = r.item_id
        WHERE r.item_id = ? AND r.venue_id = ? AND r.status = 'waiting' AND i.state NOT IN ('accepted', 'ready')`,
      itemId,
      venueId,
    )
    .toArray()[0];
  if (row === undefined) return [];
  return finish(sql, venueId, row.id, "dropped", null, actor, now).notices ?? [];
}

function finish(
  sql: SqlStorage,
  venueId: string,
  requestId: string,
  status: Exclude<VoidRequestStatus, "waiting">,
  decidedBy: string | null,
  actor: EventActor,
  now: number,
): Handled {
  sql.exec("UPDATE void_requests SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?", status, decidedBy, now, requestId);
  const type = { approved: "void.approved", declined: "void.declined", cancelled: "void.request_cancelled", dropped: "void.request_dropped" }[status];
  const request = wire(sql, requestId)!;
  audit(sql, venueId, type, actor, now, { requestId, itemId: request.itemId });
  return { result: { ok: true, request }, events: [], store: true, notices: [changed(request)] };
}

/** What a connection should see when it (re)connects: all waiting for a manager, own for a waiter. */
export function waitingRequestsFor(sql: SqlStorage, identity: ConnectionIdentity): VoidRequestWire[] {
  if (identity.role !== "staff") return [];
  const all = sql.exec<VoidRequestWire & Record<string, SqlStorageValue>>(`${WIRE_SELECT} WHERE r.venue_id = ? AND r.status = 'waiting' ORDER BY r.created_at`, identity.venueId).toArray();
  return identity.manager === true ? all : all.filter((r) => r.waiterId === identity.userId);
}
