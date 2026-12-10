// SPDX-License-Identifier: MIT OR Apache-2.0
// Astro + Starlight configuration for premier.dev (Cloudflare Workers Static Assets + Live API)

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
      description: "Write normal async TypeScript that survives crashes, pauses for weeks at $0, and rolls back failed steps automatically.",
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
          textMarkers: {
            markBackground: "rgba(124, 107, 255, 0.08)",
            markBorderColor: "rgba(124, 107, 255, 0.65)",
            insBackground: "rgba(52, 211, 153, 0.09)",
            insBorderColor: "rgba(52, 211, 153, 0.65)",
            delBackground: "rgba(248, 113, 113, 0.09)",
            delBorderColor: "rgba(248, 113, 113, 0.65)",
          },
        },
      },
      head: [
        { tag: "meta", attrs: { property: "og:image", content: "https://premier.dev/og-image.jpg" } },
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
            { label: "Quickstart", slug: "docs/quickstart" },
            { label: "How It Works", slug: "docs/architecture" },
          ],
        },
        {
          label: "Core Concepts",
          items: [
            { label: "Workflows", slug: "docs/workflows" },
            { label: "Undo & Rollback", slug: "docs/sagas" },
            { label: "WebSockets, Cron & AI", slug: "docs/primitives" },
            { label: "Secrets & Security", slug: "docs/security" },
            { label: "Testing", slug: "docs/testing" },
            { label: "Deploy", slug: "docs/deploy" },
          ],
        },
        {
          label: "Reference",
          items: [
            { label: "Error Codes", slug: "docs/errors" },
            { label: "FAQ", slug: "docs/faq" },
            { label: "Glossary", slug: "docs/glossary" },
          ],
        },
      ],
    }),
  ],
});
