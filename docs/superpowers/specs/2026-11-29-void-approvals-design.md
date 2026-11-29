# Void approvals on the manager's phone: design

**Date:** 2026-11-29. **Status:** approved in conversation, waiting for the owner's approval of this document.
**Builds on:** M2 (managers sign in with their password, D-100). **Changes:** D-57 and D-58 (voids with a typed manager PIN).

## Intent and why

A manager should have **one secret**: their password, typed only on their own phone. Today a waiter's
void needs the manager to type their PIN on the **waiter's** phone. The owner found two secrets
(password + PIN) confusing. Typing the password there instead would put the strongest secret in front
of staff. So it works like a bank: the teller (waiter) prepares the void and asks; a supervisor
(manager) approves it from their own device; the teller keeps working while it waits.

## Goals

- A waiter asks for a void (item + reason) without any PIN or password on their phone.
- Every signed-in manager sees the request on their own phone and can **Approve** or **Decline**. The
  first answer decides it; the others see that it is done.
- **The request waits**: no timer. If a manager's phone is locked or the app is closed, the request
  is there when they open the app (the owner's choice A, 2026-11-29).
- The waiter keeps working while waiting, can cancel the request, and is told the result.
- Approving voids the item through the existing void path, so the kitchen, totals and reports behave as today.
- Every step is in the audit log: requested, approved (by), declined (by), cancelled.

## Non-goals

- No PIN fallback (the owner's choice: option B rejected). A manager's PIN is no longer used anywhere.
- No change to how a manager voids on their own phone: still no approval needed (D-57's second case).
- No push notifications to a closed app (Android FCM): the request waits for the app to be opened.
- No change to cancel-before-accept (anyone, no approval).
- Removing the PIN that the installer gives a new manager: that is for the developer console (M4).

## Anti-goals (a failure even if it works)

- A waiter able to approve their own request, or a forged "approved" from a waiter's phone.
- The kitchen screen showing or reacting to requests.
- A request that voids an item twice, or voids an item that has since become delivered/closed in a way the existing void rules refuse.
- Polling for requests (locked decision: WebSocket push only).

## Constraints

- Commands over the WebSocket, with an idempotency key and an ack (locked decision). No REST for asking, approving or declining.
- Schema change only as a new migration (D-60): **migration 13** adds `void_requests`.
- Hashing and checks before the synchronous write; re-check after awaits (D-37). Approve/decline are
  decided in one synchronous step, so two managers tapping at once give one winner.
- Item states are locked: sent → accepted → ready → delivered, plus cancelled and voided. A request is
  **not** an item state; it lives in its own table.
- Texts in en + am + om + ti; the new om/ti texts go to the translation review.
- Free plan: small messages only; nothing extra on the ordering path.

## Approaches considered

1. **Own table + own live messages (chosen).** `void_requests` table; new messages to ask, cancel,
   approve and decline; the server pushes "new request" and "decided" to the `managers` tag and to
   the asking waiter; on every staff connect it sends the requests that matter to that person. The
   item rules are untouched; approval calls the existing void code.
2. **Requests as item events.** They would ride the existing catch-up, but item events also reach
   the kitchen (which must then ignore them), and they widen the locked item-state rules. Rejected.
3. **REST routes for approve/decline.** Against the locked "commands over the WebSocket". Rejected.

## The design

### Server

- **Migration 13**: `void_requests(id TEXT PK, venue_id, item_id, session_id, requested_by, reason,
  status TEXT CHECK IN ('waiting','approved','declined','cancelled','dropped'), decided_by NULL,
  created_at, decided_at NULL) STRICT`. At most one `waiting` request per item (a partial unique index).
- **Client messages** (each with `idempotencyKey`, acked like other commands):
  - `void.request { requestId, itemId, reason }`: a waiter on the item's table (the same rules as a
    void today: the table's current waiter, item accepted/ready and not finished). A manager sending
    it is refused (they void directly). Reason required, as today.
  - `void.request.cancel { requestId }`: only the waiter who asked, only while waiting.
  - `void.decide { requestId, approve: boolean }`: only an active manager's connection. Approve runs
    the existing void handling with `approvedBy` = that manager, actor = the requesting waiter.
- **Server messages**:
  - `void.requests { requests: [...] }`: on connect, a manager gets all waiting requests; a waiter
    gets their own waiting ones.
  - `void.request.changed { request }`: pushed to `managers` and to `waiter:<requested_by>` on create,
    cancel, approve, decline, and drop.
- **Drop**: if the item can no longer be voided when a manager approves (e.g. it was voided another
  way, or the table closed), the request becomes `dropped` and both sides are told; nothing is voided.
  A request also drops when its table session closes.
- **Audit**: `void.requested`, `void.approved`, `void.declined`, `void.request_cancelled`, `void.request_dropped`, with the people involved. The void itself is the existing `voided` item event.
- **The typed-PIN path** (`approval: { managerId, managerPin }` on `item.command` void) is **removed**:
  the server refuses it (`MANAGER_APPROVAL_REQUIRED`), so an old app cannot void with a PIN. A manager's own
  void (no approval object) stays.

### App

- **Waiter**: the Void dialog keeps the reason; the PIN box and manager picker go; the button is
  **Ask a manager**. The line shows **Void requested** (with **Cancel request** in its menu) until decided.
  Decided: an alert "Meron approved: 1× Tibs voided" or "Meron declined: 1× Tibs".
- **Manager**: a banner when a request arrives ("Hana asks to void 1× Tibs, Table 2"), and an
  **Approvals** screen from the floor map menu, with a count, listing each request (table, waiter, qty ×
  item, price, reason) with **Decline** and **Approve**. A decided request disappears from everyone's list.
- **Manager's PIN gone from the app**: no "Change my PIN" in a manager's menu.
- Offline: asking needs the connection (as voids do today); the button says so.

### Docs

- D-101: void approvals (this design), replacing the typed-PIN part of D-57; D-58's shared lockout now
  concerns waiters' PINs only. Phone test: a new part with two phones (waiter + manager), plus the
  single-phone case (ask as Hana, sign out, sign in as Meron, approve).

## Left to the builder

- Exact message field names and the wire shape of a request (id, table name, waiter name, item name, qty, price, reason, status, decided by).
- Where the banner and the Approvals count sit in the floor map, following the existing alert banner.
- Whether the "managers" push reuses `#pushNotices` or a new helper.

## Calls I made (the owner can overrule)

- The request goes to **all** managers; the first answer wins.
- A waiter can cancel their own waiting request.
- A request drops (not voids) when the item can no longer be voided or the table closes.
- Old apps can no longer void with a PIN (refused), so the PIN really has no use.
