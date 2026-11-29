/**
 * The public Worker (design.md §8). Every request goes through `stripInternalHeaders` first, so a
 * client can never claim an identity with X-Cafe-* headers (D-40). Tablets are identified only by
 * their device token, which also says which café to route to (D-50).
 *
 *   POST /devices/pair    { code }            -> { token, device }   pair a tablet with a one-time code
 *   GET  /menu            Bearer device       -> { categories, items }  active menu, both names
 *   GET  /tables          Bearer device       -> { tables }          active tables with free/open state
 *   GET  /tickets         Bearer station     -> { tickets, seq }    open rounds, when catch-up is too long
 *   GET  /lines           Bearer device + X-Staff-Session -> { lines, seq }  the waiter's open tables, same reason
 *   GET  /staff           Bearer device       -> { staff, language } names (+ each one's language) and the café's language
 *   POST /auth/pin        Bearer device       -> { sessionToken, user, expiresAt }
 *   POST /auth/sign-out   Bearer device + X-Staff-Session -> 204
 *   GET  /ws              Bearer device (+ X-Staff-Session for waiters), Upgrade: websocket
 *   /admin/api/*          dashboard API behind Cloudflare Access (src/admin/routes.ts)
 *   POST /installer/venues  Bearer INSTALLER_SECRET: create a café and its first manager
 *   POST /installer/venues/:venueId/managers  Bearer INSTALLER_SECRET: add a manager (D-97)
 */
import { venueOfDeviceToken } from "./auth/crypto";
import { handleAdmin, handleInstaller, respond } from "./admin/routes";
import type { AdminResult } from "./cafe/admin";
import { serveDashboard } from "./dashboard";
import { json, readJson, stripInternalHeaders } from "./http";

export { CafeDO } from "./cafe/CafeDO";
export { DirectoryDO } from "./directory/DirectoryDO";

export default {
  async fetch(incoming: Request, env: Env): Promise<Response> {
    const request = stripInternalHeaders(incoming);
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;

    if (url.pathname.startsWith("/admin/api/")) return handleAdmin(request, env);
    // Everything else under /admin is the dashboard's files (Cloudflare Access protects /admin).
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return serveDashboard(request, env.ASSETS);
    if (url.pathname === "/app/admin/staff" || url.pathname.startsWith("/app/admin/staff/")) return appStaff(request, env, url);
    if (route === "POST /installer/venues" || (request.method === "POST" && /^\/installer\/venues\/[^/]+\/managers(\/password)?$/.test(url.pathname))) {
      return handleInstaller(request, env);
    }

    switch (route) {
      case "POST /devices/pair":
        return pairDevice(request, env);
      case "GET /menu":
        return withCafe(request, env, async (cafe, token) => {
          const result = await cafe.tabletMenu(token);
          return result.ok ? json(200, { categories: result.categories, items: result.items, optionGroups: result.optionGroups }) : json(401, { error: result.error });
        });
      case "GET /tables":
        return withCafe(request, env, async (cafe, token) => {
          const result = await cafe.tabletTables(token);
          return result.ok ? json(200, { tables: result.tables }) : json(401, { error: result.error });
        });
      case "GET /tickets":
        return withCafe(request, env, async (cafe, token) => {
          const result = await cafe.tabletTickets(token);
          if (!result.ok) return json(result.error === "NOT_A_STATION_DEVICE" ? 403 : 401, { error: result.error });
          // details travel as text from the Durable Object (see tickets.ts); tablets get objects.
          const tickets = result.tickets.map((t) => ({ ...t, details: JSON.parse(t.details) as unknown }));
          return json(200, { tickets, seq: result.seq });
        });
      case "GET /lines":
        return withCafe(request, env, async (cafe, token) => {
          // Missing header: the same answer as an ended session (the tablet asks for the PIN again).
          const result = await cafe.tabletLines(token, request.headers.get("X-Staff-Session") ?? "");
          if (!result.ok) return json(result.error === "NOT_A_WAITER_DEVICE" ? 403 : 401, { error: result.error });
          // details travel as text from the Durable Object (see lines.ts); tablets get objects.
          const lines = result.lines.map((l) => ({ ...l, details: JSON.parse(l.details) as unknown }));
          return json(200, { lines, seq: result.seq });
        });
      case "GET /staff":
        return withCafe(request, env, async (cafe, token) => {
          const result = await cafe.listStaff(token);
          return result.ok ? json(200, { staff: result.staff, language: result.language }) : json(401, { error: result.error });
        });
      case "POST /auth/pin":
        return withCafe(request, env, async (cafe, token) => {
          const body = await readJson(request);
          if (body === null || typeof body.userId !== "string" || typeof body.pin !== "string") {
            return json(400, { error: "INVALID_REQUEST" });
          }
          const result = await cafe.signIn({ deviceToken: token, userId: body.userId, pin: body.pin });
          if (result.ok) {
            return json(200, { sessionToken: result.sessionToken, user: result.user, expiresAt: result.expiresAt, mustChangePin: result.mustChangePin });
          }
          switch (result.error) {
            case "LOCKED":
              return json(423, { error: result.error, retryAfterMs: result.retryAfterMs });
            case "NOT_A_WAITER_DEVICE":
            case "USE_PASSWORD":
              return json(403, { error: result.error });
            default:
              return json(401, { error: result.error });
          }
        });
      case "POST /auth/password":
        // Managers sign in with their password (M2 rework, D-100); waiters use /auth/pin.
        return withCafe(request, env, async (cafe, token) => {
          const body = await readJson(request);
          if (body === null || typeof body.userId !== "string" || typeof body.password !== "string") {
            return json(400, { error: "INVALID_REQUEST" });
          }
          const result = await cafe.passwordSignIn({ deviceToken: token, userId: body.userId, password: body.password });
          if (result.ok) {
            return json(200, { sessionToken: result.sessionToken, user: result.user, expiresAt: result.expiresAt, mustChangePin: result.mustChangePin });
          }
          if (result.error === "LOCKED") return json(423, { error: result.error, retryAfterMs: result.retryAfterMs });
          const status = { NOT_A_WAITER_DEVICE: 403, NO_PASSWORD: 409 }[result.error as string] ?? 401;
          return json(status, { error: result.error });
        });
      case "POST /app/admin/unlock":
        // A manager unlocks Management in the app with their password, once per sign-in (M2, D-100).
        return withCafe(request, env, async (cafe, token) => {
          const sessionToken = request.headers.get("X-Staff-Session");
          const body = await readJson(request);
          if (sessionToken === null) return json(401, { error: "SESSION_ENDED" });
          if (body === null || typeof body.password !== "string") return json(400, { error: "INVALID_REQUEST" });
          const result = await cafe.unlockManagement({ deviceToken: token, sessionToken, password: body.password });
          if (result.ok) return json(200, { managementToken: result.managementToken, expiresAt: result.expiresAt });
          if (result.error === "LOCKED") return json(423, { error: result.error, retryAfterMs: result.retryAfterMs });
          const status = { NOT_A_WAITER_DEVICE: 403, FORBIDDEN: 403, NO_PASSWORD: 409 }[result.error as string] ?? 401;
          return json(status, { error: result.error });
        });
      case "POST /auth/pin/change":
        // A signed-in person changes their own PIN, also the way out of a temporary one (M1a).
        return withCafe(request, env, async (cafe, token) => {
          const sessionToken = request.headers.get("X-Staff-Session");
          const body = await readJson(request);
          if (sessionToken === null) return json(401, { error: "SESSION_ENDED" });
          if (body === null || typeof body.currentPin !== "string" || typeof body.newPin !== "string") {
            return json(400, { error: "INVALID_REQUEST" });
          }
          const result = await cafe.changePin({ deviceToken: token, sessionToken, currentPin: body.currentPin, newPin: body.newPin });
          if (result.ok) return json(200, { ok: true });
          switch (result.error) {
            case "LOCKED":
              return json(423, { error: result.error, retryAfterMs: result.retryAfterMs });
            case "INVALID_PIN":
            case "SAME_PIN":
              return json(400, { error: result.error });
            case "NOT_A_WAITER_DEVICE":
              return json(403, { error: result.error });
            default:
              return json(401, { error: result.error });
          }
        });
      case "POST /auth/sign-out":
        return withCafe(request, env, async (cafe, token) => {
          const sessionToken = request.headers.get("X-Staff-Session");
          if (sessionToken === null) return json(400, { error: "INVALID_REQUEST" });
          const result = await cafe.signOut({ deviceToken: token, sessionToken });
          return result.ok ? new Response(null, { status: 204 }) : json(401, { error: result.error });
        });
      case "GET /ws":
        // The café Durable Object checks the full token (and PIN session) itself.
        return withCafe(request, env, (cafe) => cafe.fetch(request));
      default:
        return json(404, { error: "NOT_FOUND" });
    }
  },
} satisfies ExportedHandler<Env>;

type CafeStub = DurableObjectStub<import("./cafe/CafeDO").CafeDO>;

/**
 * Staff management from the app (M2, D-100), behind the management token (header
 * X-Management-Token) as well as the device token and the PIN session. Same answers as the
 * dashboard's /admin/api/staff routes.
 */
async function appStaff(request: Request, env: Env, url: URL): Promise<Response> {
  return withCafe(request, env, async (cafe, token) => {
    const sessionToken = request.headers.get("X-Staff-Session");
    const managementToken = request.headers.get("X-Management-Token");
    if (sessionToken === null || managementToken === null) return json(401, { error: "MANAGEMENT_LOCKED" });
    const parts = url.pathname.split("/").slice(4); // ["", "app", "admin", "staff", id?, action?]
    const staffId = decodeURIComponent(parts[0] ?? "");
    const auth = { deviceToken: token, sessionToken, managementToken };
    let action: Parameters<CafeStub["appStaff"]>[1];
    let okStatus = 200;
    if (request.method === "GET" && parts.length === 0) action = { kind: "list" };
    else if (request.method === "POST" && parts.length === 0) {
      const body = await readJson(request, 2048);
      if (body === null) return json(400, { error: "INVALID_REQUEST" });
      action = { kind: "create", body };
      okStatus = 201;
    } else if (request.method === "POST" && parts.length === 2 && parts[1] === "deactivate") action = { kind: "deactivate", staffId };
    else if (request.method === "POST" && parts.length === 2 && parts[1] === "pin") {
      const body = await readJson(request, 2048);
      if (body === null) return json(400, { error: "INVALID_REQUEST" });
      action = { kind: "pin", staffId, pin: body.pin };
    } else return json(404, { error: "NOT_FOUND" });
    const result = await cafe.appStaff(auth, action);
    if (!result.ok && result.error === "MANAGEMENT_LOCKED") return json(401, { error: "MANAGEMENT_LOCKED" });
    return respond(result as AdminResult<object>, okStatus);
  });
}

/**
 * Route to the café named in the device token. The token's venue part is signed, so a forged
 * venue is refused here without waking (or creating) any Durable Object.
 */
async function withCafe(
  request: Request,
  env: Env,
  handler: (cafe: CafeStub, token: string) => Promise<Response>,
): Promise<Response> {
  const token = request.headers.get("Authorization")?.match(/^Bearer (\S{1,300})$/)?.[1];
  const venueId = token === undefined ? null : await venueOfDeviceToken(env.SERVER_SECRET, token);
  if (token === undefined || venueId === null) return json(401, { error: "UNAUTHORIZED_DEVICE" });
  return handler(env.CAFE.get(env.CAFE.idFromName(venueId)), token);
}

async function pairDevice(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (body === null || typeof body.code !== "string" || body.code.length > 20) {
    return json(400, { error: "INVALID_REQUEST" });
  }
  // Set by Cloudflare's edge in production; used for the per-IP guessing limit (D-52).
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
  const redeemed = await directory.redeemPairingCode(body.code, ip);
  if (!redeemed.ok) return json(redeemed.error === "RATE_LIMITED" ? 429 : 401, { error: redeemed.error });

  const cafe = env.CAFE.get(env.CAFE.idFromName(redeemed.venueId));
  const paired = await cafe.completePairing(redeemed.deviceId);
  if (!paired.ok) return json(409, { error: paired.error });
  return json(200, { token: paired.token, device: paired.device });
}
