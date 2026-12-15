# Local cold resume on two SQLite hosts

From a checkout with workspace dependencies and the native compiler built, use Node.js 24 or later.

```sh
node benchmarks/hosts.ts --smoke
node benchmarks/hosts.ts --smoke --ordinary
node benchmarks/hosts.ts
node benchmarks/hosts.ts --ordinary
```

The smoke run checks the harness with one trial at 1 and 20 prior steps. Its timings are unsuitable for performance claims. The full run uses 1 and 500 prior steps, two warmups and 15 measured trials for each host, engine and length. It emits JSON with raw measurements and nearest-rank p50 and p95 in milliseconds. With 15 samples the p95 is the largest observation. Record machine, compiler build, checkout, filesystem, load and power settings when publishing runs. Allow time for thousands of local SQLite commits while parking workflows.

## What runs

The default run requires the compiler's pure final-step evaluator. Pass `--ordinary` to remove that evaluator on both hosts and drive the same final step through the general scheduler. The replay control is unchanged.

Use `--matrix` with either driver to cover the same ten lengths as the simulated eviction benchmark. This performs hundreds of thousands of persistent step commits. Use an isolated local disk and allow substantially more time than for the default pair.

Both Premier hosts use the same compiled artifact and input. Each workflow accumulates checksums from completed steps, parks on an untimed event and receives the same bonus of 17. A final step records the result. The clock is fixed so timers do not contribute work. Each sample has its own database, one execution and no remote services. The harness rotates the host and engine order and alternates the order of chain lengths.

1. Park every sample. Check the expected count of completed, distinct step receipts and absence of consumed events.
2. Close the Node databases and dispose the Miniflare instance. Resume once per file or Durable Object. The new Miniflare instance reopens persisted SQLite state in workerd. Every request creates a fresh runtime, registers the workflow and recalculates alarm state. Validate each output using an independently calculated checksum.
3. Restart again and read stored status, output, and receipt counts. Require one consumed event and one more step receipt than at the wait. The harness exits on a discrepancy and removes its temporary data.

## What the timings mean

Timing begins before opening the Node file or calling Miniflare's `dispatchFetch` and ends after reading the response body. Node runs the handler directly in the harness process. Workerd includes local HTTP bridging, Durable Object routing and storage behavior. Both use the same JSON request and response handler. Compilation, parking, process startup, end-of-sample Node connection close, JSON output validation and the verification pass are outside the interval. The benchmark measures cold cell state with potentially warm code and OS caches. It does not measure hosted network latency, process launch, signed RPC, failover or load under contention.

Compare history lengths and engines **within each host**. The replay control executes the original uncompiled async function from the beginning, reads all prior SQLite receipts in sequence, decodes JSON, and commits the event and final step with the output. It only implements the operations needed by this fixture. It skips Premier's runtime schema checks, workflow registration, alarm management, version handling and general failure paths. It batches history inserts during setup. The control is not a benchmark of any third-party product. The results can show a replay advantage on short histories. Report both lengths and both hosts, including cases where Premier takes longer.

## 0.1.8 local sample

On Windows x64 with Node 24.22.2, an AMD Ryzen 9 5900X and the debug compiler, replay won both p50 and p95 in all eight comparisons. Other release checks shared this machine. The Node adapter used exclusive locking, WAL and full synchronization. These runs measure local storage and local workerd only.

| Driver | Host | Prior steps | Premier median (ms) | Replay median (ms) |
| --- | --- | ---: | ---: | ---: |
| Final | Node | 1 | 4.85 | 2.79 |
| Final | Node | 500 | 4.77 | 4.26 |
| Final | workerd | 1 | 11.09 | 8.11 |
| Final | workerd | 500 | 10.51 | 9.18 |
| Ordinary | Node | 1 | 8.63 | 2.68 |
| Ordinary | Node | 500 | 8.73 | 3.82 |
| Ordinary | workerd | 1 | 12.35 | 7.21 |
| Ordinary | workerd | 500 | 12.05 | 8.77 |

Raw measurements and p95 are in the [final-step run](./hosts-final-0.1.8.json) and [ordinary run](./hosts-ordinary-0.1.8.json).
