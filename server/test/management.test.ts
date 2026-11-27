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
