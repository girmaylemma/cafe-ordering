# Void approvals on the manager's phone: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A waiter asks for a void with no PIN; any signed-in manager approves or declines it on their own phone; the request waits (no timer) until a manager answers.

**Architecture:** A `void_requests` table (migration 13) and three new WebSocket commands (`void.request`, `void.request.cancel`, `void.decide`), acked like every command. The server pushes `void.request.changed` to the `managers` tag and to `waiter:<asker>`, and answers every `sync` with `void.requests` (what is waiting for that person), so a phone that was locked sees them when it reconnects. Approve runs the existing void (`handleItemCommand`) with `approvedBy` = the manager. The typed-PIN void is removed. In the app, the requests live in memory in the `WorkSession` (the server re-sends them on every connect): no local database change.

**Tech Stack:** TypeScript Worker + Durable Object (vitest in workerd); Flutter + Riverpod.

**Spec:** `docs/superpowers/specs/2026-11-29-void-approvals-design.md`

## Global Constraints

- Commands over the WebSocket with an `idempotencyKey` and an `ack` (locked). Pushes, never polling.
- Migration 13 only (D-60). Item states unchanged; a request is not an item state.
- One synchronous transaction per command (D-37, `#run`): two managers deciding at once give one winner.
- The kitchen (`station:` tags) never receives request messages.
- Texts: en + am + om + ti ARB, no English in screens, new om/ti texts in `docs/translation-review-om-ti.md`.
- Server tests: `node node_modules/vitest/vitest.mjs run --maxWorkers=1` (check the file count; over 120 s: run in the background).

## Review Focus

1. Two managers tap Approve at the same moment: exactly one void, the other gets `REQUEST_DECIDED`. Test in Task 1.
2. The item is delivered (or voided by a manager directly) while a request waits: the request drops, both sides are told, and a later Approve voids nothing. Test in Task 2.
3. A waiter's connection sends `void.decide` (forged approval): refused, nothing voided. Test in Task 1.
4. A manager's phone was offline when the request was made: on reconnect (`sync`) it receives it. Test in Task 1.
5. An old app sends a void with `managerId` + `managerPin`: refused with `MANAGER_APPROVAL_REQUIRED`, nothing voided. Test in Task 2.

---

### Task 1: Server, void requests

**Files:**
- Modify: `server/src/cafe/migrations.ts` (version 13)
- Create: `server/src/cafe/voidRequests.ts`
- Modify: `server/src/cafe/protocol.ts` (parse the three messages; add the two server messages)
- Modify: `server/src/cafe/CafeDO.ts` (`toRunnable` routes them; `sync` also answers `void.requests`)
- Test: `server/test/voidRequests.test.ts` (new; reuse `setup()` from `voids.test.ts` by copying it)

**Interfaces:**
- Produces: migration 13:
  ```sql
  CREATE TABLE void_requests (id TEXT PRIMARY KEY, venue_id TEXT NOT NULL, item_id TEXT NOT NULL,
    requested_by TEXT NOT NULL, reason TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('waiting','approved','declined','cancelled','dropped')),
    decided_by TEXT, created_at INTEGER NOT NULL, decided_at INTEGER) STRICT;
  CREATE UNIQUE INDEX void_requests_one_waiting ON void_requests(item_id) WHERE status = 'waiting';
  ```
- Produces: client messages:
  - `{ type: "void.request", idempotencyKey, requestId, itemId, reason }`
  - `{ type: "void.request.cancel", idempotencyKey, requestId }`
  - `{ type: "void.decide", idempotencyKey, requestId, approve: boolean }`
- Produces: server messages:
  - `{ type: "void.requests", requests: VoidRequestWire[] }`
  - `{ type: "void.request.changed", request: VoidRequestWire }`
- Produces: `VoidRequestWire = { id, itemId, tableId, tableName, waiterId, waiterName, nameEn, nameAm, qty, priceSantim, reason, status, decidedBy, decidedByName }`.
- Produces in `voidRequests.ts` (synchronous SQL, each returns `Handled`):
  - `requestVoid(sql, venueId, waiterId, msg, now)`
  - `cancelVoidRequest(sql, venueId, waiterId, msg, now)`
  - `decideVoidRequest(sql, venueId, managerId, msg, now)`
  - `waitingRequestsFor(sql, venueId, identity): VoidRequestWire[]`
- Rules:
  - **request:** the actor is staff and not a manager (a manager: `MANAGER_VOIDS_DIRECTLY`). The actor is the table's current waiter (`NOT_YOUR_TABLE`). The item is `accepted` or `ready` (`NOT_ALLOWED_FROM_STATE`). The reason is not empty (`VOID_NEEDS_REASON`). If one is already waiting: `VOID_REQUEST_EXISTS`.
  - **cancel:** only the asker, and only while waiting (`REQUEST_NOT_FOUND` / `REQUEST_DECIDED`).
  - **decide:** only an active manager's connection (`FORBIDDEN`), only while waiting (`REQUEST_DECIDED`).
    - Approve calls `handleItemCommand` with the actor = the asker, the command = `void` with the request's reason and `approvedBy` = the manager, and the key = this message's key.
    - If that void fails, the status becomes `dropped` and the result is `{ ok: false, error: "ITEM_CHANGED" }`.
  - Every change returns `notices: [{ tags: ["managers", "waiter:<asker>"], message: void.request.changed }]` and writes an audit event: `void.requested`, `void.approved`, `void.declined`, `void.request_cancelled` or `void.request_dropped`. Each event carries `itemId` and `details: { requestId }` (and `reason` on requested).
- `waitingRequestsFor`: a manager gets every waiting request in the café; a waiter gets their own; a station gets none.

- [ ] **Step 1: Write the failing tests:**
  - `a waiter asks: managers and the asker are told, the kitchen is not; the item is unchanged`.
  - `a manager approves: the item is voided with the asker as actor and the manager as approvedBy; both are told "approved"`.
  - `a manager declines: nothing voided; both are told`.
  - `the asker cancels; another waiter cannot`.
  - `two managers decide at once: one void, the other REQUEST_DECIDED`.
  - `a waiter's connection sends void.decide: FORBIDDEN, nothing voided`.
  - `a manager who was offline gets the waiting request in reply to sync; a waiter gets only their own`.
  - `refusals: a manager asking, not your table, a sent (not accepted) item, no reason, a second request for the same item`.
  - `the same void.request sent twice (same key) makes one request`.
- [ ] **Step 2: Run** `test/voidRequests.test.ts`. Expected: FAIL (`INVALID_MESSAGE`).
- [ ] **Step 3: Implement.** Send `void.requests` right after `sync.result` for staff connections.
- [ ] **Step 4: Run** the new file, then the whole suite and typecheck. Expected: all pass.
- [ ] **Step 5: Commit** `feat(server): void requests approved on the manager's phone`.

### Task 2: Server, the PIN void is gone; requests drop when the item moves on

**Files:**
- Modify:
  - `server/src/cafe/CafeDO.ts`: remove `#hashStaffPin` and the typed-approval branch; `toRunnable` drops a waiting request after any item command that leaves the item outside accepted/ready.
  - `server/src/cafe/auth.ts`: `approveVoid` loses the `typed` branch.
  - `server/src/cafe/protocol.ts`: a void carrying `managerId`/`managerPin` still parses, but the PIN is ignored. Delete `ManagerApproval`.
  - `server/src/cafe/voidRequests.ts`: `dropWaitingRequest(sql, venueId, itemId, now): Notice[]`.
- Test: rewrite `server/test/voids.test.ts`. Keep "a manager signed in voids without approval" and the waiter without approval → `MANAGER_APPROVAL_REQUIRED`. Remove the PIN and lockout tests. Add the two below.

**Interfaces:**
- Consumes: Task 1's `voidRequests.ts`.
- Produces: `approveVoid(sql, { venueId, actorUserId }): VoidApproval`; its errors are now only `MANAGER_APPROVAL_REQUIRED`.

- [ ] **Step 1: Write the failing tests:**
  - `an old app's void with a manager PIN is refused (MANAGER_APPROVAL_REQUIRED) and nothing is voided`.
  - `a waiting request drops when the item is delivered, and when a manager voids it directly; both sides are told "dropped"; a later approve answers REQUEST_DECIDED`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Delete the PIN void path.
- [ ] **Step 4: Run** the whole suite and typecheck. Expected: all pass.
- [ ] **Step 5: Commit** `refactor(server): voids need a manager's approval, never a typed PIN`.

### Task 3: App, requests in the work session, commands and alerts

**Files:**
- Modify: `apps/tablet/lib/sync/commands.dart`:
  - `TableCommands.requestVoid(String itemId, {required String reason}): Future<ActionResult>` (it makes the `requestId`, a UUID v7 from `ids.dart`).
  - `cancelVoidRequest(String requestId)`.
  - `decideVoid(String requestId, {required bool approve})`.
  - Delete `voidItem`'s `approval` parameter and the `ManagerApproval` class.
- Create: `apps/tablet/lib/session/void_requests.dart`:
  - `class VoidRequest` (the wire fields).
  - `class VoidRequestBook`: `void apply(Map<String, dynamic> push)` (replace on `void.requests`; on `void.request.changed`, upsert while waiting, else remove), `Stream<List<VoidRequest>> get changes`, `List<VoidRequest> get waiting`.
- Modify: `apps/tablet/lib/session/work_session.dart`: `final voidRequests = VoidRequestBook()`, fed in `_onPush`.
- Modify: `apps/tablet/lib/session/providers.dart`: `voidRequestsProvider = StreamProvider<List<VoidRequest>>`.
- Modify: `apps/tablet/lib/alerts/waiter_alerts.dart`, on a live `void.request.changed`:
  - For the asker: approved → `alertVoidApproved(manager, what, table)` (info); declined → `alertVoidDeclined`; dropped → `alertVoidDropped`.
  - For a manager (not the asker): a new waiting request → `alertVoidRequested(waiter, what, table)` (soft).
  - The connect-time `void.requests` never rings.
- Test: `test/void_requests_test.dart` (the book), `test/commands_test.dart` (the three messages), and `test/alerts_test.dart` (the four alerts, and no ring for `void.requests`).

- [ ] **Step 1: Write the failing tests** (above).
- [ ] **Step 2: Run.** Expected: FAIL (compile).
- [ ] **Step 3: Implement.** Add the 4 alert texts to the 4 ARB files.
- [ ] **Step 4: Run** `flutter test` and `flutter analyze`. Expected: pass, no issues.
- [ ] **Step 5: Commit** `feat(app): void requests in the work session, with alerts`.

### Task 4: App screens

**Files:**
- Modify: `apps/tablet/lib/ui/void_dialog.dart`:
  - A waiter gets the reason box + **Ask a manager**, which sends `requestVoid`. On success the dialog closes and a snackbar says `voidRequestSent`.
  - A signed-in manager keeps the direct void (reason + **Void item**).
  - The PIN box and the manager picker are deleted.
- Modify: `apps/tablet/lib/ui/table_screen.dart`:
  - A line with a waiting request of mine shows `voidRequested` under it.
  - Its menu shows **Cancel void request** (`lineActionCancelVoidRequest`) instead of **Void…**.
- Create: `apps/tablet/lib/ui/approvals_screen.dart`:
  - The list of `voidRequestsProvider`. Each row: `approvalsVoidLine(table, waiter, what)`, the price, `approvalsReason(reason)`, and the buttons **Decline** (`Key('decline-<id>')`) and **Approve** (`Key('approve-<id>')`).
  - Errors use `errorText`.
  - Empty list: `approvalsEmpty`.
- Modify: `apps/tablet/lib/ui/floor_map_screen.dart`:
  - For managers: the menu item `floorApprovals(count)` (`Key('floor-approvals')`) and a badge with the count on the menu button when count > 0.
  - **Change my PIN** is hidden for managers.
- Modify: `apps/tablet/lib/texts.dart`: `VOID_REQUEST_EXISTS`, `REQUEST_DECIDED`, `REQUEST_NOT_FOUND`, `ITEM_CHANGED`, `MANAGER_VOIDS_DIRECTLY`. The ARB texts are listed below.
- Test: rewrite the void parts of `test/table_actions_test.dart` (or wherever `showVoidDialog` is tested); add `test/approvals_screen_test.dart`.

**Texts (en), each with a description, in am/om/ti too:**
- `voidAskManager` "Ask a manager"
- `voidRequestSent` "Sent to the managers. You can keep working."
- `voidRequested` "Void requested"
- `lineActionCancelVoidRequest` "Cancel void request"
- `approvalsTitle` "Approvals"
- `floorApprovals` "Approvals ({count})"
- `approvalsEmpty` "Nothing waiting for approval."
- `approvalsVoidLine` "{table} · {waiter} · {what}"
- `approvalsReason` "Reason: {reason}"
- `approvalsApprove` "Approve"
- `approvalsDecline` "Decline"
- Errors:
  - `errorVoidRequestExists` "A void request for this item is already waiting."
  - `errorRequestDecided` "Another manager already answered this."
  - `errorItemChanged` "The item changed, so nothing was voided."
  - `errorManagerVoidsDirectly` "Managers void directly."
- Alerts (Task 3):
  - `alertVoidRequested` "{waiter} asks to void {what} ({table})"
  - `alertVoidApproved` "{manager} approved: {what} voided ({table})"
  - `alertVoidDeclined` "{manager} declined voiding {what} ({table})"
  - `alertVoidDropped` "Void request ended: {what} ({table}) changed"
- Delete the texts only the PIN dialog used (check with `grep` that nothing else uses them).

- [ ] **Step 1: Write the failing tests:**
  - **Waiter:** the dialog has no PIN box and sends `void.request` with the reason. The line shows "Void requested", and the menu offers Cancel void request, which sends `void.request.cancel`.
  - **Manager:** the floor menu shows "Approvals (1)". The screen lists the request. Approve sends `void.decide approve: true`; Decline sends `approve: false`. A `REQUEST_DECIDED` answer shows the text. A manager's menu has no Change my PIN.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Run `flutter pub get`.
- [ ] **Step 4: Run** `flutter test` and `flutter analyze`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(app): ask a manager to void; the Approvals screen`.

### Task 5: Docs

- [ ] **Step 1: Write the docs:**
  - **D-101** in `docs/decisions.md`: void approvals (this design). It replaces D-57's typed-PIN case; D-58's shared lockout now concerns waiters' PINs only. Rejected: a PIN fallback; the password typed on the waiter's phone; requests as item events.
  - **CLAUDE.md:** the scope line "void with manager PIN" becomes "void approved by a manager on their own phone".
  - **`docs/phone-test.md`:** a new Part 9, in two variants:
    - **One phone:** as Hana, ask to void; sign out; sign in as Meron and see Approvals (1); Approve; sign in as Hana and see the item voided.
    - **Two phones:** Hana on one, Meron on the other; check the banner, Approve and Decline, Cancel, and that the kitchen sees nothing until approved.
  - **The translation review**, regenerated with `gen_review.py` (or the same layout).
- [ ] **Step 2: Run** the full server, app and dashboard suites. Commit `docs: void approvals (D-101, phone test Part 9)`.
