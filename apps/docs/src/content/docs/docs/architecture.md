---
title: Architecture
description: 9 Rust compiler crates, 9 TypeScript packages, and 30 Architecture Decision Records.
---

Premier splits cleanly into an **ahead-of-time Rust compiler** and a **zero-replay TypeScript runtime** targeting Cloudflare Workers + Durable Objects (SQLite).

### Rust Compiler (`crates/*`)
- `premier_oxc` — Oxc `0.162.x` parser/semantic facade, UTF-16 `LineIndex`, `sqlparser 0.64.0` AST allowlist, and Tier-1 Replay-Safety Triad (`E202`/`E221`/`E231`).
- `premier_type_oracle` & `premier_analyzer` — 16-variant `PremierTypeIR`, `Storable`/`Wire`/`Secret<T>` lattice (`E101`, `E301`).
- `premier_ir` & `premier_lower` — `SymbolId`-keyed Small CFG IR, backward liveness over normal + unwind + `EndFinally` edges, laminar `EX_TABLE`, `verify_ir`, `pcMap`, `replayPlanHash`, and `switch ($f.$pc)` emission.
- `premier_lock` & `premier_cde` — Moore-bisimulation STIR hashing, RFC 8785 JCS, and reference RFC 8949 §4.2 CBOR codec.
- `premier_compiler_cli` & `premier_lsp` — Native `premier-compile` binary and companion LSP 3.17 server.

### TypeScript Runtime (`packages/*`)
- `@premier/core` (`1.4 kB`), `@premier/cde` (`4.0 kB`), `@premier/client` (`1.7 kB`), `@premier/ai`, `@premier/runtime` (`9.1 kB`), `@premier/testing`, `@premier/vite`, `@premier/cli`, `create-premier`.

All 30 ADRs and 13 engineering specs live under `docs/adr/` and `docs/specs/` in the repository.
