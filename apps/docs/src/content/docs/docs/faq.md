---
title: FAQ
description: Straight answers and honest trade-offs for teams evaluating Premier.
---

## 1. Can I use any npm package inside a Premier workflow?

Yes, inside `ctx.step(...)` (or a regular Worker/Container). Premier only puts guardrails on the outer workflow function itself (for example, no `eval`, no raw `await`, and no open sockets crossing a pause) so it can save your variables cleanly to SQLite when a workflow sleeps.

## 2. How is Premier different from Temporal, Restate, or Cloudflare Workflows?

Most workflow engines wake up by re-running your function from line 1 and replaying past step results from a log. If you accidentally call `Date.now()` or edit code mid-flight, replay breaks in production. Premier compiles your workflow into a bookmarkable state machine at build time: it catches unsafe code before you deploy and wakes straight on the paused line without replaying anything. Trade-off: Premier is TypeScript-only; if your backend is Go, Java, or Python, Temporal or Restate is a better fit.

## 3. Will putting SQLite inside each workflow hit storage or cost limits?

Each workflow or tenant gets its own private SQLite database (up to 10 GB on Cloudflare Durable Objects), so reads and writes stay fast and isolated without needing Redis or extra queues. Rate-limit rejections do not write to the database at all. Trade-off: one single Cell is capped at 10 GB and processes writes one at a time, so global hot keys should be split across multiple Cells.

## 4. How do I run cross-customer analytics or BI dashboards?

You do not run live `JOIN` queries across thousands of isolated Cells. Premier is built for fast per-user or per-order state; for company-wide dashboards, export events asynchronously to Cloudflare Analytics Engine or Parquet files in R2. Trade-off: if you want one big shared Postgres database to point Metabase at directly, Postgres (Neon, Supabase, RDS) is simpler.

## 5. What happens to 50,000 paused workflows when I deploy new code?

Premier checks your build against `types.lock` before you ship. Safe edits update in place, state shape changes run your `premier.upgrade` function once on wakeup, and major rewrites let already-running workflows finish on the code version they started with while new runs use the latest version.

## 6. How does Premier keep secrets safe?

Secrets are tracked at build time (`PREMIER_E301`). You pass around a safe `ctx.secret("KEY")` reference and only unwrap it inside the `ctx.step` that makes the API call via `secret(ref).expose()`. Premier also scrubs revealed keys out of error messages before saving anything to disk.

## 7. How does Premier stop runaway AI agent loops from burning money?

`@premier/ai` lets you set a hard dollar cap before calling an AI model. Premier reserves the max cost upfront, settles the real cost when the reply returns, and keeps crashed calls locked so a crash loop can never keep retrying past your budget.

## 8. Am I locked into Cloudflare?

No. Local tests already run directly on Node's built-in SQLite in under 20 ms without a Cloudflare account, and the same compiled code runs on Cloudflare's open-source `workerd` runtime. A self-hosted Kubernetes runner is also on the roadmap after `v0.1`. Trade-off: today, `v0.1` is tuned first and foremost for Cloudflare Workers and Durable Objects.

## 9. What is ready today vs. coming next?

Ready today: the Rust compiler, bookmark-based runtime, automatic undo/rollback, built-in WebSockets, timezone schedules, rate limiting, AI spending caps, typed RPC client, sub-20 ms local crash tests, and `cf 1.0` deployment. Coming next: self-hosted Kubernetes runner, large file streaming to R2, built-in per-Cell full-text and vector search, and automated regional compliance backups.
