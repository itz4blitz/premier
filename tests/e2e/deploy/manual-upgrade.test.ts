// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { load } from "../runtime/helpers.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { premier } from "../../../packages/core/src/index.ts";

test("a manual upgrade uses a registered lens on a parked root without driving a business step",async t=>{
  const v1=(await load(`export const Order = premier.durable({name:"order"}, async (ctx,req)=>{
    const amount=await ctx.step("reserve",()=>req.amount);
    await ctx.sleep("hold","1h"); return amount;
  });`)).Order;
  const called:number[]=[];
  const v2=(await load(`export const Order = premier.durable({name:"order"}, async (ctx,req)=>{
    const cents=await ctx.step("reserve",()=>req.amount*100);
    await ctx.sleep("hold","1h"); return await ctx.step("charge",()=>charge(cents));
  });`,{charge:(cents:number)=>{called.push(cents);return cents;}})).Order;
  const rt=await createTestRuntime();
  t.after(()=>rt.close());
  const run=await rt.start(v1,{amount:42});
  const migrate=()=>rt.runtime.upgradeExecution(run.executionId,v2,v1.bundleHash);
  await assert.rejects(migrate,/registered/);
  rt.runtime.registerVersion(v2);
  await assert.rejects(rt.runtime.upgradeExecution(run.executionId,v2,"stale"),/source/);
  assert.equal(await migrate(),"no_lens");
  rt.runtime.registerUpgradeLens(premier.upgrade({workflow:"order",from:v1.replayPlanHash!,to:v2.replayPlanHash!},
    state=>({cents:Number(state.amount)*100})));
  assert.equal(await migrate(),"upgraded");
  assert.equal(run.status()?.waitKind,"Sleep");
  assert.deepEqual(called,[]);
  await rt.simulateEviction(run);
  await rt.clock.advance("1h");
  assert.equal(await run.result(),4200);
  assert.deepEqual(called,[4200]);
  await assert.rejects(rt.runtime.upgradeExecution(run.executionId,v2),/parked/);
});
