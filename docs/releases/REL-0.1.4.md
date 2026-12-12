# Premier 0.1.4

## Resume after an event

When an untimed event wait leads directly to a pure final step and a return, the compiler can emit a guarded evaluator. The runtime reads the saved checkpoint, checks the execution and looks for an existing receipt. One SQLite transaction records the consumed event, step receipt, result and completed root. A failed write rolls back the entire delivery. Retrying a committed, keyed RPC after a lost reply returns the saved result.

The optimization covers small, plain records and simple expressions. A final step that calls a provider, a timed wait or an execution with pending recovery work still uses the ordinary driver. Hosts that deliver an event and immediately run the workflow can call `dispatchEvent` and skip `driveTurn` when it returns a completed snapshot. The delivery-only `deliverEvent` API retains its behavior.

## Performance

In the [local SQLite benchmark](../../benchmarks/README.md), the median time to resume after 10 steps was 0.143 ms for Premier and 0.152 ms for the replay script. At 500 steps the medians were 0.144 ms and 0.990 ms. Both engines kept their database connection across a simulated runtime restart. Premier prepared SQL statements when the workflow parked. With Premier’s statement cache cleared, replay was faster at 10 steps. Measure on your own storage adapter before relying on the small difference at short histories.

## Upgrade

Upgrade the compiler, runtime and testing packages together. Recompile workflows to emit the optional evaluator. The storage schema stays at 16. Existing plans without an evaluator continue to run. Keep the original modules for parked work whenever a deployment changes their replay hashes.

The [upgrade tests](../../scripts/verify-upgrade.ts) cover 0.1.0 through 0.1.3, including a 0.1.3 checkpoint resumed by the newly compiled workflow. The [runtime tests](../../tests/e2e/runtime/terminal-step.test.ts) compare stored rows and inject failures after each write. The [RPC tests](../../tests/e2e/cloudflare/terminal-event.test.ts) exercise a failed key claim and a lost reply across isolate replacement.
