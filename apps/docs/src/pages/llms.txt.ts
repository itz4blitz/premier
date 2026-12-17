// SPDX-License-Identifier: MIT OR Apache-2.0
import { getCollection } from "astro:content";
import { version } from "../../package.json";

export async function GET() {
  const pages = (await getCollection("docs", ({ id, data }) => id.startsWith("docs/") && !data.draft))
    .sort((a, b) => a.data.title.localeCompare(b.data.title, "en"));
  const body = [
    "# Premier",
    "",
    "> Durable workflows in TypeScript. The compiler turns workflows into state machines. The runtime stores the resume position and live values in PostgreSQL or SQLite and resumes from a checkpoint. External providers must deduplicate retries.",
    "",
    "## Start here",
    "",
    "- Site build for Premier " + version + ". Check the installed version before using release-specific APIs.",
    "- Use Node.js 24.22+ (24.x) or 26.12+ (26.x). Run `npx create-premier my-app`, then `cd my-app`, `npm install` and `npm test`.",
    "- Use @premierdev/testing for local Node SQLite tests. In any Node app, use createWorker from @premierdev/runtime/worker with postgresStore. It needs Premier 0.1.9 or later. On Cloudflare, use Durable Object cells. ctx.mutate, repositories, schedules, shared limits, channels, streams and search need a cell.",
    "- [Overview](https://premier.dev/docs/)",
    "- [Complete documentation in one file](https://premier.dev/llms-full.txt)",
    "- [Live playground](https://demo.premier.dev/)",
    "- [Compiler examples](https://premier.dev/compiler-examples/)",
    "",
    "## Guides and reference",
    "",
    ...pages.map(({ id, data }) => `- [${data.title}](https://premier.dev/${id}/) — ${data.description}`),
    "",
    "## Source and release status",
    "",
    "- [Releases](https://github.com/itz4blitz/premier/releases)",
    "- [Source](https://github.com/itz4blitz/premier)",
    "- [Architecture decisions and implementation status](https://github.com/itz4blitz/premier/tree/main/docs/adr) — Includes proposals. Prefer versioned package APIs for implementation.",
    "",
  ];
  return new Response(body.join("\n"), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
