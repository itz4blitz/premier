// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { load } from "./helpers.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import type { DurableContext, DurablePromise } from "../../../packages/core/src/index.ts";

function typed(ctx: DurableContext) {
  const tuple: DurablePromise<[number,string]> = ctx.all([ctx.step("n",()=>1),ctx.step("s",()=>"x")]);
  const signal: DurablePromise<{ok:boolean}> = ctx.waitEvent<{ok:boolean}>("approval",{timeout:"1d"});
  return {tuple,signal, timer:ctx.sleepUntil("deadline",new Date(1_900_000_000_000))};
}
void typed;

test("absolute deadlines never slide on eviction and one-name events consume an early signal",async t=>{
  const { Flow }=await load(`export const Flow=premier.durable({name:"sugar"},async(ctx,input)=>{
    await ctx.sleepUntil("release",input.at);
    const event=await ctx.waitEvent("approval",{timeout:"1h"});
    return [event,await ctx.now()];
  });`);
  const now=1_800_000_000_000;
  const rt=await createTestRuntime({clockStartMs:now});
  t.after(()=>rt.close());
  const run=await rt.start(Flow,{at:now+60_000});
  assert.equal(rt.storage.alarmAtMs,now+60_000);
  await rt.clock.advance("30s");
  await rt.simulateEviction(run);
  await rt.deliverEvent(run,"approval","yes");
  await rt.clock.advance("30s");
  assert.deepEqual(await run.result(),["yes",now+60_000]);
});
test("absolute timers in branches honor the original deadline and reject invalid instants",async t=>{
  const { Flow }=await load(`export const Flow=premier.durable({name:"parallel"},async(ctx,input)=>{
    await ctx.all([ctx.sleepUntil("past",input.at-5000),ctx.sleepUntil("end",input.at)]);
    return await ctx.now();
  });`);
  const now=1_800_000_000_000;
  const rt=await createTestRuntime({clockStartMs:now});
  t.after(()=>rt.close());
  const run=await rt.start(Flow,{at:now+2_000});
  await rt.simulateEviction(run);
  await rt.clock.advance("2s");
  assert.equal(await run.result(),now+2_000);
  const invalid=await rt.start(Flow,{at:1.1});
  await assert.rejects(invalid.result(),/deadline|timestamp|instant/i);
});
