// SPDX-License-Identifier: MIT OR Apache-2.0
// Run a generated starter image twice against the same disposable local volume.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createPremierClient } from "../packages/client/src/index.ts";
import { signRpcRequest } from "../packages/runtime/src/index.ts";

const image = process.argv[2];
assert.ok(image && !image.startsWith("-"), "Usage: node scripts/verify-container.ts <local-starter-image>");
const secret = randomUUID();
const docker = (...args: string[]) => execFileSync("docker", args, {
  encoding: "utf8", timeout: 60_000,
  env: { ...process.env, PREMIER_RPC_KEY: secret, STRIPE_KEY: "local-simulation" },
}).trim();
const volume = docker("volume", "create", "premier-check-" + randomUUID());
const executionId = "refund:" + randomUUID();
try {
  for (const phase of ["start", "resume"]) {
    const id = docker("run", "--pull=never", "--detach", "--publish", "127.0.0.1::8787",
      "--volume", volume + ":/data", "--env", "PREMIER_RPC_KEY", "--env", "STRIPE_KEY", image);
    try {
      const logs = spawn("docker", ["logs", "--follow", id], { timeout: 30_000 });
      try {
        let output = "";
        for await (const chunk of logs.stdout) {
          output += chunk;
          if (output.includes("Premier listening on")) break;
        }
        assert.match(output, /Premier listening on/, "Container did not start");
      } finally {
        logs.kill();
      }
      const baseUrl = "http://" + docker("port", id, "8787/tcp");
      assert.equal((await fetch(baseUrl + "/healthz")).status, 200);
      const rpc = createPremierClient({ baseUrl, headers: request => signRpcRequest({
        ...request, kid: "k1", secret, tsMs: Date.now(), nonce: randomUUID(), cellId: "default",
      }) });
      if (phase === "start") {
        const state = await rpc.call<{ waitKind: string }>("premier.start", [{
          executionId, workflow: "refund-agent", input: { orderId: "test", amountCents: 2500, reason: "Late" },
        }]);
        assert.equal(state.waitKind, "WaitEvent");
        docker("kill", id);
      } else {
        const state = await rpc.call<{ status: string }>("premier.deliverEvent", [{
          executionId, eventName: "manager-approval", payload: { approved: true },
        }]);
        assert.equal(state.status, "COMPLETED");
        docker("stop", id);
      }
    } finally {
      docker("rm", "--force", id);
    }
  }
  console.log("PASS: signed refund resumed from the original volume after forced container exit");
} finally {
  docker("volume", "rm", volume);
}
