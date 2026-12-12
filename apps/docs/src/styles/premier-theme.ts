// SPDX-License-Identifier: MIT OR Apache-2.0
// Shared Shiki / Expressive Code TextMate theme for premier.dev

export const premierDarkTheme = {
  name: "premier-dark",
  type: "dark" as const,
  bg: "#0e0e13",
  fg: "#e4e4e7",
  settings: [],
  colors: {
    "editor.background": "#0e0e13",
    "editor.foreground": "#e4e4e7",
    "editorLineNumber.foreground": "#52525b",
    "editor.selectionBackground": "#7c6bff38",
  },
  tokenColors: [
    {
      scope: ["comment", "punctuation.definition.comment"],
      settings: { foreground: "#8d98ae", fontStyle: "italic" },
    },
    {
      scope: ["keyword", "storage.type", "storage.modifier", "keyword.control"],
      settings: { foreground: "#9d8cff" },
    },
    {
      scope: ["keyword.operator", "keyword.operator.assignment", "keyword.operator.comparison"],
      settings: { foreground: "#94a3b8" },
    },
    {
      scope: ["string", "punctuation.definition.string", "string.template"],
      settings: { foreground: "#6ee7b7" },
    },
    {
      scope: ["constant.numeric", "constant.language.boolean", "constant.language.null", "constant.language.undefined"],
      settings: { foreground: "#fde68a" },
    },
    {
      scope: ["entity.name.function", "support.function", "meta.function-call", "entity.name.method"],
      settings: { foreground: "#67e8f9" },
    },
    {
      scope: ["support.class", "entity.name.type", "support.type", "entity.name.class"],
      settings: { foreground: "#d8b4fe" },
    },
    {
      scope: ["variable.parameter"],
      settings: { foreground: "#a5b4fc" },
    },
    {
      scope: ["variable.other.property", "meta.object-literal.key", "support.type.property-name"],
      settings: { foreground: "#e4e4e7" },
    },
    {
      scope: ["variable.other.readwrite", "variable.other.constant"],
      settings: { foreground: "#f4f4f5" },
    },
    {
      scope: ["punctuation", "meta.brace"],
      settings: { foreground: "#9393a0" },
    },
  ],
};

// Astro's Code component prefers settings over tokenColors when both are provided.
// Expressive Code uses the full theme above for the Starlight pages.
export const exampleTheme = {
  name: premierDarkTheme.name,
  type: premierDarkTheme.type,
  colors: premierDarkTheme.colors,
  tokenColors: premierDarkTheme.tokenColors,
};

export const premierLightTheme = {
  name: "premier-light",
  type: "light" as const,
  bg: "#fafafa",
  fg: "#18181b",
  settings: [],
  colors: {
    "editor.background": "#fafafa",
    "editor.foreground": "#18181b",
  },
  tokenColors: [
    {
      scope: ["comment", "punctuation.definition.comment"],
      settings: { foreground: "#71717a", fontStyle: "italic" },
    },
    {
      scope: ["keyword", "storage.type", "storage.modifier", "keyword.control"],
      settings: { foreground: "#5b4bff" },
    },
    {
      scope: ["string", "punctuation.definition.string", "string.template"],
      settings: { foreground: "#047857" },
    },
    {
      scope: ["constant.numeric", "constant.language.boolean"],
      settings: { foreground: "#b45309" },
    },
    {
      scope: ["entity.name.function", "support.function", "meta.function-call"],
      settings: { foreground: "#0369a1" },
    },
    {
      scope: ["support.class", "entity.name.type", "support.type"],
      settings: { foreground: "#7e22ce" },
    },
    {
      scope: ["variable.parameter"],
      settings: { foreground: "#4338ca" },
    },
    {
      scope: ["punctuation", "meta.brace"],
      settings: { foreground: "#71717a" },
    },
  ],
};
