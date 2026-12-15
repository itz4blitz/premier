// SPDX-License-Identifier: MIT OR Apache-2.0
import { getCollection } from "astro:content";
import { version } from "../../package.json";

// Keep fenced examples intact. Replace presentation-only MDX outside code blocks with readable Markdown.
function asMarkdown(source: string) {
  let fenced = false;
  return source.split(/\r?\n/).map(line => {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      return line;
    }
    if (fenced) return line;
    if (/^import .* from /.test(line)) return "";
    if (/^<div class="approval-results">$|^<\/div>$/.test(line)) return "";
    if (/^\s*<\/?(?:Steps|FileTree|CardGrid|Aside|CompilerPipeline|ThreePhaseTurn|StackBeforeAfter|ReplayVsBookmark|DocsIntro|ResumeChart|ResumeMatrix)\b/.test(line)) {
      const title = line.match(/ title="([^"]+)"/);
      return title ? "**" + title[1] + "**" : "";
    }
    return line
      .replace(/<LinkCard title="([^"]+)" href="([^"]+)" description="([^"]+)" \/>/g, "- [$1]($2) — $3")
      .replace(/\]\(\/(?!\/)/g, "](https://premier.dev/");
  }).join("\n").trim();
}

export async function GET() {
  const pages = (await getCollection("docs", ({ id, data }) => id.startsWith("docs/") && !data.draft))
    .sort((a, b) => a.id.localeCompare(b.id, "en"));
  const body = [
    "# Premier documentation · " + version,
    "Index and release information: https://premier.dev/llms.txt",
    ...pages.map(({ id, data, body }) => `# ${data.title}\n\nhttps://premier.dev/${id}/\n\n${asMarkdown(body ?? "")}`),
  ].join("\n\n");
  return new Response(body + "\n", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
