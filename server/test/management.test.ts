/**
 * M2 (design 5.2/5.3, D-100): a manager who signed in with their PASSWORD manages staff from the
 * app. How the session signed in decides it: a PIN session (a waiter's, or any session from before
 * migration 12) never reaches Management, and there is no second unlock.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/auth/crypto";
import { admin, call, json, newCafe } from "./adminHelpers";

const cafeDo = (venueId: string) => env.CAFE.get(env.CAFE.idFromName(venueId));
const INSTALLER = { Authorization: "Bearer test-installer-secret", "Content-Type": "application/json" };
const PASSWORD = "first-password-1!";

async function pairedTablet(email: string) {
  const created = await json<{ pairingCode: { code: string } }>(await admin("POST", "/admin/api/devices", email, { name: "Phone", kind: "waiter" }));
  const paired = await call("POST", "/devices/pair", {
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": `10.66.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` },
    body: { code: created.pairingCode.code },
  });
  return (await json<{ token: string; device: { id: string } }>(paired)).token;
}

const headers = (tablet: string, session: string) => ({ Authorization: `Bearer ${tablet}`, "X-Staff-Session": session, "Content-Type": "application/json" });

const resetPassword = (venueId: string, body: unknown, auth: Record<string, string> = INSTALLER) =>
  call("POST", `/installer/venues/${venueId}/managers/password`, { headers: auth, body });

const passwordSignIn = (tablet: string, userId: string, password: string) =>
  call("POST", "/auth/password", { headers: { Authorization: `Bearer ${tablet}`, "Content-Type": "application/json" }, body: { userId, password } });

async function pinSignIn(tablet: string, userId: string, pin: string) {
  const response = await call("POST", "/auth/pin", { headers: { Authorization: `Bearer ${tablet}`, "Content-Type": "application/json" }, body: { userId, pin } });
  return json<{ sessionToken: string; mustChangePin: boolean }>(response);
}

/** A waiter signed in with a PIN of their own (the manager's is temporary, M1a). */
async function waiterSignedIn(tablet: string, userId: string, temporaryPin: string, ownPin: string) {
  const { sessionToken } = await pinSignIn(tablet, userId, temporaryPin);
  const chosen = await call("POST", "/auth/pin/change", { headers: headers(tablet, sessionToken), body: { currentPin: temporaryPin, newPin: ownPin } });
  expect(chosen.status).toBe(200);
  return sessionToken;
}

/** A café whose first manager "Abebe" has a password and signed in with it on a paired tablet. */
async function managerOnTablet() {
  const cafe = await newCafe();
  expect((await resetPassword(cafe.venueId, { name: "Abebe", password: PASSWORD })).status).toBe(200);
  const tablet = await pairedTablet(cafe.managerEmail);
  const signedIn = await passwordSignIn(tablet, cafe.manager.id, PASSWORD);
  expect(signedIn.status).toBe(200);
  const { sessionToken: session } = await json<{ sessionToken: string }>(signedIn);
  const as = (t: string, s: string) => (method: string, path: string, body?: unknown) =>
    call(method, `/app/admin${path}`, { headers: headers(t, s), ...(body === undefined ? {} : { body }) });
  return { ...cafe, tablet, session, as, app: as(tablet, session) };
}

const locked = async (response: Response) => {
  expect(response.status).toBe(401);
  expect(await json(response)).toEqual({ error: "MANAGEMENT_LOCKED" });
};

describe("managing staff from the app after a password sign-in (M2)", () => {
  it("lists the staff, without any PIN data, with each person's language (no extra token needed)", async () => {
    const { app } = await managerOnTablet();

    const response = await app("GET", "/staff");

    expect(response.status).toBe(200);
    const body = await json<{ staff: Array<Record<string, unknown>> }>(response);
    expect(body.staff.map((s) => [s.name, s.role])).toEqual([["Abebe", "manager"]]);
    expect(body.staff[0]).toHaveProperty("language");
    expect(JSON.stringify(body)).not.toMatch(/pin|salt|hash/i);
  });

  it("adds a waiter whose PIN is temporary, audited with the manager as the actor", async () => {
    const { app, tablet, venueId, manager } = await managerOnTablet();

    const response = await app("POST", "/staff", { name: "Hana", role: "waiter", pin: "1234" });

    expect(response.status).toBe(201);
    const { staff } = await json<{ staff: { id: string } }>(response);
    expect((await pinSignIn(tablet, staff.id, "1234")).mustChangePin).toBe(true);
    expect(await cafeDo(venueId).auditLog(40)).toContainEqual(expect.objectContaining({ type: "staff.created", actor: { kind: "staff", userId: manager.id } }));
  });

  it("resets a waiter's PIN (temporary again) and deactivates a waiter (their session ends)", async () => {
    const { app, tablet } = await managerOnTablet();
    const { staff } = await json<{ staff: { id: string } }>(await app("POST", "/staff", { name: "Hana", role: "waiter", pin: "1234" }));
    const hanaSession = await waiterSignedIn(tablet, staff.id, "1234", "8642");

    expect((await app("POST", `/staff/${staff.id}/pin`, { pin: "5555" })).status).toBe(200);
    expect((await pinSignIn(tablet, staff.id, "5555")).mustChangePin).toBe(true);

    expect((await app("POST", `/staff/${staff.id}/deactivate`, {})).status).toBe(200);
    const lines = await call("GET", "/lines", { headers: headers(tablet, hanaSession) });
    expect(await json(lines)).toEqual({ error: "SESSION_ENDED" });
  });

  it("another manager cannot be reset or deactivated, nor a manager created (as on the dashboard)", async () => {
    const { app, venueId } = await managerOnTablet();
    const other = await call("POST", `/installer/venues/${venueId}/managers`, {
      headers: INSTALLER,
      body: { name: "Dawit", email: `dawit-${Date.now()}@example.com`, pin: "135790" },
    });
    const { manager: dawit } = await json<{ manager: { id: string } }>(other);

    expect((await app("POST", `/staff/${dawit.id}/pin`, { pin: "111111" })).status).toBe(403);
    expect((await app("POST", `/staff/${dawit.id}/deactivate`, {})).status).toBe(403);
    expect((await app("POST", "/staff", { name: "New", role: "manager", pin: "222222" })).status).toBe(403);
  });

  it("a waiter's PIN session is MANAGEMENT_LOCKED", async () => {
    const { app, as, tablet } = await managerOnTablet();
    const { staff } = await json<{ staff: { id: string } }>(await app("POST", "/staff", { name: "Hana", role: "waiter", pin: "1234" }));
    const hanaSession = await waiterSignedIn(tablet, staff.id, "1234", "8642");

    await locked(await as(tablet, hanaSession)("GET", "/staff"));
  });

  it("a manager's PIN session from before migration 12 is MANAGEMENT_LOCKED", async () => {
    const { as, tablet, venueId, manager } = await managerOnTablet();
    const oldSession = "an-old-pin-session-token";
    const oldHash = await sha256Hex(oldSession);
    await runInDurableObject(cafeDo(venueId), (_i, state) => {
      const sql = state.storage.sql;
      // As an old PIN sign-in wrote it: no method column given, so it is 'pin'.
      const deviceId = sql.exec<{ device_id: string }>("SELECT device_id FROM staff_sessions LIMIT 1").one().device_id;
      sql.exec(
        "INSERT INTO staff_sessions (token_hash, venue_id, user_id, device_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
        oldHash,
        venueId,
        manager.id,
        deviceId,
        Date.now(),
        Date.now() + 3_600_000,
      );
    });

    await locked(await as(tablet, oldSession)("GET", "/staff"));
  });

  it("no session, or the session on another tablet, is MANAGEMENT_LOCKED", async () => {
    const { session, managerEmail } = await managerOnTablet();
    const otherTablet = await pairedTablet(managerEmail);

    await locked(await call("GET", "/app/admin/staff", { headers: { Authorization: `Bearer ${otherTablet}` } }));
    await locked(await call("GET", "/app/admin/staff", { headers: headers(otherTablet, session) }));
  });

  it.each(["signs out", "is deactivated", "has the tablet revoked"])("the manager %s: Management stops working", async (what) => {
    const { app, tablet, session, venueId, manager, managerEmail } = await managerOnTablet();
    expect((await app("GET", "/staff")).status).toBe(200);

    if (what === "signs out") await call("POST", "/auth/sign-out", { headers: headers(tablet, session), body: {} });
    if (what === "is deactivated") await cafeDo(venueId).deactivateStaff(manager.id);
    if (what === "has the tablet revoked") {
      const devices = await json<{ devices: Array<{ id: string; status: string }> }>(await admin("GET", "/admin/api/devices", managerEmail));
      const phone = devices.devices.find((d) => d.status === "paired")!;
      await admin("POST", `/admin/api/devices/${phone.id}/revoke`, managerEmail, {});
    }

    await locked(await app("GET", "/staff"));
  });

  it("the old unlock route is gone", async () => {
    const { tablet, session } = await managerOnTablet();
    const response = await call("POST", "/app/admin/unlock", { headers: headers(tablet, session), body: { password: PASSWORD } });
    expect(response.status).toBe(404);
  });
});

describe("the developer resets a manager's password (installer, M2)", () => {
  it("sets a new password for the manager with that name: they sign in with it, and it is audited without it", async () => {
    const { tablet, venueId, manager } = await managerOnTablet();

    const response = await resetPassword(venueId, { name: "Abebe", password: "reset-by-dev-1!" });

    expect(response.status).toBe(200);
    expect((await passwordSignIn(tablet, manager.id, PASSWORD)).status).toBe(401); // the old one no longer works
    expect((await passwordSignIn(tablet, manager.id, "reset-by-dev-1!")).status).toBe(200);
    const events = await cafeDo(venueId).auditLog(40);
    expect(events).toContainEqual(expect.objectContaining({ type: "auth.password_reset", actor: { kind: "installer" } }));
    expect(JSON.stringify(events)).not.toContain("reset-by-dev-1!");
  });

  it("clears a password lock", async () => {
    const { tablet, venueId, manager } = await managerOnTablet();
    for (let i = 0; i < 5; i++) await passwordSignIn(tablet, manager.id, "wrong-password-0!");
    expect((await passwordSignIn(tablet, manager.id, PASSWORD)).status).toBe(423); // locked

    expect((await resetPassword(venueId, { name: "Abebe", password: "reset-by-dev-1!" })).status).toBe(200);

    expect((await passwordSignIn(tablet, manager.id, "reset-by-dev-1!")).status).toBe(200);
  });

  it.each([
    ["a wrong installer secret", { name: "Abebe", password: "reset-by-dev-1!" }, { ...INSTALLER, Authorization: "Bearer wrong" }, 401, "UNAUTHORIZED"],
    ["no manager with that name", { name: "Nobody", password: "reset-by-dev-1!" }, INSTALLER, 404, "NOT_FOUND"],
    ["a password that breaks the rule", { name: "Abebe", password: "short" }, INSTALLER, 400, "INVALID_PASSWORD"],
  ])("refuses %s", async (_label, body, auth, status, error) => {
    const { venueId } = await newCafe();

    const response = await resetPassword(venueId, body, auth);

    expect(response.status).toBe(status);
    expect(await json(response)).toEqual({ error });
  });

  it("a waiter's name is not found (managers only), and two managers with the same name are refused", async () => {
    const { venueId, managerEmail } = await newCafe();
    await admin("POST", "/admin/api/staff", managerEmail, { name: "Hana", role: "waiter", pin: "1234" });
    expect((await resetPassword(venueId, { name: "Hana", password: "reset-by-dev-1!" })).status).toBe(404);

    await call("POST", `/installer/venues/${venueId}/managers`, { headers: INSTALLER, body: { name: "Abebe", email: `abebe2-${Date.now()}@example.com`, pin: "135790" } });
    const twice = await resetPassword(venueId, { name: "Abebe", password: "reset-by-dev-1!" });
    expect(twice.status).toBe(409);
    expect(await json(twice)).toEqual({ error: "AMBIGUOUS_NAME" });
  });
});
