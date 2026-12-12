// SPDX-License-Identifier: MIT OR Apache-2.0
// Astro + Starlight configuration for premier.dev (a static site)

import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import { premierDarkTheme, premierLightTheme } from "./src/styles/premier-theme";

export default defineConfig({
  site: "https://premier.dev",
  build: {
    inlineStylesheets: "always",
  },
  integrations: [
    starlight({
      title: "premier",
      description: "Replay-free durable execution for TypeScript. Compile async functions to SQLite state machines.",
      favicon: "/favicon.svg",
      logo: {
        src: "./src/assets/premier-mark.svg",
        alt: "premier",
      },
      components: {
        Head: "./src/components/PremierHead.astro",
        Footer: "./src/components/PremierFooter.astro",
        PageSidebar: "./src/components/PremierPageSidebar.astro",
      },
      expressiveCode: {
        themes: [premierDarkTheme, premierLightTheme],
        styleOverrides: {
          borderRadius: "10px",
          borderWidth: "1px",
          borderColor: "rgba(255, 255, 255, 0.05)",
          codeBackground: "#0e0e13",
          frames: {
            editorActiveTabBackground: "#111117",
            editorTabBarBackground: "#111117",
            editorActiveTabBorderColor: "transparent",
            editorActiveTabIndicatorTopColor: "transparent",
            editorActiveTabIndicatorBottomColor: "transparent",
            editorTabBarBorderBottomColor: "rgba(255, 255, 255, 0.05)",
            editorActiveTabForeground: "#a1a1aa",
            terminalTitlebarBackground: "#111117",
            terminalTitlebarBorderBottomColor: "rgba(255, 255, 255, 0.05)",
            terminalBackground: "#0e0e13",
            frameBoxShadowCssValue: "none",
          },
        },
      },
      head: [
        { tag: "meta", attrs: { property: "og:image", content: "https://premier.dev/og-image.jpg" } },
        { tag: "meta", attrs: { property: "og:image:width", content: "1200" } },
        { tag: "meta", attrs: { property: "og:image:height", content: "630" } },
        { tag: "meta", attrs: { property: "og:image:alt", content: "Premier — Async TypeScript that never loses its place." } },
        { tag: "meta", attrs: { name: "twitter:card", content: "summary_large_image" } },
        { tag: "meta", attrs: { name: "twitter:image", content: "https://premier.dev/og-image.jpg" } },
      ],
      disable404Route: true,
      social: [
        { icon: "github", label: "GitHub", href: "https://github.com/itz4blitz/premier" },
      ],
      customCss: ["./src/styles/premier.css"],
      sidebar: [
        {
          label: "Start Here",
          items: [
            { label: "What is Premier?", slug: "docs/what-is-premier" },
            { label: "Why Premier?", slug: "docs/why-premier" },
            { label: "Quickstart", slug: "docs/quickstart" },
            { label: "Migrate a job", slug: "docs/migrating-a-job" },
            { label: "Where Does It Run?", slug: "docs/where-it-runs" },
          ],
        },
        {
          label: "Guides",
          items: [
            { label: "Calling From Your App", slug: "docs/calling-from-your-app" },
            { label: "Recipes", slug: "docs/recipes" },
            { label: "Workflows", slug: "docs/workflows" },
            { label: "Undo & Rollback", slug: "docs/sagas" },
            { label: "Cron, Limits, AI & Codec", slug: "docs/primitives" },
            { label: "Secrets & Security", slug: "docs/security" },
            { label: "Testing", slug: "docs/testing" },
            { label: "Deploy", slug: "docs/deploy" },
            { label: "Production Operations", slug: "docs/production-operations" },
          ],
        },
        {
          label: "Deep Dive & Reference",
          items: [
            { label: "How It Works", slug: "docs/architecture" },
            { label: "Benchmarks", slug: "docs/benchmarks" },
            { label: "API Reference", slug: "docs/api-reference" },
            { label: "Error Codes", slug: "docs/errors" },
            { label: "FAQ", slug: "docs/faq" },
            { label: "Glossary", slug: "docs/glossary" },
            { label: "Compiler Examples", link: "/compiler-examples" },
            { label: "Live Playground", link: "https://demo.premier.dev", attrs: { target: "_blank", rel: "noreferrer" } },
          ],
        },
      ],
    }),
  ],
});
