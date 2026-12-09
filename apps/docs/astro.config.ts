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
      description: "Durable TypeScript compiler & replay-free actor runtime for Cloudflare Workers and Durable Objects.",
      favicon: "/favicon.svg",
      logo: {
        src: "./src/assets/premier-mark.svg",
        alt: "premier",
      },
      components: {
        Footer: "./src/components/PremierFooter.astro",
      },
      expressiveCode: {
        themes: [premierDarkTheme, premierLightTheme],
        styleOverrides: {
          borderRadius: "8px",
          borderColor: "rgba(255, 255, 255, 0.08)",
          codeBackground: "#0e0e13",
          frames: {
            editorActiveTabBackground: "#14141c",
            editorTabBarBackground: "#0b0b0f",
            editorTabBarBorderBottomColor: "rgba(255, 255, 255, 0.08)",
            editorActiveTabIndicatorTopColor: "#7c6bff",
            terminalTitlebarBackground: "#0b0b0f",
            terminalBackground: "#0e0e13",
            frameBoxShadowCssValue: "none",
          },
          textMarkers: {
            markBackground: "rgba(124, 107, 255, 0.14)",
            markBorderColor: "#7c6bff",
            insBackground: "rgba(52, 211, 153, 0.13)",
            insBorderColor: "#34d399",
            delBackground: "rgba(248, 113, 113, 0.13)",
            delBorderColor: "#f87171",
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
            { label: "Explained Simply", slug: "docs/explained-simply" },
            { label: "Architecture", slug: "docs/architecture" },
          ],
        },
        {
          label: "Core Concepts",
          items: [
            { label: "Durable Workflows", slug: "docs/workflows" },
            { label: "Sagas & Rollback", slug: "docs/sagas" },
            { label: "Channels, Cron & AI", slug: "docs/primitives" },
            { label: "Secrets & Security", slug: "docs/security" },
            { label: "Testing (<20 ms)", slug: "docs/testing" },
            { label: "Deploy with cf 1.0", slug: "docs/deploy" },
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
