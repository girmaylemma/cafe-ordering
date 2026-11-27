/**
 * Management in the app (M2, D-100). A signed-in manager types their password once per sign-in and
 * gets a management token: random, only its hash stored, bound to that PIN session and that tablet,
 * and valid only while the session is. So sign-out, deactivation and device revoke end it without
 * any code of their own: they end the session (or the device), which this check reads every time.
 *
 * Synchronous SQL only (D-37).
 */
import { findAdmin } from "./admin";
import { findLiveSession } from "./auth";

export function issueManagementToken(
  sql: SqlStorage,
  t: { tokenHash: string; venueId: string; userId: string; deviceId: string; sessionHash: string; now: number; expiresAt: number },
): void {
  sql.exec(
    `INSERT INTO management_tokens (token_hash, venue_id, user_id, device_id, session_hash, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    t.tokenHash,
    t.venueId,
    t.userId,
    t.deviceId,
    t.sessionHash,
    t.now,
    t.expiresAt,
  );
}

/**
 * The manager a management token stands for, or null. All must hold: the token was issued for THIS
 * device and THIS PIN session and has not expired; the session is live and its PIN is not temporary;
 * the person is still an active manager.
 */
export function findManagementActor(
  sql: SqlStorage,
  p: { deviceId: string; sessionHash: string; tokenHash: string; now: number },
): string | null {
  const token = sql
    .exec<{ user_id: string; expires_at: number }>(
      "SELECT user_id, expires_at FROM management_tokens WHERE token_hash = ? AND device_id = ? AND session_hash = ?",
      p.tokenHash,
      p.deviceId,
      p.sessionHash,
    )
    .toArray()[0];
  if (token === undefined || token.expires_at <= p.now) return null;
  const session = findLiveSession(sql, p.sessionHash, p.deviceId, p.now);
  if (session === null || session.pinMustChange || session.userId !== token.user_id) return null;
  return findAdmin(sql, token.user_id) === null ? null : token.user_id;
}
