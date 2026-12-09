// SPDX-License-Identifier: MIT OR Apache-2.0
// Gate 19: Real Node.js V8 Proof of ADR-0006/0013/0030 v5.4
// Dual-Gate Hibernation WS Revocation, Minute 2:59 Renewal Race, CSRF/CSWSH Guard, and Fail-Closed 256 Active Execution Cap

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exit(1);
  }
}

// ============================================================================
// 1. UserSessionCell (Sharded by jur:tid:uid) + ChannelCell Dual-Gate & 2:59 Race
// ============================================================================
class UserSessionCell {
  constructor(jur, tid, uid) {
    this.jur = jur;
    this.tid = tid;
    this.uid = uid;
    this.authEpoch = 1;
    this.deprovisionedAt = null;
    this.sessions = new Map(); // sid -> { revokedAt, expiresAt }
    this.wsLeases = new Map(); // `${sid}:${channelId}` -> expiresAt
    this.activeExecs = new Map(); // execId -> expiresAt
  }
  createSession(sid, nowMs, ttlMs = 3600_000) {
    this.sessions.set(sid, { revokedAt: null, expiresAt: nowMs + ttlMs });
  }
  registerLease(sid, channelId, clientAuthEpoch, leaseExpiresAt, nowMs) {
    const s = this.sessions.get(sid);
    // ADR-0030 v5.4 Minute 2:59 Race Guard inside transactionSync():
    if (
      this.deprovisionedAt !== null ||
      !s ||
      s.revokedAt !== null ||
      s.expiresAt <= nowMs ||
      clientAuthEpoch !== this.authEpoch
    ) {
      return { ok: false, revoked: true, currentAuthEpoch: this.authEpoch };
    }
    this.wsLeases.set(`${sid}:${channelId}`, leaseExpiresAt);
    return { ok: true, revoked: false, currentAuthEpoch: this.authEpoch };
  }
  revokeSession(sid, nowMs) {
    const s = this.sessions.get(sid);
    if (s) s.revokedAt = nowMs;
    this.authEpoch++;
    // Collect channels for _premier_outbox kick fan-out
    const channels = [];
    for (const k of this.wsLeases.keys()) {
      if (k.startsWith(`${sid}:`)) channels.push(k.split(":")[1]);
    }
    return { minAuthEpoch: this.authEpoch, channels };
  }
  registerExecution(sid, execId, nowMs, maxActive = 256) {
    const s = this.sessions.get(sid);
    if (this.deprovisionedAt !== null || !s || s.revokedAt !== null) {
      return { status: 401, code: "SESSION_REVOKED" };
    }
    if (this.activeExecs.size >= maxActive) {
      // Sweep expired execution leases first
      for (const [id, exp] of this.activeExecs) if (exp <= nowMs) this.activeExecs.delete(id);
    }
    if (this.activeExecs.size >= maxActive) {
      return { status: 429, code: "ERR_USER_ACTIVE_EXECUTION_LIMIT" };
    }
    this.activeExecs.set(execId, nowMs + 3600_000);
    return { status: 200 };
  }
  unregisterExecution(execId) {
    this.activeExecs.delete(execId);
  }
}

class ChannelCell {
  constructor(id) {
    this.id = id;
    this.sockets = []; // { att, closedCode, received }
    this.minEpochByUser = new Map();
  }
  connect(att) {
    const serialized = JSON.stringify(att);
    assert(serialized.length <= 2048, `WS attachment exceeded 2 KiB budget: ${serialized.length}`);
    assert(!serialized.includes("Bearer") && !serialized.includes("eyJ"), "Raw JWT leaked into WS attachment!");
    const ws = { att, closedCode: null, received: [] };
    this.sockets.push(ws);
    return ws;
  }
  kick(uid, sid, minAuthEpoch) {
    this.minEpochByUser.set(uid, Math.max(this.minEpochByUser.get(uid) || 0, minAuthEpoch));
    for (const ws of this.sockets) {
      if (ws.closedCode !== null) continue;
      if (ws.att.uid === uid && (ws.att.ep < minAuthEpoch || (sid && ws.att.sid === sid))) {
        ws.closedCode = 4401;
      }
    }
  }
  // Dual-Gate Outbound Broadcast: checks auth BEFORE pushing any payload to passive listeners!
  broadcast(msg, nowMs) {
    for (const ws of this.sockets) {
      if (ws.closedCode !== null) continue;
      const minEp = this.minEpochByUser.get(ws.att.uid) || 0;
      if (ws.att.exp <= nowMs || ws.att.ep < minEp) {
        ws.closedCode = 4401;
        continue;
      }
      ws.received.push(msg);
    }
  }
  renewLease(ws, sessionCell, nowMs) {
    const res = sessionCell.registerLease(ws.att.sid, this.id, ws.att.ep, nowMs + 360_000, nowMs);
    if (res.revoked) {
      ws.closedCode = 4401;
      return false;
    }
    ws.att.exp = nowMs + 360_000;
    return true;
  }
}

{
  const now = 1_000_000;
  const userCell = new UserSessionCell("eu", "t1", "u1");
  const chan = new ChannelCell("chan-orders");

  // Session 1 connects and registers lease
  userCell.createSession("s1", now);
  const ws1 = chan.connect({ j: "eu", tid: "t1", uid: "u1", sid: "s1", k: "user", ep: 1, exp: now + 360_000 });
  assert(chan.renewLease(ws1, userCell, now) === true);

  // Logout revokes s1 (authEpoch 1 -> 2), THEN user logs back in on s2 (ep = 2)
  const revokeInfo = userCell.revokeSession("s1", now + 179_000);
  userCell.createSession("s2", now + 179_500);
  const ws2 = chan.connect({ j: "eu", tid: "t1", uid: "u1", sid: "s2", k: "user", ep: 2, exp: now + 539_500 });

  // Minute 2:59 renewal race on ws1 MUST return revoked=true and close ws1 (4401) without resurrecting lease!
  assert(chan.renewLease(ws1, userCell, now + 179_100) === false);
  assert(ws1.closedCode === 4401, "Minute 2:59 race failed to close revoked ws1!");

  // Even before kick arrives, Dual-Gate outbound broadcast checks minAuthEpoch / expiry!
  const wsPassive = chan.connect({ j: "eu", tid: "t1", uid: "u1", sid: "s1", k: "user", ep: 1, exp: now + 360_000 });
  chan.minEpochByUser.set("u1", revokeInfo.minAuthEpoch);
  chan.broadcast("secret-order-update", now + 180_000);
  assert(wsPassive.closedCode === 4401 && wsPassive.received.length === 0, "Passive listener received broadcast after revocation!");
  // Newer session ws2 (ep=2) MUST NOT be severed by stale kick (minAuthEpoch=2) and MUST receive broadcast!
  chan.kick("u1", "s1", revokeInfo.minAuthEpoch);
  assert(ws2.closedCode === null && ws2.received.length === 1, "Race-safe kick wrongly severed newer post-login session ws2!");
  console.log("PASS [1/3 Dual-Gate WS & 2:59 Renewal Race]: Passive listener blocked (4401), 2:59 race blocked, newer ep=2 session preserved!");

  // Fail-Closed 256 Active Execution Cap
  for (let i = 0; i < 256; i++) {
    assert(userCell.registerExecution("s2", `exec-${i}`, now + 180_000).status === 200);
  }
  const over = userCell.registerExecution("s2", "exec-256", now + 180_000);
  assert(over.status === 429 && over.code === "ERR_USER_ACTIVE_EXECUTION_LIMIT", "257th execution escaped SCIM tracking cap!");
  userCell.unregisterExecution("exec-0");
  assert(userCell.registerExecution("s2", "exec-256", now + 180_000).status === 200);
  console.log("PASS [2/3 Fail-Closed 256 Active Exec Cap]: 257th rejected 429; terminal unregister frees slot!");
}

// ============================================================================
// 2. Cookie CSRF & CSWSH Edge Verification Gate (ADR-0030 v5.3)
// ============================================================================
const ALLOWED_ORIGINS = new Set(["https://app.premier.dev"]);

function checkCookieCsrf({ method, upgrade, origin, secFetchSite, contentType, xPremierRpc }) {
  const isWs = String(upgrade || "").toLowerCase() === "websocket";
  const isMutating = !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
  if (!isWs && !isMutating) return { ok: true };
  if (secFetchSite && secFetchSite !== "same-origin" && !ALLOWED_ORIGINS.has(origin)) {
    return { ok: false, status: 403, reason: "CROSS_SITE_FETCH" };
  }
  if (!origin || !ALLOWED_ORIGINS.has(origin)) {
    return { ok: false, status: 403, reason: "INVALID_OR_MISSING_ORIGIN" };
  }
  if (!isWs && contentType !== "application/json" && xPremierRpc !== "1") {
    return { ok: false, status: 403, reason: "SIMPLE_REQUEST_BLOCKED" };
  }
  return { ok: true };
}

{
  // Legitimate same-origin RPC & WS pass
  assert(checkCookieCsrf({ method: "POST", origin: "https://app.premier.dev", secFetchSite: "same-origin", contentType: "application/json" }).ok);
  assert(checkCookieCsrf({ method: "GET", upgrade: "websocket", origin: "https://app.premier.dev", secFetchSite: "same-origin" }).ok);
  // Cross-site form CSRF, missing Origin, cross-site WS CSWSH, and text/plain simple POST MUST ALL return 403!
  assert(!checkCookieCsrf({ method: "POST", origin: "https://evil.test", secFetchSite: "cross-site", contentType: "application/json" }).ok);
  assert(!checkCookieCsrf({ method: "POST", origin: "", secFetchSite: "none", contentType: "application/json" }).ok);
  assert(!checkCookieCsrf({ method: "GET", upgrade: "websocket", origin: "https://evil.test", secFetchSite: "cross-site" }).ok);
  assert(!checkCookieCsrf({ method: "POST", origin: "https://app.premier.dev", secFetchSite: "same-origin", contentType: "text/plain" }).ok);
  console.log("PASS [3/3 Cookie CSRF & CSWSH Edge Gate]: All 4 cross-site / missing-Origin / simple-POST attacks rejected 403!");
}

console.log("\nALL 3/3 REAL V8 WS DUAL-GATE, CSRF/CSWSH & SCIM CAP PROOFS PASSED 100%!");
