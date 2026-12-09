---
title: Explained Simply
description: What Premier does in plain English — no distributed-systems jargon required.
---

Normally, when your backend runs a multi-step job (call an AI model → hold a credit card → wait 6 days for a manager to click Approve → capture funds), any server crash or restart wipes memory and breaks the workflow.

Traditional workflow engines fix this by **replaying your entire function from line 1** every time it wakes up — which means you have to tiptoe around non-determinism bugs and pay for external orchestrator servers.

**Premier takes a different approach:**

1. **You write normal TypeScript.** `async/await`, `if`, `for`, `try/catch/finally` — zero YAML, zero state-machine boilerplate.
2. **Rust compiles it before deploy.** Premier turns your function into a tiny `switch ($f.$pc)` state machine and proves at compile time that secrets never leak and non-deterministic calls can't break recovery.
3. **Cloudflare Durable Objects run it with $0 idle cost.** When your code hits `ctx.sleep("7d")` or `ctx.waitEvent("manager-approval")`, it saves the exact live variables to local SQLite and goes to sleep. Six days later, it wakes directly at the exact line where it paused — **zero replay, zero idle bill**.

For the full plain-English walkthrough, see [`docs/EXPLAINED_SIMPLY.md`](https://github.com/premier-dev/premier/blob/main/docs/EXPLAINED_SIMPLY.md).
