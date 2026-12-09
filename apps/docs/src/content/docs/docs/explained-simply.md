---
title: Explained Simply
description: Plain-English mental models for how Premier replaces multi-service glue with compiled TypeScript and sleeping SQLite Cells.
---

Premier is an open-source Rust compiler and TypeScript runtime (MIT / Apache-2.0) built around one idea: write a single standard TypeScript app, and let the compiler split it across the browser, edge, and durable stateful actors automatically.

## 1. The Glue Problem

Most web apps and AI agents wire together 6 to 8 separate cloud services before writing real product logic:

- A frontend host and an API server
- A shared database and a Redis cache
- A job queue and a workflow engine
- Separate webhook, upload, search, and auth services

Bugs accumulate at the seams between those services: double charges, dropped jobs, leaked server secrets, broken deploys, and monthly bills for idle servers. Premier collapses that stack into one TypeScript codebase.

## 2. One Codebase, Four Tiers

Instead of sprinkling `"use server"` and `"use client"` directives across files, you write typed TypeScript. The Rust compiler analyzes types and effects at build time and emits four scoped bundles:

1. **Browser (`client`)**: A thin (`<= 15 kB`) typed RPC client. Server code and secrets cannot cross into it.
2. **Edge (`worker`)**: Stateless ingress running near your users for auth checks, webhook signature verification, and routing.
3. **Stateful Actor (`cell`)**: A private, single-threaded virtual server backed by embedded SQLite for each customer, order, or AI agent.
4. **Heavy Compute (`container`)**: On-demand Linux containers for video encoding, PDF rendering, or native ML workloads.

## 3. Cells: Isolated State That Sleeps

Instead of routing every user to one shared database across a network hop, Premier gives every customer or workflow its own **Cell** (a Cloudflare Durable Object with embedded SQLite right beside the code):

- **Local reads:** Queries hit embedded SQLite with zero network hop.
- **No noisy neighbors:** One busy customer never locks or slows down another.
- **`$0` while idle:** When nobody is talking to a Cell, it hibernates with zero idle compute bill.
- **Millisecond wake:** Incoming clicks, webhooks, WebSockets, or alarms wake it right where it left off.

## 4. Bookmarks, Not Replay (Plus Automatic Undo)

Traditional workflow engines recover from a crash or multi-day sleep by re-running your function from line 1 against an event log. Edit the code mid-flight, and replaying old history through new code can break.

Premier compiles `async`/`await` workflows into **bookmarkable state machines**. Before every external call, it saves your exact line bookmark and live variables to SQLite. Waking after a crash or a 7-day pause jumps straight to that bookmark in O(1), with zero replay.

When a multi-step flow fails halfway through, attached **Saga** undo handlers automatically run in reverse order (last done, first undone) until prior side effects are cleanly rolled back, even across crashes.

## 5. Deploy-Safe Upgrades

Before each deploy, Premier diffs your build against a committed `types.lock` contract:

- **Safe tweaks** hot-swap onto running workflows immediately.
- **State shape changes** run a pure upgrade helper when sleeping workflows wake.
- **Breaking workflow rewrites** keep in-flight jobs pinned to their original signed bundle while new jobs run the new code.

## 6. Built-In Guardrails

- **AI spend caps:** Pre-call integer budget reservations (`usd_nanos`) stop runaway agent loops before they burn your API balance.
- **Real-time and schedules:** Hibernatable WebSockets, DST-safe cron schedules, and exact GCRA rate limiting run natively inside Cells.
- **Secret isolation:** The compiler refuses to build if an API key can cross a durable checkpoint or leak into client output.
- **Local speed, Cloudflare scale:** Test multi-week workflows locally in `< 20 ms`, deploy globally via `cf deploy`, or self-host on open-source `workerd` as the cluster daemon matures.

## Next Steps

- Run your first workflow in [Quickstart](/docs/quickstart)
- Inspect the compiler and runtime internals in [Architecture](/docs/architecture)
- Read engineering trade-offs in the [FAQ](/docs/faq)
