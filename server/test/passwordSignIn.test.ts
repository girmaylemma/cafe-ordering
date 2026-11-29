/**
 * Managers sign in on the phone with their password (M2 rework, D-100): one secret per sign-in, as in
 * core banking. The session remembers it was a password sign-in; that, not a second unlock, is what
 * later opens Management.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { CafeDO } from "../src/cafe/CafeDO";
import { admin, call, json, newCafe } from "./adminHelpers";

const INSTALLER = { Authorization: "Bearer test-installer-secret", "Content-Type": "application/json" };
const PASSWORD = "sign-in-pass-1!";
const cafeDo = (venueId: string) => env.CAFE.get(env.CAFE.idFromName(venueId));

async function pairedDevice(email: string, device: Record<string, unknown> = { name: "Phone", kind: "waiter" }) {
  const created = await json<{ pairingCode: { code: string } }>(await admin("POST", "/admin/api/devices", email, device));
  const paired = await call("POST", "/devices/pair", {
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": `10.77.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` },
    body: { code: created.pairingCode.code },
  });
  return (await json<{ token: string }>(paired)).token;
}

/** A café whose first manager "Abebe" (temporary PIN 123456) has a password, plus a paired phone. */
async function setup({ withPassword = true } = {}) {
  const cafe = await newCafe();
  if (withPassword) {
    const reset = await call("POST", `/installer/venues/${cafe.venueId}/managers/password`, { headers: INSTALLER, body: { name: "Abebe", password: PASSWORD } });
    expect(reset.status).toBe(200);
  }
  const tablet = await pairedDevice(cafe.managerEmail);
  return { ...cafe, tablet };
}

const passwordSignIn = (tablet: string, userId: string, password: string) =>
  call("POST", "/auth/password", { headers: { Authorization: `Bearer ${tablet}`, "Content-Type": "application/json" }, body: { userId, password } });

const lines = (tablet: string, session: string) => call("GET", "/lines", { headers: { Authorization: `Bearer ${tablet}`, "X-Staff-Session": session } });

describe("managers sign in with their password (M2)", () => {
  it("the right password gives a session that works, even while the manager's PIN is temporary", async () => {
    const { tablet, manager } = await setup();

    const response = await passwordSignIn(tablet, manager.id, PASSWORD);

    expect(response.status).toBe(200);
    const body = await json<{ sessionToken: string; user: { role: string }; mustChangePin: boolean; expiresAt: number }>(response);
    expect(body.user.role).toBe("manager");
    expect(body.mustChangePin).toBe(false); // the temporary PIN is only for voids
    expect((await lines(tablet, body.sessionToken)).status).toBe(200);
  });

  it("records the sign-in method in the audit log, never the password", async () => {
    const { tablet, manager, venueId } = await setup();
    await passwordSignIn(tablet, manager.id, PASSWORD);
    const events = await runInDurableObject(cafeDo(venueId), (_i: CafeDO, state) =>
      state.storage.sql.exec<{ type: string; details: string }>("SELECT type, details FROM order_events").toArray(),
    );
    const signedIn = events.filter((e) => e.type === "auth.signed_in");
    expect(signedIn).toHaveLength(1);
    expect(JSON.parse(signedIn[0]!.details)).toMatchObject({ method: "password" });
    expect(JSON.stringify(events)).not.toContain(PASSWORD);
  });

  it("a wrong password is refused; 5 wrong lock it for 5 minutes, even for the right one", async () => {
    const { tablet, manager } = await setup();
    const wrong = await passwordSignIn(tablet, manager.id, "wrong-pass-1!");
    expect(wrong.status).toBe(401);
    expect(await json(wrong)).toEqual({ error: "INVALID_CREDENTIALS" });
    for (let i = 0; i < 4; i++) await passwordSignIn(tablet, manager.id, "wrong-pass-1!");

    const locked = await passwordSignIn(tablet, manager.id, PASSWORD);

    expect(locked.status).toBe(423);
    const body = await json<{ error: string; retryAfterMs: number }>(locked);
    expect(body.error).toBe("LOCKED");
    expect(body.retryAfterMs).toBeGreaterThan(0);
  });

  it("a manager with no password yet is told so, and nothing is counted", async () => {
    const { tablet, manager, venueId } = await setup({ withPassword: false });
    const response = await passwordSignIn(tablet, manager.id, PASSWORD);
    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ error: "NO_PASSWORD" });
    const row = await runInDurableObject(cafeDo(venueId), (_i: CafeDO, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT failed_password_attempts AS n FROM staff WHERE id = ?", manager.id).one(),
    );
    expect(row.n).toBe(0);
  });

  it("a waiter's id gets the same answer as a wrong password, and locks nothing", async () => {
    const { tablet, managerEmail } = await setup();
    const hana = await json<{ staff: { id: string } }>(await admin("POST", "/admin/api/staff", managerEmail, { name: "Hana", role: "waiter", pin: "1234" }));
    for (let i = 0; i < 6; i++) {
      const response = await passwordSignIn(tablet, hana.staff.id, PASSWORD);
      expect(response.status).toBe(401);
      expect(await json(response)).toEqual({ error: "INVALID_CREDENTIALS" });
    }
    const pin = await call("POST", "/auth/pin", { headers: { Authorization: `Bearer ${tablet}`, "Content-Type": "application/json" }, body: { userId: hana.staff.id, pin: "1234" } });
    expect(pin.status).toBe(200);
  });

  it("a kitchen tablet cannot sign anyone in", async () => {
    const { manager, managerEmail } = await setup();
    const kitchen = await pairedDevice(managerEmail, { name: "Kitchen", kind: "station", stationId: "kitchen" });
    const response = await passwordSignIn(kitchen, manager.id, PASSWORD);
    expect(response.status).toBe(403);
    expect(await json(response)).toEqual({ error: "NOT_A_WAITER_DEVICE" });
  });

  it("a request without a user id or password is refused", async () => {
    const { tablet } = await setup();
    const response = await call("POST", "/auth/password", { headers: { Authorization: `Bearer ${tablet}`, "Content-Type": "application/json" }, body: { userId: 7 } });
    expect(response.status).toBe(400);
  });
});
