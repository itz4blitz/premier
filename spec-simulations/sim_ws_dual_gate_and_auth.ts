// SPDX-License-Identifier: MIT OR Apache-2.0
// Simulation of a design, no shipped code: session revocation for hibernated WebSockets, the lease-renewal race,
// the per-user active execution cap and the cookie CSRF check of ADR-0006/0013/0030. The classes are the model.
import assert from "node:assert/strict";

// 1. A per-user session cell and a channel cell that both gate delivery.
class UserSessionCell {
  authEpoch = 1;
  sessions = new Map<string, { revokedAt: number | null; expiresAt: number }>();
  wsLeases = new Map<string, number>();
  activeExecs = new Map<string, number>();

  createSession(sid: string, nowMs: number, ttlMs = 3_600_000): void {
    this.sessions.set(sid, { revokedAt: null, expiresAt: nowMs + ttlMs });
  }
  /** False when the session was revoked or expired, or the socket's auth epoch is not the current one. */
  registerLease(sid: string, channelId: string, clientAuthEpoch: number, leaseExpiresAt: number, nowMs: number): boolean {
    const s = this.sessions.get(sid);
    if (!s || s.revokedAt !== null || s.expiresAt <= nowMs || clientAuthEpoch !== this.authEpoch) return false;
    this.wsLeases.set(`${sid}:${channelId}`, leaseExpiresAt);
    return true;
  }
  /** Returns the auth epoch every surviving socket must now have. */
  revokeSession(sid: string, nowMs: number): number {
    const s = this.sessions.get(sid);
    if (s) s.revokedAt = nowMs;
    return ++this.authEpoch;
  }
  registerExecution(sid: string, execId: string, nowMs: number, maxActive = 256): 200 | 401 | 429 {
    const s = this.sessions.get(sid);
    if (!s || s.revokedAt !== null) return 401;
    if (this.activeExecs.size >= maxActive) {
      for (const [id, exp] of this.activeExecs) if (exp <= nowMs) this.activeExecs.delete(id);
    }
    if (this.activeExecs.size >= maxActive) return 429;
    this.activeExecs.set(execId, nowMs + 3_600_000);
    return 200;
  }
}

interface Attachment {
  uid: string;
  sid: string;
  ep: number;
  exp: number;
}
interface Socket {
  att: Attachment;
  closedCode: number | null;
  received: string[];
}

class ChannelCell {
  sockets: Socket[] = [];
  minEpochByUser = new Map<string, number>();
  readonly id: string;
  constructor(id: string) {
    this.id = id;
  }

  connect(att: Attachment): Socket {
    assert.ok(JSON.stringify(att).length <= 2048, "attachment over 2 KiB");
    const ws: Socket = { att, closedCode: null, received: [] };
    this.sockets.push(ws);
    return ws;
  }
  kick(uid: string, sid: string, minAuthEpoch: number): void {
    this.minEpochByUser.set(uid, Math.max(this.minEpochByUser.get(uid) ?? 0, minAuthEpoch));
    for (const ws of this.sockets) {
      if (ws.closedCode === null && ws.att.uid === uid && (ws.att.ep < minAuthEpoch || ws.att.sid === sid)) ws.closedCode = 4401;
    }
  }
  /** Checks each socket before sending, so a revoked listener gets nothing even if its kick has not arrived. */
  broadcast(msg: string, nowMs: number): void {
    for (const ws of this.sockets) {
      if (ws.closedCode !== null) continue;
      if (ws.att.exp <= nowMs || ws.att.ep < (this.minEpochByUser.get(ws.att.uid) ?? 0)) ws.closedCode = 4401;
      else ws.received.push(msg);
    }
  }
  renewLease(ws: Socket, sessionCell: UserSessionCell, nowMs: number): boolean {
    if (!sessionCell.registerLease(ws.att.sid, this.id, ws.att.ep, nowMs + 360_000, nowMs)) {
      ws.closedCode = 4401;
      return false;
    }
    ws.att.exp = nowMs + 360_000;
    return true;
  }
}

{
  const now = 1_000_000;
  const user = new UserSessionCell();
  const chan = new ChannelCell("chan-orders");

  user.createSession("s1", now);
  const ws1 = chan.connect({ uid: "u1", sid: "s1", ep: 1, exp: now + 360_000 });
  assert.equal(chan.renewLease(ws1, user, now), true);

  // Logout revokes s1; the user logs in again as s2 with the new epoch.
  const minAuthEpoch = user.revokeSession("s1", now + 179_000);
  user.createSession("s2", now + 179_500);
  const ws2 = chan.connect({ uid: "u1", sid: "s2", ep: 2, exp: now + 539_500 });

  // A renewal racing the revocation must close the socket, not bring the lease back.
  assert.equal(chan.renewLease(ws1, user, now + 179_100), false);
  assert.equal(ws1.closedCode, 4401);

  const passive = chan.connect({ uid: "u1", sid: "s1", ep: 1, exp: now + 360_000 });
  chan.minEpochByUser.set("u1", minAuthEpoch);
  chan.broadcast("order-update", now + 180_000);
  assert.equal(passive.closedCode, 4401);
  assert.deepEqual(passive.received, []);
  // The kick for s1 must not close the newer session.
  chan.kick("u1", "s1", minAuthEpoch);
  assert.equal(ws2.closedCode, null);
  assert.deepEqual(ws2.received, ["order-update"]);
  console.log("PASS [1/3 revocation]: a racing renewal and a passive listener are closed with 4401; the session opened after logout keeps receiving");

  for (let i = 0; i < 256; i++) assert.equal(user.registerExecution("s2", `exec-${i}`, now + 180_000), 200);
  assert.equal(user.registerExecution("s2", "exec-256", now + 180_000), 429);
  user.activeExecs.delete("exec-0");
  assert.equal(user.registerExecution("s2", "exec-256", now + 180_000), 200);
  console.log("PASS [2/3 active execution cap]: the 257th is refused with 429 until one finishes");
}

// 2. Cookie CSRF and cross-site WebSocket check.
const ALLOWED_ORIGINS = new Set(["https://app.premier.dev"]);

function cookieRequestAllowed(req: { method: string; upgrade?: string; origin: string; secFetchSite?: string; contentType?: string; xPremierRpc?: string }): boolean {
  const isWs = (req.upgrade ?? "").toLowerCase() === "websocket";
  if (!isWs && ["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase())) return true;
  if (!ALLOWED_ORIGINS.has(req.origin)) return false;
  return isWs || req.contentType === "application/json" || req.xPremierRpc === "1";
}

{
  const origin = "https://app.premier.dev";
  assert.equal(cookieRequestAllowed({ method: "POST", origin, secFetchSite: "same-origin", contentType: "application/json" }), true);
  assert.equal(cookieRequestAllowed({ method: "GET", upgrade: "websocket", origin, secFetchSite: "same-origin" }), true);
  assert.equal(cookieRequestAllowed({ method: "POST", origin: "https://evil.test", secFetchSite: "cross-site", contentType: "application/json" }), false);
  assert.equal(cookieRequestAllowed({ method: "POST", origin: "", secFetchSite: "none", contentType: "application/json" }), false);
  assert.equal(cookieRequestAllowed({ method: "GET", upgrade: "websocket", origin: "https://evil.test", secFetchSite: "cross-site" }), false);
  assert.equal(cookieRequestAllowed({ method: "POST", origin, secFetchSite: "same-origin", contentType: "text/plain" }), false);
  console.log("PASS [3/3 cookie CSRF]: a cross-site POST, a missing Origin, a cross-site WebSocket and a text/plain POST are refused");
}

console.log("ALL passed (simulation of a design, no shipped code)");
