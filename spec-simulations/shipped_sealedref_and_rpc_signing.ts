// SPDX-License-Identifier: MIT OR Apache-2.0
// Shipped code: sealRef / verifySealedRef and signRpcRequest / verifyRpcRequest (packages/runtime/src/crypto.ts).
import assert from "node:assert/strict";
import { SealedRef } from "../packages/core/src/index.ts";
import { sealRef, signRpcRequest, verifyRpcRequest, verifySealedRef, type KeyRing, type SealedRefAad } from "../packages/runtime/src/index.ts";

const keyRing: KeyRing = { activeKid: "k1", keys: { k1: "sim-hmac-key-v1-32-bytes-long!!!!" } };
const rotated: KeyRing = { activeKid: "k2", keys: { ...keyRing.keys, k2: "sim-hmac-key-v2-32-bytes-long!!!!" } };

// 1. A sealed reference only opens for the execution, step and purpose it was sealed for, and only until it expires.
{
  const aad: SealedRefAad = { tenantId: "t_acme", workflowId: "refund", executionId: "exec_1", stepSeq: 3, purpose: "stripe-hold" };
  const expiresAtMs = 1_800_000_000_000;
  const nowMs = expiresAtMs - 1000;
  const sealed = await sealRef({ holdId: "ch_99" }, { keyRing, aad, expiresAtMs });
  assert.deepEqual(await verifySealedRef(sealed, { keyRing: rotated, expectedAad: aad, nowMs }), { holdId: "ch_99" });

  const others: SealedRefAad[] = [
    { ...aad, tenantId: "t_other" },
    { ...aad, workflowId: "payout" },
    { ...aad, executionId: "exec_2" },
    { ...aad, stepSeq: 4 },
    { ...aad, purpose: "stripe-capture" },
  ];
  for (const expectedAad of others) {
    await assert.rejects(() => verifySealedRef(sealed, { keyRing, expectedAad, nowMs }), /PREMIER_E_SEALED_REF_TAMPERED/);
  }
  await assert.rejects(() => verifySealedRef(sealed, { keyRing, expectedAad: aad, nowMs: expiresAtMs + 1 }), /PREMIER_E_SEALED_REF_EXPIRED/);
  await assert.rejects(
    () => verifySealedRef(sealed, { keyRing: { activeKid: "k9", keys: { k9: "sim-hmac-key-v9-32-bytes-long!!!!" } }, expectedAad: aad, nowMs }),
    /PREMIER_E_SEALED_REF_UNKNOWN_KID/,
  );
  const flipped = sealed.token.slice(0, -1) + (sealed.token.endsWith("A") ? "B" : "A");
  await assert.rejects(() => verifySealedRef(new SealedRef(flipped), { keyRing, expectedAad: aad, nowMs }), /PREMIER_E_SEALED_REF_TAMPERED/);
  console.log(`PASS [1/2 SealedRef]: opens under a rotated key ring; refused for ${others.length} other bindings, after expiry, for an unknown key id and for an edited signature`);
}

// 2. A signed RPC request is good once, for one cell, one body and a short time.
{
  const nowMs = 1_800_000_000_000;
  const request = { method: "POST", pathname: "/rpc", body: JSON.stringify([{ id: 1, method: "orders.charge", args: { amount: 4200 } }]), cellId: "cell-a" };
  const headers = await signRpcRequest({ ...request, kid: "k1", secret: keyRing.keys.k1 as string, tsMs: nowMs, nonce: "n-1" });
  const seen = new Set<string>();
  const checkAndRecordNonce = (nonce: string) => !seen.has(nonce) && !!seen.add(nonce);
  const verify = (over: Partial<Parameters<typeof verifyRpcRequest>[0]> = {}) => verifyRpcRequest({ ...request, headers, keyRing, nowMs, checkAndRecordNonce, ...over });
  const code = async (over: Partial<Parameters<typeof verifyRpcRequest>[0]>) => {
    const r = await verify(over);
    return r.ok ? "ok" : r.code;
  };

  // Every refusal below happens before the nonce is recorded, so the genuine request still goes through afterwards.
  assert.equal(await code({ cellId: "cell-b" }), "PREMIER_E_RPC_AUTH_SIG");
  assert.equal(await code({ body: request.body.replace("4200", "9900") }), "PREMIER_E_RPC_AUTH_SIG");
  assert.equal(await code({ pathname: "/admin" }), "PREMIER_E_RPC_AUTH_SIG");
  assert.equal(await code({ nowMs: nowMs + 60_001 }), "PREMIER_E_RPC_AUTH_EXPIRED");
  assert.equal(await code({ keyRing: { activeKid: "k9", keys: { k9: "sim-hmac-key-v9-32-bytes-long!!!!" } } }), "PREMIER_E_RPC_AUTH_KID");
  assert.equal(await code({ headers: { ...headers, "x-premier-sig": undefined } }), "PREMIER_E_RPC_AUTH_MISSING");
  assert.equal(seen.size, 0);
  assert.deepEqual(await verify(), { ok: true, kid: "k1" });
  assert.equal(await code({}), "PREMIER_E_RPC_REPLAY");
  console.log("PASS [2/2 RPC signing]: accepted once; refused for another cell, body or path, outside 60 s, for an unknown key id, with a header missing, and on replay");
}

console.log("ALL shipped SealedRef and RPC signing checks passed");
