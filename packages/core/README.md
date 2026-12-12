# @premierdev/core

Authoring API and types for Premier durable workflows: premier.durable, the durable context, Secret.

Import `premier` from this package to declare a durable workflow in a `*.cell.ts` file. The file is compiled with the `premier` command from `@premierdev/cli`.

When a successful step returns `T`, its `compensate` callback receives `T | undefined`. If the receipt cannot be stored, Premier passes `undefined` and sets `context.resultUnavailable` to `true`. Existing callbacks that read a receipt directly need a guard. Save a provider lookup key before the step so rollback can locate the original operation. Use the compensation's own `context.idempotencyKey` when sending the undo request.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
