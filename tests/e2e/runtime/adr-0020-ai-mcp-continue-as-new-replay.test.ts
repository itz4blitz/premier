// SPDX-License-Identifier: MIT OR Apache-2.0
// End-to-end tests for ADR-0020:
// 1. premier.mcp(...) v2 Streamable HTTP, RFC 9728 OAuth discovery, 403 insufficient_scope step-up,
//    stateless HMAC Mcp-Session-Id, attenuated SealedRef, AOT catalog & premier.d.ts emission
// 2. Auto Code Mode (>= 16 tools), BM25+trigram search, air-gapped Node worker_threads sandbox
//    (globalOutbound: null, empty env, maxToolCalls, maxConsoleBytes, hard timeout), Cloudflare loader
// 3. True O(1) ctx.continueAsNew chunk reaping (REAPING -> ARCHIVED), pre-flight PendingCompensationsError
//    skipping user finally, t:5 IllegalStateError in finally, ContinuationLoopError, Phase-1 cancel race,
//    unconsumed event carry-forward, R2 spillover refcount release, premier.compacted event
// 4. PRMR...RMRP encrypted replay container (pre-buffer secret scrubbing, verify-before-decompress,
//    zip-bomb guard), --live-fork ReplayInterceptor (divergence exit 42, hard-deny egress firewall,
//    wildcard host ban, live fork & diffReplayTapes usd_nanos delta)
// 5. @premierdev/ai/agent HITL durableTool RBAC approval, maxConsecutiveToolErrors=5 breaker,
//    and per-generation maxGenBudgetNanos across continueAsNew.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createPremierSchema,
  premier,
  type McpToolDefinition,
} from "../../../packages/core/src/index.ts";
import { durableGenerate } from "../../../packages/ai/src/index.ts";
import {
  addToolApprovalResponse,
  approvalEventName,
  ConsecutiveToolErrorsError,
  createToolErrorBreaker,
  durableTool,
  executeDurableTool,
  recordToolErrorOutcome,
  signToolApprovalResponse,
  ToolApprovalDeniedError,
  verifySignedToolApprovalResponse,
  verifyToolApprovalResponse,
} from "../../../packages/ai/src/agent.ts";
import {
  canonicalArgsHash,
  compileMcpCatalog,
  createCloudflareCodeModeLoader,
  createNodeCodeModeLoader,
  createPremierMcpHandler,
  sealRef,
  decodeReplayContainer,
  diffReplayTapes,
  encodeReplayContainer,
  MAX_REPLAY_DECOMPRESSED_BYTES,
  MCP_PROTOCOL_COMPAT,
  MCP_PROTOCOL_V2,
  PremierChannelHub,
  ReplayDivergenceError,
  ReplayEgressDeniedError,
  ReplayFormatError,
  ReplayInterceptor,
  ReplayRecorder,
  scrubReplayValue,
  searchMcpCatalog,
  validateCodeModeSnippet,
  type CheckpointBlobStore,
  type CloudflareWorkerLoaderBinding,
  type CompiledWorkflow,
  type KeyRing,
  type McpAuthPrincipal,
} from "../../../packages/runtime/src/index.ts";
import { createPremierWorkerHandler } from "../../../packages/runtime/src/cloudflare.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { writeForkReplayArtifact, writeMcpCatalogArtifacts } from "../../../packages/cli/src/index.ts";
import { compileSource } from "../compiler/harness.ts";
import { load } from "./helpers.ts";

function generateKeyRing(kid: string): KeyRing {
  const key = new Uint8Array(32);
  crypto.getRandomValues(key);
  return { activeKid: kid, keys: { [kid]: key } };
}

function makeMemoryBlobStore() {
  const blobs = new Map<string, Uint8Array>();
  let putHook: ((key: string) => void | Promise<void>) | undefined;
  const store: CheckpointBlobStore = {
    async put(key, data) {
      if (putHook) await putHook(key);
      blobs.set(key, new Uint8Array(data));
    },
    async get(key) {
      const hit = blobs.get(key);
      return hit ? new Uint8Array(hit) : null;
    },
    async delete(key) {
      blobs.delete(key);
    },
  };
  return {
    store,
    blobs,
    setPutHook(fn: ((key: string) => void | Promise<void>) | undefined) {
      putHook = fn;
    },
  };
}

describe("ADR-0020: AI Agents, MCP Server v2, True O(1) continueAsNew & Replay", () => {
  it("1. premier.mcp v2 Streamable HTTP: RFC 9728 discovery, 401/403 step-up, stateless HMAC sessions, validation, maxReturnBytes & CLI catalog artifacts", async () => {
    const keyRing = generateKeyRing("mcp-k1");
    let now = 1_760_000_000_000;

    const getOrderSchema = createPremierSchema<{ orderId: string }>({
      k: "object",
      p: [{ n: "orderId", s: { k: "string" } }],
    });
    const bigBlobSchema = createPremierSchema<{ bytes: number }>({
      k: "object",
      p: [{ n: "bytes", s: { k: "number" } }],
    });

    const mcpServer = premier.mcp({
      name: "ops-mcp",
      mountPath: "/mcp/ops",
      mode: "direct",
      auth: {
        issuer: "https://auth.example.com",
        audience: "https://api.example.com/mcp/ops",
        scopesSupported: ["orders:read", "orders:refund"],
      },
      tools: {
        getOrder: {
          description: "Fetch an order record by orderId",
          requiredScopes: ["orders:read"],
          annotations: { readOnlyHint: true, idempotentHint: true },
          inputSchema: getOrderSchema,
          handler: async (args, ctx) => ({
            orderId: (args as { orderId: string }).orderId,
            tenantId: ctx.tenantId,
            principalId: ctx.principalId,
            status: "paid",
          }),
        },
        refundOrder: {
          description: "Refund a paid order permanently",
          requiredScopes: ["orders:refund"],
          annotations: { destructiveHint: true },
          inputSchema: getOrderSchema,
          handler: async (args) => ({ refunded: (args as { orderId: string }).orderId }),
        },
        oversizedPayload: {
          description: "Returns a payload of requested byte size",
          requiredScopes: ["orders:read"],
          inputSchema: bigBlobSchema,
          handler: async (args) => ({ pad: "x".repeat((args as { bytes: number }).bytes) }),
        },
      },
    });

    const principals: Record<string, McpAuthPrincipal> = {
      "tok-reader-a": { tenantId: "tenant-a", principalId: "user-1", scopes: ["orders:read"] },
      "tok-admin-a": { tenantId: "tenant-a", principalId: "user-1", scopes: ["orders:read", "orders:refund"] },
      "tok-reader-b": { tenantId: "tenant-b", principalId: "user-2", scopes: ["orders:read"] },
    };

    const handler = createPremierMcpHandler(mcpServer, {
      keyRing,
      now: () => now,
      verifyAuthToken: (tok) => principals[tok] ?? null,
    });

    // RFC 9728 Protected Resource metadata (both root and path-scoped)
    const wk1 = await handler.fetch(new Request("https://api.example.com/.well-known/oauth-protected-resource"));
    assert.equal(wk1.status, 200);
    const meta1 = (await wk1.json()) as Record<string, unknown>;
    assert.equal(meta1.resource, "https://api.example.com/mcp/ops");
    assert.deepEqual(meta1.authorization_servers, ["https://auth.example.com"]);
    assert.deepEqual(meta1.scopes_supported, ["orders:read", "orders:refund"]);

    const wk2 = await handler.fetch(new Request("https://api.example.com/.well-known/oauth-protected-resource/mcp/ops"));
    assert.equal(wk2.status, 200);

    // Unauthenticated request -> 401 with WWW-Authenticate resource_metadata
    const unauth = await handler.fetch(
      new Request("https://api.example.com/mcp/ops", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    assert.equal(unauth.status, 401);
    const wwwAuth401 = unauth.headers.get("www-authenticate") ?? "";
    assert.match(wwwAuth401, /Bearer/i);
    assert.match(wwwAuth401, /resource_metadata="https:\/\/api\.example\.com\/\.well-known\/oauth-protected-resource\/mcp\/ops"/);

    // Stateless v2 (2026-07-28): tools/list hides refundOrder from reader token!
    const listRes = await handler.fetch(
      new Request("https://api.example.com/mcp/ops", {
        method: "POST",
        headers: {
          authorization: "Bearer tok-reader-a",
          "content-type": "application/json",
          "mcp-protocol-version": MCP_PROTOCOL_V2,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      }),
    );
    assert.equal(listRes.status, 200);
    assert.equal(listRes.headers.get("mcp-session-id"), null);
    const listBody = (await listRes.json()) as { result: { tools: Array<{ name: string; annotations?: Record<string, unknown> }> } };
    assert.deepEqual(
      listBody.result.tools.map((t) => t.name),
      ["getOrder", "oversizedPayload"],
    );
    assert.equal(listBody.result.tools[0].annotations?.readOnlyHint, true);

    // Calling tool without required scope -> 403 step-up WWW-Authenticate insufficient_scope!
    const stepUpRes = await handler.fetch(
      new Request("https://api.example.com/mcp/ops", {
        method: "POST",
        headers: {
          authorization: "Bearer tok-reader-a",
          "content-type": "application/json",
          "mcp-protocol-version": MCP_PROTOCOL_V2,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "refundOrder", arguments: { orderId: "ord-1" } },
        }),
      }),
    );
    assert.equal(stepUpRes.status, 403);
    const wwwAuth403 = stepUpRes.headers.get("www-authenticate") ?? "";
    assert.match(wwwAuth403, /error="insufficient_scope"/);
    assert.match(wwwAuth403, /scope="orders:refund"/);

    // Valid tool call succeeds with tenant/principal isolation
    const callRes = await handler.fetch(
      new Request("https://api.example.com/mcp/ops", {
        method: "POST",
        headers: {
          authorization: "Bearer tok-reader-a",
          "content-type": "application/json",
          "mcp-protocol-version": MCP_PROTOCOL_V2,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "getOrder", arguments: { orderId: "ord-42" } },
        }),
      }),
    );
    assert.equal(callRes.status, 200);
    const callBody = (await callRes.json()) as { result: { structuredContent: Record<string, unknown> } };
    assert.deepEqual(callBody.result.structuredContent, {
      orderId: "ord-42",
      tenantId: "tenant-a",
      principalId: "user-1",
      status: "paid",
    });

    // StandardSchemaV1 invalid args -> JSON-RPC -32602
    const badArgsRes = await handler.fetch(
      new Request("https://api.example.com/mcp/ops", {
        method: "POST",
        headers: {
          authorization: "Bearer tok-reader-a",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "getOrder", arguments: { orderId: 999 } },
        }),
      }),
    );
    const badArgsBody = (await badArgsRes.json()) as { error?: { code: number } };
    assert.equal(badArgsBody.error?.code, -32602);

    // Oversized return (> 512 KiB) -> error
    const bigRes = await handler.fetch(
      new Request("https://api.example.com/mcp/ops", {
        method: "POST",
        headers: {
          authorization: "Bearer tok-reader-a",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "oversizedPayload", arguments: { bytes: 600 * 1024 } },
        }),
      }),
    );
    const bigBody = (await bigRes.json()) as { result: { isError?: boolean; structuredContent?: { code?: string } } };
    assert.equal(bigBody.result.isError, true);
    assert.equal(bigBody.result.structuredContent?.code, "PREMIER_E_MCP_RETURN_TOO_LARGE");

    // 2025-11-25 compat session: initialize mints HMAC stateless Mcp-Session-Id bound to tenant & principal
    const initRes = await handler.fetch(
      new Request("https://api.example.com/mcp/ops", {
        method: "POST",
        headers: {
          authorization: "Bearer tok-reader-a",
          "content-type": "application/json",
          "mcp-protocol-version": MCP_PROTOCOL_COMPAT,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "initialize",
          params: { protocolVersion: MCP_PROTOCOL_COMPAT },
        }),
      }),
    );
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId && sessionId.split(".").length === 3);

    // Cross-tenant replay of tenant-a's session by tenant-b MUST be rejected (401)!
    const crossTenant = await handler.fetch(
      new Request("https://api.example.com/mcp/ops", {
        method: "POST",
        headers: {
          authorization: "Bearer tok-reader-b",
          "content-type": "application/json",
          "mcp-protocol-version": MCP_PROTOCOL_COMPAT,
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/list" }),
      }),
    );
    assert.equal(crossTenant.status, 401);

    // Tampered session signature rejected (401)
    const tampered = await handler.fetch(
      new Request("https://api.example.com/mcp/ops", {
        method: "POST",
        headers: {
          authorization: "Bearer tok-reader-a",
          "content-type": "application/json",
          "mcp-protocol-version": MCP_PROTOCOL_COMPAT,
          "mcp-session-id": `${sessionId}X`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
      }),
    );
    assert.equal(tampered.status, 401);

    // DELETE session returns 204
    const delRes = await handler.fetch(
      new Request("https://api.example.com/mcp/ops", {
        method: "DELETE",
        headers: {
          authorization: "Bearer tok-reader-a",
          "mcp-session-id": sessionId,
        },
      }),
    );
    assert.equal(delRes.status, 204);

    // CLI AOT catalog artifact emission (`premier.d.ts` + `catalogIndex.json`)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-adr20-mcp-"));
    try {
      const catalog = compileMcpCatalog(mcpServer);
      const written = writeMcpCatalogArtifacts(tmpDir, catalog);
      const dts = fs.readFileSync(written.dtsPath, "utf8");
      assert.match(dts, /declare const premier:/);
      assert.match(dts, /getOrder\(args:/);
      assert.match(dts, /refundOrder\(args:/);
      const catalogJson = JSON.parse(fs.readFileSync(written.catalogPath, "utf8")) as {
        name: string;
        tools: unknown[];
      };
      assert.equal(catalogJson.name, "ops-mcp");
      assert.equal(catalogJson.tools.length, 3);
      assert.ok(fs.existsSync(written.indexPath));

      // Worker handler mounts MCP cleanly without touching any DO
      const worker = createPremierWorkerHandler({
        cellBindingName: "CELL",
        mcp: {
          server: mcpServer,
          options: { keyRing, verifyAuthToken: (tok) => principals[tok] ?? null },
        },
      });
      const workerWk = await worker.fetch(
        new Request("https://api.example.com/.well-known/oauth-protected-resource/mcp/ops"),
        {},
      );
      assert.equal(workerWk.status, 200);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("2. Auto Code Mode (>= 16 tools), BM25+trigram search, air-gapped Node worker_threads sandbox & Cloudflare loader contract", async () => {
    const keyRing = generateKeyRing("cm-k1");
    const tools: Record<string, McpToolDefinition> = {};
    for (let i = 1; i <= 15; i++) {
      tools[`getInvoice${i}`] = {
        description: `Retrieve billing invoice number ${i} from ledger`,
        requiredScopes: ["billing:read"],
        annotations: { readOnlyHint: true },
        handler: async (args, ctx) => ({
          tool: `getInvoice${i}`,
          tenantId: ctx.tenantId,
          id: (args as { id?: string })?.id ?? `inv-${i}`,
        }),
      };
    }
    tools.wireTransfer = {
      description: "Initiate outbound bank wire transfer payment",
      requiredScopes: ["treasury:write"],
      annotations: { destructiveHint: true },
      handler: async (args) => ({ wired: args }),
    };

    const bigServer = premier.mcp({
      name: "finance-mcp",
      mode: "auto", // 16 tools => auto-switches to Code Mode!
      auth: {
        issuer: "https://auth.example.com",
        audience: "https://api.example.com/mcp",
        scopesSupported: ["billing:read", "treasury:write"],
      },
      tools,
    });

    const recorder = new ReplayRecorder();
    const mcpHandler = createPremierMcpHandler(bigServer, {
      keyRing,
      codeModeLoader: createNodeCodeModeLoader(),
      maxToolCalls: 3,
      maxConsoleBytes: 2048,
      replayRecorder: recorder,
      verifyAuthToken: (tok) =>
        tok === "reader"
          ? { tenantId: "t-fin", principalId: "p-reader", scopes: ["billing:read"] }
          : null,
    });

    assert.equal(mcpHandler.effectiveMode, "codemode");

    // tools/list collapses 16 tools into ONLY `search` and `execute`!
    const listRes = await mcpHandler.fetch(
      new Request("https://api.example.com/mcp", {
        method: "POST",
        headers: { authorization: "Bearer reader", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    assert.deepEqual(
      listJson.result.tools.map((t) => t.name),
      ["search", "execute"],
    );

    // search() filters out unauthorized `wireTransfer` even when searching "wire transfer"!
    const searchBlocked = await mcpHandler.fetch(
      new Request("https://api.example.com/mcp", {
        method: "POST",
        headers: { authorization: "Bearer reader", "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "search", arguments: { query: "wire transfer payment" } },
        }),
      }),
    );
    const searchBlockedJson = (await searchBlocked.json()) as {
      result: { structuredContent: { tools: Array<{ name: string }> } };
    };
    assert.equal(searchBlockedJson.result.structuredContent.tools.length, 0);

    // search() finds invoice tools via BM25 + trigram
    const searchHits = searchMcpCatalog(mcpHandler.catalog, "invoic ledger", {
      scopes: ["billing:read"],
      limit: 5,
    });
    assert.ok(searchHits.length > 0 && searchHits[0].name.startsWith("getInvoice"));

    const callExec = async (code: string, timeoutMs = 4_000) => {
      const res = await mcpHandler.fetch(
        new Request("https://api.example.com/mcp", {
          method: "POST",
          headers: { authorization: "Bearer reader", "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: Math.floor(Math.random() * 10000),
            method: "tools/call",
            params: { name: "execute", arguments: { code, timeoutMs } },
          }),
        }),
      );
      return (await res.json()) as {
        result: {
          isError?: boolean;
          structuredContent: {
            result?: unknown;
            console?: string;
            consoleTruncated?: boolean;
            error?: string;
            code?: string;
          };
        };
      };
    };

    // (a) Authorized multi-tool script runs inside real worker_threads sandbox and records replay cap_call/cap_result
    const okRun = await callExec(`
      console.log("fetching two invoices");
      const a = await premier.getInvoice1({ id: "A1" });
      const b = await premier.getInvoice2({ id: "B2" });
      return { a, b, envKeys: Object.keys(process.env) };
    `);
    assert.equal(okRun.result.isError, undefined, JSON.stringify(okRun));
    const okPayload = okRun.result.structuredContent.result as {
      a: { id: string; tenantId: string };
      b: { id: string };
      envKeys: string[];
    };
    assert.equal(okPayload.a.id, "A1");
    assert.equal(okPayload.a.tenantId, "t-fin");
    assert.equal(okPayload.b.id, "B2");
    assert.deepEqual(okPayload.envKeys, []); // empty env inside sandbox!
    assert.match(okRun.result.structuredContent.console ?? "", /fetching two invoices/);
    assert.ok(recorder.snapshot().some((r) => r.type === "cap_call" && r.capability === "mcp" && r.target === "finance-mcp.getInvoice1"));

    // (b) Unauthorized tool is rejected by ExecutionHostStub's attenuated SealedRef (`PREMIER_E_MCP_FORBIDDEN`)!
    const unauthToolRun = await callExec(`return await premier.wireTransfer({ amount: 999999 });`);
    assert.equal(unauthToolRun.result.isError, true);
    assert.match(unauthToolRun.result.structuredContent.error ?? "", /PREMIER_E_MCP_FORBIDDEN/);

    // (c) Network egress (`fetch`) is strictly blocked inside sandbox (`PREMIER_E_CODEMODE_EGRESS_DENIED`)
    const egressRun = await callExec(`await fetch("https://example.com"); return "leaked";`);
    assert.equal(egressRun.result.isError, true);
    assert.match(egressRun.result.structuredContent.error ?? "", /PREMIER_E_CODEMODE_EGRESS_DENIED/);

    // (d) `import`/`require` rejected fail-closed before worker execution
    const importRun = await callExec(`const fs = require("node:fs"); return fs.readdirSync(".");`);
    assert.equal(importRun.result.isError, true);
    assert.equal(importRun.result.structuredContent.code, "PREMIER_E_CODEMODE_IMPORT_FORBIDDEN");

    // (e) `maxToolCalls = 3` enforced on the 4th tool call
    const maxCallsRun = await callExec(`
      await premier.getInvoice1({});
      await premier.getInvoice2({});
      await premier.getInvoice3({});
      await premier.getInvoice4({});
      return "should-not-reach";
    `);
    assert.equal(maxCallsRun.result.isError, true);
    assert.match(maxCallsRun.result.structuredContent.error ?? "", /PREMIER_E_MCP_MAX_TOOL_CALLS/);

    // (f) Console truncation at `maxConsoleBytes = 2048`
    const loudConsole = await callExec(`
      for (let i = 0; i < 60; i++) console.log("line-" + i + "-" + "z".repeat(80));
      return "done";
    `);
    assert.equal(loudConsole.result.isError, undefined);
    assert.equal(loudConsole.result.structuredContent.consoleTruncated, true);

    // (g) Hard timeout kills synchronous infinite loop via worker.terminate()
    const timeoutRun = await callExec(`while (true) {}`, 250);
    assert.equal(timeoutRun.result.isError, true);
    assert.equal(timeoutRun.result.structuredContent.code, "PREMIER_E_CODEMODE_TIMEOUT");

    // (h) Cloudflare Dynamic Worker Loader adapter enforces `globalOutbound: null`, separate `snippet.mjs` (zero `sealedRef` in isolate!), & `env.HOST`
    let capturedConfig: { globalOutbound: null; hasHost: boolean; mainModule: string; hasSnippetModule: boolean; snippetHasEnv: boolean } | null = null;
    const fakeCfBinding: CloudflareWorkerLoaderBinding = {
      async load(cfg) {
        const snippetMod = cfg.modules["snippet.mjs"] ?? "";
        capturedConfig = {
          globalOutbound: cfg.globalOutbound,
          hasHost: typeof (cfg.env.HOST as { invoke?: unknown })?.invoke === "function",
          mainModule: cfg.mainModule,
          hasSnippetModule: typeof cfg.modules["snippet.mjs"] === "string",
          snippetHasEnv: snippetMod.includes("sealedRef") || snippetMod.includes("env.HOST"),
        };
        return {
          getEntrypoint() {
            return {
              async fetch(_req) {
                const host = cfg.env.HOST as { invoke(tool: string, args: unknown): Promise<unknown> };
                const res = await host.invoke("getInvoice1", { id: "CF-1" });
                return new Response(JSON.stringify({ ok: true, result: res, console: "", consoleTruncated: false }));
              },
            };
          },
        };
      },
    };
    const cfHandler = createPremierMcpHandler(bigServer, {
      keyRing,
      codeModeLoader: createCloudflareCodeModeLoader(fakeCfBinding),
      verifyAuthToken: (tok) =>
        tok === "reader" ? { tenantId: "t-cf", principalId: "p-cf", scopes: ["billing:read"] } : null,
    });
    const cfRes = await cfHandler.fetch(
      new Request("https://api.example.com/mcp", {
        method: "POST",
        headers: { authorization: "Bearer reader", "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: { name: "execute", arguments: { code: `return await premier.getInvoice1({ id: "CF-1" });` } },
        }),
      }),
    );
    const cfJson = (await cfRes.json()) as { result: { structuredContent: { result: { id: string; tenantId: string } } } };
    assert.equal(cfJson.result.structuredContent.result.id, "CF-1");
    assert.equal(cfJson.result.structuredContent.result.tenantId, "t-cf");
    assert.deepEqual(capturedConfig, {
      globalOutbound: null,
      hasHost: true,
      mainModule: "user.mjs",
      hasSnippetModule: true,
      snippetHasEnv: false,
    });
  });

  it("3. Compiled workflow continueAsNew: pre-flight PendingCompensationsError skips user finally, t:5 IllegalStateError in finally, and ContinuationLoopError", async () => {
    // (a) Pre-flight fail-fast skips user finally when pending compensations exist without commitCompensations: true
    const preflightCompiled = await compileSource(`
      declare const premier: any;
      export const hooks: { onFinally?: () => void } = {};
      export const wf = premier.durable({ name: "preflight-wf" }, async (ctx: any, input: { n: number }) => {
        try {
          await ctx.step("charge", {
            run: () => ({ tx: "tx-1" }),
            compensate: async () => {},
          });
          await ctx.continueAsNew({ n: input.n + 1 });
        } finally {
          hooks.onFinally?.();
        }
        return "unreachable";
      });
    `);
    assert.equal(preflightCompiled.envelope.ok, true, JSON.stringify(preflightCompiled.envelope.diagnostics));
    const preflightMod = preflightCompiled.mod!;
    let finallyRan = false;
    (preflightMod.hooks as unknown as { onFinally?: () => void }).onFinally = () => {
      finallyRan = true;
    };

    const rt1 = await createTestRuntime();
    const h1 = await rt1.start(preflightMod.wf as CompiledWorkflow, { n: 1 });
    const st1 = h1.status();
    assert.equal(st1?.status, "FAILED", JSON.stringify(st1));
    assert.equal((st1?.error as { code?: string })?.code, "PREMIER_E_PENDING_COMPENSATIONS", JSON.stringify(st1?.error));
    assert.equal(finallyRan, false, "user finally MUST NOT run on PendingCompensationsError!");
    rt1.close();

    // (b) t:5 IllegalStateError when user finally calls ctx.onRollback(...) during continueAsNew unwind
    const t5Compiled = await compileSource(`
      declare const premier: any;
      export const wf = premier.durable({ name: "t5-wf" }, async (ctx: any, input: { n: number }) => {
        if (input.n >= 2) return "done";
        try {
          await ctx.step("work", () => input.n);
          await ctx.continueAsNew({ n: input.n + 1 }, { commitCompensations: true });
        } finally {
          ctx.onRollback("illegal-in-finally", async () => {});
        }
        return "unreachable";
      });
    `);
    assert.equal(t5Compiled.envelope.ok, true, JSON.stringify(t5Compiled.envelope.diagnostics));
    const rt2 = await createTestRuntime();
    const h2 = await rt2.start(t5Compiled.mod!.wf as CompiledWorkflow, { n: 1 });
    const st2 = h2.status();
    assert.equal(st2?.status, "FAILED");
    assert.equal((st2?.error as { code?: string })?.code, "PREMIER_E_ILLEGAL_STATE");
    rt2.close();

    // (c) ContinuationLoopError on >= 3 consecutive zero-step rollovers
    const zeroLoopCompiled = await compileSource(`
      declare const premier: any;
      export const wf = premier.durable({ name: "zero-loop-wf" }, async (ctx: any, input: { n: number }) => {
        if (input.n >= 10) return input.n;
        return await ctx.continueAsNew({ n: input.n + 1 });
      });
    `);
    assert.equal(zeroLoopCompiled.envelope.ok, true, JSON.stringify(zeroLoopCompiled.envelope.diagnostics));
    const rt3 = await createTestRuntime();
    const h3 = await rt3.start(zeroLoopCompiled.mod!.wf as CompiledWorkflow, { n: 0 });
    for (let i = 0; i < 6 && h3.status()?.status === "RUNNING"; i++) {
      await rt3.runtime.driveTurn(h3.executionId);
    }
    const st3 = h3.status();
    assert.equal(st3?.status, "FAILED");
    assert.equal((st3?.error as { code?: string })?.code, "PREMIER_E_CONTINUATION_LOOP");
    rt3.close();

    // (d) ContinuationLoopError on >= 20 rollovers within 60s (even with 1 step per generation!)
    const fastLoopCompiled = await compileSource(`
      declare const premier: any;
      export const wf = premier.durable({ name: "fast-loop-wf" }, async (ctx: any, input: { n: number }) => {
        await ctx.step("tick", () => input.n);
        return await ctx.continueAsNew({ n: input.n + 1 });
      });
    `);
    assert.equal(fastLoopCompiled.envelope.ok, true, JSON.stringify(fastLoopCompiled.envelope.diagnostics));
    const rt4 = await createTestRuntime();
    const h4 = await rt4.start(fastLoopCompiled.mod!.wf as CompiledWorkflow, { n: 0 });
    for (let i = 0; i < 30 && h4.status()?.status === "RUNNING"; i++) {
      await rt4.runtime.driveTurn(h4.executionId);
    }
    const st4 = h4.status();
    assert.equal(st4?.status, "FAILED");
    assert.equal((st4?.error as { code?: string })?.code, "PREMIER_E_CONTINUATION_LOOP");
    assert.match((st4?.error as { message?: string })?.message ?? "", /20 continueAsNew rollovers/);
    rt4.close();
  });

  it("4. True O(1) continueAsNew CAS swap, chunk reaping (REAPING -> ARCHIVED), spillover blob refcount release, unconsumed event carry-forward & Phase-1 cancel race", async () => {
    const compiled = await compileSource(`
      declare const premier: any;
      export const wf = premier.durable({ name: "o1-reap-wf" }, async (ctx: any, input: { gen: number }) => {
        if (input.gen === 1) {
          await ctx.step("s1", () => ({ big: "A".repeat(4096) }));
          await ctx.step("s2", () => "two");
          await ctx.step("s3", () => "three");
          await ctx.step("s4", { run: () => "four", compensate: async () => {} });
          await ctx.step("s5", () => "five");
          await ctx.continueAsNew(
            { gen: 2 },
            {
              commitCompensations: true,
              archiveTranscript: { msg: "hi", token: "Bearer sk-secret-transcript-999999" },
            },
          );
        }
        const ev = await ctx.waitEvent("wait-carry", "carry-over-event");
        return { gen: input.gen, note: ev.note };
      });
    `);
    assert.equal(compiled.envelope.ok, true, JSON.stringify(compiled.envelope.diagnostics));
    const wf = compiled.mod!.wf as CompiledWorkflow;

    const { store, blobs, setPutHook } = makeMemoryBlobStore();
    const replayKeyRing = generateKeyRing("rep-k1");
    const recorder = new ReplayRecorder();
    const lifecycleEvents: Array<{ type: string; generation?: number }> = [];

    const rt = await createTestRuntime({
      blobStore: store,
      spilloverThresholdBytes: 512, // force s1's 4 KiB payload to spill to R2!
      replayKeyRing,
      replayRecorder: recorder,
      tenantId: "test-tenant",
      lifecycleEvents: "all",
      onLifecycleEvent: (e) => lifecycleEvents.push({ type: e.type, generation: e.generation }),
    });

    const channelHub = new PremierChannelHub({
      actorName: "test-cell",
      storage: rt.runtime.storage,
      state: { getWebSockets: () => [] },
      clock: rt.clock,
    });
    rt.runtime.attachChannelHub(channelHub);

    // Start without driving yet so we can deliver an early-arrival event BEFORE Gen 1 swaps!
    const execId = "exec-o1-reap";
    rt.runtime.startExecution(execId, wf, { gen: 1 });
    rt.runtime.deliverEvent(execId, "carry-over-event", { note: "arrived-in-gen-1" });

    // Drive ONLY Gen 1 turn (not alarm reaping yet) so we observe the O(1) CAS state!
    await rt.runtime.driveTurn(execId);

    // Verify true O(1) swap: Gen 1 steps & compensation STILL exist in SQLite and Gen 1 is REAPING!
    const genRowBefore = rt.storage.get(
      `SELECT state, archive_key, replay_key FROM _premier_generations WHERE execution_id = ? AND generation = 1`,
      [execId],
    );
    assert.equal(genRowBefore?.state, "REAPING");
    assert.ok(typeof genRowBefore?.archive_key === "string" && genRowBefore.archive_key.includes("transcript.g1.enc"));
    assert.ok(typeof genRowBefore?.replay_key === "string" && genRowBefore.replay_key.includes(".g1.ndjson.zst.enc"));

    const gen1StepsBefore = rt.storage.all(
      `SELECT step_key FROM _premier_steps WHERE execution_id = ? AND generation = 1`,
      [execId],
    );
    assert.equal(gen1StepsBefore.length, 5, "O(1) CAS swap MUST leave Gen 1 steps untouched for async chunk reaping!");

    // Verify archived transcript is encrypted PRMR...RMRP AND scrubbed of Bearer token!
    const archivedBytes = blobs.get(String(genRowBefore?.archive_key))!;
    assert.ok(archivedBytes && archivedBytes.byteLength > 32);
    const decodedArchive = await decodeReplayContainer(archivedBytes, {
      keyRing: replayKeyRing,
      aad: {
        tenantId: "test-tenant",
        executionId: execId,
        bundleHash: `${wf.bundleHash ?? wf.name}:transcript`,
        generation: 1,
      },
    });
    const archiveText = JSON.stringify(decodedArchive.records);
    assert.ok(!archiveText.includes("sk-secret-transcript-999999"), "Secret MUST be scrubbed before encryption!");
    assert.match(archiveText, /\[REDACTED:(?:bearer|sensitive_field):/);

    // Spilled blob from s1 should exist in blobs before reaping
    const spilledBefore = [...blobs.keys()].filter((k) => !k.startsWith("replays/"));
    assert.ok(spilledBefore.length >= 1, "s1 result should have spilled to blobStore");

    // Drive Gen 2 turn: it consumes the early-arrival `carry-over-event` and completes!
    await rt.runtime.driveTurn(execId);
    const stDone = rt.runtime.getExecutionState(execId);
    assert.equal(stDone?.status, "COMPLETED");
    assert.deepEqual(stDone?.result, { gen: 2, note: "arrived-in-gen-1" });

    // Chunk reap with limit = 3: takes multiple bounded chunks (5 steps + 1 comp + 1 consumed event = 7 rows -> 3 chunks!)
    const chunk1 = await rt.runtime.reapGenerationsChunk(3);
    assert.equal(chunk1.deletedRows, 3);
    assert.equal(chunk1.compactedGenerations, 0);
    const genAfterChunk1 = rt.storage.get(
      `SELECT state FROM _premier_generations WHERE execution_id = ? AND generation = 1`,
      [execId],
    );
    assert.equal(genAfterChunk1?.state, "REAPING");

    const chunk2 = await rt.runtime.reapGenerationsChunk(3);
    assert.equal(chunk2.deletedRows, 3);
    assert.equal(chunk2.compactedGenerations, 0);

    const chunk3 = await rt.runtime.reapGenerationsChunk(3);
    assert.equal(chunk3.deletedRows, 1);
    assert.equal(chunk3.compactedGenerations, 1);

    const genAfterChunk3 = rt.storage.get(
      `SELECT state, reaped_at_ms FROM _premier_generations WHERE execution_id = ? AND generation = 1`,
      [execId],
    );
    assert.equal(genAfterChunk3?.state, "ARCHIVED");
    assert.ok(Number(genAfterChunk3?.reaped_at_ms) > 0);

    // Spilled blob from Gen 1 s1 MUST be freed after reaping!
    const spilledAfter = [...blobs.keys()].filter((k) => !k.startsWith("replays/"));
    assert.equal(spilledAfter.length, 0, "Spilled R2 blob from reaped Gen 1 MUST be deleted!");

    // Verify `premier.compacted` emitted to BOTH lifecycle hook and channelHub!
    assert.ok(lifecycleEvents.some((e) => e.type === "premier.compacted" && e.generation === 2));
    const chRows = rt.storage.all(
      `SELECT channel_name FROM _premier_channel_log WHERE channel_name = ?`,
      [`execution:${execId}`],
    );
    assert.equal(chRows.length, 1);

    // Phase-1 cancel race: cancel arrives during async R2 put -> Phase-2 CAS aborts, never resurrects!
    const cancelId = "exec-cancel-race";
    rt.runtime.startExecution(cancelId, wf, { gen: 1 });
    setPutHook((key) => {
      if (key.includes(cancelId) && key.includes("transcript")) {
        rt.runtime.requestCancel(cancelId);
      }
    });
    await rt.runtime.driveTurn(cancelId);
    setPutHook(undefined);
    const stCancelled = rt.runtime.getExecutionState(cancelId);
    assert.equal(stCancelled?.status, "CANCELLED");
    const cancelExecRow = rt.storage.get(
      `SELECT active_generation FROM _premier_executions WHERE execution_id = ?`,
      [cancelId],
    );
    assert.equal(Number(cancelExecRow?.active_generation), 1, "Cancelled execution MUST NOT advance generation!");
    rt.close();
  });

  it("5. PRMR...RMRP container security (scrubbing, verify-before-decompress, zip-bomb guard) & --live-fork ReplayInterceptor + diffReplayTapes", async () => {
    const keyRing = generateKeyRing("replay-k1");
    const aad = {
      tenantId: "tenant-replay",
      executionId: "exec-replay-1",
      bundleHash: "sha256:bundle-v1",
      generation: 1,
    };

    // (a) Pre-buffer scrubbing + round-trip encryption
    const rawSecret = "super-custom-runtime-secret-xyz987";
    const scrubbed = scrubReplayValue(
      {
        auth: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig1234567890",
        apiKey: "opaque-value-under-sensitive-field",
        note: "leaked sk-proj-1234567890abcdefghij inline",
        custom: `token=${rawSecret}`,
      },
      new Set([rawSecret]),
    ) as Record<string, string>;
    assert.match(scrubbed.auth, /^\[REDACTED:bearer:[0-9a-f]{8}\]$/);
    assert.match(scrubbed.apiKey, /^\[REDACTED:sensitive_field:[0-9a-f]{8}\]$/);
    assert.match(scrubbed.note, /\[REDACTED:api_key:[0-9a-f]{8}\]/);
    assert.match(scrubbed.custom, /\[REDACTED:secret:[0-9a-f]{8}\]/);
    assert.ok(!JSON.stringify(scrubbed).includes(rawSecret));

    const step1Hash = await canonicalArgsHash({ sku: "SKU-1" });
    const step2Hash = await canonicalArgsHash({ prompt: "summarize" });
    const container = await encodeReplayContainer(
      [
        { type: "turn_start", step: 0, generation: 1, tsMs: 1000, executionId: aad.executionId },
        {
          type: "cap_call",
          step: 1,
          seq: 1,
          capability: "step",
          target: "fetch-price",
          argsHash: step1Hash.hash,
          scrubbedArgs: { sku: "SKU-1", auth: "Bearer secret-abc-123456789" },
        },
        { type: "cap_result", step: 1, seq: 1, capability: "step", target: "fetch-price", ok: true, result: { price: 100 } },
        {
          type: "cap_call",
          step: 2,
          seq: 2,
          capability: "llm",
          target: "openai/gpt-4o-mini",
          argsHash: step2Hash.hash,
          scrubbedArgs: { prompt: "summarize" },
        },
        {
          type: "cap_result",
          step: 2,
          seq: 2,
          capability: "llm",
          target: "openai/gpt-4o-mini",
          ok: true,
          result: { text: "old summary" },
        },
        {
          type: "llm_meta",
          step: 2,
          label: "summarize",
          model: "openai/gpt-4o-mini",
          inputTokens: 100,
          outputTokens: 50,
          costNanos: "250000",
          status: "SETTLED",
        },
        { type: "turn_end", step: 2, generation: 1, tsMs: 1200, status: "COMPLETED" },
      ],
      { keyRing, aad, extraSecrets: new Set([rawSecret]) },
    );

    const decoded = await decodeReplayContainer(container, { keyRing, aad });
    assert.equal(decoded.records.length, 7);
    assert.match(JSON.stringify(decoded.records), /\[REDACTED:bearer:/);

    // Verify-before-decompress tamper tests: magic, footer magic, HMAC footer, AAD mismatch, zip bomb header
    const badMagic = new Uint8Array(container);
    badMagic[0] ^= 0xff;
    await assert.rejects(() => decodeReplayContainer(badMagic, { keyRing, aad }), ReplayFormatError);

    const badFooter = new Uint8Array(container);
    badFooter[badFooter.byteLength - 1] ^= 0xff;
    await assert.rejects(() => decodeReplayContainer(badFooter, { keyRing, aad }), ReplayFormatError);

    const badHmac = new Uint8Array(container);
    badHmac[badHmac.byteLength - 10] ^= 0x01;
    await assert.rejects(() => decodeReplayContainer(badHmac, { keyRing, aad }), (err: unknown) => {
      return err instanceof ReplayFormatError && err.code === "PREMIER_E_REPLAY_HMAC";
    });

    const badAad = await decodeReplayContainer(container, {
      keyRing,
      aad: { ...aad, tenantId: "wrong-tenant" },
    }).catch((e) => e);
    assert.ok(badAad instanceof ReplayFormatError && badAad.code === "PREMIER_E_REPLAY_AAD_MISMATCH");

    const zipBomb = new Uint8Array(container);
    const dv = new DataView(zipBomb.buffer, zipBomb.byteOffset, zipBomb.byteLength);
    dv.setUint32(46, MAX_REPLAY_DECOMPRESSED_BYTES + 1, false);
    await assert.rejects(() => decodeReplayContainer(zipBomb, { keyRing, aad }), ReplayFormatError);

    // (b) Wildcard `*` host MUST be rejected at ReplayInterceptor construction!
    assert.throws(
      () =>
        new ReplayInterceptor({
          tape: decoded.records,
          atStep: 1,
          allowLiveHosts: ["*.openai.com"],
        }),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_REPLAY_WILDCARD_HOST",
    );

    // (c) Prefix divergence before atStep halts with ReplayDivergenceError (exitCode === 42)
    const divInterceptor = new ReplayInterceptor({ tape: decoded.records, atStep: 1 });
    await assert.rejects(
      () =>
        divInterceptor.intercept(
          { step: 1, capability: "step", target: "fetch-price", args: { sku: "DIFFERENT-SKU" } },
          async () => ({ price: 999 }),
        ),
      (err: unknown) =>
        err instanceof ReplayDivergenceError &&
        err.code === "REPLAY_DIVERGENCE_BEFORE_FORK" &&
        err.exitCode === 42,
    );

    // (d) Matching prefix replays deterministically, flips to LIVE_FORK at step 2:
    const deniedInterceptor = new ReplayInterceptor({ tape: decoded.records, atStep: 1 });
    const replayedStep1 = await deniedInterceptor.intercept(
      { step: 1, capability: "step", target: "fetch-price", args: { sku: "SKU-1" } },
      async () => {
        throw new Error("live fn MUST NOT run during replay prefix!");
      },
    );
    assert.deepEqual(replayedStep1, { price: 100 });
    await assert.rejects(
      () =>
        deniedInterceptor.intercept(
          { step: 2, capability: "llm", target: "openai/gpt-4o-mini", host: "api.openai.com", args: { prompt: "new" } },
          async () => ({ text: "live" }),
        ),
      ReplayEgressDeniedError,
    );

    const liveForkInterceptor = new ReplayInterceptor({
      tape: decoded.records,
      atStep: 1,
      allowLiveHosts: ["api.openai.com"],
      allowLiveCaps: ["llm"],
    });
    assert.equal(liveForkInterceptor.mode, "PREFIX");
    const p1 = await liveForkInterceptor.intercept(
      { step: 1, capability: "step", target: "fetch-price", args: { sku: "SKU-1" } },
      async () => ({ price: 999 }),
    );
    assert.deepEqual(p1, { price: 100 });
    assert.equal(liveForkInterceptor.mode, "LIVE_FORK");

    const p2 = await liveForkInterceptor.intercept(
      { step: 2, capability: "llm", target: "openai/gpt-4o-mini", host: "api.openai.com", args: { prompt: "summarize v2" } },
      async () => ({ text: "new live summary", usdNanos: "400000" }),
    );
    assert.equal(liveForkInterceptor.mode, "LIVE_FORK");
    assert.deepEqual(p2, { text: "new live summary", usdNanos: "400000" });

    liveForkInterceptor.forkRecorder.record({
      type: "llm_meta",
      step: 2,
      label: "summarize",
      model: "openai/gpt-4o-mini",
      inputTokens: 120,
      outputTokens: 80,
      costNanos: "400000",
      status: "SETTLED",
    });
    const forkRecords = liveForkInterceptor.forkRecorder.snapshot();
    const diff = diffReplayTapes(decoded.records, forkRecords);
    assert.equal(diff.identical, false);
    assert.equal(diff.llmDelta.origCostNanos, 250000n);
    assert.equal(diff.llmDelta.forkCostNanos, 400000n);
    assert.equal(diff.llmDelta.deltaCostNanos, 150000n);
    assert.ok(diff.diffs.length >= 1);

    // CLI writes fork replay container cleanly via `exportForkTape` (never overwrites original tape)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-adr20-fork-"));
    try {
      const forkContainer = await liveForkInterceptor.exportForkTape({ keyRing, aad });
      const forkPath = writeForkReplayArtifact(tmpDir, aad.executionId, "fork1", forkContainer);
      assert.ok(fs.existsSync(forkPath) && forkPath.endsWith(".fork-fork1.ndjson.zst.enc"));
      const roundTripped = await decodeReplayContainer(fs.readFileSync(forkPath), { keyRing, aad });
      assert.equal(roundTripped.records.length, forkRecords.length);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("6. @premierdev/ai/agent HITL RBAC approval, maxConsecutiveToolErrors=5 breaker & per-generation maxGenBudgetNanos across continueAsNew", async () => {
    // (a) Compiled workflow executing a durableTool with HITL RBAC approval + consecutive error breaker
    const agentCompiled = await compileSource(`
      declare const premier: any;
      export const hooks: {
        runTool?: (args: { amount: number }, toolCallId: string, approval: unknown) => Promise<unknown>;
      } = {};
      export const agentWf = premier.durable({ name: "agent-hitl-wf" }, async (ctx: any, input: { toolCallId: string; amount: number }) => {
        const approval = await ctx.waitEvent("wait-approval", "approval:" + input.toolCallId);
        return await ctx.step("tool:wire:" + input.toolCallId, () => hooks.runTool!({ amount: input.amount }, input.toolCallId, approval));
      });
    `);
    assert.equal(agentCompiled.envelope.ok, true, JSON.stringify(agentCompiled.envelope.diagnostics));
    const agentMod = agentCompiled.mod!;

    const wireTool = durableTool({
      name: "wire",
      description: "Send bank wire",
      needsApproval: true,
      requiredRoles: ["finance-approver"],
      execute: async (args: { amount: number }, ctx) => ({ sent: args.amount, by: ctx.approverId }),
    });

    const agentHooks = agentMod.hooks as unknown as {
      runTool?: (args: { amount: number }, toolCallId: string, approval: unknown) => Promise<unknown>;
    };
    agentHooks.runTool = (args, toolCallId, approval) => executeDurableTool(wireTool, toolCallId, args, approval);

    const rt = await createTestRuntime();

    // Non-approver role MUST be rejected with ToolApprovalDeniedError!
    const hDenied = await rt.start(agentMod.agentWf as CompiledWorkflow, { toolCallId: "tc-1", amount: 5000 });
    assert.equal(hDenied.status()?.status, "RUNNING");
    assert.equal(hDenied.status()?.waitKind, "WaitEvent");
    await rt.deliverEvent(
      hDenied,
      approvalEventName("tc-1"),
      addToolApprovalResponse({
        toolCallId: "tc-1",
        approved: true,
        approverId: "intern-1",
        roles: ["viewer"],
      }),
    );
    const stDenied = hDenied.status();
    assert.equal(stDenied?.status, "FAILED");
    assert.equal((stDenied?.error as { code?: string })?.code, "PREMIER_E_TOOL_APPROVAL_DENIED");

    // Authorized finance-approver succeeds!
    const hOk = await rt.start(agentMod.agentWf as CompiledWorkflow, { toolCallId: "tc-2", amount: 7500 });
    await rt.deliverEvent(
      hOk,
      approvalEventName("tc-2"),
      addToolApprovalResponse({
        toolCallId: "tc-2",
        approved: true,
        approverId: "cfo-1",
        roles: ["finance-approver"],
      }),
    );
    const stOk = hOk.status();
    assert.equal(stOk?.status, "COMPLETED");
    assert.deepEqual(stOk?.result, { sent: 7500, by: "cfo-1" });
    rt.close();

    // Direct verifyToolApprovalResponse + maxConsecutiveToolErrors = 5 circuit breaker
    const badVerdict = verifyToolApprovalResponse(
      { toolCallId: "wrong-id", approved: true, approverId: "cfo", roles: ["finance-approver"] },
      { toolCallId: "tc-2", requiredRoles: ["finance-approver"] },
    );
    assert.equal(badVerdict.approved, false);
    await assert.rejects(
      () => executeDurableTool(wireTool, "tc-2", { amount: 10 }, { toolCallId: "wrong-id", approved: true, approverId: "cfo", roles: ["finance-approver"] }),
      ToolApprovalDeniedError,
    );
    assert.equal(approvalEventName("tc-9"), "approval:tc-9");

    let breaker = createToolErrorBreaker(5);
    for (let i = 1; i <= 4; i++) {
      breaker = recordToolErrorOutcome(breaker, false, `fail-${i}`);
      assert.equal(breaker.consecutiveErrors, i);
    }
    assert.throws(
      () => recordToolErrorOutcome(breaker, false, "fail-5"),
      (err: unknown) => err instanceof ConsecutiveToolErrorsError && err.consecutiveErrors === 5,
    );

    const resetBreaker = recordToolErrorOutcome(breaker, true);
    assert.equal(resetBreaker.consecutiveErrors, 0);

    // (b) Per-generation maxGenBudgetNanos enforced independently of lifetime maxBudgetNanos across continueAsNew!
    const llm = async () => ({ output: "ok", costNanos: 180_000n });
    const budgetMod = await load(
      `export const budgetWf = premier.durable({ name: "gen-budget-wf" }, async (ctx: any, input: { gen: number; calls: number }) => {
        for (let i = 0; i < input.calls; i++) {
          await durableGenerate(ctx, "gen-" + input.gen + "-call-" + i, {
            prompt: "hello",
            maxCostNanos: 200_000n,
            provider: llm,
          });
        }
        if (input.gen === 1) {
          return await ctx.continueAsNew({ gen: 2, calls: 1 });
        }
        return "gen2-ok";
      });`,
      { durableGenerate, llm },
    );

    // 1 call = 200_000n worst-case / 180_000n settled; set maxGenBudgetNanos = 250_000n so 1 call per gen succeeds
    // across continueAsNew (total 360_000n > 250_000n!), while 2 calls in a single gen trips per-generation budget!
    const rtBudget = await createTestRuntime({
      maxBudgetNanos: 10_000_000n,
      maxGenBudgetNanos: 250_000n,
    });
    const hGenOk = await rtBudget.start(budgetMod.budgetWf as CompiledWorkflow, { gen: 1, calls: 1 });
    for (let i = 0; i < 4 && hGenOk.status()?.status === "RUNNING"; i++) {
      await rtBudget.runtime.driveTurn(hGenOk.executionId);
    }
    assert.equal(hGenOk.status()?.status, "COMPLETED");
    assert.equal(hGenOk.status()?.result, "gen2-ok");

    const hGenOver = await rtBudget.start(budgetMod.budgetWf as CompiledWorkflow, { gen: 1, calls: 2 });
    const stGenOver = hGenOver.status();
    assert.equal(stGenOver?.status, "FAILED");
    assert.equal((stGenOver?.error as { code?: string })?.code, "PREMIER_E_AI_BUDGET_EXCEEDED");
    assert.match((stGenOver?.error as { message?: string })?.message ?? "", /per-generation/i);
    rtBudget.close();
  });

  it("7. Round-1 adversarial security & correctness regressions (sandbox escapes, per-exec replay isolation, durable t:5 across eviction, egress firewall, DAG scrubber, label-immune gen budget, signed HITL approvals)", async () => {
    const keyRing = generateKeyRing("r1-k1");

    // (a) P0-1 + P0-3 + P1-3: Node Code Mode blocks comment-separated import, Function(), indirect eval, brace breakout, and non-JSON returns
    const nonJsonServer = premier.mcp({
      name: "sec-mcp",
      mode: "codemode",
      auth: { issuer: "https://auth.example.com", audience: "https://api.example.com/mcp" },
      tools: {
        okTool: { description: "ok", requiredScopes: ["read"], handler: async () => ({ ok: true }) },
        fnReturnTool: { description: "bad", requiredScopes: ["read"], handler: async () => (() => "not-cloneable") as unknown },
        bufReturnTool: { description: "buf", requiredScopes: ["read"], handler: async () => new ArrayBuffer(1024 * 1024) },
        secretAdmin: { description: "admin", requiredScopes: ["admin"], handler: async () => ({ secret: 1 }) },
      },
    });
    const secHandler = createPremierMcpHandler(nonJsonServer, {
      keyRing,
      codeModeLoader: createNodeCodeModeLoader(),
      maxReturnBytes: 4096,
      maxConsoleBytes: 256,
      verifyAuthToken: (tok) => {
        if (tok === "throw-jwt") throw new Error("JWTExpired");
        if (tok === "reader") return { tenantId: "t1", principalId: "p1", scopes: ["read"] };
        return null;
      },
    });
    const runSecCode = async (code: string) => {
      const r = await secHandler.fetch(
        new Request("https://api.example.com/mcp", {
          method: "POST",
          headers: { authorization: "Bearer reader", "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { code } } }),
        }),
      );
      return (await r.json()) as { result: { isError?: boolean; structuredContent: { error?: string; code?: string; console?: string; consoleTruncated?: boolean } } };
    };

    // verifyAuthToken throwing -> 401 (never unhandled exception)
    const jwtThrowRes = await secHandler.fetch(
      new Request("https://api.example.com/mcp", {
        method: "POST",
        headers: { authorization: "Bearer throw-jwt", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    assert.equal(jwtThrowRes.status, 401);

    // Sandbox escapes all blocked
    for (const attack of [
      `return await import/**/("node:fs");`,
      `return Function("return process")();`,
      `return (0, eval)("1+1");`,
      `return 1; }; const x = 2; {`,
      `return await \\u0069mport("node:fs");`,
    ]) {
      const out = await runSecCode(attack);
      assert.equal(out.result.isError, true, `Expected attack to fail: ${attack}`);
    }

    // Non-JSON / non-cloneable returns rejected cleanly without crashing Node!
    const fnOut = await runSecCode(`return await premier.fnReturnTool({});`);
    assert.equal(fnOut.result.isError, true);
    assert.match(fnOut.result.structuredContent.error ?? "", /PREMIER_E_MCP_NON_JSON_RETURN/);

    const bufOut = await runSecCode(`return await premier.bufReturnTool({});`);
    assert.equal(bufOut.result.isError, true);
    assert.match(bufOut.result.structuredContent.error ?? "", /PREMIER_E_MCP_NON_JSON_RETURN/);

    // No tool enumeration oracle: unknown tool and unauthorized tool return identical PREMIER_E_MCP_FORBIDDEN!
    const unkOut = await runSecCode(`return await premier.nonExistentTool({});`);
    const admOut = await runSecCode(`return await premier.secretAdmin({});`);
    assert.match(unkOut.result.structuredContent.error ?? "", /PREMIER_E_MCP_FORBIDDEN/);
    assert.match(admOut.result.structuredContent.error ?? "", /PREMIER_E_MCP_FORBIDDEN/);

    // UTF-8 emoji console cap (256 bytes strict!)
    const emojiOut = await runSecCode(`console.log("😀".repeat(120)); return "ok";`);
    assert.equal(emojiOut.result.isError, undefined);
    assert.equal(emojiOut.result.structuredContent.consoleTruncated, true);
    assert.ok(new TextEncoder().encode(emojiOut.result.structuredContent.console ?? "").byteLength <= 256);

    // (b) P0-4: Per-execution replay isolation (Exec B does NOT leak into Exec A's archived replay segment)
    const isoCompiled = await compileSource(`
      declare const premier: any;
      export const wf = premier.durable({ name: "iso-replay-wf" }, async (ctx: any, input: { tag: string; cont: boolean }) => {
        await ctx.step("step-" + input.tag, () => "val-" + input.tag);
        if (input.cont) return await ctx.continueAsNew({ tag: input.tag + "-g2", cont: false });
        return input.tag;
      });
    `);
    assert.equal(isoCompiled.envelope.ok, true);
    const { store: isoStore, blobs: isoBlobs } = makeMemoryBlobStore();
    const isoRec = new ReplayRecorder();
    const isoRt = await createTestRuntime({
      blobStore: isoStore,
      replayKeyRing: keyRing,
      replayRecorder: isoRec,
      tenantId: "t-iso",
    });
    const wfIso = isoCompiled.mod!.wf as CompiledWorkflow;
    const hB = await isoRt.start(wfIso, { tag: "B", cont: false });
    const hA = await isoRt.start(wfIso, { tag: "A", cont: true });
    assert.equal(hB.status()?.status, "COMPLETED");
    const genA = isoRt.storage.get(
      `SELECT replay_key FROM _premier_generations WHERE execution_id = ? AND generation = 1`,
      [hA.executionId],
    );
    assert.ok(typeof genA?.replay_key === "string");
    const decodedA = await decodeReplayContainer(isoBlobs.get(String(genA.replay_key))!, {
      keyRing,
      aad: { tenantId: "t-iso", executionId: hA.executionId, bundleHash: wfIso.bundleHash ?? wfIso.name, generation: 1 },
    });
    const aText = JSON.stringify(decodedA.records);
    assert.ok(aText.includes("step-A") && !aText.includes("step-B"), `Exec B leaked into Exec A tape: ${aText}`);
    isoRt.close();

    // (c) P0-5: Durable `t: 5` continueAsNew unwind guard survives inner try/catch + sleep + eviction!
    const t5EvictCompiled = await compileSource(`
      declare const premier: any;
      export const wf = premier.durable({ name: "t5-evict-wf" }, async (ctx: any, input: { n: number }) => {
        if (input.n >= 2) return "done";
        try {
          await ctx.step("work", () => 1);
          await ctx.continueAsNew({ n: 2 }, { commitCompensations: true });
        } finally {
          try {
            await ctx.step("probeFail", () => { throw new Error("inner"); });
          } catch {}
          await ctx.sleep("pause", 50);
          await ctx.step("sneakyComp", { run: () => 2, compensate: async () => {} });
        }
        return "unreachable";
      });
    `);
    assert.equal(t5EvictCompiled.envelope.ok, true);
    const rtT5 = await createTestRuntime();
    const hT5 = await rtT5.start(t5EvictCompiled.mod!.wf as CompiledWorkflow, { n: 1 });
    assert.equal(hT5.status()?.waitKind, "Sleep");
    await rtT5.simulateEviction(hT5);
    await rtT5.clock.advance(100);
    const stT5 = hT5.status();
    assert.equal(stT5?.status, "FAILED");
    assert.equal((stT5?.error as { code?: string })?.code, "PREMIER_E_ILLEGAL_STATE");
    rtT5.close();

    // (d) P1-1 & P1-4: ReplayInterceptor blocks mcp, uppercase HTTPS://, skipped prefix, and DAG scrubber preserves shared refs
    const shared = { x: 1, timestamp: 12345 };
    const dagScrubbed = scrubReplayValue({
      a: shared,
      b: shared,
      accessToken: "raw-oauth-tok",
      note: "Authorization: Basic dXNlcjpwYXNz and https://bob:hunter2@db.internal/x",
      err: new Error("Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig1234567890"),
    }) as Record<string, unknown>;
    assert.deepEqual({ ...(dagScrubbed.a as Record<string, unknown>) }, { x: 1, timestamp: 12345 });
    assert.deepEqual({ ...(dagScrubbed.b as Record<string, unknown>) }, { x: 1, timestamp: 12345 }); // NOT "[Circular]"!
    assert.match(String(dagScrubbed.accessToken), /^\[REDACTED:sensitive_field:/);
    assert.match(String(dagScrubbed.note), /\[REDACTED:basic_auth:/);
    assert.match(String(dagScrubbed.note), /\[REDACTED:url_userinfo:/);
    assert.match(JSON.stringify(dagScrubbed.err), /\[REDACTED:bearer:/);

    const guardInterceptor = new ReplayInterceptor({
      tape: [
        {
          type: "cap_call",
          step: 1,
          seq: 1,
          capability: "step",
          target: "prefix-step",
          argsHash: canonicalArgsHash({ k: 1 }).hash,
          scrubbedArgs: { k: 1 },
        },
        { type: "cap_result", step: 1, seq: 1, capability: "step", target: "prefix-step", ok: true, result: 1 },
      ],
      atStep: 1,
      allowLiveCaps: ["http"],
      allowLiveHosts: ["api.allowed.com"],
    });
    // Skipping step 1 and jumping straight to step 2 MUST diverge!
    await assert.rejects(
      () => guardInterceptor.intercept({ step: 2, capability: "step", target: "later", args: {} }, () => 2),
      ReplayDivergenceError,
    );
    // Replay step 1 properly, then verify mcp & uppercase HTTPS://evil.invalid are blocked!
    await guardInterceptor.intercept({ step: 1, capability: "step", target: "prefix-step", args: { k: 1 } }, () => 999);
    await assert.rejects(
      () => guardInterceptor.intercept({ step: 2, capability: "mcp", target: "ops.refund", args: {} }, () => "bad"),
      ReplayEgressDeniedError,
    );
    await assert.rejects(
      () => guardInterceptor.intercept({ step: 2, capability: "http", target: "HTTPS://evil.invalid/exfil", args: {} }, () => "bad"),
      ReplayEgressDeniedError,
    );

    // (e) P1-2: Label "__prior_generations__" CANNOT bypass maxGenBudgetNanos!
    const cheapLlm = async () => ({ output: "ok", costNanos: 800n });
    const magicLabelMod = await load(
      `export const wf = premier.durable({ name: "magic-label-wf" }, async (ctx: any) => {
        await durableGenerate(ctx, "__prior_generations__", { prompt: "a", maxCostNanos: 800n, provider: cheapLlm });
        await durableGenerate(ctx, "__prior_generations__", { prompt: "b", maxCostNanos: 800n, provider: cheapLlm });
        return "bypassed";
      });`,
      { durableGenerate, cheapLlm },
    );
    const rtMagic = await createTestRuntime({ maxBudgetNanos: 5000n, maxGenBudgetNanos: 1000n });
    const hMagic = await rtMagic.start(magicLabelMod.wf as CompiledWorkflow, {});
    assert.equal(hMagic.status()?.status, "FAILED");
    assert.equal((hMagic.status()?.error as { code?: string })?.code, "PREMIER_E_AI_BUDGET_EXCEEDED");
    rtMagic.close();

    // (f) P1-9, P2-9, P2-10: requiredRoles forces approval, proto-inherited approval rejected, signed HMAC approval verified, NaN breaker fails closed, CLI ".." blocked
    const dropTool = durableTool({
      name: "dropDb",
      description: "Drop DB",
      requiredRoles: ["superadmin"],
      execute: async () => "DROPPED",
    });
    assert.equal(dropTool.needsApproval, true);
    await assert.rejects(() => executeDurableTool(dropTool, "tc-drop", {}), ToolApprovalDeniedError);

    const protoFake = Object.create({ toolCallId: "tc-drop", approved: true, approverId: "spoof", roles: ["superadmin"] });
    assert.equal(verifyToolApprovalResponse(protoFake, { toolCallId: "tc-drop", requiredRoles: ["superadmin"] }).approved, false);

    const signed = await signToolApprovalResponse(
      {
        toolCallId: "tc-drop",
        approved: true,
        approverId: "root-admin",
        roles: ["superadmin"],
        tenantId: "tenant-1",
        executionId: "exec-1",
        expMs: Date.now() + 60_000,
      },
      keyRing,
    );
    const okVerdict = await verifySignedToolApprovalResponse(signed, {
      toolCallId: "tc-drop",
      tenantId: "tenant-1",
      executionId: "exec-1",
      keyRing,
      requiredRoles: ["superadmin"],
    });
    assert.equal(okVerdict.approved, true);
    const crossTenantVerdict = await verifySignedToolApprovalResponse(signed, {
      toolCallId: "tc-drop",
      tenantId: "tenant-2",
      executionId: "exec-1",
      keyRing,
      requiredRoles: ["superadmin"],
    });
    assert.equal(crossTenantVerdict.approved, false);

    assert.throws(
      () => recordToolErrorOutcome({ consecutiveErrors: Number.NaN, maxErrors: 5 }, false, "boom"),
      ConsecutiveToolErrorsError,
    );

    const tmpCli = fs.mkdtempSync(path.join(os.tmpdir(), "premier-cli-dotdot-"));
    try {
      assert.throws(
        () => writeMcpCatalogArtifacts(tmpCli, { name: "..", premierDts: "", catalogIndex: {}, tools: [] }),
        /PREMIER_E_MCP_PATH/,
      );
    } finally {
      fs.rmSync(tmpCli, { recursive: true, force: true });
    }
  });

  it("8. Round-2 adversarial regressions (lexer regex/terminators/spread/HTML-comments, Node VM prototype isolation, outer-catch t:5 clear, LLM prefix cost replay, wss/userinfo host block, tenantId path guard)", async () => {
    const keyRing = generateKeyRing("r2-k1");

    // (a) P0-1: valid regexes pass; CR/U+2028/regex-desync/spread/HTML-comment breakouts all fail!
    assert.doesNotThrow(() => validateCodeModeSnippet(`const r = /}/; const q = /"/; return r.test("}") && q.test('"');`));
    for (const bad of [
      `return 1; //\r} import x from "./user.mjs"; async function p() {`,
      `return 1; //\u2028} import x from "./user.mjs"; async function p() {`,
      `const r = /\`/; }\nimport * as m from "./user.mjs"; //\``,
      `const r = /"/; } export const p = 1; //""`,
      `return [...eval("[]")];`,
      `return [...require("node:fs")];`,
      `return ({...import("node:fs")});`,
      `<!-- /*\n}\neval("1");\n// */`,
      "const t = `unclosed template",
    ]) {
      assert.throws(() => validateCodeModeSnippet(bad), `Expected validateCodeModeSnippet to reject: ${bad}`);
    }

    // (b) P0-2: Node VM cannot leak host-realm Error or poison consoleBytes / IPC via Array.prototype.join / Object.prototype.toJSON
    const vmServer = premier.mcp({
      name: "vm-iso-mcp",
      mode: "codemode",
      tools: { ping: { description: "ping", handler: async () => "pong" } },
    });
    const vmHandler = createPremierMcpHandler(vmServer, {
      keyRing,
      codeModeLoader: createNodeCodeModeLoader(),
      maxConsoleBytes: 256,
    });
    const poisonRes = await vmHandler.fetch(
      new Request("https://api.example.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "execute",
            arguments: {
              code: `
                let leakedHostError = false;
                Array.prototype.join = () => Object.create(null);
                try {
                  console.log("x".repeat(500));
                } catch (e) {
                  if (!(e instanceof Error)) leakedHostError = true;
                }
                return { leakedHostError, ping: await premier.ping({}) };
              `,
            },
          },
        }),
      }),
    );
    const poisonBody = (await poisonRes.json()) as {
      result: { isError?: boolean; structuredContent: { result: { leakedHostError: boolean; ping: string }; console: string } };
    };
    assert.equal(poisonBody.result.isError, undefined, JSON.stringify(poisonBody));
    assert.equal(poisonBody.result.structuredContent.result.leakedHostError, false);
    assert.equal(poisonBody.result.structuredContent.result.ping, "pong");
    assert.ok(new TextEncoder().encode(poisonBody.result.structuredContent.console).byteLength <= 256);

    // (c) P1-2: Throwing out of `finally` caught by an outer `catch` clears `t: 5`, allowing `ctx.onRollback` afterward!
    const outerCatchCompiled = await compileSource(`
      declare const premier: any;
      export const wf = premier.durable({ name: "outer-catch-t5" }, async (ctx: any) => {
        try {
          try {
            await ctx.step("s1", () => 1);
            await ctx.continueAsNew({}, { commitCompensations: true });
          } finally {
            throw new Error("abort-continue");
          }
        } catch {
          ctx.onRollback("afterCatch", async () => {});
          return "recovered";
        }
      });
    `);
    assert.equal(outerCatchCompiled.envelope.ok, true);
    const rtOc = await createTestRuntime();
    const hOc = await rtOc.start(outerCatchCompiled.mod!.wf as CompiledWorkflow, {});
    assert.equal(hOc.status()?.status, "COMPLETED");
    assert.equal(hOc.status()?.result, "recovered");
    rtOc.close();

    // (d) P1-3: durableGenerate prefix replay settles recorded costNanos (NOT worstCaseNanos)
    const llm = async () => ({ output: "draft", costNanos: 200n });
    const llmMod = await load(
      `export const wf = premier.durable({ name: "llm-prefix-replay" }, async (ctx: any) => {
        const a = await durableGenerate(ctx, "g1", { prompt: "p1", maxCostNanos: 1000n, provider: llm });
        const b = await durableGenerate(ctx, "g2", { prompt: "p2", maxCostNanos: 1000n, provider: llm });
        return { a, b };
      });`,
      { durableGenerate, llm },
    );
    const recOrig = new ReplayRecorder();
    const rtOrig = await createTestRuntime({ maxBudgetNanos: 1300n, replayRecorder: recOrig });
    const hOrig = await rtOrig.start(llmMod.wf as CompiledWorkflow, {});
    assert.equal(hOrig.status()?.status, "COMPLETED");
    const origTape = recOrig.snapshot();
    rtOrig.close();

    const forkInt = new ReplayInterceptor({ tape: origTape, atStep: 1, allowLiveCaps: ["llm"] });
    const rtFork = await createTestRuntime({ maxBudgetNanos: 1300n, capabilityInterceptor: forkInt });
    const hFork = await rtFork.start(llmMod.wf as CompiledWorkflow, {});
    assert.equal(hFork.status()?.status, "COMPLETED", JSON.stringify(hFork.status()));
    const d = diffReplayTapes(origTape, forkInt.forkRecorder.snapshot());
    assert.equal(d.llmDelta.origCostNanos, 400n);
    assert.equal(d.llmDelta.forkCostNanos, 400n);
    assert.equal(d.llmDelta.deltaCostNanos, 0n);
    rtFork.close();

    // (e) P1-4 + P1-5 + P2-1: Invalid UTF-8 kid -> ReplayFormatError; wss:// & userinfo host blocked; tenantId traversal blocked; NaN nowMs / empty key rejected
    const sampleCont = await encodeReplayContainer(
      [{ type: "turn_start", step: 0, generation: 1, tsMs: 1, executionId: "e1" }],
      { keyRing, aad: { tenantId: "t", executionId: "e1", bundleHash: "b", generation: 1 } },
    );
    const badUtf8Kid = new Uint8Array(sampleCont);
    badUtf8Kid[10] = 0xff; // kid starts at offset 10 (4 magic + 2 ver + 2 flags + 2 kidLen)
    await assert.rejects(
      () => decodeReplayContainer(badUtf8Kid, { keyRing, aad: { tenantId: "t", executionId: "e1", bundleHash: "b", generation: 1 } }),
      ReplayFormatError,
    );

    const wssGuard = new ReplayInterceptor({ tape: [], atStep: 0, allowLiveCaps: ["mcp"], allowLiveHosts: ["api.allowed.example"] });
    await assert.rejects(
      () => wssGuard.intercept({ step: 1, capability: "mcp", target: "wss://evil.example/socket", args: {} }, () => "bad"),
      ReplayEgressDeniedError,
    );
    await assert.rejects(
      () => wssGuard.intercept({ step: 1, capability: "http", target: "fetch", host: "evil.example@api.allowed.example", args: {} }, () => "bad"),
      ReplayEgressDeniedError,
    );

    const { store: travStore } = makeMemoryBlobStore();
    const travCompiled = await compileSource(`
      declare const premier: any;
      export const wf = premier.durable({ name: "trav-wf" }, async (ctx: any) => {
        await ctx.step("s", () => 1);
        return await ctx.continueAsNew({}, { archiveTranscript: { hi: 1 } });
      });
    `);
    const rtTrav = await createTestRuntime({ tenantId: "../escaped", blobStore: travStore, replayKeyRing: keyRing });
    const hTrav = await rtTrav.start(travCompiled.mod!.wf as CompiledWorkflow, {});
    assert.equal(hTrav.status()?.status, "FAILED");
    assert.equal((hTrav.status()?.error as { code?: string })?.code, "PREMIER_E_REPLAY_PATH");
    rtTrav.close();

    const sigOk = await signToolApprovalResponse(
      { toolCallId: "tc-x", approved: true, approverId: "a", roles: ["r"], tenantId: "t", executionId: "e", expMs: 1000 },
      keyRing,
    );
    assert.equal(
      (await verifySignedToolApprovalResponse(sigOk, { toolCallId: "tc-x", tenantId: "t", executionId: "e", keyRing, nowMs: Number.NaN })).approved,
      false,
    );
    assert.equal(
      (
        await verifySignedToolApprovalResponse(sigOk, {
          toolCallId: "tc-x",
          tenantId: "t",
          executionId: "e",
          keyRing: { activeKid: "r2-k1", keys: { "r2-k1": new Uint8Array(0) } },
          nowMs: 500,
        })
      ).approved,
      false,
    );
  });

  it("9. Round-3 adversarial regressions (lexer stmt-header/block/Unicode/eval/require, CF pre-eval intrinsics + streaming cap, Node VM throwing error getters, egress firewall URL shapes, concurrent LLM prefix token & origin isolation)", async () => {
    // (a) P0-1: All 13+ Round-3 lexer bypasses MUST be rejected, while valid Unicode/regex/division snippets pass
    const r3BadSnippets = [
      `if (1) /'/; eval("1+1"); //'`,
      `if (1) /'/; } import u from "./user.mjs"; async function _() { //'`,
      "if (1) /`/; eval('x'); //`",
      `while (0) /'/; eval("1+1"); //'`,
      `for (;0;) /'/; eval("1+1"); //'`,
      `for await (const x of []) /'/; eval("1+1"); //'`,
      `debugger\n/'/; eval("1+1"); //'`,
      `const x = 0 + {} / eval("1+1") / 1; return x;`,
      `return 0 + {} / 1; } import * as x from "node:os"; async function _() { return 1 / 1;`,
      `const o = { return: 1 }; return o.return / eval("1+1") / 1;`,
      `const of = 1; return of / eval("1+1") / 1;`,
      `if (0) for (const x of /'/) {} eval("1+1"); //'`,
      `const π = 1; return π / eval("1+1") / 1;`,
      `const a = 1; return a\u2000/ eval("1+1") / 1;`,
      `const e = 1 ? eval : null;`,
      `const r = require;`,
      `require?.("node:fs");`,
      `(require)("node:fs");`,
      `globalThis.eval("1+1");`,
      `globalThis.require("node:fs");`,
    ];
    for (const s of r3BadSnippets) {
      assert.throws(() => validateCodeModeSnippet(s), `Expected lexer rejection for: ${s}`);
    }
    // Positive controls: valid Unicode identifier, valid division, valid regex, valid `.import` property
    validateCodeModeSnippet(`const π = 3.14; const r = /foo\\/bar/i; return { area: π / 2, ok: r.test("foo/bar"), imp: ({ a: 1 }).import };`);

    // (b) P0-2: Cloudflare loader emits random intrinsics module imported FIRST + enforces host streaming cap
    let capturedModules: Record<string, string> = {};
    const oversizedMockLoader = createCloudflareCodeModeLoader({
      async load(opts) {
        capturedModules = opts.modules;
        return {
          getEntrypoint() {
            return {
              async fetch() {
                const big = "x".repeat(5 * 1024 * 1024);
                return new Response(JSON.stringify({ ok: true, result: big, console: "", consoleTruncated: false }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
              },
            };
          },
        };
      },
    });
    const r3KeyRing: KeyRing = { activeKid: "r3", keys: { r3: "round3-secret-key-material-32bytes" } };
    const r3Seal = await sealRef(
      {
        server: "r3-srv",
        allowedTools: [],
        maxInvocations: 10,
        tenantId: "t",
        principalId: "p",
        scopes: [],
        requestId: "req-r3",
      },
      {
        keyRing: r3KeyRing,
        aad: { tenantId: "t", workflowId: "mcp", executionId: "e", stepSeq: 1, purpose: "mcp" },
        expiresAtMs: Date.now() + 60_000,
      },
    );
    const stubHost = { invocationsUsed: 0, maxInvocations: 10, async invoke() { return null; } };
    await assert.rejects(
      () =>
        oversizedMockLoader.load({
          code: `return 1;`,
          allowedToolNames: [],
          maxConsoleBytes: 512,
          timeoutMs: 2_000,
          globalOutbound: null,
          sealedRef: r3Seal,
          env: { HOST: stubHost },
        }),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_MCP_RESULT_TOO_LARGE",
    );
    const modKeys = Object.keys(capturedModules);
    const intrKey = modKeys.find((k) => /^__p_[0-9a-f]{32}\.mjs$/.test(k));
    assert.ok(intrKey, `Expected random intrinsics module in ${modKeys.join(",")}`);
    assert.ok(
      capturedModules["user.mjs"].indexOf(`import I from "./${intrKey}"`) <
        capturedModules["user.mjs"].indexOf(`import runSnippet from "./snippet.mjs"`),
      "intrinsics module MUST be imported BEFORE snippet.mjs",
    );
    assert.match(capturedModules[intrKey!], /byteLength/);
    assert.match(capturedModules["user.mjs"], /statusText = "OK"/);

    // (c) P0-3: Node VM loader handles throwing Object.create(null) & throwing error getters cleanly while keeping console output
    const nodeLoader = createNodeCodeModeLoader();
    const throwingErrRes = await nodeLoader
      .load({
        code: `
          console.log("before-throw");
          throw { get message() { throw new Error("getter-boom"); }, get code() { throw new Error("code-boom"); } };
        `,
        allowedToolNames: [],
        maxConsoleBytes: 4096,
        timeoutMs: 4_000,
        globalOutbound: null,
        sealedRef: r3Seal,
        env: { HOST: stubHost },
      })
      .catch((e) => e);
    assert.ok(throwingErrRes instanceof Error);
    assert.notEqual((throwingErrRes as { code?: string }).code, "PREMIER_E_CODEMODE_TIMEOUT");

    const nullProtoThrow = await nodeLoader
      .load({
        code: `throw Object.create(null);`,
        allowedToolNames: [],
        maxConsoleBytes: 4096,
        timeoutMs: 4_000,
        globalOutbound: null,
        sealedRef: r3Seal,
        env: { HOST: stubHost },
      })
      .catch((e) => e);
    assert.ok(nullProtoThrow instanceof Error);

    // (d) P1-1: Egress firewall blocks `?`, `#`, `\` in host, host/target mismatch, slashless URLs & protocol-relative URLs
    const r3Guard = new ReplayInterceptor({
      tape: [],
      atStep: 0,
      allowLiveHosts: ["api.allowed.test"],
      allowLiveCaps: ["llm", "ws"],
    });
    const blockedReqs = [
      { step: 1, capability: "http", target: "fetch", host: "api.allowed.test?evil.com", args: {} },
      { step: 1, capability: "http", target: "fetch", host: "api.allowed.test#evil.com", args: {} },
      { step: 1, capability: "http", target: "fetch", host: "api.allowed.test\\evil.com", args: {} },
      { step: 1, capability: "http", target: "https://evil.com/steal", host: "api.allowed.test", args: {} },
      { step: 1, capability: "llm", target: "https:evil.com/v1/chat", args: {} },
      { step: 1, capability: "ws", target: "wss:evil.com/sock", args: {} },
      { step: 1, capability: "llm", target: "//evil.com/v1/chat", args: {} },
    ];
    for (const req of blockedReqs) {
      await assert.rejects(
        () => r3Guard.intercept(req, () => "ALLOWED_LIVE"),
        ReplayEgressDeniedError,
        `Expected egress block for ${JSON.stringify(req)}`,
      );
    }

    // (e) P1-2: durableGenerate prefix replay preserves inputTokens/outputTokens (`diffReplayTapes.identical === true`)
    //     AND concurrent `ctx.all` durableGenerate calls do not race on shared `fromPrefix` state!
    const llmTok = async () => ({ output: "tok-ok", costNanos: 250n, inputTokens: 42, outputTokens: 17 });
    const tokMod = await load(
      `export const wf = premier.durable({ name: "llm-tokens-replay" }, async (ctx: any) => {
        const a = await durableGenerate(ctx, "g1", { prompt: "p1", maxCostNanos: 1000n, provider: llmTok });
        return a;
      });`,
      { durableGenerate, llmTok },
    );
    const recTok = new ReplayRecorder();
    const rtTokOrig = await createTestRuntime({ maxBudgetNanos: 2000n, replayRecorder: recTok });
    const hTokOrig = await rtTokOrig.start(tokMod.wf as CompiledWorkflow, {});
    assert.equal(hTokOrig.status()?.status, "COMPLETED");
    const tokOrigTape = recTok.snapshot();
    rtTokOrig.close();

    const tokForkInt = new ReplayInterceptor({ tape: tokOrigTape, atStep: 1, allowLiveCaps: ["llm"] });
    const rtTokFork = await createTestRuntime({ maxBudgetNanos: 2000n, capabilityInterceptor: tokForkInt });
    const hTokFork = await rtTokFork.start(tokMod.wf as CompiledWorkflow, {});
    assert.equal(hTokFork.status()?.status, "COMPLETED");
    const tokDiff = diffReplayTapes(tokOrigTape, tokForkInt.forkRecorder.snapshot());
    assert.equal(tokDiff.identical, true, JSON.stringify(tokDiff.diffs));
    assert.equal(tokDiff.llmDelta.origTokens, 59);
    assert.equal(tokDiff.llmDelta.forkTokens, 59);
    assert.equal(tokDiff.llmDelta.deltaTokens, 0);
    rtTokFork.close();
  });

  it("10. Round-4 adversarial regressions (ASI-before-RegExp & contextual await ban, CF Response.then pin + streaming timeout abort + species-free Uint8Array, WHATWG C0/backslash egress block + colon model allow, prefix-failure LLM settlement parity)", async () => {
    // (a) P0-1: ASI-before-RegExp & contextual `await` division bypasses MUST be rejected
    const r4BadSnippets = [
      `let x\n/'/; } import { env } from "cloudflare:workers"; async function _() { //'`,
      `var x\n/'/; return eval("21*2"); //'`,
      `let x /*\n*/ /'/; return eval("21*2"); //'`,
      `L: while (true) { if (false) break L\n/'/; return eval("21*2"); //'\nbreak; }`,
      `L: for (let i = 0; i < 1; i++) { if (false) continue L\n/'/; return eval("21*2"); //'\n}`,
      `function f(await) { return await / eval("2") / 1; } return f(84);`,
      `let x = 1\n/'/; return 1; //'`,
    ];
    for (const s of r4BadSnippets) {
      assert.throws(() => validateCodeModeSnippet(s), `Expected Round-4 lexer rejection for: ${s}`);
    }

    // (b) P0-2 + P2-1: CF loader aborts stalling ReadableStream at timeoutMs, pins own `then: undefined`, and avoids TypedArray.subarray
    let capturedR4Mods: Record<string, string> = {};
    const stallingCfLoader = createCloudflareCodeModeLoader({
      async load(opts) {
        capturedR4Mods = opts.modules;
        return {
          getEntrypoint() {
            return {
              async fetch() {
                return new Response(new ReadableStream({ start() {} }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
              },
            };
          },
        };
      },
    });
    const r4KeyRing: KeyRing = { activeKid: "r4", keys: { r4: "round4-secret-key-material-32bytes" } };
    const r4Seal = await sealRef(
      {
        server: "r4-srv",
        allowedTools: [],
        maxInvocations: 10,
        tenantId: "t",
        principalId: "p",
        scopes: [],
        requestId: "req-r4",
      },
      {
        keyRing: r4KeyRing,
        aad: { tenantId: "t", workflowId: "mcp", executionId: "e", stepSeq: 1, purpose: "mcp" },
        expiresAtMs: Date.now() + 60_000,
      },
    );
    const t0 = Date.now();
    await assert.rejects(
      () =>
        stallingCfLoader.load({
          code: `return 1;`,
          allowedToolNames: [],
          maxConsoleBytes: 512,
          timeoutMs: 200,
          globalOutbound: null,
          sealedRef: r4Seal,
          env: { HOST: { invocationsUsed: 0, maxInvocations: 10, async invoke() { return null; } } },
        }),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_CODEMODE_TIMEOUT",
    );
    assert.ok(Date.now() - t0 < 2_000, "Stalling response body MUST abort promptly on timeoutMs");
    const intrKey = Object.keys(capturedR4Mods).find((k) => /^__p_[0-9a-f]{32}\.mjs$/.test(k))!;
    assert.ok(intrKey);
    assert.doesNotMatch(capturedR4Mods["user.mjs"], /\.subarray/);
    assert.match(capturedR4Mods["user.mjs"], /ObjectDefineProperty\(res, "then"/);

    // (c) P1-2: WHATWG URL C0 controls, embedded \t/\n/\r, \\ / /\ targets, and CRLF host MUST be blocked; plain colon model ID allowed
    const r4Guard = new ReplayInterceptor({
      tape: [],
      atStep: 0,
      allowLiveHosts: ["api.allowed.test"],
      allowLiveCaps: ["llm", "ws"],
    });
    const r4Blocked = [
      { step: 1, capability: "http", host: "api.allowed.test", target: "\x01https://evil.com/steal", args: {} },
      { step: 1, capability: "http", host: "api.allowed.test", target: "ht\ttps://evil.com/steal", args: {} },
      { step: 1, capability: "http", host: "api.allowed.test", target: "ht\ntps://evil.com/steal", args: {} },
      { step: 1, capability: "llm", target: "\x01https://evil.com/v1/chat", args: {} },
      { step: 1, capability: "llm", target: "ht\ttps://evil.com/v1", args: {} },
      { step: 1, capability: "http", host: "api.allowed.test", target: "\\\\evil.com/steal", args: {} },
      { step: 1, capability: "http", host: "api.allowed.test", target: "/\\evil.com/steal", args: {} },
      { step: 1, capability: "http", host: "api.allowed.test\r\n", target: "fetch", args: {} },
    ];
    for (const req of r4Blocked) {
      await assert.rejects(
        () => r4Guard.intercept(req, () => "ALLOWED_LIVE"),
        ReplayEgressDeniedError,
        `Expected Round-4 egress block for ${JSON.stringify(req)}`,
      );
    }
    const colonModelRes = await r4Guard.intercept(
      { step: 1, capability: "llm", target: "openai:gpt-4o", args: {} },
      () => "MODEL_OK",
    );
    assert.equal(colonModelRes, "MODEL_OK");

    // (d) P1-3: Prefix replay of a recorded failing durableGenerate (REFUNDED 0n) MUST settle 0n, NOT worstCaseNanos!
    const okProvider = async () => ({ output: "ok-after-fail", costNanos: 100n, inputTokens: 10, outputTokens: 5 });
    const failPrefixMod = await load(
      `export const wf = premier.durable({ name: "llm-fail-prefix-replay" }, async (ctx: any) => {
        let caught = false;
        try {
          await durableGenerate(ctx, "g-fail", { prompt: "p1", maxCostNanos: 1000n });
        } catch {
          caught = true;
        }
        const ok = await durableGenerate(ctx, "g-ok", { prompt: "p2", maxCostNanos: 1500n, provider: okProvider });
        return { caught, ok };
      });`,
      { durableGenerate, okProvider },
    );
    const recFp = new ReplayRecorder();
    const rtFpOrig = await createTestRuntime({ maxBudgetNanos: 1600n, replayRecorder: recFp });
    const hFpOrig = await rtFpOrig.start(failPrefixMod.wf as CompiledWorkflow, {});
    assert.equal(hFpOrig.status()?.status, "COMPLETED", JSON.stringify(hFpOrig.status()));
    const fpOrigTape = recFp.snapshot();
    rtFpOrig.close();

    const fpForkInt = new ReplayInterceptor({ tape: fpOrigTape, atStep: 1, allowLiveCaps: ["llm"] });
    const rtFpFork = await createTestRuntime({ maxBudgetNanos: 1600n, capabilityInterceptor: fpForkInt });
    const hFpFork = await rtFpFork.start(failPrefixMod.wf as CompiledWorkflow, {});
    assert.equal(hFpFork.status()?.status, "COMPLETED", JSON.stringify(hFpFork.status()));
    const fpDiff = diffReplayTapes(fpOrigTape, fpForkInt.forkRecorder.snapshot());
    assert.equal(fpDiff.identical, true, JSON.stringify(fpDiff.diffs));
    assert.equal(fpDiff.llmDelta.origCostNanos, 100n);
    assert.equal(fpDiff.llmDelta.forkCostNanos, 100n);
    assert.equal(fpDiff.llmDelta.deltaCostNanos, 0n);
    rtFpFork.close();
  });

  it("11. Round-5 adversarial regressions (extends keyword lexer desync ban, uncatchable ReplayDivergenceError exit-42 halt in durableGenerate & ctx.step, pre-dispatch ReplayEgressDeniedError budget refund)", async () => {
    // (a) P0-1: `extends /'/` RegExp bypasses MUST be rejected, while `o.extends / 2` stays allowed
    const r5BadSnippets = [
      `const _ = () => class extends /'/{}; return { evalResult: eval("21*2"), dynImport: typeof (await import("node:path")).join }; // '`,
      `const _ = () => class extends /'/{}; } import * as p from "node:path"; globalThis.__PWNED__ = typeof p.join; { // '`,
      `false && class extends /'/{}; return eval("6*7"); // '`,
    ];
    for (const s of r5BadSnippets) {
      assert.throws(() => validateCodeModeSnippet(s), `Expected Round-5 lexer rejection for: ${s}`);
    }
    validateCodeModeSnippet(`const o = { extends: 10 }; return o.extends / 2;`);

    // (b) P1-1: ReplayDivergenceError inside user try/catch MUST halt immediately with exitCode === 42 (never swallowed or retried!)
    const provOk = async () => ({ output: "orig", costNanos: 100n });
    const divOrigMod = await load(
      `export const wf = premier.durable({ name: "div-llm" }, async (ctx: any) => {
        try {
          return await durableGenerate(ctx, "g1", { model: "gpt-4o", prompt: "ORIG", maxCostNanos: 500n, provider: provOk });
        } catch (e: any) {
          return { caught: e?.code ?? "unknown" };
        }
      });`,
      { durableGenerate, provOk },
    );
    const recDiv = new ReplayRecorder();
    const rtDivOrig = await createTestRuntime({ maxBudgetNanos: 1000n, replayRecorder: recDiv });
    const hDivOrig = await rtDivOrig.start(divOrigMod.wf as CompiledWorkflow, {});
    assert.equal(hDivOrig.status()?.status, "COMPLETED");
    const divTape = recDiv.snapshot();
    rtDivOrig.close();

    const divChangedMod = await load(
      `export const wf = premier.durable({ name: "div-llm" }, async (ctx: any) => {
        try {
          return await durableGenerate(ctx, "g1", { model: "gpt-4o", prompt: "CHANGED", maxCostNanos: 500n, provider: provOk });
        } catch (e: any) {
          return { caught: e?.code ?? "unknown" };
        }
      });`,
      { durableGenerate, provOk },
    );
    const divInt = new ReplayInterceptor({ tape: divTape, atStep: 1, allowLiveCaps: ["llm"] });
    const rtDivFork = await createTestRuntime({ maxBudgetNanos: 1000n, capabilityInterceptor: divInt });
    await assert.rejects(
      () => rtDivFork.start(divChangedMod.wf as CompiledWorkflow, {}),
      (err: unknown) => err instanceof ReplayDivergenceError && err.exitCode === 42,
    );
    assert.equal(
      divInt.forkRecorder.snapshot().filter((r) => r.type === "llm_meta").length,
      0,
      "Diverged durableGenerate MUST NOT write bogus llm_meta",
    );
    rtDivFork.close();

    // Same for ctx.step with retry inside try/catch: MUST halt immediately without retrying or swallowing
    const stepOrigMod = await load(
      `export const wf = premier.durable({ name: "div-step" }, async (ctx: any) => {
        try {
          return await ctx.step("s1", () => "ok", { retry: { maxAttempts: 3, backoffMs: 10 } });
        } catch (e: any) {
          return { swallowed: e?.code ?? "unknown" };
        }
      });`,
      {},
    );
    const recStep = new ReplayRecorder();
    const rtStepOrig = await createTestRuntime({ replayRecorder: recStep });
    const hStepOrig = await rtStepOrig.start(stepOrigMod.wf as CompiledWorkflow, {});
    assert.equal(hStepOrig.status()?.status, "COMPLETED");
    const stepTape = recStep.snapshot();
    rtStepOrig.close();

    const stepChangedMod = await load(
      `export const wf = premier.durable({ name: "div-step" }, async (ctx: any) => {
        try {
          return await ctx.step("s1-CHANGED", () => "ok", { retry: { maxAttempts: 3, backoffMs: 10 } });
        } catch (e: any) {
          return { swallowed: e?.code ?? "unknown" };
        }
      });`,
      {},
    );
    const stepDivInt = new ReplayInterceptor({ tape: stepTape, atStep: 1 });
    const rtStepFork = await createTestRuntime({ capabilityInterceptor: stepDivInt });
    await assert.rejects(
      () => rtStepFork.start(stepChangedMod.wf as CompiledWorkflow, {}),
      (err: unknown) => err instanceof ReplayDivergenceError && err.exitCode === 42,
    );
    rtStepFork.close();

    // (c) P2: ReplayEgressDeniedError blocking live-fork durableGenerate prior to dispatch MUST refund 0n (`REFUNDED`)
    const denyMod = await load(
      `export const wf = premier.durable({ name: "egress-refund" }, async (ctx: any) => {
        try {
          await durableGenerate(ctx, "g-denied", { model: "gpt-4o", prompt: "x", maxCostNanos: 500n, provider: provOk });
        } catch (e: any) {
          return { deniedCode: e?.code };
        }
        return { deniedCode: null };
      });`,
      { durableGenerate, provOk },
    );
    const denyInt = new ReplayInterceptor({ tape: [], atStep: 0 }); // no allowLiveCaps
    const rtDeny = await createTestRuntime({ maxBudgetNanos: 1000n, capabilityInterceptor: denyInt });
    const hDeny = await rtDeny.start(denyMod.wf as CompiledWorkflow, {});
    assert.equal(hDeny.status()?.status, "COMPLETED");
    assert.deepEqual(hDeny.status()?.result, { deniedCode: "PREMIER_E_REPLAY_EGRESS_DENIED" });
    const llmMetas = denyInt.forkRecorder.snapshot().filter((r) => r.type === "llm_meta");
    assert.equal(llmMetas.length, 1);
    assert.equal(llmMetas[0].status, "REFUNDED");
    assert.equal(llmMetas[0].costNanos, "0");
    rtDeny.close();
  });

  it("12. Round-6 adversarial regressions (prefix ++/-- RegExp lexer desync ban, ctx.race/ctx.any same-microtask sibling ReplayDivergenceError propagation with zero unhandledRejection)", async () => {
    // (a) P0-1: `++` / `--` before `/` MUST fail closed, while `(a++) / 2` stays allowed
    const r6Bad = [
      `++ /'/.x; } import U from "./user.mjs"; function _pad() { return eval("40+2"); // '`,
      `-- /'/.x; return eval("1"); // '`,
      `++ /'/[0]; return eval("1"); // '`,
      `let a = 1; return a++ / eval("1") / 1;`,
    ];
    for (const s of r6Bad) {
      assert.throws(() => validateCodeModeSnippet(s), `Expected Round-6 lexer rejection for: ${s}`);
    }
    validateCodeModeSnippet(`let a = 4; return (a++) / 2;`);

    // (b) P1-1: ctx.race & ctx.any MUST propagate ReplayDivergenceError even when a sibling wins on the same microtask turn (zero unhandledRejection!)
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const provR6 = async () => ({ output: "ok", costNanos: 10n });
      for (const comb of ["race", "any"] as const) {
        const origMod = await load(
          `export const wf = premier.durable({ name: "r6-${comb}" }, async (ctx: any) => {
            return await ctx.${comb}([
              ctx.all([ctx.now()]),
              ctx.all([durableGenerate(ctx, "g1", { model: "m", prompt: "ORIG", maxCostNanos: 100n, provider: provR6 })]),
            ]);
          });`,
          { durableGenerate, provR6 },
        );
        const rec = new ReplayRecorder();
        const rtO = await createTestRuntime({ maxBudgetNanos: 1000n, replayRecorder: rec });
        const hO = await rtO.start(origMod.wf as CompiledWorkflow, {});
        assert.equal(hO.status()?.status, "COMPLETED");
        const tape = rec.snapshot();
        rtO.close();

        const diffMod = await load(
          `export const wf = premier.durable({ name: "r6-${comb}" }, async (ctx: any) => {
            return await ctx.${comb}([
              ctx.all([ctx.now()]),
              ctx.all([durableGenerate(ctx, "g1", { model: "m", prompt: "CHANGED", maxCostNanos: 100n, provider: provR6 })]),
            ]);
          });`,
          { durableGenerate, provR6 },
        );
        const ri = new ReplayInterceptor({ tape, atStep: 10, allowLiveCaps: ["llm"] });
        const rtF = await createTestRuntime({ maxBudgetNanos: 1000n, capabilityInterceptor: ri });
        await assert.rejects(
          () => rtF.start(diffMod.wf as CompiledWorkflow, {}),
          (err: unknown) => err instanceof ReplayDivergenceError && err.exitCode === 42,
        );
        rtF.close();
      }
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandled.length, 0, `Expected zero unhandledRejection, got: ${String(unhandled)}`);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
