# Contributing to Premier

Premier is a Rust compiler and a set of TypeScript packages, dual-licensed under `MIT OR Apache-2.0`. There is no CLA.

The project is early. Nothing is published to npm and the API may change. Read the Status section of the [README](README.md) before you start, so you know which parts exist. The documents under `docs/` are design documents; many describe things that are not built.

## Repository layout

### Rust workspace (`crates/`)

Seven crates, listed in the root `Cargo.toml`. Edition 2024, Rust 1.88 or newer. None is published to crates.io.

| Crate | What it does |
| --- | --- |
| `premier_oxc` | Parses TypeScript with Oxc, maps byte offsets to lines and columns, and holds most of the syntactic lints, including the SQL string check built on `sqlparser`. |
| `premier_analyzer` | The lints that classify a binding from syntax: a raw `await` in a durable function, and a step that returns a `Secret` or a wire value. |
| `premier_ir` | The control-flow graph IR: builds it from the Oxc AST, computes liveness and the exception table, and compares two versions of a function for replay compatibility. |
| `premier_lower` | Emits the compiled module: a `switch ($f.$pc)` state machine per durable function, with its metadata. |
| `premier_lock` | Checks the integrity hash of a `types.lock` file (RFC 8785 canonical JSON, SHA-256). It does not generate lock files. |
| `premier_lsp` | The `premier-lsp` binary: a small language server that reports the compiler's diagnostics and offers quick-fixes. |
| `premier_compiler_cli` | The `premier-compile` binary: `check`, `compile`, `inspect` and `lock-verify`. `@premierdev/cli` runs it. |

### TypeScript packages (`packages/`)

All are at version 0.1.0 and unpublished. Each has a README.

| Package | What it does |
| --- | --- |
| `@premierdev/core` | The authoring API and types: `premier.durable`, the durable context, `Secret`. |
| `@premierdev/cde` | The checkpoint codec: encodes and decodes workflow state. |
| `@premierdev/runtime` | Runs compiled workflows on Cloudflare Durable Objects with SQLite storage. Also holds the cron and rate-limit functions and the signing helpers. |
| `@premierdev/client` | A small RPC client for cells, with no dependencies. |
| `@premierdev/ai` | `durableGenerate`: a model call that is stored as a step and charged to a cost ledger. |
| `@premierdev/testing` | An in-memory test runtime: virtual clock, eviction and crash injection. |
| `@premierdev/cli` | The `premier` command. It finds and runs `premier-compile` and `premier-lsp`. |
| `@premierdev/vite` | A Vite plugin that compiles cell files in server builds and keeps them out of client bundles. |
| `create-premier` | Writes a starter project. |
| `@premierdev/compiler-<os>-<cpu>` | Six packages under `packages/compiler-binaries/`, one per platform (`win32-x64`, `win32-arm64`, `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`). Each holds the `premier-compile` and `premier-lsp` binaries, which are put in place at release time and never committed. `packages/compiler-binaries/generate.ts` writes them. |

### Everything else

| Path | What it is |
| --- | --- |
| `apps/docs` | The documentation site (Astro and Starlight). `apps/docs/scripts/generate-playground.ts` regenerates the compiler examples shown on the site. |
| `examples/ai-approval-agent` | A worked example with its compiled output committed. |
| `tests/e2e` | End-to-end tests: compiler, runtime, Cloudflare layer (including one run inside `workerd`), deploy safety, hardening. |
| `spec-simulations` | Executable simulations of design documents. `shipped_*.ts` scripts check shipped code; `sim_*.ts` scripts model a design and run no shipped code. See its README. |
| `scripts` | The repository checks described below. |
| `docs` | Design documents: ADRs and specifications. Each opens with a status line that says how much of it is in the code. |

## Setup

You need:

- Node.js 24 or newer (`engines` in the root `package.json`). The scripts are TypeScript files run directly by `node`.
- pnpm 10 or newer. CI uses pnpm 12.
- A stable Rust toolchain, 1.88 or newer, with `clippy`.

```bash
git clone https://github.com/itz4blitz/premier.git
cd premier
pnpm install
cargo build -p premier_compiler_cli -p premier_lsp
```

Build the compiler before running the TypeScript tests: many of them compile workflows with it.

Local test runs use the `premier-compile` found in cargo's target directory. If you share a target directory between checkouts (`CARGO_TARGET_DIR` or a `build.target-dir` setting), that file may have been built from another checkout. Set `PREMIER_COMPILE_BIN` to a binary built from this checkout before running the Node tests or the fuzzer. CI builds its own and is not affected.

A `.gitattributes` checks every text file out with LF on every platform, whatever `core.autocrlf` is.

## Scripts

These are the scripts in the root `package.json`.

| Command | What it runs |
| --- | --- |
| `pnpm run build` | `tsc` build of every package in `packages/` to its `dist/`. |
| `pnpm typecheck` | `tsc -p tsconfig.json --noEmit` over the workspace. |
| `pnpm test:rust` | `cargo build -p premier_compiler_cli -p premier_lsp`, then `cargo test --workspace`. |
| `pnpm test:ts` | `node --test` over `tests/e2e/**/*.test.ts` and `packages/*/test/*.test.ts`. |
| `pnpm test:fuzz` | `scripts/fuzz-differential.ts`: generates random workflows and compares plain execution with compiled execution, with and without cold starts. `--count`, `--seed` and `--print` are documented at the top of the file. |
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
- the crates in `crates/` are not exactly the seven Cargo workspace members.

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

## Releases

Pushing a version tag runs `.github/workflows/release.yml` (prerelease versions containing `-` publish under the `next` npm dist-tag; stable versions publish under `latest`). Before tagging, set `version` in the nine `packages/*/package.json` files to the tag's version and run `node packages/compiler-binaries/generate.ts`, which gives the five compiler packages the same version. The workflow checks that every package is at the tag's version and changes none; a mismatch fails the run after the compiler builds. It builds the compiler for five platforms, runs the pack-and-install smoke test, and publishes the tarballs that test built to npm only if the repository has an `NPM_TOKEN` secret. No release has been published.

The workflow has three jobs: `compiler`, `package` and `publish`. Only `publish` can read the npm token or request an OIDC token, and it installs and builds nothing. The Windows compiler binary links the C runtime statically, so it needs no Visual C++ redistributable. The Linux binaries are statically linked against musl, so they need no glibc and run on Alpine. The release workflow has never run, so none of this has been exercised on a real tag.

Every tarball contains `LICENSE-MIT` and `LICENSE-APACHE`. They are copied in when a package is packed and removed afterwards; the repository keeps one copy at the root. Third-party licence notices do not ship with the compiler binaries.

## Security and conduct

- Do not report a vulnerability in a public issue or pull request. Follow [SECURITY.md](SECURITY.md).
- Be respectful and direct in reviews and discussions.
