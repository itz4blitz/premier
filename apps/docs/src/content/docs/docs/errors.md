---
title: Error Codes
description: Compile-time and runtime diagnostics enforced by Premier.
---

| Code | Stage | Meaning & Fix |
| :--- | :--- | :--- |
| `PREMIER_E101` | Compile | Raw `await` on non-durable Promise inside `premier.durable`. Wrap in `ctx.step(...)`. |
| `PREMIER_E202` | Compile | Mutable module state (`let`/`var` or mutated `const` container) or uncompiled HOF `await ctx.*`. Use durable locals or `ctx.map(...)`. |
| `PREMIER_E204` | Compile | `this` used inside `premier.durable`. Pass explicit Storable inputs. |
| `PREMIER_E211` | Compile | `for await..of` inside durable scope. Consume inside `ctx.step` or paginate via cursor. |
| `PREMIER_E221` | Compile / Runtime | Non-deterministic construct (`for..in`, `setTimeout`, `fetch`, `Promise.race`) or in-place mutation of outer durable state inside `ctx.step`. |
| `PREMIER_E231` | Compile | Mutating captured outer durable local inside `ctx.step` (including aliases/`Reflect.set`), or abrupt `return`/`break`/`continue` in durable `finally`. |
| `PREMIER_E240` | Compile | `eval()` or `new Function()` forbidden inside durable scopes. |
| `PREMIER_E243` | Compile | Ambient `Date.now()`, `Math.random()`, `crypto.randomUUID()`, `new Date()` (including local aliases). Use `ctx.now()`, `ctx.random()`, `ctx.uuid()`. |
| `PREMIER_E301` | Compile / Runtime | `Secret<T>` or non-`Storable` value (closure/stream) live across suspension or returned from `ctx.step`. |
| `PREMIER_E303` | Compile | Raw `ctx.storage.sql` or direct SQL targeting `_premier_*` / `__cf_*` / `sqlite_*`. |
| `PREMIER_E304` | Compile | TypeScript `private`/`protected` members on `RpcTarget` erased at runtime. Use native `#private`. |
| `PREMIER_E506` | Compile | Disallowed SQLite statement (`PRAGMA`, `pragma_*` TVF, `ATTACH`, `VACUUM`, `TRIGGER`, stacked queries). |
