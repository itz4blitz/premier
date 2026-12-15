// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createHttpAdapter } from "@premierdev/client/http";
import { createActionHandler } from "@premierdev/client/adapters";

const origin = "https://app.invalid";
const url = origin + "/orders?tag=a%2Bb&tag=2";
const text = '{"order":"Café 🦔"}';
const bytes = new TextEncoder().encode(text);
const headers = { Authorization: "Bearer app", "Content-Type": "application/json" };
const event = {
  requestContext: { http: { method: "POST" } },
  rawPath: "/orders", rawQueryString: "tag=a%2Bb&tag=2", headers,
  body: btoa(String.fromCharCode(...bytes)), isBase64Encoded: true,
};

test("one Fetch action receives the same URL, Unicode body, and authorization on each platform", async () => {
  const action = createActionHandler({
    schema: { "~standard": { version: 1, vendor: "test", validate: value => ({ value }) } },
    authorize: req => req.headers.get("authorization") === "Bearer app",
    run(value, request) {
      assert.equal(request.url, url);
      return value;
    },
  });
  const routes = createHttpAdapter(action, { origin });
  const request = () => new Request(url, { method: "POST", body: bytes, headers });
  const fetch = await routes.fetch(request());
  assert.equal(fetch.status, 200);
  assert.equal(await fetch.text(), text);
  const azure = await routes.azure(request());
  assert.equal(azure.status, 200);
  assert.equal(azure.body, text);
  const aws = await routes.lambda(event);
  assert.equal(aws.statusCode, 200);
  assert.equal(aws.body, text);
  assert.deepEqual(aws.headers, azure.headers);
  const express: { status?: number; body?: string; headers: Record<string, string> } = { headers: {} };
  await routes.express({ method: "POST", originalUrl: url.slice(origin.length), headers, rawBody: bytes }, {
    status(code) { express.status = code; },
    set(key, value) { express.headers[key] = value; },
    send(body) { express.body = body; },
  });
  assert.deepEqual(express, azure);
  assert.equal((await routes.lambda({ ...event, headers: { "content-type": "application/json" } })).statusCode, 403);
});

test("Fetch stays streaming and Lambda v2 combines cookies without trusting a host header", async () => {
  const route = createHttpAdapter(request => {
    assert.equal(new URL(request.url).origin, origin);
    assert.equal(request.headers.get("cookie"), "a=1; b=2");
    return new Response(request.body, { status: 202, headers: { "cache-control": "no-store" } });
  }, { origin });
  const response = await route.fetch(new Request(url, { method: "POST", headers: { cookie: "a=1; b=2" }, body: text }));
  assert.equal(response.bodyUsed, false);
  assert.equal(await response.text(), text);
  const output = await route.lambda({
    ...event, cookies: ["a=1", "b=2"], headers: { host: "other.invalid" }, rawPath: "//other.invalid/path",
  });
  assert.equal(output.statusCode, 202);
  assert.equal(output.headers["cache-control"], "no-store");
  assert.equal(output.body, text);
});

test("bad platform input never reaches the application and application failures still propagate", async () => {
  const adapter = createHttpAdapter(() => { throw new Error("from application"); });
  assert.throws(() => createHttpAdapter(() => new Response(), { origin: origin + "/prefix" }), TypeError);
  assert.equal((await adapter.lambda({ ...event, body: "not base64!" })).statusCode, 400);
  const used = new Request(url, { method: "POST", body: text });
  await used.text();
  assert.equal((await adapter.azure(used)).status, 400);
  let status = 0;
  await adapter.express({ method: "POST", originalUrl: "/", headers: { "content-length": "42" } }, {
    status(code) { status = code; }, set() {}, send() {},
  });
  assert.equal(status, 400);
  await assert.rejects(adapter.lambda(event), /from application/);
});
