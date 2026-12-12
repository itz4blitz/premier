# Premier 0.1.5

## Event delivery and recovery

[GH-10](https://github.com/itz4blitz/premier/issues/10) fixes a path where a waiting workflow could decode an event outside its memory budget. Root and child waits now reserve memory before decoding and hold it until the frame finishes. Temporary contention leaves the event available for retry. A payload that exceeds the hard limit fails the execution with `PREMIER_E_MEMORY_LIMIT_EXCEEDED`. Compensation retries keep their attempt allowance when admission defers the handler.

An event arriving during an asynchronous checkpoint write can wake the newly parked workflow. Cancellation during that write leaves the event unconsumed. Status reads fetch the execution summary and root position together and skip the input and saved locals.

## Compiler and binary data

Object rest destructuring skips excluded getters, retains enumerable symbol properties and handles numeric and computed keys. Flat array destructuring advances and closes iterators using native JavaScript bindings. Decoded byte strings own their data even if a Node caller reuses the original Buffer.

## Deployments

Both Cloudflare and Wrangler builds emit configured KV, D1 and queue producer bindings. Review resource IDs and names before you deploy, especially if you previously supplied these bindings manually. Duplicate binding names now fail the build.

The deployment lock tracks the root Cloudflare configuration and the Wrangler asset selector when present. Run `npx premier build --deployment-lock candidate`, review the generated lock against your deployed baseline and test the upgrade before accepting the new lock. Custom storage adapters must return rows for statements such as `UPDATE … RETURNING`.

## Upgrade and performance

Upgrade the compiler, runtime and testing packages together and recompile. Storage stays at schema 16. Retain compatible versions for existing executions. The [upgrade suite](../../scripts/verify-upgrade.ts) covers releases 0.1.0 through 0.1.4.

In the [local resume controls](../../benchmarks/README.md#checking-the-resume-optimization), ten steps with prepared statements reused took a median of 0.133 ms for a pure final step and 0.974 ms through the ordinary driver. Clearing those statements raised the medians to 0.398 ms and 1.616 ms. The same database connection stayed open. These measurements exclude network requests and concurrent load.
