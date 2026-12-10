// SPDX-License-Identifier: MIT OR Apache-2.0
// Simulation of a design, no shipped code: the self-hosted `celld` lease of ADR-0011/0025, held as an object
// that is only replaced when its ETag matches. The in-memory store below stands in for S3; there is no celld.
import assert from "node:assert/strict";

interface Lease {
  holder: string;
  fencing_token: number;
  last_lsn: number;
  expires_at_ms: number;
  released: boolean;
}

class LeaseStore {
  lease: { etag: string; body: Lease } | null = null;
  wal = new Map<number, { fencingToken: number; pages: string[] }>();
  private etagSeq = 1;

  /** Replace the lease if its ETag is `expectedEtag` (null: only if there is none yet). Returns the new ETag, or null for a 412. */
  putIfMatch(expectedEtag: string | null, body: Lease): string | null {
    if ((this.lease?.etag ?? null) !== expectedEtag) return null;
    this.lease = { etag: `etag-${this.etagSeq++}`, body: { ...body } };
    return this.lease.etag;
  }
  /** A log segment is accepted only from the holder of the current fencing token. */
  putWalSegment(fencingToken: number, lsn: number, pages: string[]): boolean {
    if (this.lease?.body.fencing_token !== fencingToken) return false;
    this.wal.set(lsn, { fencingToken, pages });
    return true;
  }
}

// 1. The holder is killed: a standby takes over after expiry, and the old holder can no longer write.
{
  const s3 = new LeaseStore();
  const blue: Lease = { holder: "celld-blue", fencing_token: 88, last_lsn: 500, expires_at_ms: 20_000, released: false };
  const blueEtag = s3.putIfMatch(null, blue);
  assert.ok(blueEtag);
  assert.equal(s3.putWalSegment(88, 501, ["p1"]), true);

  // At 15 s the lease is still live, so the standby must wait.
  assert.ok(s3.lease && s3.lease.body.expires_at_ms > 15_000 && !s3.lease.body.released);
  // At 20.1 s it has expired: the standby replaces it with the next fencing token.
  assert.ok(s3.putIfMatch(blueEtag, { holder: "celld-standby", fencing_token: 89, last_lsn: 501, expires_at_ms: 40_100, released: false }));

  assert.equal(s3.putIfMatch(blueEtag, { ...blue, expires_at_ms: 50_000 }), null, "the old holder renewed a lease it lost");
  assert.equal(s3.putWalSegment(88, 502, ["stale"]), false, "the old holder wrote a log segment");
  assert.equal(s3.putWalSegment(89, 502, ["clean"]), true);
  console.log("PASS [1/2 unplanned takeover]: the standby took the lease with token 89; the old holder's renewal and log write were refused");
}

// 2. Planned handoff: drain, flush the last log segment, release; the successor catches up before serving.
{
  const s3 = new LeaseStore();
  const blue: Lease = { holder: "celld-blue", fencing_token: 90, last_lsn: 1040, expires_at_ms: 50_000, released: false };
  const blueEtag = s3.putIfMatch(null, blue);
  assert.ok(blueEtag);
  assert.equal(s3.putWalSegment(90, 1042, ["final"]), true);
  const releasedEtag = s3.putIfMatch(blueEtag, { ...blue, last_lsn: 1042, released: true });
  assert.ok(releasedEtag);

  // The successor sees the release at once, with no expiry to wait for, but its local log is behind.
  const lease = s3.lease?.body;
  assert.ok(lease?.released);
  let greenLsn = 1040;
  assert.ok(greenLsn < lease.last_lsn, "the successor must not serve while behind");
  assert.ok(s3.wal.has(1042));
  greenLsn = 1042;
  assert.ok(greenLsn >= lease.last_lsn);

  assert.ok(s3.putIfMatch(releasedEtag, { holder: "celld-green", fencing_token: lease.fencing_token + 1, last_lsn: greenLsn, expires_at_ms: 51_400, released: false }));
  assert.equal(s3.putWalSegment(91, 1043, ["green"]), true);
  assert.equal(s3.putWalSegment(90, 1043, ["stale"]), false);
  console.log("PASS [2/2 planned handoff]: flush, release, catch up to the released position, then take the lease with token 91");
}

console.log("ALL passed (simulation of a design, no shipped code)");
