# Manager password sign-in (M2 rework) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Managers sign in on the phone with name + password and Management opens with no second prompt; waiters keep name + PIN; the manager PIN only approves voids.

**Architecture:** The right to manage belongs to the *session*: a new column `staff_sessions.method` (`'pin'` | `'password'`, migration 12). `POST /auth/password` creates a `'password'` session for an active manager; `POST /auth/pin` refuses managers (`USE_PASSWORD`). The `/app/admin/staff…` routes accept a live `'password'` session of an active manager. The M2 unlock route, the management token and the `X-Management-Token` header are removed (migration 11's table stays, unused: migrations are never edited, D-60).

**Tech Stack:** TypeScript Worker + Durable Object (vitest in workerd); Flutter + Riverpod.

**Spec:** `docs/superpowers/specs/2026-11-25-management-in-app-design.md`, changed by the owner's decision of 2026-11-29 (this conversation): "managers sign in with password" replaces "password once per sign-in" (D-100 is rewritten in Task 6).

## Global Constraints

- Password rule unchanged (D-99): `isValidPassword`, keyed hash `passwordHash`, own lockout `checkPassword` (5 wrong → 5 minutes).
- Waiter PIN sign-in unchanged. Manager PIN unchanged for void approval (D-57, D-58: its own lockout shared with void approvals).
- Hashing before the synchronous step; re-check after every `await` (D-37).
- Schema change only as a NEW migration 12 (D-60).
- App texts: en + am + om + ti ARB, no English literals in screens; new om/ti texts go to `docs/translation-review-om-ti.md`.
- Password fields: show/hide, `autocorrect: false`, `enableSuggestions: false`, `keyboardType: TextInputType.visiblePassword`; cleared after a refusal.
- Server tests: `node node_modules/vitest/vitest.mjs run --maxWorkers=1`, check **27+ files** ran.

## Review Focus

1. A manager PIN session that already exists from before migration 12 (method defaults to `'pin'`): it must NOT reach Management. Test in Task 3.
2. A manager whose PIN is temporary signs in with the password: the session must work (orders, Management). The temporary PIN blocks only `'pin'` sessions. Test in Task 1.
3. A manager deactivated while signed in with the password: the Staff routes and the socket stop. Test in Task 3.
4. Typing a waiter's id into the password route must not count against or lock anything. Test in Task 1.
5. An old app build sending `X-Management-Token`: the header is ignored; access depends only on the session. Covered by Task 3's tests (they send no token).

---

### Task 1: Server, password sign-in

**Files:**
- Modify: `server/src/cafe/migrations.ts` (append version 12)
- Modify: `server/src/cafe/auth.ts` (`findLiveSession`, new `insertSession`, `completeSignIn` uses it)
- Modify: `server/src/cafe/CafeDO.ts` (new `passwordSignIn`)
- Modify: `server/src/index.ts` (`POST /auth/password`)
- Test: `server/test/passwordSignIn.test.ts` (new)

**Interfaces:**
- Produces: migration 12 `ALTER TABLE staff_sessions ADD COLUMN method TEXT NOT NULL DEFAULT 'pin' CHECK (method IN ('pin', 'password'))`.
- Produces: `findLiveSession(...)` returns `{ userId; pinMustChange; method: "pin" | "password" } | null`, where `pinMustChange` is true only for a `'pin'` session.
- Produces: `insertSession(sql, { sessionHash, venueId, userId, deviceId, now, method }): number` (returns `expiresAt`) and the `auth.signed_in` event with `details: { deviceId, method }`.
- Produces: `CafeDO.passwordSignIn({ deviceToken, userId, password }): Promise<SignInResult | Fail<"NO_PASSWORD">>`. `mustChangePin` is always false.
- Produces: `POST /auth/password` body `{ userId, password }` → 200 `{ sessionToken, user, expiresAt, mustChangePin }`. 423 LOCKED with `retryAfterMs`; 403 NOT_A_WAITER_DEVICE; 409 NO_PASSWORD; 400 INVALID_REQUEST; else 401 (INVALID_CREDENTIALS, UNAUTHORIZED_DEVICE).

- [ ] **Step 1: Write the failing tests** in `passwordSignIn.test.ts` (a café, a manager with a password set by `installerResetPassword`, a paired waiter tablet):
  - `right password signs in` → 200; `user.role` is `"manager"`; the session works on `GET /lines`.
  - `wrong password` → 401 `INVALID_CREDENTIALS`. `5 wrong` → 423 `LOCKED` with `retryAfterMs > 0`, and the right one is refused while locked.
  - `no password yet` → 409 `NO_PASSWORD`, with nothing counted.
  - `a waiter's id` → 401 `INVALID_CREDENTIALS`; the waiter's PIN sign-in still works (nothing locked).
  - `a kitchen station` → 403 `NOT_A_WAITER_DEVICE`.
  - `temporary PIN` (the manager's PIN reset by the installer route or set as temporary) → the password session is accepted on `GET /lines` (no `PIN_CHANGE_REQUIRED`).
  - `the audit event` has `details.method === "password"`.
- [ ] **Step 2: Run** `node node_modules/vitest/vitest.mjs run --maxWorkers=1 test/passwordSignIn.test.ts`. Expected: FAIL (404 on `/auth/password`).
- [ ] **Step 3: Implement** the migration, `insertSession`, `findLiveSession`'s `method`, `passwordSignIn` (the shape of `unlockManagement`'s `who()` / hash / `who()` again / `checkPassword` sequence, without a session input) and the route.
- [ ] **Step 4: Run** the new file, then the whole suite. Expected: all pass; the file count is checked.
- [ ] **Step 5: Commit** `feat(server): managers sign in with their password (M2)`.

### Task 2: Server, PIN sign-in refuses managers

**Files:**
- Modify: `server/src/cafe/auth.ts` (`completeSignIn`; `SignInResult` gains `"USE_PASSWORD"`)
- Modify: `server/src/index.ts` (`/auth/pin`: `USE_PASSWORD` → 403)
- Modify: `server/test/helpers.ts` (`signedInWaiter(cafe, id, "manager")` sets the password `"test-pass-1!"` via `installerResetPassword` and uses `passwordSignIn`)
- Modify: `server/test/voids.test.ts:149`, `server/test/passwords.test.ts:95-108`, `server/test/auth.test.ts`
- Modify: `server/scripts/dev-phone-test.mjs`

**Interfaces:**
- Consumes: `passwordSignIn` (Task 1).
- Produces: `POST /auth/pin` for an active manager → 403 `{ error: "USE_PASSWORD" }`, checked before the PIN, with no failure counted. An inactive or unknown id still gets INVALID_CREDENTIALS.

- [ ] **Step 1: Write the failing test** in `auth.test.ts`: `a manager's PIN sign-in is refused with USE_PASSWORD and counts nothing`. Use the right PIN, then 6 wrong PINs → all `USE_PASSWORD`. Then the manager's PIN still approves a void (no `MANAGER_LOCKED`).
- [ ] **Step 2: Run** it. Expected: FAIL (`ok: true`).
- [ ] **Step 3: Implement** the check in `completeSignIn`. Update the helper. Update `voids.test.ts:149` (sign-in now gives `USE_PASSWORD`; the void lockout part of the test stays) and `passwords.test.ts:95-108` (the manager signs in with the password route instead).
- [ ] **Step 4: Update `dev-phone-test.mjs`.** For each manager (the first manager and Meron), set the dev password **`dev-pass-123!`** via `/installer/venues/:v/managers/password` on every run. Stop checking a manager's PIN by signing in. The summary prints `Meron: password dev-pass-123!, void PIN 246810 (or her own)`. `ensurePin` stays for waiters.
- [ ] **Step 5: Run** the whole suite and typecheck. Expected: all pass.
- [ ] **Step 6: Commit** `feat(server): managers can no longer sign in with their PIN (M2)`.

### Task 3: Server, Management by session (token removed)

**Files:**
- Modify: `server/src/cafe/management.ts` (keep only `findManagementActor(sql, { deviceId, sessionHash, now }): string | null`; delete `issueManagementToken`)
- Modify: `server/src/cafe/CafeDO.ts` (delete `unlockManagement`; `appStaff(auth: { deviceToken; sessionToken }, action)`)
- Modify: `server/src/index.ts` (delete `POST /app/admin/unlock`; `appStaff()` reads no token header)
- Test: rewrite the unlock and token parts of `server/test/management.test.ts`; keep the staff-route and installer-reset tests

**Interfaces:**
- Produces: `findManagementActor` returns the user id when there is a live session on this device, `method === "password"`, and an active manager; else null. Any failure on `/app/admin/staff…` → 401 `MANAGEMENT_LOCKED` (meaning "sign in with your password").

- [ ] **Step 1: Write the failing tests:**
  - `a password session lists, adds, resets and deactivates` (send no `X-Management-Token`).
  - `a waiter's session` → `MANAGEMENT_LOCKED`.
  - `a manager 'pin' session from before migration 12` (insert the row directly with `runInDurableObject`) → `MANAGEMENT_LOCKED`.
  - `after sign-out`, `after deactivation`, `after device revoke`, `another tablet with the same session token` → `MANAGEMENT_LOCKED`.
  - `POST /app/admin/unlock` → 404.
- [ ] **Step 2: Run** `test/management.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Delete the unlock code paths (only M2's, unpushed).
- [ ] **Step 4: Run** the whole suite and typecheck. Expected: all pass, and the file count is checked.
- [ ] **Step 5: Commit** `refactor(server): Management follows the password session, no unlock token (M2)`.

### Task 4: App, password sign-in for managers

**Files:**
- Modify: `apps/tablet/lib/api/api_client.dart` (new `passwordSignIn(deviceToken, userId, password): Future<SessionResult>` → `POST /auth/password`)
- Modify: `apps/tablet/lib/auth/auth_controller.dart` (new `signInWithPassword(userId, password)`; shares the error handling of `signIn`, then `_completeSignIn`)
- Modify: `apps/tablet/lib/ui/pin_screen.dart` (a manager's name → password box `Key('password')` + "Show password" checkbox; a waiter's name → the PIN box as today)
- Modify: `apps/tablet/lib/texts.dart` + 4 ARB files: `errorText` maps `USE_PASSWORD` → `errorUsePassword` ("Managers sign in with their password."), and `NO_PASSWORD` → `errorNoPasswordYet` ("You have no password yet. Ask the developer to set one."). Also `INVALID_CREDENTIALS` after a password → `errorWrongPassword`, and LOCKED → `errorPasswordLocked`.
- Test: `apps/tablet/test/auth_controller_test.dart`, `apps/tablet/test/screens_test.dart` (or a new `password_sign_in_test.dart`), `api_client_test.dart`

**Interfaces:**
- Produces: `AuthController.signInWithPassword(String userId, String password): Future<void>`. Its states are the same as `signIn` (`NeedsSignIn(error:)` / `SignedIn`).

- [ ] **Step 1: Write the failing tests:**
  - api: `passwordSignIn` posts `{userId, password}` to `/auth/password`.
  - controller: right password → `SignedIn`, session saved; `INVALID_CREDENTIALS` → `NeedsSignIn(error: 'INVALID_CREDENTIALS')`; `NO_PASSWORD` → `NeedsSignIn(error: 'NO_PASSWORD')`.
  - screen: tapping a manager shows `Key('password')` and no `Key('pin')`; tapping a waiter shows `Key('pin')`; the password text field has `autocorrect == false`, `enableSuggestions == false` and is obscured until "Show password" is ticked; after a refusal the field is empty.
- [ ] **Step 2: Run** `flutter test` on those files. Expected: FAIL.
- [ ] **Step 3: Implement**, add the ARB texts (en, am, om, ti), and run `flutter pub get`.
- [ ] **Step 4: Run** `flutter test` and `flutter analyze`. Expected: all pass, no issues.
- [ ] **Step 5: Commit** `feat(app): managers sign in with their password (M2)`.

### Task 5: App, Management opens directly

**Files:**
- Modify: `apps/tablet/lib/management/management_controller.dart`: no Locked/Unlocked state and no token. `managementProvider` becomes a `Provider<ManagementController>` with `staff()`, `addWaiter`, `resetPin`, `deactivate`. They return error codes as today; `MANAGEMENT_LOCKED` is passed up.
- Modify: `apps/tablet/lib/api/api_client.dart`: `ManagementKeys = ({String device, String session})`; delete `unlockManagement`, the `managementToken` parameter and the `X-Management-Token` header.
- Delete: `apps/tablet/lib/ui/management_unlock.dart` (M2's own code, never shipped). `openManagement` moves to `staff_screen.dart` and just pushes `StaffScreen`.
- Modify: `apps/tablet/lib/ui/floor_map_screen.dart` (import).
- Modify: ARB + `texts.dart`: delete `unlockTitle`, `unlockHelp` and `unlockButton`. Change `errorManagementLocked` to "Sign out and sign in again with your password."
- Test: rewrite `management_controller_test.dart` and `management_screen_test.dart` (no unlock dialog).

- [ ] **Step 1: Write the failing tests:**
  - A signed-in manager: menu → Management opens the Staff screen at once.
  - The calls send no `X-Management-Token`.
  - `MANAGEMENT_LOCKED` shows the new text.
  - Add, reset and deactivate work as before.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `flutter test` and `flutter analyze`. Expected: all pass (`arb_parity_test`, `no_literals_test`).
- [ ] **Step 5: Commit** `refactor(app): Management opens directly for a password sign-in (M2)`.

### Task 6: Docs

**Files:** `docs/decisions.md` (rewrite D-100), `docs/phone-test.md` (Part 8), `docs/translation-review-om-ti.md` (regenerate), `CLAUDE.md` (the auth line: "Managers sign in with a password; waiters with a PIN").

- [ ] **Step 1: Rewrite D-100:**
  - What: managers sign in with a password; the session method decides Management; PIN sign-in refuses managers; the manager PIN is for voids only. Migration 11's table is unused.
  - Why: one secret per sign-in, as in core banking. The PIN is typed in front of waiters, so it must never open Management.
  - Rejected: PIN-only (a waiter who learned the PIN gets Management); PIN + password once per sign-in (two secrets, the owner found it clunky).
- [ ] **Step 2: Rewrite Part 8:**
  - Before the steps: run `phone-test.cmd`, which sets the dev password `dev-pass-123!` for the managers.
  - 8.1: Hana has no Management. 8.2: tapping Meron shows the password box, not the PIN. 8.3: a wrong password. 8.4: the right one, then Management opens directly.
  - 8.5–8.8: add, reset and deactivate as before. 8.9: managers' rows have no actions. 8.10: a void still approved with Meron's PIN 246810.
- [ ] **Step 3: Run** the full server, app and dashboard suites. Commit `docs: managers sign in with their password (D-100, phone test Part 8)`.
