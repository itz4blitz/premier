# @premierdev/cli

The premier command: check, compile and inspect durable workflows with the native Premier compiler.

Run `premier --help` for all commands and options. Use `check`, `compile` and `inspect --diff` on individual workflows.

In a [scaffolded project](https://premier.dev/docs/quickstart), `premier build` reads `premier.config.ts` and writes workflow modules and Cloudflare config under `.premier/generated/`. Run `premier doctor --json` for the project's health report.

Use `lock-gen`, `lock-verify`, `lock-diff` and `lock-fix` to generate, verify, compare and reformat contract snapshots.

For a new deployment, `premier build --deployment-lock init` records cell mappings, compiled plan and bundle hashes, and the Worker, cell and compiler-discovered source hashes in `premier.deployment.lock.json`. Use `--deployment-lock check` in the deployment script to require the reviewed baseline. Use `--deployment-lock candidate` for a separate review copy under `.premier/generated/`. All three modes compile in strict mode.

Set `typeOracle.strictLocks` to verify the current `types.lock` against every configured cell entry on build and during `doctor`. Generate it from the project root. An optional `typeOracle.previousLock` points to a separately retained deployed lock and enables upgrade, database and security checks. Review [deploy safety](../../apps/docs/src/content/docs/docs/deploy.mdx) before upgrading a live workflow.

`premier lsp` runs the Premier language server over stdin and stdout; point your editor's LSP client at it.

The compiler and the language server are native binaries. They come from the `@premierdev/compiler-<os>-<cpu>` package for your platform, which is installed with this one as an optional dependency. Set `PREMIER_COMPILE_BIN` or `PREMIER_LSP_BIN` to use another binary.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
