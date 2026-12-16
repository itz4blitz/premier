# Premier, Explained Simply

> **Design explainer.** For a runnable starting point, use the [quickstart](../apps/docs/src/content/docs/docs/quickstart.mdx). The examples here include proposed APIs. See the [implementation review](IMPLEMENTATION_REVIEW.md) for release limits.

*A plain-English tour of how Premier works - no cloud-architecture degree required. Grab a coffee; this takes about 5 minutes.*

## What is Premier, in 60 seconds?

Building a serious web app or AI agent today feels less like writing software and more like being a full-time plumber. Before you even build your product, you have to wire together a frontend host, an API server, a database, a cache, a background job queue, a workflow engine, a file uploader, a webhook sender, a search index, and an auth service - and then pray they don't lose messages when one of them hiccups.

**Premier (`premier.dev`)** is an open-source TypeScript framework and compiler (MIT / Apache-2.0) built around a simpler idea: **write one normal TypeScript app, and let a smart compiler split it into the right cloud pieces for you.**

You write plain functions and ordinary `async`/`await` code. Premier's compiler automatically separates what belongs in the browser from what stays secret on the server, gives every customer or AI agent their own tiny private mini-server that costs **`$0`** when idle, makes multi-week workflows survive crashes without re-running from scratch, and keeps running jobs safe every time you deploy.

Let's walk through how it works, one everyday analogy at a time.

---

## 1. The 7-Service Glue Trap

Imagine opening a neighborhood bakery, except instead of one kitchen, you have to rent seven separate rooms across town: one for taking orders, one for holding flour, one for baking, one for receipts, one for delivery scheduling, one for customer files, and one for the front counter. Every croissant has to ride in a courier van between six rooms before a customer can eat it.

That is how modern cloud apps are built. A typical app or AI agent glues together 6 to 8 separate cloud products:

- A frontend host and an API server
- A primary database and a Redis cache
- A job queue and a workflow engine (like Temporal or Inngest)
- A file-upload pipeline, a webhook service, an auth service, and a search/vector database

Every hop between those services is a seam where real-world bugs love to hide: a customer gets charged twice, a background job vanishes mid-flight, a server secret accidentally ships to the browser, a deploy breaks an active workflow, and you pay monthly bills for idle servers at 3 a.m. when nobody is logged in.

Premier replaces that sprawling web of glue with one cohesive TypeScript codebase.

---

## 2. One TypeScript App, Four Right-Sized Pieces

Instead of wiring seven services together by hand - or sprinkling magical `"use server"` and `"use client"` directives throughout your files and hoping you didn't miss one - you write **one clean TypeScript project**.

When you build, Premier's fast Rust compiler reads your code and automatically splits it into **four right-sized pieces**, each doing only the job it's best at:

1. **The Browser (`client`)**: A tiny bundle (`<= 15 kB`) of JavaScript that runs in your user's browser. Because the compiler draws the boundary for you, server secrets and database code are physically impossible to leak into the browser bundle.
2. **The Front Door (`worker`)**: A lightweight receptionist running milliseconds away from your user on the global edge. It checks login sessions, verifies incoming webhook signatures, and turns away bad or spammy requests *before* waking up anything expensive behind it.
3. **A Mini-Server per Customer or Task (`cell`)**: The heart of Premier. Every customer, order, document, or AI agent gets its own tiny, private, crash-proof home with its own database. (More on Cells in a second - they're the coolest part.)
4. **The Heavy Workshop (`container`)**: A full Linux environment that only spins up when you genuinely need heavy machinery, like encoding video, rendering giant PDFs, or running Python machine-learning models.

You never manually build REST glue between these four layers. You just call typed TypeScript functions, and the compiler generates the safe boundary between them.

---

## 3. Cells: Tiny Sleeping Offices With Locked Filing Cabinets

Most web apps use one giant shared database sitting in a single datacenter. Every user's request travels across the network, waits in line behind everyone else's queries, and fights over shared locks.

Premier flips that model around with **Cells** (built on Cloudflare Durable Objects and embedded SQLite).

Picture a **Cell** as a tiny, private, crash-proof office assigned to a single customer, shopping cart, workspace, or AI agent. Right beside the desk sits a **locked filing cabinet**: that Cell's own private SQLite database.

- **Instant local reads:** The data is right next to the code, not across a network.
- **Built-in isolation:** One busy customer never slows down another customer's office, and their data never mixes in the same drawer.
- **Costs `$0` while asleep:** When nobody is talking to that customer or agent, the office turns off the lights and goes to sleep. You don't pay for idle RAM or idle CPUs.
- **Wakes in milliseconds:** The instant a click, webhook, or timer arrives, the office flips the lights back on right where it left off.

If you have 100,000 customers, you don't manage 100,000 servers. You have 100,000 tiny sleeping offices that only wake up for the handful of people actively doing something right now.

---

## 4. Bookmarks Instead of Re-Watching the Movie (and an Automatic Undo Button)

Suppose you're writing a multi-step process: charge a credit card, wait three days for a manager to click "Approve" in an email, book a shipment, and text the customer. What happens if the server restarts on day two?

Traditional workflow engines handle crashes by **re-watching the entire movie from scene 1** every time a job wakes up - replaying every past line of code in memory until they catch up to where they stopped. That works until you edit your code mid-flight, at which point replaying old history through new code can crash or take the wrong turn.

Premier takes a much simpler approach: **bookmarks**.

### Replay-Free Workflows

Premier's compiler transforms your normal `async`/`await` functions into a **bookmarkable state machine**. Right before every external step - charging Stripe, sending an email, calling an LLM - Premier saves your exact bookmark and local variables right into the Cell's SQLite filing cabinet.

If the server crashes, or if a workflow sleeps for three weeks waiting for human approval, it wakes straight back up at **that exact bookmark**. Zero replay. Zero re-running old steps.

### The Built-In Undo Button (Promoted Sagas)

Real life fails halfway through. Imagine a travel checkout that charges a card, reserves a hotel, and then discovers the flight is sold out. Leaving the customer charged for a hotel with no flight is a support nightmare.

Premier lets you register an **undo step** alongside each action (called **Promoted Sagas**). If step 3 fails - even across parallel branches or after a server crash - Premier automatically runs your undo steps in reverse order (last done, first undone: cancel the hotel, refund the card) until everything is cleanly rolled back.

---

## 5. Safe Deploys Without Breaking In-Flight Work

If you've ever shipped a deploy while 10,000 multi-day orders or long-running AI agents were halfway done, you know that quiet knot in your stomach: *"Did I just break everyone currently in the middle of step 4?"*

Premier removes the guesswork with a file called **`types.lock`**: a machine-checked blueprint of your app's data shapes and workflow bookmarks. Every time you deploy, Premier compares your old `types.lock` against your new one and sorts every change into one of three lanes:

- **Class A (Safe tweak):** You fixed a typo, tuned a prompt, or updated logic without changing saved shapes. Running jobs pick up the new code immediately.
- **Class B (Data shape change):** You added or reshaped a field. Premier automatically runs a small, safe upgrade helper the next time each sleeping job wakes up.
- **Class C (Big breaking change):** You fundamentally rewrote a workflow's steps. Existing in-flight jobs keep finishing safely on a tamper-proof, signed copy of the old code, while every brand-new job starts fresh on the new code.

No emergency midnight rollbacks. No stranded half-finished jobs.

---

## 6. Everyday Superpowers Built Right In

Because Premier owns the compiler and the Cell runtime, a whole stack of features you'd normally buy as separate SaaS add-ons just work out of the box:

- **AI Agents With Hard Spending Caps:** Before an agent calls an LLM, Premier reserves the worst-case token cost (tracked down to billionths of a dollar, `usd_nanos`). Even if parallel agent loops go wild at 2 a.m., they hit your hard cap instead of draining your bank account. And agents that run forever can cleanly roll over their history (`continueAsNew`) without slowing down.
- **Huge File Uploads Without Crashing:** Video, images, and CSVs stream directly from the user's browser to cloud object storage (R2 or S3) - never clogging up your app's memory.
- **Schedules, Webhooks, Search, and Auth Included:**
  - Timezone- and Daylight-Saving-accurate cron schedules.
  - Outgoing webhooks with built-in SSRF protection (so nobody can trick your server into probing private networks).
  - Full-text *and* semantic AI search (RAG) living right inside each customer's private SQLite database - no separate vector DB to sync.
  - Instant logout that revokes sessions and drops live WebSockets immediately.
- **Privacy & Compliance by Default:** Pin a customer's Cell to a region like `eu` or `fedramp` so data never silently crosses borders. Need to honor a GDPR "Right to be Forgotten" deletion? Premier shreds that customer's unique encryption key in **under 2 seconds**, making their data permanently unreadable.

---

## 7. Your Laptop, Your Own Node App, Cloudflare, or Your Own Servers

A common worry with batteries-included frameworks is cloud lock-in: *"What if I love this today, and two years from now a big enterprise customer demands we self-host on their own cluster?"*

Premier runs the same workflows in four places without rewriting them:

- **On your laptop (`premier dev`):** Full local simulator with zero cloud account required and automated tests that run in **`< 20 ms`**.
- **Inside your own Node app (`createWorker`):** Premier is a library there and keeps its state in your PostgreSQL. Workflows that use a cell's shared database, schedules or channels still need a cell ([ADR-0031](adr/ADR-0031-one-engine-postgres-store.md)).
- **On Cloudflare's global edge (`premier deploy`):** Zero-ops serverless deployment using Workers, Durable Objects, and R2.
- **On your own servers (`premier serve`):** Self-host on Kubernetes or bare metal whenever you want full control over your infrastructure.

---

## Before Premier vs. With Premier

| Everyday Job | Before Premier (The 7-Service Stack) | With Premier |
| :--- | :--- | :--- |
| **Frontend + API boundary** | Hand-wired REST/RPC + `"use client"` / `"use server"` guesswork | One TypeScript app; compiler splits `<= 15 kB` `client` and edge `worker` safely |
| **Per-customer data** | One giant shared DB + Redis cache + connection pool headaches | Private sleeping `cell` + embedded SQLite per customer (`$0` when idle) |
| **Long-running workflows** | Separate workflow SaaS that replays history from step 1 | Replay-free bookmarks built right into `async`/`await` |
| **Partial failure cleanup** | Fragile manual cleanup scripts and support tickets | Automatic reverse-order undo (**Promoted Sagas**) |
| **Deploying mid-flight** | Hope running jobs don't crash on new code | `types.lock` Class A / B / C safe upgrades |
| **AI agent budgets** | Wake up to a surprise $4,000 LLM invoice | Hard pre-call spending caps (`usd_nanos`) + `continueAsNew` |
| **Search, files, webhooks, auth** | 4+ extra SaaS bills and webhook sync bugs | Built-in SQLite full-text/RAG, direct R2/S3 streaming, SSRF-safe webhooks, instant logout |
| **GDPR deletion & residency** | Weeks of hunting rows across 7 backups | Region pinning (`eu`/`fedramp`) + `< 2s` key shredding |
| **Local dev & hosting** | Slow Docker Compose + locked to one cloud | `< 20 ms` tests via `premier dev`; `premier deploy` or self-host via `premier serve` |

---

## Where to Go Next (Step-by-Step Reading Ladder)

Now that you have the big picture, pick your next rung based on how deep you want to go:

1. **Want a quick cheat sheet of Premier's terms?** Read the [Glossary](GLOSSARY.md) - one-paragraph definitions of Cells, Bookmarks, Sagas, `types.lock`, and friends.
2. **Ready to see how the pieces fit under the hood?** Read the [Architecture Overview](ARCHITECTURE_OVERVIEW.md) for clean system diagrams and data flows.
3. **Have sharp "Wait, what about…?" questions?** Check the [FAQ](FAQ.md) for direct answers on scaling, pricing, edge cases, and comparisons.
4. **Want to see real code on Day 1?** Walk through the [Day-1 Starter Template](specs/DAY1_STARTER_TEMPLATE.md) to see what a complete Premier app actually looks like.
5. **Want the deep engineering "why" behind every design choice?** Dive into the [Architecture Decision Records (ADRs)](adr/README.md).
