import { DurableObject } from "cloudflare:workers";
import { isValidVenueId, makeDeviceToken, passwordHash, pinHash, randomSecret, sha256Hex } from "../auth/crypto";
import type { Actor } from "../domain/itemState";
import {
  approveVoid,
  changeOwnPin,
  completeSignIn,
  findLiveSession,
  insertSession,
  type ChangePinResult,
  findPairedDevice,
  isManagerHere,
  isValidPin,
  type SignInResult,
  type StaffRole,
} from "./auth";
import {
  audit,
  canManage,
  deviceVenue,
  fail,
  findAdmin,
  findStaff,
  listDevices,
  listStaff,
  normalizeEmail,
  type AdminActor,
  type AdminError,
  type AdminResult,
  type StaffRow,
} from "./admin";
import { actorFor, liveIdentityFromHeaders, recipientsFor, tagsFor, type ConnectionIdentity } from "./connection";
import {
  createCategory,
  createMenuItem,
  createTable,
  isStation,
  listCategories,
  listMenuItems,
  listTables,
  tabletMenu,
  tabletTables,
  updateCategory,
  updateMenuItem,
  updateTable,
} from "./menu";
import { EVENT_COLUMNS, insertEvent, rowToWireEvent, type EventRow, type Handled, type Notice } from "./events";
import { handleItemCommand, type ItemCommandInput, type ItemCommandResult } from "./items";
import { refreshTableStates, setSoldOut, soldOutNotice, tablesOfItems } from "./live";
import { createOption, createOptionGroup, listOptionGroups, updateOption, updateOptionGroup } from "./options";
import { closeSession, openSession, sendOrder } from "./orders";
import { mergeSession, moveSession, transferSession } from "./tableMoves";
import { waiterLines } from "./lines";
import { stationTickets } from "./tickets";
import { cafeLanguage, isLanguage, setStaffLanguage, type Language } from "./language";
import { findManagementActor, issueManagementToken } from "./management";
import { checkPassword, isValidPassword, setOwnPassword } from "./passwords";
import {
  isId,
  MAX_CATCH_UP_EVENTS,
  parseClientMessage,
  type ClientMessage,
  type ManagerApproval,
  type ServerMessage,
  type WireEvent,
} from "./protocol";
import { runMigrations } from "../storage/migrations";
import { CLEANUP_INTERVAL_MS, cleanupCafe } from "./cleanup";
import { CAFE_MIGRATIONS } from "./migrations";

export type { ItemCommandInput, ItemCommandResult } from "./items";
export type { SignInResult } from "./auth";

type Handler = (sql: SqlStorage, now: number) => Handled;

/** A command message, ready to run: its idempotency key, what makes it unique, and the handler. */
interface Runnable {
  key: string;
  fingerprintSource: unknown;
  handler: Handler;
}

/**
 * Stored on each socket (it survives hibernation). The hashes let every message re-check that the
 * device is still paired and the PIN session still live, so revoke and sign-out take effect at once.
 */
interface SocketAuth {
  identity: ConnectionIdentity;
  deviceTokenHash: string | null; // null only for the internal live view
  sessionHash: string | null; // set for waiters
}

/** WebSocket close code for "credentials no longer valid" (4000–4999 are for applications). */
const CLOSE_AUTH_ENDED = 4001;

type Fail<E extends string> = { ok: false; error: E };

/**
 * One instance per café. Holds the café's SQLite database and its tablets' WebSockets.
 *
 * Uses the WebSocket Hibernation API: the object may be evicted from memory between
 * messages while sockets stay open. So nothing about a connection is kept in a class
 * field; identity lives in the socket's attachment and routing in its tags.
 *
 * This class does transport, authentication, idempotency and pushing. The rules live in
 * items.ts (item commands), orders.ts (sessions and rounds) and auth.ts (PINs and sessions).
 */
export class CafeDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    runMigrations(ctx.storage, CAFE_MIGRATIONS);
    // Answered by the runtime without waking this object or counting as a request.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    // Make sure the daily cleanup is scheduled (D-61). Nothing else runs until this finishes.
    void ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + CLEANUP_INTERVAL_MS);
    });
  }

  /** Daily cleanup of technical rows; Cloudflare retries automatically if this throws. */
  async alarm(): Promise<void> {
    const now = Date.now();
    const removed = this.ctx.storage.transactionSync(() => cleanupCafe(this.ctx.storage.sql, now));
    console.log("cafe cleanup", removed);
    await this.ctx.storage.setAlarm(now + CLEANUP_INTERVAL_MS);
  }

  // ---------- RPC: item commands (internal callers and tests) ----------

  handleItemCommand(input: ItemCommandInput): ItemCommandResult {
    // Trusted internal callers only: here `approvedBy` is taken as given (tablets can't reach this).
    const handled = this.#run(
      input.venueId,
      input.idempotencyKey,
      itemFingerprint(input.itemId, input.command, input.actor, null),
      (sql, now) => handleItemCommand(sql, input, now),
    );
    // Item handlers and #run only ever produce item results or the shared errors.
    return handled.result as ItemCommandResult;
  }

  // ---------- RPC: setup (the dashboard will call these; internal only for now) ----------

  async createStaff(input: {
    venueId: string;
    id: string;
    name: string;
    role: StaffRole;
    pin: string;
    /** Dashboard login (managers). Registered in the Directory, unique in the whole system. */
    email?: string | null;
    /** Set by someone else (dashboard, installer): the person chooses their own at sign-in (M1a). */
    temporaryPin?: boolean;
  }): Promise<{ ok: true } | Fail<"INVALID_INPUT" | "INVALID_PIN" | "STAFF_EXISTS" | "EMAIL_TAKEN">> {
    const { venueId, id, name, role, pin } = input;
    if (!isValidVenueId(venueId) || !isId(id) || !isName(name) || !isRole(role)) {
      return { ok: false, error: "INVALID_INPUT" };
    }
    const email = input.email === undefined || input.email === null ? null : normalizeEmail(input.email);
    if (input.email !== undefined && input.email !== null && email === null) return { ok: false, error: "INVALID_INPUT" };
    if (!isValidPin(role, pin)) return { ok: false, error: "INVALID_PIN" };

    const salt = randomSecret(16);
    const hash = await pinHash(this.env.SERVER_SECRET, salt, pin);
    // Claim the email system-wide first; undone below if the staff row can't be created.
    if (email !== null && !(await this.#directory().registerDashboardUser(email, venueId, id)).ok) {
      return { ok: false, error: "EMAIL_TAKEN" };
    }

    // From here on synchronous: nothing can run between the check and the insert.
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM staff WHERE id = ?", id).toArray().length > 0) {
      if (email !== null) await this.#directory().unregisterDashboardUser(email, venueId, id);
      return { ok: false, error: "STAFF_EXISTS" };
    }
    sql.exec(
      "INSERT INTO staff (id, venue_id, name, role, pin_salt, pin_hash, email, pin_must_change) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      venueId,
      name,
      role,
      salt,
      hash,
      email,
      input.temporaryPin === true ? 1 : 0,
    );
    return { ok: true };
  }

  // ---------- RPC: installer and dashboard (called by the Worker after authentication) ----------

  /** Installer only (POST /installer/venues): name the café and create its first manager (D-97). */
  async bootstrapVenue(input: {
    venueId: string;
    name: string;
    manager: { id: string; name: string; email: string; pin: string };
  }): Promise<AdminResult> {
    if (!isName(input.name)) return fail("INVALID_INPUT");
    if (this.ctx.storage.sql.exec("SELECT 1 FROM venue").toArray().length > 0) return fail("VENUE_EXISTS");
    const created = await this.createStaff({ venueId: input.venueId, role: "manager", ...input.manager, temporaryPin: true });
    if (!created.ok) return fail(created.error === "STAFF_EXISTS" ? "INVALID_INPUT" : created.error);
    this.ctx.storage.sql.exec("INSERT INTO venue (id, name, created_at) VALUES (?, ?, ?)", input.venueId, input.name.trim(), Date.now());
    return { ok: true };
  }

  /**
   * Installer only (POST /installer/venues/:venueId/managers): the developer adds a manager (D-97).
   * The developer console (M4) replaces this. Audited with the installer as the actor.
   */
  async installerAddManager(input: { name: unknown; email: unknown; pin: unknown }): Promise<AdminResult<{ manager: { id: string } }>> {
    const venue = this.ctx.storage.sql.exec<{ id: string }>("SELECT id FROM venue").toArray()[0];
    if (venue === undefined) return fail("NOT_FOUND");
    const { name, email, pin } = input;
    if (typeof name !== "string" || typeof email !== "string" || typeof pin !== "string") return fail("INVALID_INPUT");
    const id = crypto.randomUUID();
    const created = await this.createStaff({ venueId: venue.id, id, name: name.trim(), role: "manager", pin, email, temporaryPin: true });
    if (!created.ok) return fail(created.error === "STAFF_EXISTS" ? "INVALID_INPUT" : created.error);
    insertEvent(this.ctx.storage.sql, { venueId: venue.id, type: "staff.created", actor: { kind: "installer" }, at: Date.now(), details: { staffId: id, role: "manager" } });
    return { ok: true, manager: { id } };
  }

  /**
   * Installer only: the developer sets a manager's password, found by exact name (M2; a forgotten
   * password otherwise has no way out until the developer console, M4). Clears a password lock.
   * Not yet forced to change: that comes with M4's in-app "choose your password".
   */
  async installerResetPassword(input: { name: unknown; password: unknown }): Promise<AdminResult> {
    const sql = this.ctx.storage.sql;
    const venue = sql.exec<{ id: string }>("SELECT id FROM venue").toArray()[0];
    if (venue === undefined) return fail("NOT_FOUND");
    const { name, password } = input;
    if (typeof name !== "string" || typeof password !== "string") return fail("INVALID_INPUT");
    const managers = () =>
      sql.exec<{ id: string }>("SELECT id FROM staff WHERE venue_id = ? AND active = 1 AND role = 'manager' AND name = ?", venue.id, name.trim()).toArray();
    const found = managers();
    if (found.length === 0) return fail("NOT_FOUND");
    if (found.length > 1) return fail("AMBIGUOUS_NAME");
    if (!isValidPassword(password)) return fail("INVALID_PASSWORD");
    const salt = randomSecret(16);
    const hash = await passwordHash(this.env.SERVER_SECRET, salt, password);

    // After the await, synchronous (D-37): the same one manager still.
    const again = managers();
    if (again.length !== 1 || again[0]!.id !== found[0]!.id) return fail("NOT_FOUND");
    sql.exec(
      "UPDATE staff SET password_salt = ?, password_hash = ?, failed_password_attempts = 0, password_locked_until = NULL WHERE id = ?",
      salt,
      hash,
      found[0]!.id,
    );
    insertEvent(sql, { venueId: venue.id, type: "auth.password_reset", actor: { kind: "installer" }, at: Date.now(), details: { staffId: found[0]!.id } });
    return { ok: true };
  }

  adminMe(actorId: string): AdminResult<{
    user: { id: string; name: string; role: string; email: string | null; hasPassword: boolean };
    venue: { id: string; name: string | null };
  }> {
    const sql = this.ctx.storage.sql;
    const actor = findAdmin(sql, actorId);
    if (actor === null) return fail("FORBIDDEN");
    const name = sql.exec<{ name: string }>("SELECT name FROM venue WHERE id = ?", actor.venue_id).toArray()[0]?.name ?? null;
    const hasPassword = sql.exec("SELECT 1 FROM staff WHERE id = ? AND password_hash IS NOT NULL", actor.id).toArray().length > 0;
    return { ok: true, user: { id: actor.id, name: actor.name, role: actor.role, email: actor.email, hasPassword }, venue: { id: actor.venue_id, name } };
  }

  /** A manager sets their first password or changes it, from the dashboard until M4 (M1b, D-99). */
  async adminSetOwnPassword(actorId: string, input: { currentPassword: unknown; newPassword: unknown }): Promise<AdminResult> {
    const sql = this.ctx.storage.sql;
    const { currentPassword, newPassword } = input;
    if (typeof newPassword !== "string" || (currentPassword !== undefined && typeof currentPassword !== "string")) return fail("INVALID_INPUT");
    const before = findAdmin(sql, actorId);
    if (before === null) return fail("FORBIDDEN");
    const salt = sql.exec<{ password_salt: string | null }>("SELECT password_salt FROM staff WHERE id = ?", before.id).one().password_salt;
    const newSalt = randomSecret(16);
    const [currentHash, newWithOldSalt, newHash] = await Promise.all([
      salt === null || currentPassword === undefined ? null : passwordHash(this.env.SERVER_SECRET, salt, currentPassword),
      salt === null ? null : passwordHash(this.env.SERVER_SECRET, salt, newPassword),
      passwordHash(this.env.SERVER_SECRET, newSalt, newPassword),
    ]);

    // After the awaits, everything below is synchronous (D-37): check again, then change.
    const actor = findAdmin(sql, actorId);
    if (actor === null) return fail("FORBIDDEN");
    const stillSalt = sql.exec<{ password_salt: string | null }>("SELECT password_salt FROM staff WHERE id = ?", actor.id).one().password_salt;
    if (stillSalt !== salt) return fail("INVALID_CREDENTIALS"); // changed meanwhile: try again
    const result = setOwnPassword(sql, {
      venueId: actor.venue_id,
      userId: actor.id,
      newPassword,
      currentHash,
      newWithOldSalt,
      newSalt,
      newHash,
      now: Date.now(),
    });
    return result.ok ? { ok: true } : result;
  }

  /** The café's name and language (F4c). A café made before the installer has no venue row: NOT_FOUND. */
  adminGetVenue(actorId: string): AdminResult<{ venue: { id: string; name: string; language: Language } }> {
    const actor = findAdmin(this.ctx.storage.sql, actorId);
    if (actor === null) return fail("FORBIDDEN");
    const row = this.ctx.storage.sql
      .exec<{ id: string; name: string; language: string }>("SELECT id, name, lang AS language FROM venue WHERE id = ?", actor.venue_id)
      .toArray()[0];
    if (row === undefined) return fail("NOT_FOUND");
    return { ok: true, venue: { id: row.id, name: row.name, language: isLanguage(row.language) ? row.language : "en" } };
  }

  /**
   * A manager sets the café's language (F4c). Tablets pick it up at their next /staff
   * download (start or reconnect); no live push for a setting changed a few times a year.
   */
  adminSetVenueLanguage(actorId: string, language: unknown): AdminResult<{ venue: { id: string; name: string; language: Language } }> {
    const sql = this.ctx.storage.sql;
    const actor = findAdmin(sql, actorId);
    if (actor === null) return fail("FORBIDDEN");
    if (!isLanguage(language)) return fail("INVALID_INPUT");
    const before = this.adminGetVenue(actorId);
    if (!before.ok) return before;
    if (before.venue.language !== language) {
      sql.exec("UPDATE venue SET lang = ? WHERE id = ?", language, actor.venue_id);
      audit(sql, actor, "venue.language_changed", { from: before.venue.language, to: language });
    }
    return { ok: true, venue: { ...before.venue, language } };
  }

  adminListStaff(actorId: string): AdminResult<{ staff: ReturnType<typeof listStaff> }> {
    const actor = findAdmin(this.ctx.storage.sql, actorId);
    return actor === null ? fail("FORBIDDEN") : { ok: true, staff: listStaff(this.ctx.storage.sql, actor.venue_id) };
  }

  async adminCreateStaff(
    actorId: string,
    input: { name: unknown; role: unknown; pin: unknown; email?: unknown },
  ): Promise<AdminResult<{ staff: { id: string; name: string; role: StaffRole; email: string | null; active: boolean } }>> {
    const actor = findAdmin(this.ctx.storage.sql, actorId);
    if (actor === null) return fail("FORBIDDEN");
    const { name, role, pin } = input;
    if (typeof name !== "string" || typeof pin !== "string" || !isRole(role)) return fail("INVALID_INPUT");
    if (input.email !== undefined && input.email !== null && typeof input.email !== "string") return fail("INVALID_INPUT");
    if (!canManage(actor.role, role)) return fail("FORBIDDEN");

    const id = crypto.randomUUID();
    const email = (input.email as string | null | undefined) ?? null;
    const created = await this.createStaff({ venueId: actor.venue_id, id, name: name.trim(), role, pin, email, temporaryPin: true });
    if (!created.ok) return fail(created.error === "STAFF_EXISTS" ? "INVALID_INPUT" : created.error);
    audit(this.ctx.storage.sql, actor, "staff.created", { staffId: id, role });
    const staffEmail = email === null ? null : normalizeEmail(email);
    return { ok: true, staff: { id, name: name.trim(), role, email: staffEmail, active: true } };
  }

  adminDeactivateStaff(actorId: string, targetId: string): AdminResult {
    const sql = this.ctx.storage.sql;
    const actor = findAdmin(sql, actorId);
    if (actor === null) return fail("FORBIDDEN");
    const target = findStaff(sql, actor.venue_id, targetId);
    if (target === null) return fail("NOT_FOUND");
    if (target.id === actor.id) return fail("CANNOT_DEACTIVATE_SELF");
    if (!canManage(actor.role, target.role)) return fail("FORBIDDEN");
    this.deactivateStaff(target.id);
    audit(sql, actor, "staff.deactivated", { staffId: target.id });
    return { ok: true };
  }

  /** New PIN, temporary (M1a); also clears a lockout (the usual reason for a reset). */
  async adminResetPin(actorId: string, targetId: string, pin: unknown): Promise<AdminResult> {
    const before = this.#manageableStaff(actorId, targetId);
    if (!before.ok) return before;
    if (typeof pin !== "string" || !isValidPin(before.target.role, pin)) return fail("INVALID_PIN");
    const salt = randomSecret(16);
    const hash = await pinHash(this.env.SERVER_SECRET, salt, pin);

    const after = this.#manageableStaff(actorId, targetId); // re-check after the await
    if (!after.ok) return after;
    this.ctx.storage.sql.exec(
      "UPDATE staff SET pin_salt = ?, pin_hash = ?, failed_pin_attempts = 0, locked_until = NULL, pin_must_change = 1 WHERE id = ?",
      salt,
      hash,
      targetId,
    );
    audit(this.ctx.storage.sql, after.actor, "staff.pin_reset", { staffId: targetId });
    return { ok: true };
  }

  adminListDevices(actorId: string): AdminResult<{ devices: ReturnType<typeof listDevices> }> {
    const actor = findAdmin(this.ctx.storage.sql, actorId);
    return actor === null ? fail("FORBIDDEN") : { ok: true, devices: listDevices(this.ctx.storage.sql, actor.venue_id) };
  }

  async adminCreateDevice(
    actorId: string,
    input: { name: unknown; kind: unknown; stationId: unknown },
  ): Promise<AdminResult<{ device: ReturnType<typeof listDevices>[number]; pairingCode: { code: string; expiresAt: number } }>> {
    const actor = findAdmin(this.ctx.storage.sql, actorId);
    if (actor === null) return fail("FORBIDDEN");
    const { name, kind, stationId } = input;
    // A kitchen/bar tablet must belong to one of the real stations (D-68).
    if (typeof name !== "string" || (kind !== "waiter" && kind !== "station") || (stationId !== null && !isStation(stationId))) {
      return fail("INVALID_INPUT");
    }
    const id = crypto.randomUUID();
    const created = this.createDevice({ venueId: actor.venue_id, id, name: name.trim(), kind, stationId });
    if (!created.ok) return fail("INVALID_INPUT");
    const code = await this.createPairingCode(id);
    if (!code.ok) return fail("NOT_FOUND"); // can't happen for a device created just above
    audit(this.ctx.storage.sql, actor, "device.created", { deviceId: id, kind, stationId });
    return {
      ok: true,
      device: { id, name: name.trim(), kind, stationId, status: "unpaired" },
      pairingCode: { code: code.code, expiresAt: code.expiresAt },
    };
  }

  async adminNewPairingCode(actorId: string, deviceId: string): Promise<AdminResult<{ code: string; expiresAt: number }>> {
    const actor = findAdmin(this.ctx.storage.sql, actorId);
    if (actor === null) return fail("FORBIDDEN");
    if (deviceVenue(this.ctx.storage.sql, deviceId) !== actor.venue_id) return fail("NOT_FOUND");
    const code = await this.createPairingCode(deviceId);
    if (!code.ok) return fail(code.error === "DEVICE_NOT_FOUND" ? "NOT_FOUND" : code.error);
    audit(this.ctx.storage.sql, actor, "device.pairing_code", { deviceId });
    return { ok: true, code: code.code, expiresAt: code.expiresAt };
  }

  adminRevokeDevice(actorId: string, deviceId: string): AdminResult {
    const sql = this.ctx.storage.sql;
    const actor = findAdmin(sql, actorId);
    if (actor === null) return fail("FORBIDDEN");
    if (deviceVenue(sql, deviceId) !== actor.venue_id) return fail("NOT_FOUND");
    this.revokeDevice(deviceId);
    audit(sql, actor, "device.revoked", { deviceId });
    return { ok: true };
  }

  // ---------- RPC: menu and tables (D1b) ----------

  adminListCategories(actorId: string) {
    return this.#asAdmin(actorId, (sql, actor) => listCategories(sql, actor));
  }
  adminCreateCategory(actorId: string, body: Record<string, unknown>) {
    return this.#asAdmin(actorId, (sql, actor) => createCategory(sql, actor, body));
  }
  adminUpdateCategory(actorId: string, id: string, body: Record<string, unknown>) {
    return this.#asAdmin(actorId, (sql, actor) => updateCategory(sql, actor, id, body));
  }
  adminListMenuItems(actorId: string) {
    return this.#asAdmin(actorId, (sql, actor) => listMenuItems(sql, actor));
  }
  adminCreateMenuItem(actorId: string, body: Record<string, unknown>) {
    return this.#asAdmin(actorId, (sql, actor) => createMenuItem(sql, actor, body));
  }
  adminUpdateMenuItem(actorId: string, id: string, body: Record<string, unknown>) {
    const before = this.ctx.storage.sql.exec<{ sold_out: number }>("SELECT sold_out FROM menu_items WHERE id = ?", id).toArray()[0];
    const result = this.#asAdmin(actorId, (sql, actor) => updateMenuItem(sql, actor, id, body));
    // A manager's sold-out change reaches waiters like a kitchen tap (3b).
    if (result.ok && before !== undefined && result.item.soldOut !== (before.sold_out === 1)) {
      this.#pushNotices([soldOutNotice(id, result.item.soldOut, result.item.stationId)]);
    }
    return result;
  }
  adminListTables(actorId: string) {
    return this.#asAdmin(actorId, (sql, actor) => listTables(sql, actor));
  }
  adminCreateTable(actorId: string, body: Record<string, unknown>) {
    return this.#asAdmin(actorId, (sql, actor) => createTable(sql, actor, body));
  }
  adminUpdateTable(actorId: string, id: string, body: Record<string, unknown>) {
    return this.#asAdmin(actorId, (sql, actor) => updateTable(sql, actor, id, body));
  }

  adminListOptionGroups(actorId: string) {
    return this.#asAdmin(actorId, (sql, actor) => listOptionGroups(sql, actor));
  }
  adminCreateOptionGroup(actorId: string, body: Record<string, unknown>) {
    return this.#asAdmin(actorId, (sql, actor) => createOptionGroup(sql, actor, body));
  }
  adminUpdateOptionGroup(actorId: string, id: string, body: Record<string, unknown>) {
    return this.#asAdmin(actorId, (sql, actor) => updateOptionGroup(sql, actor, id, body));
  }
  adminCreateOption(actorId: string, groupId: string, body: Record<string, unknown>) {
    return this.#asAdmin(actorId, (sql, actor) => createOption(sql, actor, groupId, body));
  }
  adminUpdateOption(actorId: string, id: string, body: Record<string, unknown>) {
    return this.#asAdmin(actorId, (sql, actor) => updateOption(sql, actor, id, body));
  }

  /** GET /menu for a paired tablet (any kind). */
  async tabletMenu(deviceToken: string): Promise<({ ok: true } & ReturnType<typeof tabletMenu>) | Fail<"UNAUTHORIZED_DEVICE">> {
    const device = findPairedDevice(this.ctx.storage.sql, await sha256Hex(deviceToken));
    return device === null ? { ok: false, error: "UNAUTHORIZED_DEVICE" } : { ok: true, ...tabletMenu(this.ctx.storage.sql, device.venue_id) };
  }

  /** GET /tables for a paired tablet (any kind). */
  async tabletTables(deviceToken: string): Promise<{ ok: true; tables: ReturnType<typeof tabletTables> } | Fail<"UNAUTHORIZED_DEVICE">> {
    const device = findPairedDevice(this.ctx.storage.sql, await sha256Hex(deviceToken));
    return device === null ? { ok: false, error: "UNAUTHORIZED_DEVICE" } : { ok: true, tables: tabletTables(this.ctx.storage.sql, device.venue_id) };
  }

  /** GET /tickets for a kitchen or bar tablet: its open rounds, when catch-up is too long (F3a fix). */
  async tabletTickets(
    deviceToken: string,
  ): Promise<({ ok: true } & ReturnType<typeof stationTickets>) | Fail<"UNAUTHORIZED_DEVICE" | "NOT_A_STATION_DEVICE">> {
    const device = findPairedDevice(this.ctx.storage.sql, await sha256Hex(deviceToken));
    if (device === null) return { ok: false, error: "UNAUTHORIZED_DEVICE" };
    if (device.kind !== "station" || device.station_id === null) return { ok: false, error: "NOT_A_STATION_DEVICE" };
    return { ok: true, ...stationTickets(this.ctx.storage.sql, device.venue_id, device.station_id) };
  }

  /** GET /lines: the signed-in waiter's open tables, for a waiter tablet that must reload. */
  async tabletLines(
    deviceToken: string,
    sessionToken: string,
  ): Promise<
    ({ ok: true } & ReturnType<typeof waiterLines>) | Fail<"UNAUTHORIZED_DEVICE" | "NOT_A_WAITER_DEVICE" | "SESSION_ENDED" | "PIN_CHANGE_REQUIRED">
  > {
    const deviceTokenHash = await sha256Hex(deviceToken);
    const sessionHash = await sha256Hex(sessionToken);
    // After the awaits, everything below is synchronous.
    const sql = this.ctx.storage.sql;
    const device = findPairedDevice(sql, deviceTokenHash);
    if (device === null) return { ok: false, error: "UNAUTHORIZED_DEVICE" };
    if (device.kind !== "waiter") return { ok: false, error: "NOT_A_WAITER_DEVICE" };
    const session = findLiveSession(sql, sessionHash, device.id, Date.now());
    if (session === null) return { ok: false, error: "SESSION_ENDED" };
    if (session.pinMustChange) return { ok: false, error: "PIN_CHANGE_REQUIRED" }; // M1a
    const everyTable = isManagerHere(sql, device.venue_id, session.userId); // D-78
    return { ok: true, ...waiterLines(sql, device.venue_id, everyTable ? null : session.userId) };
  }

  /** Run a dashboard action as `actorId`, who must be an active manager here. One synchronous step. */
  #asAdmin<T extends object>(actorId: string, action: (sql: SqlStorage, actor: AdminActor) => AdminResult<T>): AdminResult<T> {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const actor = findAdmin(sql, actorId);
      return actor === null ? fail("FORBIDDEN") : action(sql, actor);
    });
  }

  /** The newest audit-log entries (dashboard history; also used by tests). */
  /** `details` stays JSON text: an `unknown` field can't be typed as serializable for RPC. */
  auditLog(limit: number): Array<{ seq: number; type: string; actor: Actor; at: number; details: string | null }> {
    return this.ctx.storage.sql
      .exec<{ seq: number; type: string; actor: string; at: number; details: string | null }>(
        "SELECT seq, type, actor, at, details FROM order_events ORDER BY seq DESC LIMIT ?",
        Math.min(Math.max(1, Math.floor(limit)), 500),
      )
      .toArray()
      .map((e) => ({ seq: e.seq, type: e.type, actor: JSON.parse(e.actor) as Actor, at: e.at, details: e.details }));
  }

  #manageableStaff(actorId: string, targetId: string): { ok: true; actor: AdminActor; target: StaffRow } | { ok: false; error: AdminError } {
    const sql = this.ctx.storage.sql;
    const actor = findAdmin(sql, actorId);
    if (actor === null) return fail("FORBIDDEN");
    const target = findStaff(sql, actor.venue_id, targetId);
    if (target === null) return fail("NOT_FOUND");
    if (!canManage(actor.role, target.role)) return fail("FORBIDDEN");
    return { ok: true, actor, target };
  }

  #directory() {
    return this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory"));
  }

  /** A-04: deactivate at once. Ends all their PIN sessions and closes their sockets. */
  deactivateStaff(userId: string): { ok: true } | Fail<"STAFF_NOT_FOUND"> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const changed = sql.exec("UPDATE staff SET active = 0 WHERE id = ?", userId).rowsWritten;
    if (changed === 0) return { ok: false, error: "STAFF_NOT_FOUND" };
    sql.exec("UPDATE staff_sessions SET ended_at = ? WHERE user_id = ? AND ended_at IS NULL", now, userId);
    this.#closeSockets(`waiter:${userId}`);
    return { ok: true };
  }

  createDevice(input: {
    venueId: string;
    id: string;
    name: string;
    kind: "waiter" | "station";
    stationId: string | null;
  }): { ok: true } | Fail<"INVALID_INPUT" | "DEVICE_EXISTS"> {
    const { venueId, id, name, kind, stationId } = input;
    const stationOk = kind === "station" ? isId(stationId) : kind === "waiter" && stationId === null;
    if (!isValidVenueId(venueId) || !isId(id) || !isName(name) || !stationOk) return { ok: false, error: "INVALID_INPUT" };
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM devices WHERE id = ?", id).toArray().length > 0) return { ok: false, error: "DEVICE_EXISTS" };
    sql.exec("INSERT INTO devices (id, venue_id, name, kind, station_id) VALUES (?, ?, ?, ?, ?)", id, venueId, name, kind, stationId);
    return { ok: true };
  }

  /** A one-time 6-digit code the tablet enters to pair (D-14). */
  async createPairingCode(
    deviceId: string,
  ): Promise<{ ok: true; code: string; expiresAt: number } | Fail<"DEVICE_NOT_FOUND" | "ALREADY_PAIRED" | "DEVICE_REVOKED">> {
    const device = this.#unpairedDevice(deviceId);
    if (!device.ok) return device;
    return { ok: true, ...(await this.#directory().createPairingCode(device.venueId, deviceId)) };
  }

  /** Called after the Directory accepted a pairing code: issue the device token. */
  async completePairing(deviceId: string): Promise<
    | { ok: true; token: string; device: { id: string; name: string; kind: "waiter" | "station"; stationId: string | null } }
    | Fail<"DEVICE_NOT_FOUND" | "ALREADY_PAIRED" | "DEVICE_REVOKED">
  > {
    const before = this.#unpairedDevice(deviceId);
    if (!before.ok) return before;
    const token = await makeDeviceToken(this.env.SERVER_SECRET, before.venueId);
    const tokenHash = await sha256Hex(token);

    // Check again after the awaits: another call may have paired or revoked it meanwhile.
    const device = this.#unpairedDevice(deviceId);
    if (!device.ok) return device;
    this.ctx.storage.sql.exec("UPDATE devices SET token_hash = ?, paired_at = ? WHERE id = ?", tokenHash, Date.now(), deviceId);
    const row = this.ctx.storage.sql
      .exec<{ name: string; kind: "waiter" | "station"; station_id: string | null }>(
        "SELECT name, kind, station_id FROM devices WHERE id = ?",
        deviceId,
      )
      .one();
    return { ok: true, token, device: { id: deviceId, name: row.name, kind: row.kind, stationId: row.station_id } };
  }

  /** D-13: the token stops working at once; open sockets are closed and PIN sessions ended. */
  revokeDevice(deviceId: string): { ok: true } | Fail<"DEVICE_NOT_FOUND"> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const changed = sql
      .exec("UPDATE devices SET revoked_at = ?, token_hash = NULL WHERE id = ? AND revoked_at IS NULL", now, deviceId)
      .rowsWritten;
    if (changed === 0 && sql.exec("SELECT 1 FROM devices WHERE id = ?", deviceId).toArray().length === 0) {
      return { ok: false, error: "DEVICE_NOT_FOUND" };
    }
    sql.exec("UPDATE staff_sessions SET ended_at = ? WHERE device_id = ? AND ended_at IS NULL", now, deviceId);
    this.#closeSockets(`device:${deviceId}`);
    return { ok: true };
  }

  // ---------- RPC: called by the public Worker ----------

  /** The sign-in screen's list of names (active staff only, no PIN data). */
  async listStaff(
    deviceToken: string,
  ): Promise<{ ok: true; staff: Array<{ id: string; name: string; role: StaffRole; language: Language | null }>; language: Language } | Fail<"UNAUTHORIZED_DEVICE">> {
    const device = findPairedDevice(this.ctx.storage.sql, await sha256Hex(deviceToken));
    if (device === null) return { ok: false, error: "UNAUTHORIZED_DEVICE" };
    const staff = this.ctx.storage.sql
      .exec<{ id: string; name: string; role: StaffRole; language: Language | null }>(
        "SELECT id, name, role, lang AS language FROM staff WHERE venue_id = ? AND active = 1 ORDER BY name",
        device.venue_id,
      )
      .toArray();
    // The café's language travels with the names: the PIN screen shows it (F4b).
    return { ok: true, staff, language: cafeLanguage(this.ctx.storage.sql, device.venue_id) };
  }

  /**
   * PIN sign-in (D-10, D-11). All hashing happens first; then one synchronous step checks the
   * lockout, compares, and updates the counters, so parallel guesses are all counted.
   */
  async signIn(input: { deviceToken: string; userId: string; pin: string }): Promise<SignInResult> {
    const sql = this.ctx.storage.sql;
    const deviceTokenHash = await sha256Hex(input.deviceToken);
    const deviceBefore = findPairedDevice(sql, deviceTokenHash);
    if (deviceBefore === null) return { ok: false, error: "UNAUTHORIZED_DEVICE" };
    if (deviceBefore.kind !== "waiter") return { ok: false, error: "NOT_A_WAITER_DEVICE" };

    const salt = sql
      .exec<{ pin_salt: string }>("SELECT pin_salt FROM staff WHERE id = ? AND venue_id = ?", input.userId, deviceBefore.venue_id)
      .toArray()[0]?.pin_salt;
    const computedHash = salt === undefined ? null : await pinHash(this.env.SERVER_SECRET, salt, input.pin);
    const sessionToken = randomSecret();
    const sessionHash = await sha256Hex(sessionToken);

    return this.ctx.storage.transactionSync((): SignInResult => {
      const device = findPairedDevice(sql, deviceTokenHash); // may have been revoked during the awaits
      if (device === null) return { ok: false, error: "UNAUTHORIZED_DEVICE" };
      return completeSignIn(sql, { device, userId: input.userId, computedHash, sessionToken, sessionHash, now: Date.now() });
    });
  }

  /**
   * A manager signs in on a phone with their password (M2 rework, D-100). Only active managers who
   * have a password; anyone else gets INVALID_CREDENTIALS without a failure counted. The session is
   * a 'password' session: that is what opens Management, and a temporary PIN never holds it back.
   */
  async passwordSignIn(input: { deviceToken: string; userId: string; password: string }): Promise<SignInResult | Fail<"NO_PASSWORD">> {
    const sql = this.ctx.storage.sql;
    const deviceTokenHash = await sha256Hex(input.deviceToken);
    // Who is signing in, checked again after the awaits (D-37).
    const who = () => {
      const device = findPairedDevice(sql, deviceTokenHash);
      if (device === null) return { ok: false as const, error: "UNAUTHORIZED_DEVICE" as const };
      if (device.kind !== "waiter") return { ok: false as const, error: "NOT_A_WAITER_DEVICE" as const };
      const manager = sql
        .exec<{ id: string; name: string; language: Language | null; password_salt: string | null }>(
          "SELECT id, name, lang AS language, password_salt FROM staff WHERE id = ? AND venue_id = ? AND active = 1 AND role = 'manager'",
          input.userId,
          device.venue_id,
        )
        .toArray()[0];
      if (manager === undefined) return { ok: false as const, error: "INVALID_CREDENTIALS" as const };
      if (manager.password_salt === null) return { ok: false as const, error: "NO_PASSWORD" as const };
      return { ok: true as const, device, manager, salt: manager.password_salt };
    };
    const before = who();
    if (!before.ok) return before;
    const sessionToken = randomSecret();
    const [computedHash, sessionHash] = await Promise.all([passwordHash(this.env.SERVER_SECRET, before.salt, input.password), sha256Hex(sessionToken)]);

    const after = who();
    if (!after.ok) return after;
    if (after.salt !== before.salt) return { ok: false, error: "INVALID_CREDENTIALS" }; // the password changed meanwhile
    const now = Date.now();
    const check = checkPassword(sql, { venueId: after.device.venue_id, userId: after.manager.id, computedHash, now });
    if (!check.ok) return check.error === "LOCKED" ? check : { ok: false, error: "INVALID_CREDENTIALS" };
    const expiresAt = insertSession(sql, { sessionHash, venueId: after.device.venue_id, userId: after.manager.id, deviceId: after.device.id, now, method: "password" });
    const { id, name, language } = after.manager;
    return { ok: true, sessionToken, user: { id, name, role: "manager", language }, expiresAt, mustChangePin: false };
  }

  /**
   * A signed-in manager unlocks Management in the app with their password, once per sign-in (M2,
   * D-100). The token is valid as long as the PIN session (until sign-out).
   */
  async unlockManagement(input: {
    deviceToken: string;
    sessionToken: string;
    password: string;
  }): Promise<
    | { ok: true; managementToken: string; expiresAt: number }
    | Fail<"UNAUTHORIZED_DEVICE" | "NOT_A_WAITER_DEVICE" | "SESSION_ENDED" | "PIN_CHANGE_REQUIRED" | "FORBIDDEN" | "NO_PASSWORD" | "INVALID_CREDENTIALS">
    | { ok: false; error: "LOCKED"; retryAfterMs: number }
  > {
    const deviceTokenHash = await sha256Hex(input.deviceToken);
    const sessionHash = await sha256Hex(input.sessionToken);
    const sql = this.ctx.storage.sql;
    // Who is asking, checked in order; run again after the awaits below (D-37).
    const who = () => {
      const device = findPairedDevice(sql, deviceTokenHash);
      if (device === null) return { ok: false as const, error: "UNAUTHORIZED_DEVICE" as const };
      if (device.kind !== "waiter") return { ok: false as const, error: "NOT_A_WAITER_DEVICE" as const };
      const session = findLiveSession(sql, sessionHash, device.id, Date.now());
      if (session === null) return { ok: false as const, error: "SESSION_ENDED" as const };
      if (session.pinMustChange) return { ok: false as const, error: "PIN_CHANGE_REQUIRED" as const };
      if (findAdmin(sql, session.userId) === null) return { ok: false as const, error: "FORBIDDEN" as const };
      const salt = sql.exec<{ password_salt: string | null }>("SELECT password_salt FROM staff WHERE id = ?", session.userId).one().password_salt;
      if (salt === null) return { ok: false as const, error: "NO_PASSWORD" as const };
      return { ok: true as const, device, userId: session.userId, salt };
    };
    const before = who();
    if (!before.ok) return before;
    const managementToken = randomSecret();
    const [computedHash, tokenHash] = await Promise.all([
      passwordHash(this.env.SERVER_SECRET, before.salt, input.password),
      sha256Hex(managementToken),
    ]);

    const after = who();
    if (!after.ok) return after;
    if (after.userId !== before.userId || after.salt !== before.salt) return { ok: false, error: "INVALID_CREDENTIALS" }; // changed meanwhile
    const now = Date.now();
    const check = checkPassword(sql, { venueId: after.device.venue_id, userId: after.userId, computedHash, now });
    if (!check.ok) return check.error === "LOCKED" ? check : { ok: false, error: "INVALID_CREDENTIALS" };
    const expiresAt = sql.exec<{ expires_at: number }>("SELECT expires_at FROM staff_sessions WHERE token_hash = ?", sessionHash).one().expires_at;
    issueManagementToken(sql, { tokenHash, venueId: after.device.venue_id, userId: after.userId, deviceId: after.device.id, sessionHash, now, expiresAt });
    insertEvent(sql, {
      venueId: after.device.venue_id,
      type: "auth.management_unlocked",
      actor: { kind: "staff", userId: after.userId },
      at: now,
      details: { deviceId: after.device.id },
    });
    return { ok: true, managementToken, expiresAt };
  }

  /**
   * Staff management from the app (M2, D-100): the same café methods as the dashboard, run as the
   * manager the management token stands for. Any problem with the token, the session or the tablet
   * is MANAGEMENT_LOCKED (the app asks for the password again).
   */
  async appStaff(
    auth: { deviceToken: string; sessionToken: string; managementToken: string },
    action:
      | { kind: "list" }
      | { kind: "create"; body: Record<string, unknown> }
      | { kind: "deactivate"; staffId: string }
      | { kind: "pin"; staffId: string; pin: unknown },
  ): Promise<AdminResult<object> | { ok: false; error: "MANAGEMENT_LOCKED" }> {
    const [deviceTokenHash, sessionHash, tokenHash] = await Promise.all([
      sha256Hex(auth.deviceToken),
      sha256Hex(auth.sessionToken),
      sha256Hex(auth.managementToken),
    ]);
    const sql = this.ctx.storage.sql;
    const device = findPairedDevice(sql, deviceTokenHash);
    const actor = device === null ? null : findManagementActor(sql, { deviceId: device.id, sessionHash, tokenHash, now: Date.now() });
    if (actor === null) return { ok: false, error: "MANAGEMENT_LOCKED" };
    switch (action.kind) {
      case "list":
        return this.adminListStaff(actor);
      case "create": {
        const b = action.body;
        return this.adminCreateStaff(actor, { name: b.name, role: b.role, pin: b.pin, email: b.email ?? null });
      }
      case "deactivate":
        return this.adminDeactivateStaff(actor, action.staffId);
      case "pin":
        return this.adminResetPin(actor, action.staffId, action.pin);
    }
  }

  /** A signed-in person changes their own PIN (M1a): also the way out of a temporary one. */
  async changePin(input: {
    deviceToken: string;
    sessionToken: string;
    currentPin: string;
    newPin: string;
  }): Promise<ChangePinResult | Fail<"UNAUTHORIZED_DEVICE" | "NOT_A_WAITER_DEVICE" | "SESSION_ENDED">> {
    const deviceTokenHash = await sha256Hex(input.deviceToken);
    const sessionHash = await sha256Hex(input.sessionToken);
    const sql = this.ctx.storage.sql;
    const live = () => {
      const device = findPairedDevice(sql, deviceTokenHash);
      if (device === null) return { ok: false as const, error: "UNAUTHORIZED_DEVICE" as const };
      if (device.kind !== "waiter") return { ok: false as const, error: "NOT_A_WAITER_DEVICE" as const };
      const session = findLiveSession(sql, sessionHash, device.id, Date.now());
      if (session === null) return { ok: false as const, error: "SESSION_ENDED" as const };
      return { ok: true as const, device, userId: session.userId };
    };
    const before = live();
    if (!before.ok) return before;
    const salt = sql.exec<{ pin_salt: string }>("SELECT pin_salt FROM staff WHERE id = ?", before.userId).toArray()[0]?.pin_salt;
    const newSalt = randomSecret(16);
    const [currentHash, newWithOldSalt, newHash] = await Promise.all([
      salt === undefined ? null : pinHash(this.env.SERVER_SECRET, salt, input.currentPin),
      salt === undefined ? null : pinHash(this.env.SERVER_SECRET, salt, input.newPin),
      pinHash(this.env.SERVER_SECRET, newSalt, input.newPin),
    ]);

    // After the awaits, everything below is synchronous (D-37): check again, then change.
    const after = live();
    if (!after.ok) return after;
    if (after.userId !== before.userId) return { ok: false, error: "SESSION_ENDED" };
    const stillSalt = sql.exec<{ pin_salt: string }>("SELECT pin_salt FROM staff WHERE id = ?", after.userId).toArray()[0]?.pin_salt;
    if (stillSalt !== salt) return { ok: false, error: "INVALID_CREDENTIALS" }; // changed meanwhile: try again
    return changeOwnPin(sql, {
      venueId: after.device.venue_id,
      userId: after.userId,
      deviceId: after.device.id,
      newPin: input.newPin,
      currentHash,
      newWithOldSalt,
      newSalt,
      newHash,
      now: Date.now(),
    });
  }

  async signOut(input: { deviceToken: string; sessionToken: string }): Promise<{ ok: true } | Fail<"UNAUTHORIZED_DEVICE">> {
    const deviceTokenHash = await sha256Hex(input.deviceToken);
    const sessionHash = await sha256Hex(input.sessionToken);
    const device = findPairedDevice(this.ctx.storage.sql, deviceTokenHash);
    if (device === null) return { ok: false, error: "UNAUTHORIZED_DEVICE" };
    this.ctx.storage.sql.exec(
      "UPDATE staff_sessions SET ended_at = ? WHERE token_hash = ? AND device_id = ? AND ended_at IS NULL",
      Date.now(),
      sessionHash,
      device.id,
    );
    this.#closeSockets(`device:${device.id}`);
    return { ok: true };
  }

  // ---------- WebSocket transport ----------

  /** WebSocket upgrade. Tablets authenticate with a device token (+ PIN session for waiters). */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const auth = await this.#authenticate(request.headers);
    if (auth === "PIN_CHANGE_REQUIRED") return Response.json({ error: auth }, { status: 401 }); // M1a
    if (auth === null) return new Response("Unauthorized", { status: 401 });

    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, tagsFor(auth.identity));
    server.serializeAttachment(auth);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const auth = ws.deserializeAttachment() as SocketAuth;
    // Revoke, deactivate, sign-out and expiry take effect on the very next message.
    if (!this.#stillAuthorized(auth)) {
      send(ws, { type: "error", error: "SESSION_ENDED" });
      ws.close(CLOSE_AUTH_ENDED, "session ended");
      return;
    }
    const identity = auth.identity;
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) return send(ws, { type: "error", error: parsed.error });
    const message = parsed.message;

    if (message.type === "sync") return send(ws, this.#catchUp(identity, message.since));

    // A typed manager PIN is hashed BEFORE the transaction (hashing is async, D-55);
    // the lockout check and comparison then happen inside it, together with the void.
    let typed: TypedApproval | null = null;
    if (message.type === "item.command" && message.approval !== null) {
      typed = { managerId: message.approval.managerId, computedHash: await this.#hashStaffPin(identity.venueId, message.approval) };
      // The await let other messages run: make sure this socket is still allowed.
      if (!this.#stillAuthorized(auth)) {
        send(ws, { type: "error", error: "SESSION_ENDED" });
        ws.close(CLOSE_AUTH_ENDED, "session ended");
        return;
      }
    }

    // The actor always comes from the connection, never from the message.
    const actor = actorFor(identity);
    const deviceId = identity.role === "live" ? null : identity.deviceId;
    const runnable = actor === null ? null : toRunnable(message, identity.venueId, actor, typed, deviceId);
    if (runnable === null) return send(ws, { type: "error", error: "NOT_ALLOWED_FOR_CONNECTION" });

    const handled = this.#run(identity.venueId, runnable.key, runnable.fingerprintSource, runnable.handler);
    // The transaction has committed by now, so a push never shows a state that could
    // still be rolled back.
    send(ws, { type: "ack", idempotencyKey: runnable.key, result: handled.result });
    this.#push(handled.events);
    this.#pushNotices(handled.notices ?? []);
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code, "closing");
    } catch {
      // Already closed (newer runtimes reply to the close automatically).
    }
  }

  // ---------- authentication ----------

  async #authenticate(headers: Headers): Promise<SocketAuth | "PIN_CHANGE_REQUIRED" | null> {
    const token = bearerToken(headers.get("Authorization"));
    if (token === null) {
      // Only the internal live view connects without a token (the Worker strips X-Cafe-* headers).
      const live = liveIdentityFromHeaders(headers);
      return live === null ? null : { identity: live, deviceTokenHash: null, sessionHash: null };
    }

    const deviceTokenHash = await sha256Hex(token);
    const sessionToken = headers.get("X-Staff-Session");
    const sessionHash = sessionToken === null ? null : await sha256Hex(sessionToken);

    // After the awaits, everything below is synchronous.
    const sql = this.ctx.storage.sql;
    const device = findPairedDevice(sql, deviceTokenHash);
    if (device === null) return null;
    if (device.kind === "station") {
      return {
        identity: { role: "station", venueId: device.venue_id, deviceId: device.id, stationId: device.station_id! },
        deviceTokenHash,
        sessionHash: null,
      };
    }
    if (sessionHash === null) return null; // a waiter tablet needs a PIN session
    const session = findLiveSession(sql, sessionHash, device.id, Date.now());
    if (session === null) return null;
    if (session.pinMustChange) return "PIN_CHANGE_REQUIRED";
    return {
      identity: {
        role: "staff",
        venueId: device.venue_id,
        deviceId: device.id,
        userId: session.userId,
        manager: isManagerHere(sql, device.venue_id, session.userId),
      },
      deviceTokenHash,
      sessionHash,
    };
  }

  /** The keyed hash of a typed PIN, or null if that staff member doesn't exist here. */
  async #hashStaffPin(venueId: string, approval: ManagerApproval): Promise<string | null> {
    const salt = this.ctx.storage.sql
      .exec<{ pin_salt: string }>("SELECT pin_salt FROM staff WHERE id = ? AND venue_id = ?", approval.managerId, venueId)
      .toArray()[0]?.pin_salt;
    return salt === undefined ? null : pinHash(this.env.SERVER_SECRET, salt, approval.managerPin);
  }

  #stillAuthorized(auth: SocketAuth): boolean {
    if (auth.deviceTokenHash === null) return true; // internal live view
    const sql = this.ctx.storage.sql;
    const device = findPairedDevice(sql, auth.deviceTokenHash);
    if (device === null) return false;
    if (auth.sessionHash === null) return device.kind === "station";
    // A PIN reset makes the PIN temporary: an open socket ends at its next message (M1a).
    const session = findLiveSession(sql, auth.sessionHash, device.id, Date.now());
    return session !== null && !session.pinMustChange;
  }

  #unpairedDevice(deviceId: string): { ok: true; venueId: string } | Fail<"DEVICE_NOT_FOUND" | "ALREADY_PAIRED" | "DEVICE_REVOKED"> {
    const row = this.ctx.storage.sql
      .exec<{ venue_id: string; token_hash: string | null; revoked_at: number | null }>(
        "SELECT venue_id, token_hash, revoked_at FROM devices WHERE id = ?",
        deviceId,
      )
      .toArray()[0];
    if (row === undefined) return { ok: false, error: "DEVICE_NOT_FOUND" };
    if (row.revoked_at !== null) return { ok: false, error: "DEVICE_REVOKED" };
    if (row.token_hash !== null) return { ok: false, error: "ALREADY_PAIRED" };
    return { ok: true, venueId: row.venue_id };
  }

  #closeSockets(tag: string): void {
    for (const ws of this.ctx.getWebSockets(tag)) {
      try {
        ws.close(CLOSE_AUTH_ENDED, "access revoked");
      } catch {
        // Already closing.
      }
    }
  }

  // ---------- idempotent execution ----------

  /**
   * Run a command exactly once.
   *
   * Everything happens inside one synchronous transaction with no `await`, so no other
   * command can run in between (D-37), and if any write fails, every write of this command
   * is rolled back. Never throws: an unexpected failure is logged and answered with
   * INTERNAL_ERROR, which is not saved, so a retry with the same key is safe (D-38).
   */
  #run(venueId: string, key: string, fingerprintSource: unknown, handler: Handler): Handled {
    const now = Date.now(); // server time is authoritative (D-16)
    const sql = this.ctx.storage.sql;
    try {
      return this.ctx.storage.transactionSync((): Handled => {
        const fingerprint = canonicalJson(fingerprintSource);
        const prior = sql
          .exec<{ fingerprint: string; result: string }>(
            "SELECT fingerprint, result FROM processed_commands WHERE idempotency_key = ?",
            key,
          )
          .toArray()[0];
        if (prior !== undefined) {
          // A replay never produces events, so it is never pushed twice.
          if (prior.fingerprint !== fingerprint) {
            return { result: { ok: false, error: "IDEMPOTENCY_KEY_REUSED" }, events: [], store: false };
          }
          return { result: JSON.parse(prior.result) as Handled["result"], events: [], store: false };
        }

        const handled = handler(sql, now);
        // Recompute the touched tables in the same transaction; push only states that changed (D-74).
        const touched = [...(handled.tables ?? []), ...tablesOfItems(sql, handled.events.map((e) => e.itemId))];
        handled.notices = [...(handled.notices ?? []), ...refreshTableStates(sql, venueId, touched)];
        if (handled.store) {
          sql.exec(
            "INSERT INTO processed_commands (idempotency_key, venue_id, fingerprint, result, at) VALUES (?, ?, ?, ?, ?)",
            key,
            venueId,
            fingerprint,
            JSON.stringify(handled.result),
            now,
          );
        }
        return handled;
      });
    } catch (error) {
      console.error("command failed; transaction rolled back", {
        idempotencyKey: key,
        error: error instanceof Error ? error.message : String(error),
      });
      return { result: { ok: false, error: "INTERNAL_ERROR" }, events: [], store: false };
    }
  }

  // ---------- pushing and catching up ----------

  #push(events: WireEvent[]): void {
    for (const event of events) {
      const message = JSON.stringify({ type: "event", event } satisfies ServerMessage);
      // A manager holding the table carries two of the tags: send once per socket.
      const sockets = new Set(recipientsFor(event, this.#currentWaiterOf(event.itemId)).flatMap((tag) => this.ctx.getWebSockets(tag)));
      for (const ws of sockets) {
        try {
          ws.send(message);
        } catch {
          // A socket that is closing; that tablet will catch up with "sync" when it reconnects.
        }
      }
    }
  }

  #pushNotices(notices: Notice[]): void {
    for (const notice of notices) {
      const message = JSON.stringify(notice.message);
      for (const tag of notice.tags) {
        for (const ws of this.ctx.getWebSockets(tag)) {
          try {
            ws.send(message);
          } catch {
            // Closing socket: the tablet re-downloads /menu and /tables when it reconnects.
          }
        }
      }
    }
  }

  /** The waiter who currently holds the item's table, or null if the item has no session. */
  #currentWaiterOf(itemId: string): string | null {
    const row = this.ctx.storage.sql
      .exec<{ waiter_id: string }>(
        `SELECT s.waiter_id FROM order_items i
           JOIN orders o ON o.id = i.order_id
           JOIN table_sessions s ON s.id = o.session_id
          WHERE i.id = ?`,
        itemId,
      )
      .toArray()[0];
    return row?.waiter_id ?? null;
  }

  /** Item events after `since` that this connection would have been pushed (D-42). */
  #catchUp(identity: ConnectionIdentity, since: number): ServerMessage {
    let join = "";
    let filter = "";
    const bindings: SqlStorageValue[] = [since];
    switch (identity.role) {
      case "station":
        filter = "AND i.station_id = ?";
        bindings.push(identity.stationId);
        break;
      case "staff":
        // Only the tables this waiter holds right now; a manager's tablet, every open table (D-78).
        join = "JOIN orders o ON o.id = i.order_id JOIN table_sessions s ON s.id = o.session_id";
        if (identity.manager === true) {
          filter = "AND s.status = 'open'";
        } else {
          filter = "AND s.status = 'open' AND s.waiter_id = ?";
          bindings.push(identity.userId);
        }
        break;
      case "live":
        break;
    }
    const rows = this.ctx.storage.sql
      .exec<EventRow>(
        `SELECT ${EVENT_COLUMNS}
           FROM order_events e JOIN order_items i ON i.id = e.order_item_id ${join}
          WHERE e.seq > ? ${filter}
          ORDER BY e.seq
          LIMIT ${MAX_CATCH_UP_EVENTS + 1}`,
        ...bindings,
      )
      .toArray();

    const serverNow = Date.now();
    if (rows.length > MAX_CATCH_UP_EVENTS) return { type: "sync.result", events: [], reloadRequired: true, serverNow };
    return { type: "sync.result", events: rows.map(rowToWireEvent), reloadRequired: false, serverNow };
  }
}

// ---------- helpers ----------

/** A typed manager PIN after hashing; the PIN itself goes no further. */
interface TypedApproval {
  managerId: string;
  computedHash: string | null;
}

/** Map a command message to its handler, or null if this actor may not send it. */
function toRunnable(
  message: Exclude<ClientMessage, { type: "sync" }>,
  venueId: string,
  actor: Actor,
  typed: TypedApproval | null,
  deviceId: string | null,
): Runnable | null {
  if (message.type === "item.command") {
    const input: ItemCommandInput = {
      venueId,
      idempotencyKey: message.idempotencyKey,
      itemId: message.itemId,
      command: message.command,
      actor,
    };
    return {
      key: message.idempotencyKey,
      // The approver's id is part of the command's identity; the PIN never is (it would be stored).
      fingerprintSource: itemFingerprint(message.itemId, message.command, actor, typed?.managerId ?? null),
      handler: (sql, now) => {
        // A station's void is refused by the state machine (WRONG_ACTOR); only staff voids need approval.
        if (input.command.type !== "void" || actor.kind !== "staff") return handleItemCommand(sql, input, now);
        const approval = approveVoid(sql, { venueId, actorUserId: actor.userId, typed, deviceId, now });
        // Not stored under the key, so the same tap can be retried with the right PIN.
        if (!approval.ok) return { result: approval, events: [], store: false };
        return handleItemCommand(sql, { ...input, command: { ...input.command, approvedBy: approval.approvedBy } }, now);
      },
    };
  }

  // Sold-out is a kitchen/bar action (managers use the dashboard).
  if (message.type === "menu.sold_out") {
    if (actor.kind !== "station") return null;
    const station = actor;
    return { key: message.idempotencyKey, fingerprintSource: { message, actor }, handler: (sql, now) => setSoldOut(sql, venueId, station, message, now) };
  }

  // Sessions, rounds and one's own language are staff actions only.
  if (actor.kind !== "staff") return null;
  const waiterId = actor.userId;
  if (message.type === "staff.language") {
    // Always the connection's own user: nobody sets another person's language.
    return { key: message.idempotencyKey, fingerprintSource: { message, actor }, handler: (sql) => setStaffLanguage(sql, venueId, waiterId, message.language) };
  }
  const fingerprintSource = { message, actor };
  switch (message.type) {
    case "session.open":
      return { key: message.idempotencyKey, fingerprintSource, handler: (sql, now) => openSession(sql, venueId, waiterId, message, now) };
    case "session.close":
      return { key: message.idempotencyKey, fingerprintSource, handler: (sql, now) => closeSession(sql, venueId, waiterId, message, now) };
    case "order.send":
      return { key: message.orderId, fingerprintSource, handler: (sql, now) => sendOrder(sql, venueId, waiterId, message, now) };
    case "session.move":
      return { key: message.idempotencyKey, fingerprintSource, handler: (sql, now) => moveSession(sql, venueId, waiterId, message, now) };
    case "session.merge":
      return { key: message.idempotencyKey, fingerprintSource, handler: (sql, now) => mergeSession(sql, venueId, waiterId, message, now) };
    case "session.transfer":
      return { key: message.idempotencyKey, fingerprintSource, handler: (sql, now) => transferSession(sql, venueId, waiterId, message, now) };
  }
}

/** The same shape for RPC and WebSocket, so the same command matches either way. */
function itemFingerprint(itemId: string, command: unknown, actor: Actor, approverId: string | null) {
  return { itemId, command, actor, approverId };
}

function bearerToken(header: string | null): string | null {
  const match = header?.match(/^Bearer ([A-Za-z0-9._-]{1,300})$/);
  return match?.[1] ?? null;
}

function isRole(value: unknown): value is StaffRole {
  return value === "waiter" || value === "manager";
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 60;
}

function send(ws: WebSocket, message: ServerMessage): void {
  ws.send(JSON.stringify(message));
}

/** JSON with object keys sorted, so the same command always gives the same string. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}
