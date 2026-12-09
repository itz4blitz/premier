---
title: Glossary
description: Key terms in the Premier compiler and runtime.
---

| Term | Definition |
| :--- | :--- |
| **Cell** | A Cloudflare Durable Object backed by SQLite hosting Premier durable executions, alarms, and Hibernatable WebSockets. |
| **Premier-CDE** | Canonical Deterministic Encoding (RFC 8949 §4.2 CBOR with magic `PC\x01`, Tags `28/29` and `40960–40968`). |
| **Replay-Free CFG** | Compiled `switch ($f.$pc)` state machine that resumes directly at the suspended basic block without re-running prior code. |
| **SecretRef** | Storable handle (`Tag 40965`) holding only a secret's key name; unwrapped into `Secret<T>` strictly inside `ctx.step`. |
| **SealedRef** | WebCrypto `HMAC-SHA256` authenticated reference (`Tag 40964`) bound to `(tenantId, workflowId, executionId, stepSeq, purpose, exp)`. |
| **Saga LIFO** | Automatic reverse-order execution of step `compensate` and `ctx.onRollback` handlers persisted in `_premier_compensations`. |
| **GCRA** | Generic Cell Rate Algorithm — exact integer, drift-free rate limiter requiring a single SQLite `tat_ms` column. |
