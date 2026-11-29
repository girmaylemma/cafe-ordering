/**
 * Management in the app (M2, D-100). A manager signs in on the phone with their PASSWORD; that
 * session, and only that kind, may manage. A PIN session never can: a manager's PIN is typed in
 * front of waiters to approve voids. Sign-out, deactivation and device revoke end it without any
 * code of their own: they end the session (or the device), which this check reads every time.
 * (Migration 11's management_tokens table, from the first M2 design, is no longer used.)
 *
 * Synchronous SQL only (D-37).
 */
import { findAdmin } from "./admin";
import { findLiveSession } from "./auth";

/**
 * The manager this session stands for, or null. All must hold: a live session on THIS device, signed
 * in with a password, of a person who is still an active manager.
 */
export function findManagementActor(sql: SqlStorage, p: { deviceId: string; sessionHash: string; now: number }): string | null {
  const session = findLiveSession(sql, p.sessionHash, p.deviceId, p.now);
  if (session === null || session.method !== "password") return null;
  return findAdmin(sql, session.userId) === null ? null : session.userId;
}
