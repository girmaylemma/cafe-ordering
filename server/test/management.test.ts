/**
 * M2 (design 5.2/5.3, D-100): a signed-in manager unlocks Management in the app with their password,
 * once per sign-in, and manages staff with a management token. The token is bound to the PIN session
 * and the tablet, and is valid only while that session is.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { admin, call, json, newCafe } from "./adminHelpers";

const cafeDo = (venueId: string) => env.CAFE.get(env.CAFE.idFromName(venueId));
const PASSWORD = "first-password-1";

async function pairedTablet(email: string) {
  const created = await json<{ pairingCode: { code: string } }>(await admin("POST", "/admin/api/devices", email, { name: "Phone", kind: "waiter" }));
  const paired = await call("POST", "/devices/pair", {
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": `10.66.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` },
    body: { code: created.pairingCode.code },
  });
  return (await json<{ token: string; device: { id: string } }>(paired)).token;
}

const headers = (tablet: string, session: string, extra: Record<string, string> = {}) => ({
  Authorization: `Bearer ${tablet}`,
  "X-Staff-Session": session,
  "Content-Type": "application/json",
  ...extra,
});

async function signIn(tablet: string, userId: string, pin: string) {
  const response = await call("POST", "/auth/pin", { headers: { Authorization: `Bearer ${tablet}`, "Content-Type": "application/json" }, body: { userId, pin } });
  return json<{ sessionToken: string; mustChangePin: boolean }>(response);
}

/** Signed in with a PIN of their own (the installer's/manager's is temporary, M1a). */
async function signedInForReal(tablet: string, userId: string, temporaryPin: string, ownPin: string) {
  const { sessionToken } = await signIn(tablet, userId, temporaryPin);
  const chosen = await call("POST", "/auth/pin/change", { headers: headers(tablet, sessionToken), body: { currentPin: temporaryPin, newPin: ownPin } });
  expect(chosen.status).toBe(200);
  return sessionToken;
}

/** A café whose first manager is signed in on a paired tablet and (by default) has a password. */
async function managerOnTablet({ withPassword = true } = {}) {
  const cafe = await newCafe();
  const tablet = await pairedTablet(cafe.managerEmail);
  const session = await signedInForReal(tablet, cafe.manager.id, "123456", "246802");
  if (withPassword) expect((await admin("PUT", "/admin/api/me/password", cafe.managerEmail, { newPassword: PASSWORD })).status).toBe(200);
  return { ...cafe, tablet, session };
}

const unlock = (tablet: string, session: string, password: string) =>
  call("POST", "/app/admin/unlock", { headers: headers(tablet, session), body: { password } });

describe("unlock Management with the password (M2)", () => {
  it("the right password gives a management token, valid as long as the PIN session (until sign-out)", async () => {
    const { tablet, session } = await managerOnTablet();

    const response = await unlock(tablet, session, PASSWORD);

    expect(response.status).toBe(200);
    const body = await json<{ managementToken: string; expiresAt: number }>(response);
    expect(body.managementToken).toEqual(expect.any(String));
    expect(body.expiresAt).toBeGreaterThan(Date.now() + 15 * 60 * 60_000); // the session's ~16 h, not minutes
  });

  it("a wrong password is refused; 5 wrong lock it, and the PIN sign-in still works", async () => {
    const { tablet, session, manager } = await managerOnTablet();

    const wrong = await unlock(tablet, session, "wrong-password-0");
    expect(wrong.status).toBe(401);
    expect(await json(wrong)).toEqual({ error: "INVALID_CREDENTIALS" });
    for (let i = 0; i < 3; i++) await unlock(tablet, session, "wrong-password-0");
    const fifth = await unlock(tablet, session, "wrong-password-0");
    expect(fifth.status).toBe(423);
    expect(await json(fifth)).toMatchObject({ error: "LOCKED", retryAfterMs: expect.any(Number) });

    const pin = await call("POST", "/auth/pin", { headers: { Authorization: `Bearer ${tablet}`, "Content-Type": "application/json" }, body: { userId: manager.id, pin: "246802" } });
    expect(pin.status).toBe(200);
  });

  it("a manager without a password is told to set one (never an endless prompt)", async () => {
    const { tablet, session } = await managerOnTablet({ withPassword: false });

    const response = await unlock(tablet, session, "anything-at-all-1");

    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ error: "NO_PASSWORD" });
  });

  it("a waiter cannot unlock Management", async () => {
    const { tablet, managerEmail } = await managerOnTablet();
    const hana = await json<{ staff: { id: string } }>(await admin("POST", "/admin/api/staff", managerEmail, { name: "Hana", role: "waiter", pin: "1234" }));
    const waiterSession = await signedInForReal(tablet, hana.staff.id, "1234", "8642");

    const response = await unlock(tablet, waiterSession, PASSWORD);

    expect(response.status).toBe(403);
    expect(await json(response)).toEqual({ error: "FORBIDDEN" });
  });

  it("a session whose PIN is still temporary must choose a PIN first", async () => {
    const cafe = await newCafe();
    const tablet = await pairedTablet(cafe.managerEmail);
    const { sessionToken } = await signIn(tablet, cafe.manager.id, "123456"); // temporary PIN, not changed

    const response = await unlock(tablet, sessionToken, PASSWORD);

    expect(response.status).toBe(401);
    expect(await json(response)).toEqual({ error: "PIN_CHANGE_REQUIRED" });
  });

  it("the token is stored only as a hash, and the unlock is audited without the password", async () => {
    const { tablet, session, venueId, manager } = await managerOnTablet();

    const { managementToken } = await json<{ managementToken: string }>(await unlock(tablet, session, PASSWORD));

    const rows = await runInDurableObject(cafeDo(venueId), (_i, state) => state.storage.sql.exec("SELECT * FROM management_tokens").toArray());
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(managementToken);
    const events = await cafeDo(venueId).auditLog(30);
    expect(events).toContainEqual(expect.objectContaining({ type: "auth.management_unlocked", actor: { kind: "staff", userId: manager.id } }));
    expect(JSON.stringify(events)).not.toContain(PASSWORD);
  });
});

describe("managing staff from the app with the token (M2)", () => {
  /** A manager signed in on a tablet with Management unlocked. */
  async function unlocked() {
    const cafe = await managerOnTablet();
    const { managementToken } = await json<{ managementToken: string }>(await unlock(cafe.tablet, cafe.session, PASSWORD));
    const as = (tablet: string, session: string, token: string | null) => (method: string, path: string, body?: unknown) =>
      call(method, `/app/admin${path}`, {
        headers: headers(tablet, session, token === null ? {} : { "X-Management-Token": token }),
        ...(body === undefined ? {} : { body }),
      });
    return { ...cafe, managementToken, as, app: as(cafe.tablet, cafe.session, managementToken) };
  }
  const locked = async (response: Response) => {
    expect(response.status).toBe(401);
    expect(await json(response)).toEqual({ error: "MANAGEMENT_LOCKED" });
  };

  it("lists the staff, without any PIN data, with each person's language", async () => {
    const { app } = await unlocked();

    const response = await app("GET", "/staff");

    expect(response.status).toBe(200);
    const body = await json<{ staff: Array<Record<string, unknown>> }>(response);
    expect(body.staff.map((s) => [s.name, s.role])).toEqual([["Abebe", "manager"]]);
    expect(body.staff[0]).toHaveProperty("language");
    expect(JSON.stringify(body)).not.toMatch(/pin|salt|hash/i);
  });

  it("adds a waiter whose PIN is temporary, audited with the manager as the actor", async () => {
    const { app, tablet, venueId, manager } = await unlocked();

    const response = await app("POST", "/staff", { name: "Hana", role: "waiter", pin: "1234" });

    expect(response.status).toBe(201);
    const { staff } = await json<{ staff: { id: string } }>(response);
    expect((await signIn(tablet, staff.id, "1234")).mustChangePin).toBe(true);
    expect(await cafeDo(venueId).auditLog(40)).toContainEqual(expect.objectContaining({ type: "staff.created", actor: { kind: "staff", userId: manager.id } }));
  });

  it("resets a waiter's PIN (temporary again) and deactivates a waiter (their session ends)", async () => {
    const { app, tablet } = await unlocked();
    const { staff } = await json<{ staff: { id: string } }>(await app("POST", "/staff", { name: "Hana", role: "waiter", pin: "1234" }));
    const hanaSession = await signedInForReal(tablet, staff.id, "1234", "8642");

    expect((await app("POST", `/staff/${staff.id}/pin`, { pin: "5555" })).status).toBe(200);
    expect((await signIn(tablet, staff.id, "5555")).mustChangePin).toBe(true);

    expect((await app("POST", `/staff/${staff.id}/deactivate`, {})).status).toBe(200);
    const lines = await call("GET", "/lines", { headers: headers(tablet, hanaSession) });
    expect(await json(lines)).toEqual({ error: "SESSION_ENDED" });
  });

  it("another manager cannot be reset or deactivated, nor a manager created (as on the dashboard)", async () => {
    const { app, venueId } = await unlocked();
    const other = await call("POST", `/installer/venues/${venueId}/managers`, {
      headers: { Authorization: "Bearer test-installer-secret", "Content-Type": "application/json" },
      body: { name: "Dawit", email: `dawit-${Date.now()}@example.com`, pin: "135790" },
    });
    const { manager: dawit } = await json<{ manager: { id: string } }>(other);

    expect((await app("POST", `/staff/${dawit.id}/pin`, { pin: "111111" })).status).toBe(403);
    expect((await app("POST", `/staff/${dawit.id}/deactivate`, {})).status).toBe(403);
    expect((await app("POST", "/staff", { name: "New", role: "manager", pin: "222222" })).status).toBe(403);
  });

  it("no token, or a token on another tablet or another session, is MANAGEMENT_LOCKED", async () => {
    const { as, tablet, session, managementToken, managerEmail, manager } = await unlocked();
    await locked(await as(tablet, session, null)("GET", "/staff"));

    const otherTablet = await pairedTablet(managerEmail);
    const otherSession = (await signIn(otherTablet, manager.id, "246802")).sessionToken;
    await locked(await as(otherTablet, otherSession, managementToken)("GET", "/staff"));
    const sameTabletNewSession = (await signIn(tablet, manager.id, "246802")).sessionToken;
    await locked(await as(tablet, sameTabletNewSession, managementToken)("GET", "/staff"));
  });

  it("an expired token is MANAGEMENT_LOCKED", async () => {
    const { app, venueId } = await unlocked();
    await runInDurableObject(cafeDo(venueId), (_i, state) => state.storage.sql.exec("UPDATE management_tokens SET expires_at = 0"));

    await locked(await app("GET", "/staff"));
  });

  it.each(["signs out", "is deactivated", "has the tablet revoked"])("the manager %s: the token stops working", async (what) => {
    const { app, tablet, session, venueId, manager, managerEmail } = await unlocked();
    expect((await app("GET", "/staff")).status).toBe(200);

    if (what === "signs out") await call("POST", "/auth/sign-out", { headers: headers(tablet, session), body: {} });
    if (what === "is deactivated") await cafeDo(venueId).deactivateStaff(manager.id);
    if (what === "has the tablet revoked") {
      const devices = await json<{ devices: Array<{ id: string; name: string; status: string }> }>(await admin("GET", "/admin/api/devices", managerEmail));
      const phone = devices.devices.find((d) => d.status === "paired")!;
      await admin("POST", `/admin/api/devices/${phone.id}/revoke`, managerEmail, {});
    }

    await locked(await app("GET", "/staff"));
  });
});

describe("the developer resets a manager's password (installer, M2)", () => {
  const INSTALLER = { Authorization: "Bearer test-installer-secret", "Content-Type": "application/json" };
  const reset = (venueId: string, body: unknown, auth: Record<string, string> = INSTALLER) =>
    call("POST", `/installer/venues/${venueId}/managers/password`, { headers: auth, body });

  it("sets a new password for the manager with that name: Management opens with it, and it is audited without it", async () => {
    const { tablet, session, venueId } = await managerOnTablet(); // password "first-password-1"

    const response = await reset(venueId, { name: "Abebe", password: "reset-by-dev-1!" });

    expect(response.status).toBe(200);
    expect((await unlock(tablet, session, "first-password-1")).status).toBe(401); // the old one no longer works
    expect((await unlock(tablet, session, "reset-by-dev-1!")).status).toBe(200);
    const events = await cafeDo(venueId).auditLog(40);
    expect(events).toContainEqual(expect.objectContaining({ type: "auth.password_reset", actor: { kind: "installer" } }));
    expect(JSON.stringify(events)).not.toContain("reset-by-dev-1!");
  });

  it("also gives a first password to a manager who never had one, and clears a password lock", async () => {
    const { tablet, session, venueId } = await managerOnTablet();
    for (let i = 0; i < 5; i++) await unlock(tablet, session, "wrong-password-0");
    expect((await unlock(tablet, session, "first-password-1")).status).toBe(423); // locked

    expect((await reset(venueId, { name: "Abebe", password: "reset-by-dev-1!" })).status).toBe(200);

    expect((await unlock(tablet, session, "reset-by-dev-1!")).status).toBe(200);
  });

  it.each([
    ["a wrong installer secret", { name: "Abebe", password: "reset-by-dev-1!" }, { ...INSTALLER, Authorization: "Bearer wrong" }, 401, "UNAUTHORIZED"],
    ["no manager with that name", { name: "Nobody", password: "reset-by-dev-1!" }, INSTALLER, 404, "NOT_FOUND"],
    ["a password that breaks the rule", { name: "Abebe", password: "short" }, INSTALLER, 400, "INVALID_PASSWORD"],
  ])("refuses %s", async (_label, body, auth, status, error) => {
    const { venueId } = await managerOnTablet({ withPassword: false });

    const response = await reset(venueId, body, auth);

    expect(response.status).toBe(status);
    expect(await json(response)).toEqual({ error });
  });

  it("a waiter's name is not found (managers only), and two managers with the same name are refused", async () => {
    const { venueId, managerEmail } = await managerOnTablet();
    await admin("POST", "/admin/api/staff", managerEmail, { name: "Hana", role: "waiter", pin: "1234" });
    expect((await reset(venueId, { name: "Hana", password: "reset-by-dev-1!" })).status).toBe(404);

    await call("POST", `/installer/venues/${venueId}/managers`, { headers: INSTALLER, body: { name: "Abebe", email: `abebe2-${Date.now()}@example.com`, pin: "135790" } });
    const twice = await reset(venueId, { name: "Abebe", password: "reset-by-dev-1!" });
    expect(twice.status).toBe(409);
    expect(await json(twice)).toEqual({ error: "AMBIGUOUS_NAME" });
  });
});
