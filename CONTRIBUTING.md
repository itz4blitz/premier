# Contributing to Premier

Premier is a Rust compiler and a set of TypeScript packages, dual-licensed under `MIT OR Apache-2.0`. There is no CLA.

The public API may change. Read the [implementation review](docs/IMPLEMENTATION_REVIEW.md) and the [decision index](docs/adr/README.md) to distinguish local behavior from proposals. Validate package changes with the tarballs from this checkout.

## Repository layout

### Rust workspace (`crates/`)

Ten crates are listed in the root `Cargo.toml`. They use edition 2024. The locked Oxc dependencies require Rust 1.98 or newer. None is published to crates.io.

| Crate | What it does |
| --- | --- |
| `premier_cde` | Encodes and decodes the three checkpoint profiles and checks cross-language conformance with TypeScript. |
| `premier_oxc` | Parses TypeScript with Oxc, maps byte offsets to lines and columns, and holds most of the syntactic lints, including the SQL string check built on `sqlparser`. |
| `premier_analyzer` | The lints that classify a binding from syntax: a raw `await` in a durable function, and a step that returns a `Secret` or a wire value. |
| `premier_ir` | The control-flow graph IR: builds it from the Oxc AST, computes liveness and the exception table, and compares two versions of a function for replay compatibility. |
| `premier_lower` | Emits the compiled module: a `switch ($f.$pc)` state machine per durable function, with its metadata. |
| `premier_lock` | Generates and verifies canonical contract locks, compares releases, and classifies database, security and frame changes. |
| `premier_lsp` | The `premier-lsp` binary: a small language server that reports the compiler's diagnostics and offers quick-fixes. |
| `premier_compiler_cli` | The native `premier-compile` binary handles analysis, compilation, inspection and lockfile commands. `@premierdev/cli` adds project builds and diagnostics. |
| `premier_wasm` | WebAssembly bindings for the compiler used by the browser playground. |
| `premier_napi` | Node-API native addon providing persistent compiler sessions to `@premierdev/cli` and `@premierdev/vite`. |

### TypeScript packages (`packages/`)

Workspace package versions must agree at release time.

| Package | What it does |
| --- | --- |
| `@premierdev/core` | The authoring API and types: `premier.durable`, the durable context, `Secret`. |
| `@premierdev/cde` | The checkpoint codec: encodes and decodes workflow state. |
| `@premierdev/runtime` | Runs compiled workflows on Cloudflare Durable Objects, persistent Node 24+ SQLite cells (`@premierdev/runtime/node-sqlite`, `@premierdev/runtime/node-host`), and in-process Node workers backed by PostgreSQL or SQLite (`createWorker`, `postgresStore`, `sqliteStore`). Also holds the cron, rate-limit, DR, webhook, upload, search, auth and signing helpers. |
| `@premierdev/client` | A small RPC client for cells, with no dependencies. |
| `@premierdev/ai` | `durableGenerate`: a model call that is stored as a step and charged to a cost ledger. |
| `@premierdev/testing` | An in-memory test runtime: virtual clock, eviction and crash injection. |
| `@premierdev/cli` | The `premier` command. It finds and runs `premier-compile` and `premier-lsp`. |
| `@premierdev/vite` | A Vite plugin that compiles cell files in server builds and keeps them out of client bundles. |
| `create-premier` | Writes a starter project. |
| `@premierdev/compiler-<os>-<cpu>` | Five packages cover six native targets. Linux and macOS each have x64 and ARM64 packages. `compiler-win32-x64` contains x64 binaries at the root and ARM64 binaries in `arm64/`. The release workflow adds `premier-compile` and `premier-lsp` to the generated packages. |

### Everything else

| Path | What it is |
| --- | --- |
| `apps/docs` | The documentation site (Astro and Starlight). `apps/docs/scripts/generate-playground.ts` regenerates the compiler examples shown on the site. |
| `examples/ai-approval-agent` | A worked Cloudflare Worker / Durable Object approval example with its compiled output committed. |
| `examples/postgres-worker` | A Node HTTP service running compiled workflows with `createWorker` against PostgreSQL or SQLite. |
| `examples/portable-host` | A containerized persistent Node SQLite cell host serving signed RPC over HTTP. |
| `examples/portable-client` | Portable signed HTTP client adapters (Fetch, Vercel, AWS Lambda, Azure Functions, Google Cloud Run) talking to a persistent cell host. |
| `tests/e2e` | End-to-end tests: compiler, runtime, Cloudflare layer (including real `workerd` tests), deploy safety, hardening. |
| `spec-simulations` | Executable simulations of design documents. `shipped_*.ts` scripts check shipped code; `sim_*.ts` scripts model a design and run no shipped code. See its README. |
| `scripts` | The repository checks described below. |
| `docs` | Design documents: ADRs and specifications. Each opens with a status line that says how much of it is in the code. |

## Setup

You need:

- Use Node.js 24.22 or later in the 24.x series, or 26.12 or later in the 26.x series. The starter and demo use the Cloudflare CLI, which requires these versions. The scripts run TypeScript directly with `node`.
- Use pnpm 12.18.0, as pinned in the root `package.json`.
- Use Rust 1.98 or newer with `clippy` and `rustfmt`. The npm starter uses prebuilt binaries and does not need a Rust toolchain.

```bash
git clone https://github.com/itz4blitz/premier.git
cd premier
pnpm install
cargo build -p premier_compiler_cli -p premier_lsp
```

Build the compiler before running the TypeScript tests: many of them compile workflows with it.

Local test runs use the `premier-compile` found in cargo's target directory. If you share a target directory between checkouts (`CARGO_TARGET_DIR` or a `build.target-dir` setting), that file may have been built from another checkout. Set `PREMIER_COMPILE_BIN` to a binary built from this checkout before running the Node tests or the fuzzer. CI builds its own and is not affected.

A `.gitattributes` checks every text file out with LF on every platform, whatever `core.autocrlf` is.

## Runtime schema changes

Append a migration in `packages/runtime/src/schema.ts` and add an upgrade test with existing rows. Run `node scripts/generate-runtime-schema.ts` to regenerate the fresh-cell schema. The schema tests compare the resulting tables, indexes and seed data with the complete migration chain. Preserve the upgrade path for previously initialized cells.

## Scripts

These are the scripts in the root `package.json`.

| Command | What it runs |
| --- | --- |
| `pnpm run build` | `tsc` build of every package in `packages/` to its `dist/`. |
| `pnpm typecheck` | `tsc -p tsconfig.json --noEmit` over the workspace. |
| `pnpm test:rust` | `cargo build -p premier_compiler_cli -p premier_lsp`, then `cargo test --workspace`. |
| `pnpm test:ts` | `node --test` over `tests/e2e/**/*.test.ts` and `packages/*/test/*.test.ts`. |
| `pnpm test:fuzz` | `scripts/fuzz-differential.ts`: generates random workflows and compares plain execution with compiled execution, with and without cold starts. `--count`, `--seed` and `--print` are documented at the top of the file. |
| `pnpm test:fuzz:extended` | Runs seeds 1 through 10,000 in groups of 250 with a local batch compiler. Each group writes a separate log. The first program of every batch is also compiled through the ordinary CLI and the emitted code must match byte for byte. Reproduce any seed with `node scripts/fuzz-differential.ts --seed N --count 1`. |
| `pnpm smoke:pack` | `scripts/pack-smoke.ts`: builds and packs the packages, installs the tarballs in a temporary directory, scaffolds a project with `create-premier`, then compiles and tests it. Needs network access for third-party dependencies. `--keep` leaves the directory in place. `--tarballs <dir>` copies the tested tarballs to `<dir>`; the release workflow publishes those. |
| `pnpm check:sizes` | `scripts/check-bundle-sizes.ts`: bundles each package with esbuild and fails if the gzipped size is over the limit set in that file, or if a forbidden construct such as `eval` appears. |
| `pnpm check:invariants` | `scripts/check-invariants.ts`: the repository rules listed below. |
| `pnpm test:spec-sims` | `spec-simulations/run_all.ts`: Markdown link checks, checks of shipped code against the design documents, and simulations of designs. |
| `pnpm time:loop` | `scripts/time-local-loop.ts`: times scaffold, check, compile and one crash test on your machine and prints the result. It has no budget and is not part of `pnpm test`. |
| `pnpm test` | Every script above except `build` and `time:loop`. |

The docs site has its own build: `pnpm --filter @premierdev/docs build`.

## Before you open a pull request

Run these. CI runs the Rust and TypeScript suites on Linux, macOS and Windows (`.github/workflows/ci.yml`).

```bash
cargo clippy --workspace --all-targets -- -D warnings
pnpm test
pnpm --filter @premierdev/docs build   # if you touched apps/docs
```

`scripts/check-invariants.ts` fails the build when:

- a `.mjs`, `.cjs` or `.py` file exists (the repository is Rust and TypeScript only);
- a `.rs` or `.ts` file outside `docs/` does not start with `// SPDX-License-Identifier: MIT OR Apache-2.0`;
- a file under `packages/` contains `PRAGMA user_version` (Durable Object SQLite does not allow it);
- the crates in `crates/` differ from the ten Cargo workspace members.

Other things to keep true:

- A bug fix comes with a test that fails without it.
- If you change the compiler's output, run `node apps/docs/scripts/generate-playground.ts` and commit the updated `apps/docs/src/data/playground.json`. Recompile `examples/ai-approval-agent` if its output changed.
- If a package grows past its size limit on purpose, raise the limit in `scripts/check-bundle-sizes.ts` in the same change.
- Documentation states what the code does. If you write about something that is not built, say so, and put it in a design document under `docs/`, not in the README or the site.

## Sign-off (DCO)

Every commit carries a `Signed-off-by:` trailer, which certifies under the [Developer Certificate of Origin 1.1](https://developercertificate.org/) that you have the right to submit the work under the project's licenses.

```bash
git commit -s -m "fix(cde): reject a truncated header"
```

If you forgot `-s`, run `git rebase --signoff main` before pushing. No CI job checks the trailer today; reviewers do.

## Design changes

There is no formal RFC process yet. For a change to a wire format, the checkpoint format, a trust boundary, or the public API, open an issue first and describe the change and what it breaks. If the change is accepted, add or update an ADR in `docs/adr/` and keep its status line accurate.

## GitHub Actions

[CI](.github/workflows/ci.yml) runs on pull requests, merge queues and pushes to `main`. Each operating system [builds its own native tools](.github/workflows/platform.yml) once. The framework tests and distribution checks then use those tools in separate checkouts. This lets the pack test clean every `dist` directory while the framework suite runs. Linux also checks dependency licences, advisories and upgrades from earlier npm releases.

Both Workers get a prebuilt Cloudflare dry run on Linux. To deploy a checked build, run **CI** on `main` and choose `docs`, `demo` or `both`. The default is `none`. The [deployment job](.github/workflows/cloudflare.yml) consumes that run's validated output, checks that `main` still points to the same commit and serializes deployments per Worker.

Configure the GitHub environment `cloudflare-production` for `main` with secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Scope the token to the Workers and domains being deployed. To enable automatic deployment after a green push to `main`, set the repository variable `DEPLOY_DOCS=true` for premier.dev or `DEPLOY_DEMO=true` for demo.premier.dev. Leave either unset for manual deployments. The build and test jobs receive neither secret.

## Releases

Pushing a version tag runs `.github/workflows/release.yml`. Stable tags publish to npm `latest` and prereleases publish to `next`. Set the workspace version in `Cargo.toml` and the nine package versions in `packages/*/package.json`. Run `node packages/compiler-binaries/generate.ts` to update all five platform manifests. Build the compiler and language server to refresh `Cargo.lock`. Review the lockfile and commit it with the manifests before tagging.

Rehearse with **Release** → **Run workflow** or push a `release/REL-<version>` branch. Changes to the release workflow, shared actions, packaging, verification or fuzz scripts and platform packages also trigger a pull request rehearsal. Only pushing a version tag can publish. Candidate and tag runs include the same cross-platform CI checks as a pull request.

The optimized Linux compiler runs the framework and example tests while other architectures build. Four shards cover all 10,000 fuzz seeds. For example, `node scripts/fuzz-campaign.ts --shard 2/4` runs seeds 2,501 through 5,000 after building the compiler and `fuzz_batch`. Packaging compares all twelve executables with the build artifacts. Six native runners install from the same 14 tarballs offline.

Only the npm job can request an OIDC token. It publishes the tested tarballs in dependency order. After a partial publication, rerun the failed jobs against the original artifacts. A version already on npm must match the tarball's SHA-512 digest. The final read-only job checks public bytes, dist-tags and provenance metadata for the exact tag and commit. It does not authenticate Sigstore signatures. If npm metadata appears before the tarballs or attestations are available, rerun only **Verify all 14 public tarballs, dist-tags and provenance metadata** after the registry catches up.

Push a `release/REL-*` branch to rehearse the `compiler`, `package` and `install` jobs. Confirm every runner passes on the intended revision before tagging it. Only the tag's `publish` job can request an OIDC token. It publishes the tested tarballs without rebuilding. The Windows binaries link the C runtime statically. The Linux binaries link musl statically. After publishing, download the workflow's `tarballs` artifact and run `node scripts/verify-public-release.ts <tarballs-dir> <version> <commit-sha>` to compare registry bytes, tags and provenance metadata. See the [0.1.1 release record](docs/releases/REL-0.1.1.md).

Every tarball contains `LICENSE-MIT` and `LICENSE-APACHE`. They are copied in when a package is packed and removed afterwards; the repository keeps one copy at the root. Third-party licence notices do not ship with the compiler binaries.

## Security and conduct

- Do not report a vulnerability in a public issue or pull request. Follow [SECURITY.md](SECURITY.md).
- Be respectful and direct in reviews and discussions.
