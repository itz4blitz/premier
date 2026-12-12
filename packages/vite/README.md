# @premierdev/vite

Vite plugin that compiles Premier cell files in server builds and keeps them out of client bundles.

Add `premierVitePlugin()` to `plugins`. In a server environment a `*.cell.ts` file is compiled to its state machine. In a client environment the file is replaced by a module that exports only each workflow's name, so the workflow source never reaches a browser bundle.

## Build an application with Vite 8

For separate browser, Worker, Durable Object and optional container bundles, use the application plugin on its own in `vite.config.ts`.

```ts
import { defineConfig } from "vite";
import { premierApp } from "@premierdev/vite/app";
import project from "./premier.config.ts";

export default defineConfig({
  plugins: [premierApp({
    project,
    entries: {
      client: "src/ui.ts",
      worker: "src/edge.ts",
      cell: "src/do.ts",
      container: "src/job.ts",
    },
    repositories: ["src/ledger.repo.ts"],
  })],
});
```

Run `vite build` or `await (await createBuilder(config)).buildApp()`. The plugin checks the resolved application imports, compiles the workflows once and verifies any committed `types.lock` before starting emission. Set `project.typeOracle.strictLocks` to require that file. A configured `previousLock` must be an independent release snapshot. The plugin uses a native compiler session where available and falls back to the CLI. It writes ESM entries to `dist/{cell,container,worker,client}/index.mjs` in that order. Each server entry owns its hosting and authentication configuration. Package the Worker and cell outputs with your hosting adapter, including Node compatibility for the runtime.

Workflows live in `*.cell.ts` or `*.durable.ts`. Set the cell entries in the project config to select them explicitly. Otherwise the plugin discovers those files below the root. The browser and Worker can import a workflow as a frozen `{ name }` reference for `createWorkflowClient` from `@premierdev/client/adapters`. The cell environment gets the compiled workflow. The plugin rejects direct imports across other entrypoints, role suffixes such as `.worker.ts`, `.client.ts`, `.repo.ts` and `.container.ts`, and asset requests for protected files. Keep server data out of shared helpers and the public directory. Computed runtime imports and custom file loaders are outside the static graph.

| Module | Exports | Environments |
| --- | --- | --- |
| `virtual:premier/cell-registry` | `workflows` for `createPremierCellClass({ workflows, rpcKeyRing })` | cell |
| `virtual:premier/repositories` | Named exports of the configured repositories | cell |
| `virtual:premier/rpc-manifest` | `workflows` with public names only | all |
| `virtual:premier/container-manifest` | `containers` with names only | server |

## Preserve parked work in development

Use the registry in the cell entry. Run Vite with the same persistent SQLite host across reloads. On a cell or helper edit Vite bundles the current code and local imports in `.premier/state/v3/bundles` and updates `dev-lock.json`. If the replay plan is unchanged, the next wake uses the new implementation. A changed plan keeps its old executable ahead of the latest workflow in the registry. A new host registers both versions and routes sleeping frames by replay hash. Configure migration lenses on the runtime as usual. The plugin never opens or resets the host database.

Keep `.premier/` out of version control and public assets. The default `maxPinnedDevRevisions` is eight. An incompatible edit over that limit fails without replacing the lock. To enable pruning, supply `isVersionActive(name, replayPlanHash)` backed by the host's execution index. Return false only when every host has drained that version. A removed workflow must also drain. Restart Vite after changing the set of workflow files.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
