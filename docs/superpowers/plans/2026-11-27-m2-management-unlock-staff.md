# M2: Management Unlock and the Staff Screen in the App — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A signed-in manager opens **Management** in the app, types their password ONCE per sign-in (decided with the owner: option B), and until they sign out can manage staff: see everyone, add a waiter (temporary PIN), reset a waiter's PIN (temporary), deactivate a waiter.

**Architecture:** `POST /app/admin/unlock` checks the password (`checkPassword`, its own lockout) for the person of a live PIN session on a paired waiter device, and returns a random **management token** (only its hash stored, migration 11), bound to that session and device, valid as long as that session (until sign-out). `/app/admin/staff…` routes accept device token + PIN session + management token, and call the SAME café methods the dashboard uses (`adminListStaff`, `adminCreateStaff`, `adminDeactivateStaff`, `adminResetPin`), so permissions (`canManage`: waiters only) and audit are reused. The token is valid only while its session is live, so sign-out, deactivation and device revoke end it with no extra code. The app keeps the token in memory only.

**Tech Stack:** TypeScript (Workers, Durable Objects, vitest in workerd), Flutter (Riverpod, flutter_test).

**Spec:** `docs/superpowers/specs/2026-11-25-management-in-app-design.md` (5.2, 5.3; D-96)

## Global Constraints

- Speed: nothing on the ordering path, the local database or the WebSocket changes. Management is REST, online only, loaded on demand (D-96: REST is allowed for dashboard work).
- Waiters never see Management; the server refuses them anyway (`findAdmin`: active managers only).
- The password is checked only by the server (`checkPassword`, 5 wrong = 5 minutes, separate from the PIN). The app never stores the password or the token on disk.
- Password field in the app: show/hide toggle, like the dashboard (the user asked for it in M1b).
- Schema changes as a NEW migration (D-60). No new dependency.
- Every staff change is audited by the café methods already (`staff.created`, `staff.deactivated`, `staff.pin_reset`); an unlock is audited (`auth.management_unlocked`), never with the password.
- App texts in all four ARB files; am/om/ti are drafts; regenerate `docs/translation-review-om-ti.md`.
- Commit on the feature branch after tests pass; never push without the user's OK. Trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Server: `node node_modules/vitest/vitest.mjs run --maxWorkers=1` (check the file count: 26+ files), `npm run typecheck`. App: `flutter test`, `flutter analyze`.

## Review Focus

- A token stolen from one tablet and used on another device, or with another session: refused (Task 1 test).
- A manager signs out, or is deactivated, or their tablet is revoked, while unlocked: the next management call is refused (`MANAGEMENT_LOCKED` or session errors) (Task 2 test).
- A manager tries to reset or deactivate another manager from the app: 403 FORBIDDEN, as on the dashboard (Task 2 test).
- The manager's session ends (sign-out on another screen, deactivation, revoke) while a Staff form is half typed: the next action says management is locked, and the typed name stays (Task 5 test).
- A manager with no password yet opens Management: told to set one on the dashboard (`NO_PASSWORD`), never an endless password prompt (Task 4 test).

---

### Task 1: Server — unlock with the password; the management token

**Files:**
- Modify: `server/src/cafe/migrations.ts` (migration 11: `management_tokens`)
- Create: `server/src/cafe/management.ts` (`issueManagementToken`, `findManagementActor`)
- Modify: `server/src/cafe/CafeDO.ts` (`unlockManagement`; a private guard that resolves device + session + token to the manager's id)
- Modify: `server/src/index.ts` (`POST /app/admin/unlock`)
- Test: `server/test/management.test.ts` (new)

**Interfaces:**
- Produces:
  - Migration 11: `CREATE TABLE management_tokens (token_hash TEXT PRIMARY KEY, venue_id TEXT NOT NULL, user_id TEXT NOT NULL, device_id TEXT NOT NULL, session_hash TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL) STRICT`
  - The token expires with its session (`expires_at` = the session's `expires_at`); no separate timer.
  - `POST /app/admin/unlock` — headers `Authorization: Bearer <device>`, `X-Staff-Session`; body `{ password }` → `200 { managementToken, expiresAt }`. Errors: `401 UNAUTHORIZED_DEVICE`, `403 NOT_A_WAITER_DEVICE`, `401 SESSION_ENDED`, `401 PIN_CHANGE_REQUIRED`, `403 FORBIDDEN` (not a manager), `409 NO_PASSWORD`, `401 INVALID_CREDENTIALS`, `423 LOCKED` + `retryAfterMs`.
  - `findManagementActor(sql, { deviceId, sessionHash, tokenHash, now }): string | null` — the manager's user id when: the token row matches device AND session, is not expired, the session is live and not must-change (`findLiveSession`), and the person is an active manager (`findAdmin`).
  - Audit `auth.management_unlocked` (actor: the manager; details `{ deviceId }`).
- [ ] **Step 1: Failing tests:** unlock with the right password → 200 with a token and `expiresAt` = the session's expiry; wrong password → `INVALID_CREDENTIALS`, 5 wrong → `LOCKED` and the PIN sign-in still works; no password set → `NO_PASSWORD`; a waiter's session → `FORBIDDEN`; a must-change session → `PIN_CHANGE_REQUIRED`; the token is stored only as a hash (no row contains it); audited without the password.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** full suite (`--maxWorkers=1`, all files) + typecheck → pass. **Step 5: Commit** `feat(server): unlock management with the password; management token (M2)`

### Task 2: Server — staff management through the token

**Files:**
- Modify: `server/src/index.ts` (`GET /app/admin/staff`, `POST /app/admin/staff`, `POST /app/admin/staff/:id/deactivate`, `POST /app/admin/staff/:id/pin`)
- Modify: `server/src/cafe/CafeDO.ts` (`appAdmin(input: { deviceToken, sessionToken, managementToken }, action)`: resolves the actor with `findManagementActor`, then runs the existing `adminListStaff` / `adminCreateStaff` / `adminDeactivateStaff` / `adminResetPin`)
- Test: `server/test/management.test.ts`

**Interfaces:**
- Consumes: Task 1's guard.
- Produces: the four routes with header `X-Management-Token`; bodies and answers exactly as the dashboard's `/admin/api/staff…` (same JSON shapes and error codes); missing, wrong, expired or unbound token → `401 MANAGEMENT_LOCKED`.
- [ ] **Step 1: Failing tests:** list staff (no PIN data, includes `language`); add a waiter → 201, the PIN is temporary (`mustChangePin` at their sign-in), audited `staff.created` with the manager as actor; reset a waiter's PIN → temporary; deactivate a waiter → their session ends; another manager → 403 `FORBIDDEN` for reset and deactivate; role `manager` in create → 403; token on another device or another session → `MANAGEMENT_LOCKED`; expired token (by updating `expires_at` in SQL) → `MANAGEMENT_LOCKED`; after sign-out / deactivation of the manager / device revoke → refused.
- [ ] **Step 2–4** as above. **Step 5: Commit** `feat(server): manage staff from the app with the management token (M2)`

### Task 3: App — API and the management state

**Files:**
- Modify: `apps/tablet/lib/api/api_client.dart` (`unlockManagement`, `managementStaff`, `addWaiter`, `resetWaiterPin`, `deactivateStaff`; `_send` gains an optional `managementToken` header)
- Create: `apps/tablet/lib/management/management_controller.dart` (Riverpod notifier: `unlock(password)`, the token + expiry in memory, `staff()`, `addWaiter(name, pin)`, `resetPin(id, pin)`, `deactivate(id)`; `MANAGEMENT_LOCKED` or a passed expiry clears the token; signing out clears it)
- Test: `apps/tablet/test/management_controller_test.dart` (new), `apps/tablet/test/api_client_test.dart`

**Interfaces:**
- Produces: `class StaffEntry { id, name, role, active, language }`; `managementProvider` with state `Locked({String? error, Duration? retryAfter})` | `Unlocked(DateTime expiresAt)`; methods returning `String?` error codes (null = done).
- [ ] **Step 1: Failing tests:** unlock sends `{password}` with device + session headers and becomes `Unlocked`; a wrong password stays `Locked` with the code; `LOCKED` carries `retryAfter`; a `MANAGEMENT_LOCKED` answer to any action → `Locked`; after `expiresAt` the state is `Locked` without a server call; sign-out → `Locked`; actions send the three headers.
- [ ] **Step 2–4.** **Step 5: Commit** `feat(app): management API and state, token in memory only (M2)`

### Task 4: App — the Management entry and the password prompt

**Files:**
- Modify: `apps/tablet/lib/ui/floor_map_screen.dart` (menu ⋮: "Management", managers only)
- Create: `apps/tablet/lib/ui/management_unlock.dart` (password field with show/hide, Unlock; errors)
- Modify: the four ARB files, `apps/tablet/lib/texts.dart` (error codes), `docs/translation-review-om-ti.md`
- Test: `apps/tablet/test/management_screen_test.dart` (new)

**Texts (English; am/om/ti drafted):** `floorManagement` "Management", `unlockTitle` "Management", `unlockHelp` "Type your password once. Management stays open until you sign out.", `passwordLabel` "Password", `passwordShow` "Show password", `unlockButton` "Unlock", `errorNoPassword` "Set your password first: dashboard → Settings → Your password.", `errorManagementLocked` "Management locked again. Type your password.", `errorForbidden` "You don't have permission to do that.".

- [ ] **Step 1: Failing tests:** a waiter's menu has no "Management"; a manager's has it; it opens the password prompt; "Show password" reveals the text; a wrong password shows `errorInvalidCredentials` and clears the field; `NO_PASSWORD` shows `errorNoPassword`; the right one opens the Staff screen; once unlocked, opening Management again in the same sign-in → no prompt.
- [ ] **Step 2–4.** **Step 5: Commit** `feat(app): Management entry and password prompt (M2)`

### Task 5: App — the Staff screen

**Files:**
- Create: `apps/tablet/lib/ui/staff_screen.dart` (list: name, role, language or "café default", inactive greyed; "Add waiter" (name + temporary PIN 4–6 digits); per waiter: "Reset PIN" (new temporary PIN), "Deactivate" (confirm); managers have no actions)
- Modify: the four ARB files, `docs/translation-review-om-ti.md`
- Test: `apps/tablet/test/staff_screen_test.dart` (new)

**Texts:** `staffTitle` "Staff", `staffAddWaiter` "Add waiter", `staffName` "Name", `staffTemporaryPin` "Temporary PIN (4–6 digits)", `staffAdd` "Add", `staffAdded` "{name} was added. They choose their own PIN at their first sign-in.", `staffResetPin` "Reset PIN", `staffPinReset` "New temporary PIN for {name}.", `staffDeactivate` "Deactivate", `staffDeactivateConfirm` "Deactivate {name}? They are signed out at once.", `staffDeactivated` "{name} was deactivated.", `roleWaiter` "Waiter", `roleManager` "Manager", `staffInactive` "Inactive", `staffCafeDefault` "Café default".

- [ ] **Step 1: Failing tests:** the list shows names, roles, languages, inactive people greyed; managers have no Reset/Deactivate; Add waiter sends `{name, role: "waiter", pin}` and shows `staffAdded`, the PIN field is cleared; Reset PIN asks for a new PIN and shows `staffPinReset`; Deactivate asks to confirm, then shows `staffDeactivated`; `MANAGEMENT_LOCKED` during an action shows `errorManagementLocked` and the prompt, and the typed name stays; offline → `errorNeedsConnection`.
- [ ] **Step 2–4.** **Step 5: Commit** `feat(app): the Staff screen in Management (M2)`

### Task 6: Docs and phone test

**Files:**
- Modify: `docs/decisions.md` (D-100: management unlock as built — token bound to session + device, asked once per sign-in and valid until sign-out (the owner's choice: option B), memory only, ends with the session; same café methods as the dashboard)
- Modify: `docs/phone-test.md` (Part 8: Meron sets a password on the dashboard, opens Management on the phone, adds a waiter, resets a PIN, deactivates; Hana's menu has no Management)
- [ ] **Step 1: Check** `grep -c "^| D-100 " docs/decisions.md` → 1. **Step 2: Commit** `docs: management unlock (D-100); phone test Part 8 (M2)`
