// SPDX-License-Identifier: MIT OR Apache-2.0
// Full-viewport (100dvh, zero-scroll) realistic app + live Cloudflare DO X-Ray workbench for demo.premier.dev.

import { CORE_DTS, TEMPLATES } from "./generated/playground.ts";
import { COMPILER_PANEL } from "./compiler-panel.ts";

const PREMIER_MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="30 11 68 106" fill="none" role="img" aria-label="Premier">
  <defs>
    <linearGradient id="p-plat-bevel" x1="32" y1="14" x2="94" y2="114" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFFFFF" />
      <stop offset="38%" stop-color="#D4D4D8" />
      <stop offset="72%" stop-color="#71717A" />
      <stop offset="100%" stop-color="#A1A1AA" />
    </linearGradient>
    <linearGradient id="p-plat-face" x1="36" y1="18" x2="72" y2="108" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#F7F7F9" />
      <stop offset="48%" stop-color="#D4D4DA" />
      <stop offset="100%" stop-color="#9A9AA6" />
    </linearGradient>
    <linearGradient id="p-prism-base" x1="56" y1="64" x2="96" y2="68" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#2E2A72" />
      <stop offset="45%" stop-color="#4F46E5" />
      <stop offset="100%" stop-color="#7C5CFF" />
    </linearGradient>
    <linearGradient id="p-prism-refract" x1="94" y1="40" x2="62" y2="86" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#A78BFA" stop-opacity="0.72" />
      <stop offset="52%" stop-color="#6D5EF8" stop-opacity="0.45" />
      <stop offset="100%" stop-color="#312E81" stop-opacity="0.2" />
    </linearGradient>
    <linearGradient id="p-prism-rim" x1="94" y1="38" x2="55" y2="86" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#E0E7FF" />
      <stop offset="42%" stop-color="#A5B4FC" />
      <stop offset="75%" stop-color="#7C6BFF" />
      <stop offset="100%" stop-color="#C4B5FD" />
    </linearGradient>
    <clipPath id="p-prism-clip">
      <path d="M 94 37.7 L 94 69.8 L 64 87.1 L 55.5 82.2 L 55.5 63.7 L 64 68.6 L 78 60.5 L 78 47.0 Z" />
    </clipPath>
  </defs>
  <path d="M 64 14 L 94 31.3 L 78 40.6 L 64 32.5 L 50 40.6 L 50 104.8 L 34 114 L 34 31.3 Z" fill="url(#p-plat-bevel)" />
  <path d="M 64 17.2 L 89 31.6 L 78 37.9 L 64 29.8 L 47.4 39.4 L 47.4 103.2 L 36.6 109.4 L 36.6 32.8 Z" fill="url(#p-plat-face)" />
  <path d="M 34.8 113 L 34.8 31.8 L 64 14.9 L 92.8 31.5" stroke="#FFFFFF" stroke-opacity="0.82" stroke-width="1.2" stroke-linejoin="miter" />
  <path d="M 93 31.6 L 78 40.2 L 64 32.1 L 49.6 40.4 L 49.6 104.5 L 34.5 113.4" stroke="#3F3F46" stroke-opacity="0.7" stroke-width="1.1" stroke-linejoin="miter" />
  <g clip-path="url(#p-prism-clip)">
    <path d="M 94 37.7 L 94 69.8 L 64 87.1 L 55.5 82.2 L 55.5 63.7 L 64 68.6 L 78 60.5 L 78 47.0 Z" fill="url(#p-prism-base)" />
    <polygon points="94,41 94,70 64,87.1 59.5,84.5" fill="url(#p-prism-refract)" />
    <polygon points="55.5,63.7 64,68.6 64,87.1 55.5,82.2" fill="#1E1B4B" fill-opacity="0.48" />
    <polygon points="78,60.5 94,69.8 64,87.1 64,68.6" fill="#8B5CF6" fill-opacity="0.24" />
  </g>
  <path d="M 94 37.7 L 94 69.8 L 64 87.1 L 55.5 82.2 L 55.5 63.7 L 64 68.6 L 78 60.5 L 78 47.0 Z" stroke="url(#p-prism-rim)" stroke-width="1.15" stroke-linejoin="miter" />
</svg>`;

const MONACO_VS = "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs";

/** JSON for an inline <script>: `<` is escaped so no string can close the tag. */
function inlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function renderDemoHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>premier — Live Durable Execution Demo</title>
  <meta name="description" content="Interactive durable TypeScript workflows running live on SQLite Durable Objects with real-time checkpoint inspection, isolate kill/resume, and Monaco editor." />
  <meta property="og:title" content="premier — Live Durable Execution Demo" />
  <meta property="og:description" content="Run durable TypeScript workflows live, kill the isolate mid-wait, and watch them resume from SQLite with zero replay." />
  <meta property="og:image" content="https://premier.dev/og-image.jpg" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:image" content="https://premier.dev/og-image.jpg" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
  <style>
    :root {
      --bg: #09090b;
      --bg-pane: #0c0c10;
      --bg-bar: #0e0e13;
      --bg-elev: #121218;
      --border: rgba(255, 255, 255, 0.08);
      --border-soft: rgba(255, 255, 255, 0.05);
      --text: #f4f4f6;
      --text-2: #a1a1aa;
      --text-3: #63636e;
      --accent: #7c6bff;
      --accent-soft: rgba(124, 107, 255, 0.14);
      --accent-border: rgba(124, 107, 255, 0.42);
      --ok: #34d399;
      --ok-soft: rgba(52, 211, 153, 0.12);
      --warn: #fbbf24;
      --warn-soft: rgba(251, 191, 36, 0.12);
      --danger: #fb7185;
      --danger-soft: rgba(251, 113, 133, 0.12);
      --sans: "Inter", -apple-system, BlinkMacSystemFont, sans-serif;
      --mono: "JetBrains Mono", ui-monospace, SFMono-Regular, monospace;
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }

    html, body {
      height: 100%;
      width: 100%;
      overflow: hidden;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 13px;
      -webkit-font-smoothing: antialiased;
    }

    .shell {
      display: grid;
      grid-template-rows: 48px minmax(0, 1fr) auto;
      height: 100dvh;
      width: 100%;
      overflow: hidden;
    }

    /* Top Chrome */
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 16px;
      background: var(--bg-bar);
      border-bottom: 1px solid var(--border);
      gap: 12px;
    }

    .brand-group {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .brand {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      color: var(--text);
      text-decoration: none;
      font-weight: 600;
      font-size: 15.5px;
      letter-spacing: -0.025em;
    }

    .brand-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      border-radius: 7px;
      background: linear-gradient(155deg, rgba(124, 107, 255, 0.22), rgba(18, 18, 28, 0.96));
      border: 1px solid rgba(165, 180, 252, 0.24);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12);
    }

    .brand-badge svg { width: 18px; height: 18px; display: block; }
    .slash { color: var(--text-3); }
    .sub-brand { font-family: var(--mono); font-size: 11.5px; color: var(--text-2); }

    .top-right {
      display: flex;
      align-items: center;
      gap: 14px;
    }

    .top-right a {
      color: var(--text-2);
      text-decoration: none;
      font-size: 12px;
      font-weight: 500;
    }
    .top-right a:hover { color: var(--text); }

    .live-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 9px;
      border-radius: 999px;
      background: rgba(52, 211, 153, 0.08);
      border: 1px solid rgba(52, 211, 153, 0.22);
      font-family: var(--mono);
      font-size: 11px;
      color: #a7f3d0;
    }

    .live-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--ok);
      box-shadow: 0 0 8px rgba(52, 211, 153, 0.75);
    }

    /* Main Split Shell */
    .split {
      display: grid;
      grid-template-columns: minmax(480px, min(var(--left-w, 46%), 100% - 420px)) 5px minmax(0, 1fr);
      min-height: 0;
      overflow: hidden;
    }

    /* LEFT: Realistic Product App */
    .app-pane {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr) auto;
      grid-template-columns: minmax(0, 1fr);
      border-right: 1px solid var(--border);
      background: #0a0a0e;
      min-height: 0;
      overflow: hidden;
    }

    .pane-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      min-height: 42px;
      padding: 6px 12px;
      background: var(--bg-bar);
      border-bottom: 1px solid var(--border);
      gap: 6px 10px;
    }

    .seg {
      min-width: 0;
      flex: auto;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 2px;
      padding: 2px;
      border-radius: 7px;
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid var(--border);
    }

    .seg-btn {
      flex: auto;
      font-family: var(--sans);
      font-size: 12px;
      font-weight: 500;
      color: var(--text-2);
      background: transparent;
      border: 0;
      border-radius: 5px;
      padding: 4px 6px;
      cursor: pointer;
      transition: all 0.12s;
      white-space: nowrap;
    }
    .seg-btn:hover { color: var(--text); }
    .pane-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-left: auto; }
    .pane-actions .btn-sm { height: 26px; padding: 0 10px; font-size: 11.5px; }
    .btn-kill { color: #fda4af; border-color: rgba(251, 113, 133, 0.3); }
    .btn-kill:hover:not(:disabled) { background: rgba(251, 113, 133, 0.1); border-color: rgba(251, 113, 133, 0.5); }

    /* Session run history */
    .history { border-top: 1px solid var(--border); background: var(--bg-bar); min-height: 0; }
    .hist-head {
      display: flex; justify-content: space-between; align-items: center;
      padding: 7px 16px; font-family: var(--mono); font-size: 10px; color: var(--text-3);
      text-transform: uppercase; letter-spacing: 0.04em;
    }
    .hist-list { max-height: 168px; overflow: auto; }
    .hist-row {
      display: grid; grid-template-columns: 78px minmax(0, 1fr) auto 56px; gap: 10px; align-items: center;
      width: 100%; padding: 5px 16px; background: transparent; border: 0; border-top: 1px solid var(--border-soft);
      color: var(--text-2); font-family: var(--mono); font-size: 11px; text-align: left; cursor: pointer;
    }
    .hist-row:hover { background: rgba(255, 255, 255, 0.03); color: var(--text); }
    .hist-row.active { background: rgba(124, 107, 255, 0.09); color: var(--text); }
    .hist-wf { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .hist-id, .hist-age { color: var(--text-3); }
    .hist-age { text-align: right; }

    /* Scenario widgets */
    .amt-input {
      width: 86px; height: 24px; padding: 0 8px; border-radius: 5px; border: 1px solid var(--border);
      background: transparent; color: var(--text); font-family: var(--mono); font-size: 11px;
    }
    .amt-input:focus { outline: none; border-color: rgba(124, 107, 255, 0.6); }
    .dots { display: inline-flex; gap: 5px; align-items: center; }
    .dot {
      min-width: 22px; height: 18px; padding: 0 4px; border-radius: 4px; display: inline-grid; place-items: center;
      font-family: var(--mono); font-size: 10px; border: 1px solid var(--border); color: var(--text-3);
    }
    .dot.fail { background: var(--danger-soft); color: #fda4af; border-color: transparent; }
    .dot.ok { background: var(--ok-soft); color: #6ee7b7; border-color: transparent; }
    .dot.next { border-color: rgba(124, 107, 255, 0.6); color: #c4b5fd; }
    .card-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px; margin-top: 8px; }
    .q-card {
      border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px; background: var(--bg-elev);
      font-family: var(--mono); font-size: 11px; color: var(--text-2);
    }
    .q-card.done { border-color: rgba(52, 211, 153, 0.3); }
    .q-card.best { border-color: rgba(124, 107, 255, 0.7); box-shadow: 0 0 0 1px rgba(124, 107, 255, 0.35); }
    .q-card.now { border-color: rgba(124, 107, 255, 0.6); border-style: dashed; }
    .q-name { font-family: var(--sans); font-size: 12.5px; font-weight: 600; color: var(--text); margin-bottom: 2px; }
    .seg-btn.active {
      background: rgba(124, 107, 255, 0.2);
      color: #ede9fe;
      box-shadow: inset 0 0 0 1px rgba(124, 107, 255, 0.38);
    }

    .app-body {
      min-height: 0;
      overflow: auto;
      padding: 20px 22px;
      display: flex;
      flex-direction: column;
      gap: 18px;
    }

    /* Order / Ticket Header */
    .ticket-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--border-soft);
    }

    .ticket-id {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text-3);
      text-transform: uppercase;
      letter-spacing: 0.05em;
      margin-bottom: 4px;
    }

    .ticket-title {
      font-size: 17px;
      font-weight: 600;
      letter-spacing: -0.02em;
      color: var(--text);
      line-height: 1.25;
    }

    .ticket-sub {
      font-size: 12.5px;
      color: var(--text-2);
      margin-top: 3px;
    }

    .tier-row {
      display: inline-flex;
      flex-wrap: wrap;
      max-width: 100%;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }

    .tier-btn {
      font-family: var(--mono);
      font-size: 11px;
      padding: 4px 8px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: transparent;
      color: var(--text-2);
      cursor: pointer;
      transition: all 0.12s;
    }
    .tier-btn:hover { color: var(--text); border-color: rgba(255, 255, 255, 0.18); }
    .tier-btn.active {
      background: rgba(255, 255, 255, 0.08);
      border-color: rgba(255, 255, 255, 0.22);
      color: var(--text);
      font-weight: 600;
    }

    /* Realistic Vertical Timeline */
    .timeline {
      display: flex;
      flex-direction: column;
      gap: 0;
    }

    .tl-item {
      display: grid;
      grid-template-columns: 26px minmax(0, 1fr);
      gap: 12px;
      position: relative;
      padding-bottom: 18px;
    }

    .tl-item:last-child { padding-bottom: 0; }

    .tl-rail {
      display: flex;
      flex-direction: column;
      align-items: center;
    }

    .tl-icon {
      width: 22px;
      height: 22px;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid var(--border);
      background: var(--bg-elev);
      color: var(--text-3);
      flex-shrink: 0;
      z-index: 1;
    }

    .tl-line {
      width: 1px;
      flex: 1 1 auto;
      background: var(--border);
      margin-top: 4px;
    }
    .tl-item:last-child .tl-line { display: none; }

    .tl-item.done .tl-icon {
      background: var(--ok-soft);
      border-color: rgba(52, 211, 153, 0.45);
      color: var(--ok);
    }
    .tl-item.done .tl-line { background: rgba(52, 211, 153, 0.25); }

    .tl-item.active .tl-icon {
      background: var(--accent-soft);
      border-color: var(--accent);
      color: #ddd6fe;
      box-shadow: 0 0 0 4px rgba(124, 107, 255, 0.18);
      animation: pulse 1.8s infinite;
    }

    .tl-item.unwound .tl-icon {
      background: var(--danger-soft);
      border-color: rgba(251, 113, 133, 0.48);
      color: var(--danger);
    }

    @keyframes pulse {
      0%, 100% { box-shadow: 0 0 0 3px rgba(124, 107, 255, 0.22); }
      50% { box-shadow: 0 0 0 6px rgba(124, 107, 255, 0.06); }
    }

    .tl-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-height: 22px;
    }

    .tl-title {
      font-size: 13.5px;
      font-weight: 500;
      color: var(--text);
    }

    .tl-item.pending .tl-title { color: var(--text-3); }

    .tl-meta {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text-3);
      white-space: nowrap;
    }

    .tl-desc {
      margin-top: 3px;
      font-size: 12.5px;
      color: var(--text-2);
      line-height: 1.45;
    }

    .tl-detail {
      margin-top: 7px;
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text-2);
      padding: 5px 9px;
      border-radius: 6px;
      background: rgba(255, 255, 255, 0.025);
      border: 1px solid var(--border-soft);
    }

    .tl-detail.unwound {
      background: rgba(251, 113, 133, 0.07);
      border-color: rgba(251, 113, 133, 0.28);
      color: #fda4af;
    }

    /* Inline Action Prompt (Manager Approval / Alarm) */
    .prompt-box {
      margin-top: 10px;
      padding: 13px 14px;
      border-radius: 9px;
      background: linear-gradient(180deg, rgba(124, 107, 255, 0.09), rgba(18, 18, 26, 0.9));
      border: 1px solid rgba(124, 107, 255, 0.35);
    }

    .prompt-title {
      font-size: 12.5px;
      font-weight: 600;
      color: #ede9fe;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .prompt-copy {
      font-size: 12px;
      color: var(--text-2);
      margin-top: 4px;
      line-height: 1.45;
    }

    .prompt-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin-top: 11px;
    }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      height: 31px;
      padding: 0 13px;
      border-radius: 7px;
      font-family: var(--sans);
      font-size: 12.5px;
      font-weight: 500;
      border: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.05);
      color: var(--text);
      cursor: pointer;
      transition: all 0.12s;
      white-space: nowrap;
    }
    .btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.09); border-color: rgba(255, 255, 255, 0.2); }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }

    .btn-primary {
      background: var(--accent);
      border-color: #9b8eff;
      color: #fff;
      font-weight: 600;
    }
    .btn-primary:hover:not(:disabled) { background: #8a7bff; }

    .btn-danger {
      background: rgba(251, 113, 133, 0.14);
      border-color: rgba(251, 113, 133, 0.42);
      color: #fda4af;
      font-weight: 600;
    }
    .btn-danger:hover:not(:disabled) { background: rgba(251, 113, 133, 0.22); }

    .btn-link {
      background: transparent;
      border-color: transparent;
      color: var(--text-3);
      font-size: 12px;
      padding: 0 6px;
      margin-left: auto;
    }
    .btn-link:hover:not(:disabled) { color: var(--text-2); background: transparent; border-color: transparent; }

    .alarm-bar {
      margin-top: 10px;
      height: 5px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.06);
      overflow: hidden;
    }

    .alarm-fill {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #7c6bff, #34d399);
      transition: width 0.12s linear;
    }

    .outcome-banner {
      margin-top: auto;
      padding: 12px 14px;
      border-radius: 9px;
      border: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.02);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    .outcome-banner.ok {
      border-color: rgba(52, 211, 153, 0.32);
      background: rgba(52, 211, 153, 0.06);
    }

    .outcome-banner.unwound {
      border-color: rgba(251, 113, 133, 0.34);
      background: rgba(251, 113, 133, 0.06);
    }

    .outcome-title { font-size: 12.5px; font-weight: 600; color: var(--text); }
    .outcome-sub { font-family: var(--mono); font-size: 11px; color: var(--text-2); margin-top: 2px; }

    /* RIGHT: Live Premier Engine X-Ray */
    .xray-pane {
      display: grid;
      grid-template-rows: auto minmax(0, var(--code-h, 44%)) 5px minmax(min(180px, 40%), 1fr);
      grid-template-columns: minmax(0, 1fr);
      min-height: 0;
      overflow: hidden;
      background: var(--bg-pane);
    }

    .telemetry {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      min-height: 42px;
      padding: 6px 14px;
      background: var(--bg-bar);
      border-bottom: 1px solid var(--border);
      gap: 4px 10px;
    }

    .tel-group {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      row-gap: 4px;
      min-width: 0;
    }
    #mStatus { margin-left: auto; }

    .stat {
      display: inline-flex;
      align-items: baseline;
      gap: 6px;
      padding: 0 10px;
      border-left: 1px solid var(--border-soft);
      font-family: var(--mono);
      font-size: 11.5px;
      white-space: nowrap;
    }
    .stat:first-child { border-left: 0; padding-left: 0; }
    .stat-k { color: var(--text-3); font-size: 10px; text-transform: uppercase; letter-spacing: 0.04em; }
    .stat-v { color: var(--text); font-weight: 600; }
    .stat-v.accent { color: #c4b5fd; }
    .stat-v.ok { color: var(--ok); }
    .stat-v.danger { color: var(--danger); }

    /* Upper Right: Live Source Execution View */
    .code-pane {
      display: flex;
      flex-direction: column;
      min-height: 0;
      border-bottom: 1px solid var(--border);
      overflow: hidden;
    }

    .meta-strip {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
      padding: 10px 12px;
      border-radius: 8px;
      background: rgba(255, 255, 255, 0.02);
      border: 1px solid var(--border-soft);
    }
    .meta-k { font-family: var(--mono); font-size: 10px; color: var(--text-3); text-transform: uppercase; letter-spacing: 0.04em; }
    .meta-v { font-family: var(--mono); font-size: 11.5px; color: var(--text-2); margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .meta-v strong { color: var(--text); font-weight: 500; }

    .proof-box {
      margin-top: auto;
      padding: 12px 14px;
      border-radius: 9px;
      border: 1px solid var(--border-soft);
      background: rgba(255, 255, 255, 0.018);
      font-size: 12px;
      color: var(--text-2);
      line-height: 1.5;
    }
    .proof-box strong { color: var(--text); font-weight: 600; }
    .proof-box code { font-family: var(--mono); font-size: 11px; color: #c4b5fd; }

    .subbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 4px 10px;
      min-height: 32px;
      padding: 5px 14px;
      background: #0d0d12;
      border-bottom: 1px solid var(--border-soft);
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text-2);
      flex-shrink: 0;
    }

    .code-scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
      padding: 8px 0;
      font-family: var(--mono);
      font-size: 11.75px;
      line-height: 1.62;
      background: #08080c;
    }

    .code-line {
      display: grid;
      grid-template-columns: 22px 26px minmax(0, 1fr);
      padding: 0 12px 0 6px;
      border-left: 2px solid transparent;
      align-items: baseline;
    }

    .code-line .gutter { text-align: center; font-size: 10px; color: transparent; user-select: none; }
    .code-line .ln { color: #3c3c48; text-align: right; padding-right: 10px; font-size: 10.5px; user-select: none; }
    .code-line .src { white-space: pre; color: #d4d4dc; display: flex; align-items: center; gap: 8px; }

    .code-line.st-done { background: rgba(52, 211, 153, 0.04); border-left-color: rgba(52, 211, 153, 0.45); }
    .code-line.st-done .gutter { color: var(--ok); }

    .code-line.st-parked { background: rgba(124, 107, 255, 0.16); border-left-color: var(--accent); }
    .code-line.st-parked .gutter { color: #c4b5fd; }

    .code-line.st-unwound { background: rgba(251, 113, 133, 0.12); border-left-color: var(--danger); }
    .code-line.st-unwound .gutter { color: var(--danger); }

    .line-tag {
      font-size: 10px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 4px;
      white-space: nowrap;
    }
    .line-tag.parked { background: rgba(124, 107, 255, 0.28); color: #ede9fe; border: 1px solid rgba(165, 180, 252, 0.35); }
    .line-tag.done { background: rgba(52, 211, 153, 0.14); color: #6ee7b7; }
    .line-tag.unwound { background: rgba(251, 113, 133, 0.18); color: #fda4af; }

    .kw { color: #c4b5fd; }
    .fn { color: #93c5fd; }
    .str { color: #86efac; }
    .cm { color: #52525e; }

    /* Lower Right: Real SQLite Inspector */
    .sql-pane {
      display: flex;
      flex-direction: column;
      min-height: 0;
      overflow: hidden;
    }

    .tabs {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 2px;
      padding: 4px 8px;
      background: var(--bg-bar);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }

    .tab {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 25px;
      padding: 0 8px;
      border-radius: 5px;
      border: 0;
      background: transparent;
      color: var(--text-2);
      font-family: var(--mono);
      font-size: 11px;
      cursor: pointer;
      white-space: nowrap;
    }
    .tab:hover { color: var(--text); background: rgba(255, 255, 255, 0.04); }
    .tab.active {
      color: #ede9fe;
      background: var(--accent-soft);
      box-shadow: inset 0 0 0 1px rgba(124, 107, 255, 0.35);
    }

    .tab-cnt {
      font-size: 10px;
      padding: 0 5px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.06);
      color: var(--text-2);
    }
    .tab.active .tab-cnt { background: rgba(124, 107, 255, 0.28); color: #ede9fe; }

    .sql-body {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
    }

    .compiler-panel {
      display: grid;
      grid-template-rows: auto auto minmax(0, 1fr);
      flex: 1 1 auto;
      min-height: 0;
    }
    .compiler-panel .frame-strip { flex-wrap: wrap; }
    .compiler-panel select {
      font: inherit;
      color: var(--text);
      background: var(--bg-bar);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 3px;
    }
    .compiler-note {
      margin: 8px 14px 0;
      color: var(--text-2);
      font-size: 12px;
    }
    .compiler-error { color: #fda4af; }
    .compiler-magic { color: #c4b5fd; font-weight: 700; }

    .frame-grid {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr) auto;
      height: 100%;
      min-height: 0;
    }

    .frame-strip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 14px;
      border-bottom: 1px solid var(--border-soft);
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text-3);
    }

    .slot-chip {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--accent-soft);
      border: 1px solid rgba(124, 107, 255, 0.3);
      color: #ddd6fe;
      margin-left: 5px;
      font-size: 10.5px;
    }

    .json-pre {
      margin: 0;
      padding: 10px 14px;
      font-family: var(--mono);
      font-size: 11.25px;
      line-height: 1.5;
      color: #d4d4dc;
      white-space: pre-wrap;
      word-break: break-word;
      overflow: auto;
    }

    .hex-bar {
      border-top: 1px solid var(--border-soft);
      padding: 6px 14px;
      background: #08080b;
      font-family: var(--mono);
      font-size: 10.5px;
      color: var(--text-3);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .sql-table {
      width: 100%;
      border-collapse: collapse;
      font-family: var(--mono);
      font-size: 11px;
    }
    .sql-table th {
      position: sticky;
      top: 0;
      background: #101016;
      color: var(--text-3);
      text-align: left;
      padding: 6px 12px;
      border-bottom: 1px solid var(--border);
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      white-space: nowrap;
    }
    .sql-table td {
      padding: 6px 12px;
      border-bottom: 1px solid var(--border-soft);
      color: #d4d4dc;
      max-width: 240px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .badge {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 4px;
      font-size: 10px;
      font-weight: 600;
    }
    .b-ok { background: var(--ok-soft); color: #6ee7b7; }
    .b-wait { background: var(--accent-soft); color: #ddd6fe; }
    .b-danger { background: var(--danger-soft); color: #fda4af; }
    .b-warn { background: var(--warn-soft); color: #fde68a; }

    .log-list { padding: 8px 14px; font-family: var(--mono); font-size: 11px; }
    .log-row {
      display: grid;
      grid-template-columns: 60px minmax(0, 1fr) auto;
      gap: 8px;
      padding: 4px 0;
      border-bottom: 1px solid var(--border-soft);
    }
    .log-ts { color: var(--text-3); }
    .log-msg { color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .log-ms { color: var(--ok); display: inline-flex; align-items: center; gap: 6px; justify-content: flex-end; }
    [hidden] { display: none !important; }
    .gutter-v, .gutter-h { background: transparent; transition: background 0.12s; z-index: 2; }
    .gutter-v { cursor: col-resize; margin: 0 -2px; }
    .gutter-h { cursor: row-resize; margin: -2px 0; }
    .gutter-v:hover, .gutter-h:hover, .gutter-v.drag, .gutter-h.drag { background: rgba(124, 107, 255, 0.55); }
    body.resizing { user-select: none; }
    body.resizing .gutter-v.drag ~ * , body.resizing iframe { pointer-events: none; }
    .monaco-host { flex: 1 1 auto; min-height: 0; }
    .subbar-right { display: inline-flex; align-items: center; gap: 10px; }
    .dirty { color: #fcd34d; }
    .pm-line-done { background: rgba(52, 211, 153, 0.07); }
    .pm-line-parked { background: rgba(124, 107, 255, 0.16); }
    .pm-line-unwound { background: rgba(251, 113, 133, 0.08); }
    .pm-glyph-done::before, .pm-glyph-parked::before, .pm-glyph-unwound::before {
      display: block; text-align: center; font-size: 12px; line-height: inherit;
    }
    .pm-glyph-done::before { content: "✓"; color: #34d399; }
    .pm-glyph-parked::before { content: "▶"; color: #a78bfa; }
    .pm-glyph-unwound::before { content: "↩"; color: #fb7185; }
    .pm-after::after { font-family: var(--mono); font-size: 10px; font-weight: 600; letter-spacing: 0.03em; border-radius: 3px; padding: 1px 6px; margin-left: 12px; }
    .pm-after-done::after { color: #6ee7b7; background: rgba(52, 211, 153, 0.14); }
    .pm-after-parked::after { color: #ddd6fe; background: rgba(124, 107, 255, 0.3); }
    .pm-after-unwound::after { color: #fda4af; background: rgba(251, 113, 133, 0.16); }
    .log-bar { display: inline-block; height: 6px; border-radius: 3px; background: rgba(52, 211, 153, 0.45); }
    .api-list { padding: 10px 14px; display: flex; flex-direction: column; gap: 10px; }
    .api-head { display: flex; justify-content: space-between; align-items: center; font-family: var(--mono); font-size: 10.5px; color: var(--text-3); margin-bottom: 4px; }
    .api-pre {
      margin: 0; padding: 8px 10px; border-radius: 6px; background: var(--bg-elev); border: 1px solid var(--border-soft);
      font-family: var(--mono); font-size: 11px; color: var(--text-2); white-space: pre-wrap; word-break: break-all;
    }

    .empty {
      padding: 24px;
      text-align: center;
      color: var(--text-3);
      font-family: var(--mono);
      font-size: 11.5px;
    }

    /* Footer */
    .statusbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      min-height: 26px;
      gap: 4px 12px;
      padding: 5px 14px;
      background: #0b0b10;
      border-top: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 10.5px;
      color: var(--text-3);
    }

    .status-group { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; }
    .status-btn {
      background: transparent;
      border: 0;
      color: var(--text-2);
      font-family: var(--mono);
      font-size: 10.5px;
      cursor: pointer;
    }
    .status-btn:hover { color: var(--text); }

    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.1); border-radius: 3px; }

    @media (max-width: 960px) {
      html, body { overflow: auto; }
      .shell { height: auto; min-height: 100dvh; grid-template-rows: auto auto auto; overflow: visible; }
      .topbar { flex-wrap: wrap; gap: 6px; padding: 8px 12px; }
      .live-pill { overflow-wrap: anywhere; }
      .split { grid-template-columns: minmax(0, 1fr); }
      .app-pane { border-right: 0; border-bottom: 1px solid var(--border); }
      .xray-pane { grid-template-rows: auto 380px 360px; }
      .gutter-v, .gutter-h { display: none; }
      .top-right a { display: none; }
      .ticket-top, .outcome-banner, .tl-head { flex-wrap: wrap; }
      .hist-row { grid-template-columns: 78px minmax(0, 1fr) 56px; }
      .hist-row > :nth-child(3) { display: none; }
    }
    @media (max-width: 480px) {
      .slash, .sub-brand { display: none; }
      .app-body { padding: 14px; }
      .prompt-box { padding: 10px; }
      .prompt-actions { gap: 4px; }
      .prompt-actions .btn { padding: 0 6px; font-size: 11.5px; }
      .stat { padding: 0 6px; }
      .meta-v { white-space: normal; overflow-wrap: anywhere; }
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="brand-group">
        <a class="brand" href="https://premier.dev" target="_blank" rel="noreferrer">
          <span class="brand-badge">${PREMIER_MARK_SVG}</span>
          <span>premier</span>
        </a>
        <span class="slash">/</span>
        <span class="sub-brand">live edge demo</span>
      </div>
      <div class="top-right">
        <span class="live-pill"><span class="live-dot"></span><span id="sessionLabel">demo:…</span></span>
        <a href="https://premier.dev/docs/quickstart" target="_blank" rel="noreferrer">Docs</a>
        <a href="https://premier.dev/docs/benchmarks" target="_blank" rel="noreferrer">Benchmarks</a>
        <a href="https://github.com/itz4blitz/premier" target="_blank" rel="noreferrer">GitHub</a>
      </div>
    </header>

    <main class="split">
      <!-- LEFT: Realistic App Experience -->
      <section class="app-pane">
        <div class="pane-bar">
          <div class="seg" role="tablist">
            <button class="seg-btn active" data-mode="approval" type="button" aria-label="Start Approval Workflow">Refund Approval</button>
            <button class="seg-btn" data-mode="sleep" type="button" aria-label="Start 3s Real Alarm Workflow">3s Edge Alarm</button>
            <button class="seg-btn" data-mode="retry" type="button" aria-label="Start Retry With Backoff Workflow">Retry + Backoff</button>
            <button class="seg-btn" data-mode="fanout" type="button" aria-label="Start Parallel Fan-out Workflow">Fan-out</button>
            <button class="seg-btn" data-mode="batch" type="button" aria-label="Start Batch Loop Workflow">Batch Loop</button>
          </div>
          <div class="pane-actions">
            <button class="btn btn-sm btn-kill" id="btnCrash" type="button" title="ctx.abort() the Durable Object isolate; the next request rebuilds it from SQLite alone">⚡ Kill isolate</button>
            <button class="btn btn-sm" id="btnShare" type="button" title="Copy a link to this exact run">Share</button>
            <button class="btn btn-sm" id="btnNewRun" type="button">↻ New Run</button>
          </div>
        </div>
        <div class="app-body" id="appBody"></div>
        <div class="history">
          <div class="hist-head"><span>Runs in this Durable Object · <span id="histCount">0</span></span><button class="status-btn" id="btnHistory" type="button" aria-label="Refresh run history">↻</button></div>
          <div class="hist-list" id="historyList"></div>
        </div>
      </section>

      <div class="gutter-v" id="dragV" role="separator" aria-orientation="vertical" aria-label="Resize panes" title="Drag to resize · double-click to reset"></div>

      <!-- RIGHT: Live Engine X-Ray -->
      <section class="xray-pane">
        <div class="telemetry">
          <div class="tel-group">
            <div class="stat"><span class="stat-k">$pc</span><span class="stat-v accent" id="mPc">—</span></div>
            <div class="stat"><span class="stat-k">frame</span><span class="stat-v" id="mBytes">—</span></div>
            <div class="stat"><span class="stat-k">do turn</span><span class="stat-v ok" id="mLatency">—</span></div>
            <div class="stat"><span class="stat-k">wakes</span><span class="stat-v" id="mWake">0 · 0 replayed</span></div>
          </div>
          <span class="stat-v" id="mStatus" style="font-family:var(--mono);font-size:11px;">STARTING…</span>
        </div>

        <div class="code-pane">
          <div class="subbar">
            <span id="codeTitle">src/approval.cell.ts — compiled to switch($f.$pc)</span>
            <span class="subbar-right">
              <span class="dirty" id="dirtyBadge" hidden title="Edits compile in this browser. Live runs use the deployed template.">● modified · runs use the deployed template</span>
              <button class="status-btn" id="btnReset" type="button" hidden>Reset</button>
              <span id="execIdLabel" style="color:var(--text-3);">connecting to DO…</span>
            </span>
          </div>
          <div class="code-scroll" id="codeView"></div>
          <div class="monaco-host" id="monacoHost" hidden></div>
          <style id="pmTagCss"></style>
        </div>

        <div class="gutter-h" id="dragH" role="separator" aria-orientation="horizontal" aria-label="Resize editor" title="Drag to resize · double-click to reset"></div>

        <div class="sql-pane">
          <div class="tabs" id="sqlTabs">
            <button class="tab active" data-tab="frame" type="button">Checkpoint Frame</button>
            <button class="tab" data-tab="compiler" type="button">Local compiler</button>
            <button class="tab" data-tab="steps" type="button">_premier_steps <span class="tab-cnt" id="cntSteps">0</span></button>
            <button class="tab" data-tab="compensations" type="button">_premier_compensations <span class="tab-cnt" id="cntComps">0</span></button>
            <button class="tab" data-tab="fibers" type="button">_premier_fibers <span class="tab-cnt" id="cntFibers">0</span></button>
            <button class="tab" data-tab="timers" type="button">_premier_timers <span class="tab-cnt" id="cntTimers">0</span></button>
            <button class="tab" data-tab="log" type="button">Trace <span class="tab-cnt" id="cntLog">0</span></button>
            <button class="tab" data-tab="api" type="button">API</button>
          </div>
          <div class="sql-body" id="sqlBody"></div>
          <div class="compiler-panel" id="compilerPanel" hidden>
            <div class="frame-strip">
              <select id="compilerView" aria-label="Compiler output" disabled>
                <option value="ir">Checkpoint IR</option>
                <option value="ts">Lowered TypeScript</option>
                <option value="js">JavaScript</option>
                <option value="map">Source map</option>
                <option value="diff">types.lock changes</option>
                <option value="lock">types.lock</option>
                <option value="frames">PC01 entry frames</option>
              </select>
              <span id="compilerStatus" role="status"></span>
              <button type="button" class="status-btn" id="compilerRetry" hidden>Retry</button>
            </div>
            <p class="compiler-note">WebAssembly compiles your edits locally. Live runs always use the deployed template.</p>
            <pre class="json-pre" id="compilerOutput" tabindex="0"></pre>
          </div>
        </div>
      </section>
    </main>

    <footer class="statusbar">
      <div class="status-group">
        <span>Cloudflare Durable Object (SQLite)</span>
        <span id="doMeta">isolate: booting…</span>
      </div>
      <div class="status-group">
        <button class="status-btn" id="btnRefresh" type="button">↻ Inspect SQLite</button>
        <span>Zero replay · O(1) checkpoint resume</span>
      </div>
    </footer>
  </div>

  <script>
    const ORDERS = {
      12500: { id: "ORD-8419", customer: "Devon Park", reason: "Duplicate charge on renewal", amount: "$125.00" },
      49000: { id: "ORD-8421", customer: "Maya Lin", reason: "Hardware arrived with cracked bezel", amount: "$490.00" },
      185000: { id: "ORD-8425", customer: "Apex Robotics", reason: "Enterprise seat downgrade prorate", amount: "$1,850.00" },
    };

    const TEMPLATES = ${inlineJson(TEMPLATES)};
    const CORE_DTS = ${inlineJson(CORE_DTS)};
    const MONACO_VS = ${inlineJson(MONACO_VS)};
    const FILES = { approval: "approval.cell.ts", sleep: "alarm.cell.ts", retry: "retry.cell.ts", fanout: "quotes.cell.ts", batch: "batch.cell.ts" };

    const MODES = {
      approval: { label: "Refund Approval", wf: "approval-demo" },
      sleep: { label: "3s Edge Alarm", wf: "sleep-demo" },
      retry: { label: "Retry + Backoff", wf: "retry-demo" },
      fanout: { label: "Fan-out", wf: "fanout-demo" },
      batch: { label: "Batch Loop", wf: "batch-demo" },
    };
    const MODE_OF_WF = Object.fromEntries(Object.entries(MODES).map(([m, v]) => [v.wf, m]));
    const ID_OK = /^[a-zA-Z0-9_-]{1,64}$/;
    const params = new URLSearchParams(location.search);

    const sessionKey = "premier_demo_session_v3";
    let sessionId = ID_OK.test(params.get("s") || "") ? params.get("s") : sessionStorage.getItem(sessionKey);
    if (sessionId) sessionStorage.setItem(sessionKey, sessionId);
    if (!sessionId) {
      sessionId = "s_" + Math.random().toString(36).slice(2, 10);
      sessionStorage.setItem(sessionKey, sessionId);
    }

    const state = {
      mode: "approval",
      amountCents: 49000,
      sessionId,
      executionId: null,
      snapshot: null,
      inspect: null,
      lastLatencyMs: null,
      lastEdgeRttMs: null,
      activeTab: "frame",
      busy: false,
      pollTimer: null,
      countdownTimer: null,
      alarmStartMs: null,
      alarmWakeMs: null,
      alarmPct: 0,
      alarmText: "",
      logs: [],
      history: [],
      historyRequest: 0,
      failTimes: 2,
      weightKg: 12,
      count: 5,
      polling: false,
      pollFailures: 0,
      editor: null,
      models: {},
      decos: null,
      revealKey: "",
    };

    const $ = (id) => document.getElementById(id);
    $("sessionLabel").textContent = "demo:" + sessionId;

    function esc(s) {
      return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }

    function fmtUsd(cents) {
      return "$" + (Number(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function orderFor(cents) {
      return ORDERS[cents] || { id: "ORD-" + (8400 + (cents % 97)), customer: "Jordan Reyes", reason: "Custom refund amount", amount: fmtUsd(cents) };
    }

    function badge(v) {
      const s = String(v);
      if (s === "COMPLETED") return '<span class="badge b-ok">' + esc(s) + '</span>';
      if (s === "WAITING" || s === "RUNNING" || s === "PARKED") return '<span class="badge b-wait">' + esc(s) + '</span>';
      if (s === "EXECUTED" || s === "FAILED" || s === "CANCELLED") return '<span class="badge b-danger">' + esc(s) + '</span>';
      if (s === "PENDING") return '<span class="badge b-warn">' + esc(s) + '</span>';
      return esc(s);
    }

    function ago(ms) {
      const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
      return s < 60 ? s + "s ago" : s < 3600 ? Math.round(s / 60) + "m ago" : Math.round(s / 3600) + "h ago";
    }

    function tl(cls, icon, title, meta, body) {
      return '<div class="tl-item ' + cls + '">' +
        '<div class="tl-rail"><div class="tl-icon">' + icon + '</div><div class="tl-line"></div></div>' +
        '<div><div class="tl-head"><span class="tl-title">' + title + '</span><span class="tl-meta">' + meta + '</span></div>' + body + '</div>' +
      '</div>';
    }

    function ticket(id, title, sub, opt, choices, unit) {
      const btns = choices.map((v) =>
        '<button class="tier-btn ' + (state[opt] === v ? 'active' : '') + '" data-opt="' + opt + '" data-val="' + v + '" type="button">' + v + unit + '</button>'
      ).join("");
      return '<div class="ticket-top"><div>' +
          '<div class="ticket-id">' + id + '</div><div class="ticket-title">' + title + '</div><div class="ticket-sub">' + sub + '</div>' +
        '</div><div class="tier-row" title="Pick a value and start a new run">' + btns + '</div></div>';
    }

    function countdownBox(title, copy) {
      return '<div class="prompt-box">' +
        '<div class="prompt-title"><span>' + title + '</span><span data-countdown style="font-family:var(--mono);font-size:11px;color:#c4b5fd;">' + esc(state.alarmText || "…") + '</span></div>' +
        '<div class="prompt-copy">' + copy + '</div>' +
        '<div class="alarm-bar"><div class="alarm-fill" id="alarmFill" style="width:' + state.alarmPct + '%"></div></div>' +
      '</div>';
    }

    function againBanner(cls, title, sub, label) {
      return '<div class="outcome-banner ' + cls + '"><div><div class="outcome-title">' + title + '</div><div class="outcome-sub">' + sub + '</div></div>' +
        '<button class="btn btn-primary" id="btnAgain" type="button">' + label + '</button></div>';
    }

    function renderExtra(snap, ins, slots, stepRows) {
      const rowsOf = (label) => stepRows.filter((r) => stepLabelOf(r) === label);
      const row = (label) => rowsOf(label)[0];
      const done = (label) => row(label)?.status === "COMPLETED";
      const running = snap?.status === "RUNNING";
      const completed = snap?.status === "COMPLETED";
      const pc = ins?.frame?.$pc ?? 0;
      let html = "";

      if (state.mode === "retry") {
        const carrier = row("call-carrier-api");
        const attempts = Number(carrier?.attempts || 0);
        const booked = carrier?.status === "COMPLETED";
        const backoff = running && snap.waitKind === "Retry";
        let dots = "";
        for (let i = 1; i <= 4; i++) {
          const cls = booked && i === attempts ? "ok" : i <= attempts ? "fail" : !booked && i === attempts + 1 ? "next" : "";
          dots += '<span class="dot ' + cls + '">' + (cls === "ok" ? "✓" : cls === "fail" ? "503" : "#" + i) + '</span>';
        }
        html = ticket("Fulfilment · Carrier API", "Book a shipment through a flaky carrier",
            "The carrier API fails the first N calls. Each failure parks the step and arms a real DO alarm for the 1.5s backoff. No worker sleeps, and the steps before it never run again.",
            "failTimes", [0, 1, 2, 3], " fails") +
          '<div class="timeline">' +
            tl(done("reserve-label") ? "done" : "pending", done("reserve-label") ? "✓" : "1", "Reserve shipping label", done("reserve-label") ? "COMMITTED" : "PENDING",
              '<div class="tl-detail"><span>' + esc(row("reserve-label")?.result?.labelId || "reserving…") + '</span></div>') +
            tl(booked ? "done" : running ? "active" : "pending", booked ? "✓" : "●", "Call carrier API (maxAttempts 4)",
              booked ? "BOOKED · ATTEMPT " + attempts : backoff ? '<span data-countdown>' + esc(state.alarmText || "BACKOFF") + '</span>' : "CALLING",
              '<div class="tl-detail"><span class="dots">' + dots + '</span>' + (carrier?.result?.trackingNo ? '<span>· ' + esc(carrier.result.trackingNo) + '</span>' : '') + '</div>' +
              (backoff ? countdownBox("Attempt " + attempts + " failed · parked at $pc=" + pc,
                "<code>_premier_steps.attempts=" + attempts + "</code> is in SQLite. When the alarm fires, the runtime re-enters this one step with <code>attempt=" + (attempts + 1) + "</code>. Kill the isolate now and it still resumes.") : "")) +
            tl(done("notify-customer") ? "done" : "pending", done("notify-customer") ? "✓" : "3", "Email tracking number", done("notify-customer") ? "SENT" : "WAITING",
              '<div class="tl-desc">' + (done("notify-customer") ? "Customer emailed " + esc(row("notify-customer")?.result?.trackingNo || "") + "." : "Runs once the booking commits.") + '</div>') +
          '</div>' +
          (completed ? againBanner("ok", "Shipped after " + snap.result.attempts + " attempt" + (snap.result.attempts === 1 ? "" : "s"),
            "wakeCount=" + snap.wakeCount + " · " + (snap.result.attempts - 1) + " durable backoffs · 0 steps replayed", "Run Again") : "");
      } else if (state.mode === "fanout") {
        const kg = slots.input?.weightKg ?? snap?.result?.weightKg ?? state.weightKg;
        const best = row("pick-cheapest")?.result || snap?.result?.best;
        const cards = ["ups", "fedex", "dhl"].map((c) => {
          const r = row("quote-" + c);
          const q = r?.result;
          const isBest = best && q && best.carrier === q.carrier;
          return '<div class="q-card ' + (isBest ? "best" : q ? "done" : "") + '">' +
            '<div class="q-name">' + (q ? esc(q.carrier) : c.toUpperCase()) + (isBest ? " ★" : "") + '</div>' +
            '<div>' + (q ? fmtUsd(q.cents) + ' · ' + q.etaDays + 'd' : 'quoting…') + '</div>' +
            '<div style="color:var(--text-3);">fiber ' + esc(r?.fiber_id || "—") + '</div>' +
          '</div>';
        }).join("");
        html = ticket("Checkout · Rate Shopping", "Quote " + kg + " kg across three carriers",
            "<code>ctx.all()</code> forks one fiber per quote. Each branch commits its own step row, so a crash mid-fan-out re-runs only the branches that never finished.",
            "weightKg", [2, 12, 40], " kg") +
          '<div class="timeline">' +
            tl(["ups", "fedex", "dhl"].every((c) => done("quote-" + c)) ? "done" : "active", "⑃", "Parallel quotes · ctx.all()",
              "3 BRANCH FIBERS", '<div class="card-grid">' + cards + '</div>') +
            tl(best ? "done" : "pending", best ? "✓" : "2", "Pick cheapest", best ? "COMMITTED" : "WAITING",
              '<div class="tl-desc">' + (best ? "<strong>" + esc(best.carrier) + "</strong> wins at " + fmtUsd(best.cents) + " (" + best.etaDays + "-day). Branch results joined in order." : "Runs after every branch resolves.") + '</div>') +
          '</div>' +
          (completed ? againBanner("ok", "Cheapest: " + esc(best?.carrier || "") + " " + fmtUsd(best?.cents || 0),
            "3 branches + join in " + esc(fmtMs(state.lastLatencyMs, state.lastEdgeRttMs)) + " · branch fibers root.all.0–2 joined", "Run Again") : "");
      } else {
        const count = slots.input?.count ?? snap?.result?.count ?? state.count;
        const settled = rowsOf("settle-invoice").filter((r) => r.status === "COMPLETED");
        const sleeping = running && snap.waitKind === "Sleep";
        let cards = "";
        for (let i = 0; i < count; i++) {
          const r = settled[i]?.result;
          const now = running && i === settled.length;
          cards += '<div class="q-card ' + (r ? "done" : now ? "now" : "") + '">' +
            '<div class="q-name">INV-' + (1040 + i) + '</div>' +
            '<div>' + (r ? fmtUsd(r.cents) + ' ✓' : now ? 'next · after throttle' : 'queued') + '</div></div>';
        }
        const total = settled.reduce((a, r) => a + Number(r.result?.cents || 0), 0);
        html = ticket("Billing · Nightly Run", "Settle " + count + " invoices, one per second",
            "A plain <code>for</code> loop. <code>i</code> and the running total live in the checkpoint frame, and each 1s throttle is a real DO alarm.",
            "count", [3, 5, 8], " inv") +
          '<div class="timeline">' +
            tl(completed ? "done" : "active", completed ? "✓" : "↻", "Loop · $loop=" + (ins?.frame?.$loop ?? 0), settled.length + " / " + count + " SETTLED",
              '<div class="card-grid">' + cards + '</div>' +
              (sleeping ? countdownBox("Throttling · parked at $pc=" + pc, "Hit <strong>⚡ Kill isolate</strong> now. The alarm wakes a brand-new isolate, which reads <code>$loop</code> and <code>settledCents</code> from SQLite and continues with the next invoice. Nothing is re-settled.") : "")) +
          '</div>' +
          (completed ? againBanner("ok", "Settled " + count + " invoices · " + fmtUsd(snap.result.settledCents),
            "wakeCount=" + snap.wakeCount + " · " + (count - 1) + " DO alarms · " + fmtUsd(total) + " from step rows · 0 replayed", "Run Again") : "");
      }

      if (snap?.status === "FAILED" || snap?.status === "CANCELLED") {
        html += againBanner("unwound", "Run " + snap.status.toLowerCase(), esc(snap.error?.message || ""), "Try Again");
      }
      $("appBody").innerHTML = html;
      document.querySelectorAll("[data-opt]").forEach((b) => {
        b.addEventListener("click", () => startRun(state.mode, { [b.dataset.opt]: Number(b.dataset.val) }));
      });
      const btnAgain = $("btnAgain");
      if (btnAgain) btnAgain.addEventListener("click", startCurrentMode);
    }

    function renderHistory() {
      const rows = state.history;
      $("histCount").textContent = String(rows.length);
      $("historyList").innerHTML = rows.length
        ? rows.map((r) =>
            '<button class="hist-row' + (r.executionId === state.executionId ? ' active' : '') + '" data-run="' + esc(r.executionId) + '" type="button">' +
              '<span>' + badge(r.status === "RUNNING" && r.waitKind ? "PARKED" : r.status) + '</span>' +
              '<span class="hist-wf">' + esc(MODES[MODE_OF_WF[r.workflow]]?.label || r.workflow) + ' <span class="hist-id">' + esc(r.executionId) + '</span></span>' +
              '<span class="hist-id">' + r.wakeCount + ' wake' + (r.wakeCount === 1 ? '' : 's') + '</span>' +
              '<span class="hist-age">' + ago(r.createdAtMs) + '</span>' +
            '</button>').join("")
        : '<div class="empty" style="padding:10px;">No runs yet</div>';
    }

    async function loadHistory() {
      const request = ++state.historyRequest;
      try {
        const data = await api("/api/executions?sessionId=" + encodeURIComponent(state.sessionId));
        if (request !== state.historyRequest) return;
        state.history = data.executions;
        renderHistory();
      } catch (err) {
        addLog("History: " + err.message);
      }
    }

    function inspectUrl(executionId = state.executionId) {
      return "/api/inspect?sessionId=" + encodeURIComponent(state.sessionId) + "&executionId=" + encodeURIComponent(executionId);
    }

    function updateUrl() {
      const q = "?s=" + encodeURIComponent(state.sessionId) + (state.executionId ? "&run=" + encodeURIComponent(state.executionId) : "");
      history.replaceState(null, "", location.pathname + q);
    }

    // Commit the identity, scenario and controls together, only after the request succeeds.
    function showRun(data) {
      const slots = data.inspect.frame.slots;
      const input = slots.input || {};
      const result = data.snapshot.result || {};
      state.mode = MODE_OF_WF[data.snapshot.durableName];
      state.executionId = data.executionId;
      // The compiler prunes input after its last use, then prunes locals on return.
      state.amountCents = input.amountCents ?? result.amountCents ?? state.amountCents;
      state.count = input.count ?? slots.count ?? result.count ?? state.count;
      state.weightKg = input.weightKg ?? slots.kg ?? result.weightKg ?? state.weightKg;
      state.failTimes = input.failTimes ?? slots.failTimes ?? (result.attempts != null ? result.attempts - 1 : state.failTimes);
      state.snapshot = data.snapshot;
      state.inspect = data.inspect;
      state.lastLatencyMs = data.turnMs ?? data.resumeMs ?? data.inspect.inspectMs;
      updateUrl();
    }

    async function runAction(action) {
      if (state.busy) return;
      state.busy = true;
      stopPolling();
      document.querySelectorAll(".seg-btn").forEach(el => { el.disabled = true; });
      $("appBody").inert = true;
      $("btnShare").disabled = $("btnCrash").disabled = $("btnNewRun").disabled = true;
      try {
        await action();
      } catch (err) {
        addLog("Error: " + err.message);
        setTab("log");
        if (!state.executionId) {
          $("appBody").innerHTML = '<div class="prompt-box" role="alert">Could not load this run. ' +
            esc(err.message) + '<div class="prompt-copy">Select a run from history or start a new one.</div></div>';
          $("execIdLabel").textContent = "Run unavailable";
        }
      } finally {
        state.busy = false;
        document.querySelectorAll(".seg-btn").forEach(el => { el.disabled = false; });
        $("appBody").inert = false;
        $("btnShare").disabled = $("btnCrash").disabled = !state.executionId;
        $("btnNewRun").disabled = false;
        watchRun();
        if (state.executionId) renderAll();
        loadHistory();
      }
    }

    function openRun(executionId) {
      return runAction(async () => {
        if (!ID_OK.test(executionId)) throw new Error("Invalid run ID.");
        const data = await api(inspectUrl(executionId));
        showRun(data);
        addLog("Opened " + executionId + " from SQLite → " + data.snapshot.status + " at $pc=" + data.inspect.frame.$pc, data.inspect.inspectMs);
      });
    }

    function crashIsolate() {
      if (!state.executionId) return;
      return runAction(async () => {
        const before = state.inspect.isolate.id;
        const crash = await api("/api/crash", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: state.sessionId }),
        });
        const data = await api(inspectUrl());
        showRun(data);
        addLog("⚡ ctx.abort() killed isolate " + before + " (" + crash.abortMs + " ms)");
        addLog("Isolate " + data.inspect.isolate.id + " rebuilt from SQLite → " + (data.snapshot.status === "RUNNING" ? "still parked" : data.snapshot.status) + " at $pc=" + data.inspect.frame.$pc + " · 0 replayed", data.inspect.inspectMs);
        setTab("log");
      });
    }

    function startBody(mode, options) {
      return {
        approval: { kind: "approval", amountCents: options.amountCents },
        sleep: { kind: "sleep" },
        retry: { kind: "retry", failTimes: options.failTimes },
        fanout: { kind: "fanout", weightKg: options.weightKg },
        batch: { kind: "batch", count: options.count },
      }[mode];
    }

    function renderApi() {
      const o = location.origin;
      const sid = state.sessionId;
      const ex = state.executionId || "<executionId>";
      const post = (path, body) => "curl -s -X POST " + o + path + " -H 'content-type: application/json' -d '" + JSON.stringify(Object.assign({ sessionId: sid }, body)) + "'";
      const items = [
        ["Start a " + MODES[state.mode].label + " run", post("/api/start", startBody(state.mode, state))],
        ["Inspect this run (frame + SQLite rows)", "curl -s '" + o + "/api/inspect?sessionId=" + sid + "&executionId=" + ex + "'"],
      ];
      if (state.mode === "approval") {
        items.push(["Approve (delivers the manager-approval event)", post("/api/event", { executionId: ex, approved: true, approver: "you" })]);
        items.push(["Cancel (LIFO compensation)", post("/api/cancel", { executionId: ex })]);
      }
      items.push(["List runs in this session", "curl -s '" + o + "/api/executions?sessionId=" + sid + "'"]);
      items.push(["Kill the isolate (state stays in SQLite)", post("/api/crash", {})]);
      $("sqlBody").innerHTML = '<div class="api-list">' + items.map(([t, cmd]) =>
        '<div><div class="api-head"><span>' + esc(t) + '</span><button class="status-btn" data-copy="' + esc(cmd) + '" type="button">copy</button></div><pre class="api-pre">' + esc(cmd) + '</pre></div>'
      ).join("") + '</div>';
    }

    function stepLabelOf(row) {
      const k = String(row?.step_key || "");
      const idx = k.lastIndexOf(":");
      return idx >= 0 ? k.slice(idx + 1) : k;
    }

    function compLabelOf(row) {
      return String(row?.label || row?.handler_name || "").replace(/^compensate:/, "");
    }

    function fmtMs(doMs, rttMs) {
      if (doMs != null && Number(doMs) >= 0.05) return Number(doMs).toFixed(2) + " ms";
      if (rttMs != null) return "<1 ms DO (" + Math.round(rttMs) + " ms edge)";
      return "<1 ms";
    }

    function highlight(line) {
      const e = esc(line);
      if (/^\\s*\\/\\//.test(line)) return '<span class="cm">' + e + '</span>';
      return e
        .replace(/(&quot;[^&]*?&quot;|\`[^\`]*?\`)/g, '<span class="str">$1</span>')
        .replace(/\\b(export|const|async|await|if|throw|new|return)\\b/g, '<span class="kw">$1</span>')
        .replace(/\\b(premier\\.durable|ctx\\.step|ctx\\.waitEvent|ctx\\.sleep|ctx\\.secret|ctx\\.uuid)\\b/g, '<span class="fn">$1</span>');
    }

    function addLog(msg, ms) {
      const ts = new Date().toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
      state.logs.unshift({ ts, msg, ms });
      state.logs = state.logs.slice(0, 30);
      $("cntLog").textContent = String(state.logs.length);
    }

    function stopPolling() {
      if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
      if (state.countdownTimer) { clearInterval(state.countdownTimer); state.countdownTimer = null; }
      state.polling = false;
      state.alarmText = "";
    }

    async function api(path, opts) {
      const t0 = performance.now();
      const res = await fetch(path, opts);
      const data = await res.json();
      state.lastEdgeRttMs = performance.now() - t0;
      if (!res.ok) throw Object.assign(new Error(data.error || ("HTTP " + res.status)), { status: res.status });
      return data;
    }

    function renderApp() {
      const snap = state.snapshot;
      const ins = state.inspect;
      const slots = ins?.frame?.slots || {};
      const stepRows = ins?.tables?.steps || [];
      const compRows = ins?.tables?.compensations || [];
      const stepsByKey = new Map(stepRows.map((r) => [stepLabelOf(r), r]));
      const compsByKey = new Map(compRows.map((r) => [compLabelOf(r), r]));

      if (state.mode === "approval") {
        const order = orderFor(state.amountCents);
        const hold = slots.hold || (snap?.result?.holdId ? { holdId: snap.result.holdId, amountCents: snap.result.amountCents } : null);
        const risk = slots.risk || (snap?.result?.riskScore != null ? { score: snap.result.riskScore, tier: snap.result.riskTier } : null);

        const holdDone = stepsByKey.get("hold-funds")?.status === "COMPLETED";
        const riskDone = stepsByKey.get("risk-check")?.status === "COMPLETED";
        const capDone = stepsByKey.get("capture-funds")?.status === "COMPLETED";
        const holdUnwound = compsByKey.get("hold-funds")?.status === "EXECUTED";
        const riskUnwound = compsByKey.get("risk-check")?.status === "EXECUTED";
        const waitingApproval = snap && snap.status === "RUNNING" && snap.waitKind === "WaitEvent";
        const failedOrCancelled = snap && (snap.status === "FAILED" || snap.status === "CANCELLED");

        const holdState = holdUnwound ? "unwound" : holdDone ? "done" : "pending";
        const riskState = riskUnwound ? "unwound" : riskDone ? "done" : "pending";
        const apprState = waitingApproval ? "active" : snap?.status === "COMPLETED" ? "done" : failedOrCancelled ? "unwound" : "pending";
        const capState = capDone ? "done" : failedOrCancelled ? "unwound" : "pending";

        const tiersHtml = Object.entries(ORDERS).map(([cents, o]) =>
          '<button class="tier-btn ' + (Number(cents) === state.amountCents ? 'active' : '') + '" data-cents="' + cents + '" type="button">' + o.amount.replace(".00", "") + '</button>'
        ).join("") +
          '<input class="amt-input" id="amtInput" type="number" min="0.01" max="1000000" step="0.01" placeholder="Custom $" title="Enter a dollar amount and press Enter or click New Run" aria-label="Custom refund amount in dollars, press Enter or click New Run to start"' +
          (ORDERS[state.amountCents] ? '' : ' value="' + state.amountCents / 100 + '"') + '>';

        let approvalBody = '<div class="tl-desc">Waiting for preceding steps…</div>';
        if (waitingApproval) {
          approvalBody =
            '<div class="prompt-box">' +
              '<div class="prompt-title"><span>Manager Approval Required</span><span style="font-family:var(--mono);font-size:10.5px;color:#c4b5fd;">PARKED IN SQLITE</span></div>' +
              '<div class="prompt-copy">' + esc(order.customer) + ' requested <strong>' + esc(order.amount) + '</strong> on <code>' + esc(order.id) + '</code>. Suspended at <code>$pc=' + ins.frame.$pc + '</code>.</div>' +
              '<div class="prompt-actions">' +
                '<button class="btn btn-primary" id="btnApprove" type="button"' + (state.busy ? ' disabled' : '') + '>Approve ' + esc(order.amount) + '</button>' +
                '<button class="btn btn-danger" id="btnDecline" type="button"' + (state.busy ? ' disabled' : '') + '>Decline &amp; Roll Back</button>' +
                '<button class="btn btn-link" id="btnCancel" type="button"' + (state.busy ? ' disabled' : '') + '>Cancel</button>' +
              '</div>' +
            '</div>';
        } else if (snap?.status === "COMPLETED") {
          approvalBody = '<div class="tl-desc">Approved by reviewer. Workflow woke directly at <code>$pc=' + ins.frame.$pc + '</code> with <strong>0 replayed steps</strong>.</div>';
        } else if (failedOrCancelled) {
          const reason = snap.status === "CANCELLED" ? "Request cancelled." :
            snap.error?.code === "PREMIER_E_WAIT_TIMEOUT" ? "Manager approval timed out." :
            snap.error?.message || "Approval failed.";
          approvalBody = '<div class="tl-desc" style="color:#fda4af;">' + esc(reason) + ' Premier automatically ran registered compensations in reverse (LIFO) order.</div>';
        }

        let outcomeHtml = "";
        if (snap?.status === "COMPLETED") {
          outcomeHtml =
            '<div class="outcome-banner ok">' +
              '<div><div class="outcome-title">Refund captured — ' + esc(order.amount) + ' settled</div>' +
              '<div class="outcome-sub">' + esc(fmtMs(state.lastLatencyMs, state.lastEdgeRttMs)) + ' · wakeCount=' + snap.wakeCount + ' · 0 replayed</div></div>' +
              '<button class="btn btn-primary" id="btnAgain" type="button">Run Another</button>' +
            '</div>';
        } else if (failedOrCancelled) {
          outcomeHtml =
            '<div class="outcome-banner unwound">' +
              '<div><div class="outcome-title">LIFO rollback complete</div>' +
              '<div class="outcome-sub">risk-lock voided → Stripe hold released · ' + esc(fmtMs(state.lastLatencyMs, state.lastEdgeRttMs)) + '</div></div>' +
              '<button class="btn" id="btnAgain" type="button">Try Again</button>' +
            '</div>';
        }

        $("appBody").innerHTML =
          '<div class="ticket-top">' +
            '<div>' +
              '<div class="ticket-id">Acme Billing Ops · ' + esc(order.id) + '</div>' +
              '<div class="ticket-title">Refund ' + esc(order.amount) + ' to ' + esc(order.customer) + '</div>' +
              '<div class="ticket-sub">“' + esc(order.reason) + '”</div>' +
            '</div>' +
            '<div class="tier-row" title="Switch order amount & start a live workflow">' + tiersHtml + '</div>' +
          '</div>' +
          '<div class="meta-strip">' +
            '<div><div class="meta-k">Payment Method</div><div class="meta-v"><strong>Visa •••• 4242</strong></div></div>' +
            '<div><div class="meta-k">Secret Isolation</div><div class="meta-v"><strong>SecretRef</strong> (tag 40965)</div></div>' +
            '<div><div class="meta-k">Durable Object</div><div class="meta-v"><strong>' + esc(snap?.executionId || "starting…") + '</strong></div></div>' +
          '</div>' +
          '<div class="timeline">' +
            '<div class="tl-item ' + holdState + '">' +
              '<div class="tl-rail"><div class="tl-icon">' + (holdUnwound ? '↩' : holdDone ? '✓' : '1') + '</div><div class="tl-line"></div></div>' +
              '<div>' +
                '<div class="tl-head"><span class="tl-title">Stripe Payment Hold</span><span class="tl-meta">' + (holdUnwound ? 'RELEASED (LIFO #2)' : holdDone ? 'COMMITTED' : 'PENDING') + '</span></div>' +
                '<div class="tl-detail ' + (holdUnwound ? 'unwound' : '') + '">' +
                  (holdUnwound
                    ? '<span>compensate:hold-funds EXECUTED → hold released</span>'
                    : hold ? '<span>' + esc(hold.holdId) + '</span><span>·</span><span>' + esc(order.amount) + ' held</span><span>·</span><span>secret isolated</span>' : '<span>authorizing…</span>') +
                '</div>' +
              '</div>' +
            '</div>' +
            '<div class="tl-item ' + riskState + '">' +
              '<div class="tl-rail"><div class="tl-icon">' + (riskUnwound ? '↩' : riskDone ? '✓' : '2') + '</div><div class="tl-line"></div></div>' +
              '<div>' +
                '<div class="tl-head"><span class="tl-title">Automated Risk Check</span><span class="tl-meta">' + (riskUnwound ? 'VOIDED (LIFO #1)' : riskDone ? 'COMMITTED' : 'PENDING') + '</span></div>' +
                '<div class="tl-detail ' + (riskUnwound ? 'unwound' : '') + '">' +
                  (riskUnwound
                    ? '<span>compensate:risk-check EXECUTED → risk lock voided</span>'
                    : risk ? '<span>score ' + esc(risk.score) + '</span><span>·</span><span>tier: ' + esc(risk.tier) + '</span>' : '<span>evaluating…</span>') +
                '</div>' +
              '</div>' +
            '</div>' +
            '<div class="tl-item ' + apprState + '">' +
              '<div class="tl-rail"><div class="tl-icon">' + (waitingApproval ? '●' : snap?.status === "COMPLETED" ? '✓' : failedOrCancelled ? '×' : '3') + '</div><div class="tl-line"></div></div>' +
              '<div>' +
                '<div class="tl-head"><span class="tl-title">Manager Sign-Off</span><span class="tl-meta">' + (waitingApproval ? 'WAITING FOR EVENT' : snap?.status === "COMPLETED" ? 'APPROVED' : failedOrCancelled ? snap.status : 'PENDING') + '</span></div>' +
                approvalBody +
              '</div>' +
            '</div>' +
            '<div class="tl-item ' + capState + '">' +
              '<div class="tl-rail"><div class="tl-icon">' + (capDone ? '✓' : failedOrCancelled ? '—' : '4') + '</div><div class="tl-line"></div></div>' +
              '<div>' +
                '<div class="tl-head"><span class="tl-title">Capture &amp; Settle Funds</span><span class="tl-meta">' + (capDone ? 'CAPTURED' : failedOrCancelled ? 'SKIPPED' : 'WAITING') + '</span></div>' +
                '<div class="tl-desc">' + (capDone && snap?.result?.captureId ? '<code>' + esc(snap.result.captureId) + '</code> settled on Stripe.' : failedOrCancelled ? 'Never executed — funds safely returned.' : 'Executes immediately once approved, without replaying steps 1–2.') + '</div>' +
              '</div>' +
            '</div>' +
          '</div>' +
          outcomeHtml;

        document.querySelectorAll(".tier-btn").forEach((b) => {
          b.addEventListener("click", () => startRun("approval", { amountCents: Number(b.dataset.cents) }));
        });
        $("amtInput").addEventListener("keydown", (e) => {
          if (e.key === "Enter" && e.target.value) startCurrentMode();
        });
        const btnApprove = $("btnApprove");
        const btnDecline = $("btnDecline");
        const btnCancel = $("btnCancel");
        const btnAgain = $("btnAgain");
        if (btnApprove) btnApprove.addEventListener("click", () => sendDecision(true));
        if (btnDecline) btnDecline.addEventListener("click", () => sendDecision(false));
        if (btnCancel) btnCancel.addEventListener("click", () => sendDecision());
        if (btnAgain) btnAgain.addEventListener("click", startCurrentMode);
        return;
      }

      if (state.mode !== "sleep") {
        renderExtra(snap, ins, slots, stepRows);
        return;
      }

      // 3s Edge Alarm Mode
      const prepDone = stepsByKey.get("prepare-alarm-job")?.status === "COMPLETED";
      const finDone = stepsByKey.get("finalize-alarm-job")?.status === "COMPLETED";
      const sleeping = snap && snap.status === "RUNNING" && snap.waitKind === "Sleep";
      const completed = snap?.status === "COMPLETED";
      const alarmResumeMs = ins?.alarmMetrics?.lastAlarmResumeMs;

      $("appBody").innerHTML =
        '<div class="ticket-top">' +
          '<div>' +
            '<div class="ticket-id">Delayed Edge Dispatch · Real DO Alarm</div>' +
            '<div class="ticket-title">3-Second Durable Sleep &amp; Wake</div>' +
            '<div class="ticket-sub">Suspends the compiled state machine to SQLite and wakes via Cloudflare <code>alarm()</code> — zero polling, zero idle compute.</div>' +
          '</div>' +
        '</div>' +
        '<div class="timeline">' +
          '<div class="tl-item ' + (prepDone ? 'done' : 'pending') + '">' +
            '<div class="tl-rail"><div class="tl-icon">' + (prepDone ? '✓' : '1') + '</div><div class="tl-line"></div></div>' +
            '<div>' +
              '<div class="tl-head"><span class="tl-title">Prepare Dispatch Job</span><span class="tl-meta">' + (prepDone ? 'COMMITTED' : 'STARTING') + '</span></div>' +
              '<div class="tl-desc">Persists job payload and idempotency receipt into <code>_premier_steps</code>.</div>' +
            '</div>' +
          '</div>' +
          '<div class="tl-item ' + (sleeping ? 'active' : completed ? 'done' : 'pending') + '">' +
            '<div class="tl-rail"><div class="tl-icon">' + (sleeping ? '●' : completed ? '✓' : '2') + '</div><div class="tl-line"></div></div>' +
            '<div>' +
              '<div class="tl-head"><span class="tl-title">Cloudflare Durable Object Alarm (3s)</span><span class="tl-meta">' + (sleeping ? '<span data-countdown>' + esc(state.alarmText || 'SLEEPING') + '</span>' : completed ? 'ALARM FIRED' : 'WAITING') + '</span></div>' +
              (sleeping
                ? '<div class="prompt-box">' +
                    '<div class="prompt-title"><span>Sleeping at $pc=' + ins.frame.$pc + '</span><span data-countdown style="font-family:var(--mono);font-size:11px;color:#c4b5fd;">' + esc(state.alarmText || '3.0s') + '</span></div>' +
                    '<div class="prompt-copy">Live variables saved to <code>_premier_fibers.slots_cde</code> (' + ins.frame.frameCdeBytes + ' B). No timer loop or container stays alive while waiting.</div>' +
                    '<div class="alarm-bar"><div class="alarm-fill" id="alarmFill" style="width:' + state.alarmPct + '%"></div></div>' +
                  '</div>'
                : '<div class="tl-desc">' + (completed ? 'Real Cloudflare DO <code>alarm()</code> woke the isolate and resumed straight at <code>$pc=' + ins.frame.$pc + '</code>.' : 'Schedules a single native DO alarm.') + '</div>') +
            '</div>' +
          '</div>' +
          '<div class="tl-item ' + (finDone ? 'done' : 'pending') + '">' +
            '<div class="tl-rail"><div class="tl-icon">' + (finDone ? '✓' : '3') + '</div><div class="tl-line"></div></div>' +
            '<div>' +
              '<div class="tl-head"><span class="tl-title">Finalize Dispatch</span><span class="tl-meta">' + (finDone ? 'COMPLETED' : 'WAITING FOR ALARM') + '</span></div>' +
              '<div class="tl-desc">' + (completed && snap?.result ? 'Completed after <strong>' + snap.result.elapsedMs + ' ms</strong> wall time (DO alarm wake: <strong>' + Number(alarmResumeMs ?? 0).toFixed(2) + ' ms</strong>).' : 'Runs automatically when Cloudflare invokes <code>alarm()</code>.') + '</div>' +
            '</div>' +
          '</div>' +
        '</div>' +
        (completed
          ? '<div class="outcome-banner ok"><div><div class="outcome-title">Woke automatically from Cloudflare DO alarm</div><div class="outcome-sub">wakeCount=' + snap.wakeCount + ' · 0 steps replayed · jobId=' + esc(snap.result?.jobId || '') + '</div></div><button class="btn btn-primary" id="btnAgain" type="button">Run 3s Alarm Again</button></div>'
          : '');

      const btnAgain = $("btnAgain");
      if (btnAgain) btnAgain.addEventListener("click", startCurrentMode);
    }

    function loadStored(key) {
      try { return localStorage.getItem(key); } catch { return null; }
    }

    function store(key, value) {
      try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, value); } catch {}
    }

    function sourceOf(mode) {
      if (state.models[mode]) return state.models[mode].getValue();
      return loadStored("pm_edit_" + mode) ?? TEMPLATES[mode];
    }

    ${COMPILER_PANEL}

    // Which checkpoint each line belongs to, found by label so markers follow the code while it is edited.
    function analyze(text) {
      const out = text.split("\\n").map((t) => ({ t }));
      let lastCp = null;
      let ret = -1;
      out.forEach((line, i) => {
        for (const k of ["ctx.step", "ctx.sleep", "ctx.waitEvent"]) {
          const at = line.t.indexOf(k);
          const next = line.t.charAt(at + k.length);
          const open = at >= 0 && (next === "(" || next === "<") ? line.t.indexOf('("', at) : -1;
          if (open >= 0) {
            line.cp = line.t.slice(open + 2, line.t.indexOf('"', open + 2));
            lastCp = line.cp;
          }
        }
        if (lastCp && line.t.indexOf("compensate:") >= 0) line.comp = lastCp;
        if (line.t.startsWith("    return ")) ret = i;
      });
      if (ret >= 0) out[ret].ret = true;
      return out;
    }

    function lineState(line, snap, ins, steps, comps) {
      if (!snap || !ins) return null;
      if (line.cp && snap.status === "RUNNING" && ins.frame.waitLabel === line.cp) {
        return { cls: "parked", tag: "PARKED · $pc=" + ins.frame.$pc };
      }
      if (line.comp && comps.get(line.comp) === "EXECUTED") return { cls: "unwound", tag: "LIFO EXECUTED" };
      const done = line.cp ? steps.filter((r) => stepLabelOf(r) === line.cp && r.status === "COMPLETED") : [];
      if (done.length) {
        const attempts = Number(done[done.length - 1].attempts || 1);
        return { cls: "done", tag: "COMMITTED" + (done.length > 1 ? " ×" + done.length : "") + (attempts > 1 ? " · attempt " + attempts : "") };
      }
      if (line.ret && snap.status === "COMPLETED") return { cls: "done", tag: "RETURNED" };
      return null;
    }

    function renderCode() {
      const snap = state.snapshot;
      const ins = state.inspect;
      const steps = ins?.tables?.steps || [];
      const comps = new Map((ins?.tables?.compensations || []).map((r) => [compLabelOf(r), r.status]));
      const text = sourceOf(state.mode);
      const lines = analyze(text);
      const dirty = text !== TEMPLATES[state.mode];
      if (dirty || compiler.key !== null) requestCompilation();
      $("codeTitle").textContent = "src/" + FILES[state.mode] + " — compiled to switch($f.$pc)";
      $("dirtyBadge").hidden = !dirty;
      $("btnReset").hidden = !dirty;

      if (state.editor) {
        const model = state.models[state.mode];
        if (state.editor.getModel() !== model) state.editor.setModel(model);
        const decos = [];
        const tagCss = [];
        let parkedLine = 0;
        lines.forEach((line, i) => {
          const st = dirty ? null : lineState(line, snap, ins, steps, comps);
          if (!st) return;
          if (st.cls === "parked") parkedLine = i + 1;
          const end = model.getLineMaxColumn(i + 1);
          // Standalone Monaco does not draw injected "after" text, so each tag is a generated ::after rule.
          tagCss.push(".pm-a" + i + "::after{content:" + JSON.stringify(st.tag) + "}");
          decos.push({
            range: new monaco.Range(i + 1, 1, i + 1, end),
            options: {
              isWholeLine: true,
              className: "pm-line-" + st.cls,
              glyphMarginClassName: "pm-glyph-" + st.cls,
              glyphMarginHoverMessage: { value: st.tag },
              afterContentClassName: "pm-after pm-after-" + st.cls + " pm-a" + i,
            },
          });
        });
        state.decos.set(decos);
        $("pmTagCss").textContent = tagCss.join("");
        // Open each run at the workflow (not its input types), then follow it to wherever it parks.
        const run = state.mode + ":" + (snap?.executionId || "");
        const key = run + ":" + parkedLine;
        if (!dirty && key !== state.revealKey) {
          if (parkedLine) state.editor.revealLineInCenter(parkedLine);
          else if (!state.revealKey.startsWith(run + ":")) state.editor.revealLineNearTop(lines.findIndex((l) => l.t.startsWith("export const")) + 1);
        }
        state.revealKey = key;
        return;
      }

      $("codeView").innerHTML = lines.map((line, i) => {
        const st = dirty ? null : lineState(line, snap, ins, steps, comps);
        const glyph = st ? { done: "✓", parked: "▶", unwound: "↩" }[st.cls] : "";
        return '<div class="code-line' + (st ? ' st-' + st.cls : '') + '">' +
          '<span class="gutter">' + glyph + '</span>' +
          '<span class="ln">' + (i + 1) + '</span>' +
          '<span class="src"><span>' + highlight(line.t) + '</span>' + (st ? '<span class="line-tag ' + st.cls + '">' + esc(st.tag) + '</span>' : '') + '</span>' +
          '</div>';
      }).join("");
    }

    function initEditor() {
      const tsx = monaco.languages.typescript;
      tsx.typescriptDefaults.setCompilerOptions({
        target: tsx.ScriptTarget.ESNext,
        module: tsx.ModuleKind.ESNext,
        moduleResolution: tsx.ModuleResolutionKind.NodeJs,
        strict: true,
        noEmit: false,
        allowNonTsExtensions: true,
      });
      tsx.typescriptDefaults.setInlayHintsOptions({
        includeInlayVariableTypeHints: true,
        includeInlayFunctionLikeReturnTypeHints: true,
        includeInlayParameterNameHints: "literals",
      });
      tsx.typescriptDefaults.addExtraLib(CORE_DTS, "file:///node_modules/@premierdev/core/index.d.ts");
      monaco.editor.defineTheme("premier", {
        base: "vs-dark",
        inherit: true,
        rules: [
          { token: "keyword", foreground: "c4b5fd" },
          { token: "string", foreground: "86efac" },
          { token: "comment", foreground: "63636e", fontStyle: "italic" },
          { token: "number", foreground: "fcd34d" },
        ],
        colors: {
          "editor.background": "#08080c",
          "editorGutter.background": "#08080c",
          "minimap.background": "#0a0a0f",
          "editor.lineHighlightBackground": "#ffffff07",
          "editor.lineHighlightBorder": "#00000000",
          "editorLineNumber.foreground": "#3f3f48",
          "editorLineNumber.activeForeground": "#a1a1aa",
          "editorInlayHint.foreground": "#7c7c8a",
          "editorInlayHint.background": "#ffffff08",
          "editorWidget.background": "#121218",
          "editorSuggestWidget.background": "#121218",
          "editorHoverWidget.background": "#121218",
        },
      });
      for (const mode of Object.keys(TEMPLATES)) {
        const model = monaco.editor.createModel(sourceOf(mode), "typescript", monaco.Uri.parse("file:///src/" + FILES[mode]));
        model.onDidChangeContent(() => {
          const v = model.getValue();
          store("pm_edit_" + mode, v === TEMPLATES[mode] ? null : v);
          if (mode === state.mode) {
            if (v !== TEMPLATES[mode] && state.activeTab !== "compiler") setTab("compiler");
            renderCode();
          }
        });
        state.models[mode] = model;
      }
      state.editor = monaco.editor.create($("monacoHost"), {
        model: state.models[state.mode],
        theme: "premier",
        automaticLayout: true,
        fontFamily: getComputedStyle(document.body).getPropertyValue("--mono") || "monospace",
        fontSize: 12.5,
        lineHeight: 20,
        glyphMargin: true,
        minimap: { enabled: true, renderCharacters: false, scale: 1 },
        scrollBeyondLastLine: false,
        bracketPairColorization: { enabled: true },
        guides: { bracketPairs: true, indentation: true },
        stickyScroll: { enabled: true },
        inlayHints: { enabled: "offUnlessPressed" },
        smoothScrolling: true,
        cursorSmoothCaretAnimation: "on",
        fixedOverflowWidgets: true,
        padding: { top: 8, bottom: 8 },
        tabSize: 2,
        renderLineHighlight: "all",
        quickSuggestions: { other: true, comments: false, strings: false },
      });
      state.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => addLog("Edits are saved in this browser automatically"));
      state.decos = state.editor.createDecorationsCollection();
      $("codeView").hidden = true;
      $("monacoHost").hidden = false;
      renderCode();
    }

    // Monaco comes from a pinned CDN build; if it is blocked the static highlighted view stays.
    function loadEditor() {
      const script = document.createElement("script");
      script.src = MONACO_VS + "/loader.js";
      script.onload = () => {
        window.MonacoEnvironment = {
          getWorkerUrl: () => "data:text/javascript;charset=utf-8," + encodeURIComponent(
            "self.MonacoEnvironment={baseUrl:'" + MONACO_VS.replace(/vs$/, "") + "'};importScripts('" + MONACO_VS + "/base/worker/workerMain.js');",
          ),
        };
        window.require.config({ paths: { vs: MONACO_VS } });
        window.require(["vs/editor/editor.main"], initEditor, () => addLog("Editor CDN unavailable, showing the static view"));
      };
      script.onerror = () => addLog("Editor CDN unavailable, showing the static view");
      document.head.appendChild(script);
    }

    function initResize() {
      const root = document.documentElement;
      for (const [prop, key] of [["--left-w", "pm_left_w"], ["--code-h", "pm_code_h"]]) {
        const v = loadStored(key);
        if (v) root.style.setProperty(prop, v);
      }
      const drag = (el, prop, key, value) => {
        el.addEventListener("pointerdown", (e) => {
          e.preventDefault();
          el.setPointerCapture(e.pointerId);
          el.classList.add("drag");
          document.body.classList.add("resizing");
          const move = (ev) => root.style.setProperty(prop, value(ev));
          const up = () => {
            el.removeEventListener("pointermove", move);
            el.removeEventListener("pointerup", up);
            el.classList.remove("drag");
            document.body.classList.remove("resizing");
            store(key, root.style.getPropertyValue(prop));
          };
          el.addEventListener("pointermove", move);
          el.addEventListener("pointerup", up);
        });
        el.addEventListener("dblclick", () => {
          root.style.removeProperty(prop);
          store(key, null);
        });
      };
      drag($("dragV"), "--left-w", "pm_left_w", (ev) => {
        const r = document.querySelector(".split").getBoundingClientRect();
        const px = Math.min(Math.max(ev.clientX - r.left, 480), r.width - 420);
        return ((px / r.width) * 100).toFixed(2) + "%";
      });
      drag($("dragH"), "--code-h", "pm_code_h", (ev) => {
        const r = document.querySelector(".xray-pane").getBoundingClientRect();
        const px = Math.min(Math.max(ev.clientY - r.top - 42, 120), r.height - 42 - 140);
        return Math.round(px) + "px";
      });
    }

    function renderSql() {
      const ins = state.inspect;
      const tables = ins?.tables;
      $("cntSteps").textContent = String(tables?.steps?.length ?? 0);
      $("cntComps").textContent = String(tables?.compensations?.length ?? 0);
      $("cntFibers").textContent = String(tables?.fibers?.length ?? 0);
      $("cntTimers").textContent = String(tables?.timers?.length ?? 0);
      $("compilerPanel").hidden = state.activeTab !== "compiler";
      $("sqlBody").hidden = state.activeTab === "compiler";
      if (state.activeTab === "compiler") {
        requestCompilation();
        return;
      }

      if (state.activeTab === "log") {
        if (!state.logs.length) {
          $("sqlBody").innerHTML = '<div class="empty">No events yet.</div>';
          return;
        }
        $("sqlBody").innerHTML = '<div class="log-list">' + state.logs.map((l) =>
          '<div class="log-row"><span class="log-ts">' + l.ts + '</span><span class="log-msg" title="' + esc(l.msg) + '">' + esc(l.msg) + '</span><span class="log-ms">' +
            (l.ms != null ? '<span class="log-bar" style="width:' + Math.round(Math.max(2, Math.min(90, Math.log10(1 + Number(l.ms)) * 45))) + 'px"></span>' + Number(l.ms).toFixed(2) + ' ms' : '') +
          '</span></div>'
        ).join("") + '</div>';
        return;
      }

      if (state.activeTab === "api") {
        renderApi();
        return;
      }

      if (!ins) {
        $("sqlBody").innerHTML = '<div class="empty">Connecting to Cloudflare Durable Object…</div>';
        return;
      }

      if (state.activeTab === "frame") {
        const f = ins.frame;
        const chips = f.liveSlotKeys.length
          ? f.liveSlotKeys.map((k) => '<span class="slot-chip">' + esc(k) + '</span>').join("")
          : '<span style="margin-left:6px;color:var(--text-3);">pruned (0 live slots)</span>';
        $("sqlBody").innerHTML =
          '<div class="frame-grid">' +
            '<div class="frame-strip"><span>live slots:' + chips + '</span><span>slots_cde · ' + f.frameCdeBytes + ' B CBOR</span></div>' +
            '<pre class="json-pre">' + esc(JSON.stringify({ $pc: f.$pc, $loop: f.$loop, $rng: f.$rng, wait: f.waitLabel, slots: f.slots }, null, 2)) + '</pre>' +
            '<div class="hex-bar" title="' + esc(f.frameCdeHex) + '">hex: ' + esc(f.frameCdeHex || "(empty)") + '</div>' +
          '</div>';
        return;
      }

      const rows = tables?.[state.activeTab] || [];
      if (!rows.length) {
        $("sqlBody").innerHTML = '<div class="empty">0 rows in _premier_' + esc(state.activeTab) + '</div>';
        return;
      }
      const cols = Object.keys(rows[0]);
      $("sqlBody").innerHTML = '<table class="sql-table"><thead><tr>' +
        cols.map((c) => '<th>' + esc(c) + '</th>').join("") +
        '</tr></thead><tbody>' +
        rows.map((r) => '<tr>' + cols.map((c) => {
          const v = r[c];
          if (c === "status") return '<td>' + badge(v) + '</td>';
          const txt = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "null");
          return '<td title="' + esc(txt) + '">' + esc(txt.length > 72 ? txt.slice(0, 69) + "…" : txt) + '</td>';
        }).join("") + '</tr>').join("") +
        '</tbody></table>';
    }

    function renderTelemetry() {
      const snap = state.snapshot;
      const ins = state.inspect;
      document.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === state.mode));
      if (!snap || !ins) return;

      $("execIdLabel").textContent = snap.executionId;
      $("mPc").textContent = String(ins.frame.$pc);
      $("mBytes").textContent = ins.frame.frameCdeBytes + " B";
      const lat = state.lastLatencyMs ?? ins.alarmMetrics?.lastAlarmResumeMs ?? ins.inspectMs;
      $("mLatency").textContent = fmtMs(lat, state.lastEdgeRttMs);
      $("mWake").textContent = snap.wakeCount + " · 0 replayed";

      const st = snap.status === "RUNNING" && snap.waitKind ? "PARKED · " + snap.waitKind : snap.status;
      $("mStatus").textContent = st;
      $("mStatus").className = "stat-v " + (snap.status === "COMPLETED" ? "ok" : snap.status === "RUNNING" ? "accent" : "danger");
      const sqlMs = Number(ins.inspectMs) >= 0.05 ? Number(ins.inspectMs).toFixed(2) + " ms" : "<1 ms";
      $("doMeta").textContent = "isolate " + ins.isolate.id + " · DO #" + ins.isolate.requests + " (" + (ins.isolate.warm ? "warm" : "cold") + ") · sql inspect " + sqlMs;
    }

    function renderAll() {
      renderTelemetry();
      renderApp();
      renderCode();
      renderSql();
      renderHistory();
    }

    function setTab(tab) {
      state.activeTab = tab;
      document.querySelectorAll("#sqlTabs .tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
      renderSql();
    }

    function tickAlarm() {
      const wakeAt = state.snapshot?.wakeAtMs;
      if (!wakeAt) return;
      if (state.alarmWakeMs !== wakeAt) {
        state.alarmWakeMs = wakeAt;
        state.alarmStartMs = Date.now();
      }
      const total = Math.max(1000, wakeAt - state.alarmStartMs);
      const left = Math.max(0, wakeAt - Date.now());
      state.alarmPct = Math.min(100, Math.round(((total - left) / total) * 100));
      state.alarmText = left > 0 ? "wakes in " + (left / 1000).toFixed(1) + "s" : "firing DO alarm…";
      document.querySelectorAll("[data-countdown]").forEach(el => { el.textContent = state.alarmText; });
      const fill = $("alarmFill");
      if (fill) fill.style.width = state.alarmPct + "%";
    }

    async function pollRun() {
      if (!state.pollTimer || state.polling || state.busy) return;
      state.polling = true;
      const timer = state.pollTimer;
      const prev = state.snapshot;
      try {
        const data = await api(inspectUrl());
        // An action may have stopped this poll and reopened even the same execution.
        if (timer !== state.pollTimer || data.executionId !== state.executionId) return;
        const next = data.snapshot;
        state.pollFailures = 0;
        state.inspect = data.inspect;
        if (next.status === prev.status && next.wakeCount === prev.wakeCount && next.pc === prev.pc &&
            next.waitKind === prev.waitKind && next.wakeAtMs === prev.wakeAtMs) {
          renderTelemetry();
          return;
        }
        state.snapshot = next;
        if (next.wakeCount > prev.wakeCount) {
          const alarm = prev.waitKind !== "WaitEvent" || next.error?.code === "PREMIER_E_WAIT_TIMEOUT";
          state.lastLatencyMs = alarm ? data.inspect.alarmMetrics?.lastAlarmResumeMs : null;
          addLog(
            (alarm ? "DO alarm() woke the run" : "Updated in another session") + " → $pc=" + data.inspect.frame.$pc + " · " +
              (data.snapshot.status === "RUNNING" ? "parked again (" + data.snapshot.waitKind + ")" : data.snapshot.status) + " · 0 replayed",
            state.lastLatencyMs,
          );
        }
        watchRun();
        loadHistory();
        renderAll();
      } catch (err) {
        if (timer !== state.pollTimer) return;
        if (err.status !== 404 && ++state.pollFailures < 3) return;
        stopPolling();
        document.querySelectorAll("[data-countdown]").forEach(el => { el.textContent = "Updates paused"; });
        addLog("Updates paused. Click Inspect SQLite to retry. " + err.message);
        setTab("log");
      } finally {
        if (timer === state.pollTimer) state.polling = false;
      }
    }

    // Timer waits (sleep, retry backoff) poll fast and count down; event waits poll slowly so a shared link sees approvals made elsewhere.
    function watchRun() {
      stopPolling();
      state.pollFailures = 0;
      const snap = state.snapshot;
      if (!snap || snap.status !== "RUNNING") return;
      if (snap.waitKind === "WaitEvent" || !snap.wakeAtMs) {
        // wakeAtMs here is the manager's deadline, not a countdown.
        state.pollTimer = setInterval(pollRun, 2500);
      } else {
        tickAlarm();
        state.countdownTimer = setInterval(tickAlarm, 140);
        state.pollTimer = setInterval(pollRun, 320);
      }
    }

    function startCurrentMode() {
      const amount = state.mode === "approval" && $("amtInput");
      if (amount && !amount.reportValidity()) return;
      if (amount && amount.value) {
        return startRun("approval", { amountCents: Math.round(Number(amount.value) * 100) });
      }
      return startRun(state.mode);
    }

    function startRun(mode, overrides = {}) {
      return runAction(async () => {
        const body = startBody(mode, { ...state, ...overrides });
        const data = await api("/api/start", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...body, sessionId: state.sessionId }),
        });
        showRun(data);
        setTab("frame");
        if (state.mode === "approval") {
          addLog("Started approvalDemo (" + orderFor(state.amountCents).amount + ") → parked at $pc=" + data.inspect.frame.$pc + " (" + data.inspect.frame.frameCdeBytes + " B CBOR)", data.turnMs);
        } else if (state.mode === "sleep") {
          addLog("Started sleepDemo → scheduled real 3s Cloudflare DO alarm at $pc=" + data.inspect.frame.$pc, data.turnMs);
        } else {
          addLog("Started " + MODES[state.mode].wf + " → " + (data.snapshot.status === "RUNNING" ? "parked at $pc=" + data.inspect.frame.$pc + " (" + data.snapshot.waitKind + ")" : data.snapshot.status + " in one DO turn"), data.turnMs);
        }
      });
    }

    function sendDecision(approved) {
      if (!state.executionId || state.snapshot?.waitKind !== "WaitEvent") return;
      return runAction(async () => {
        const data = await api(approved == null ? "/api/cancel" : "/api/event", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: state.sessionId, executionId: state.executionId, approved }),
        });
        showRun(data);
        // A different tab may have made the decision before this request arrived.
        const snap = data.snapshot;
        if (snap.status === "COMPLETED") {
          addLog("Approved → resumed at $pc=" + data.inspect.frame.$pc + " → COMPLETED (0 replayed)", data.resumeMs);
        } else {
          setTab("compensations");
          addLog((snap.error?.message || snap.status) + " → " + snap.status, data.resumeMs);
        }
      });
    }

    document.querySelectorAll(".seg-btn").forEach((b) => b.addEventListener("click", () => startRun(b.dataset.mode)));
    $("btnCrash").addEventListener("click", crashIsolate);
    $("btnShare").addEventListener("click", async () => {
      updateUrl();
      try {
        await navigator.clipboard.writeText(location.href);
        $("btnShare").textContent = "Copied ✓";
      } catch {
        $("btnShare").textContent = "Copy failed";
      }
      setTimeout(() => { $("btnShare").textContent = "Share"; }, 1600);
    });
    $("btnHistory").addEventListener("click", loadHistory);
    $("btnReset").addEventListener("click", () => {
      if (state.models[state.mode]) state.models[state.mode].setValue(TEMPLATES[state.mode]);
      store("pm_edit_" + state.mode, null);
      renderCode();
    });
    $("historyList").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-run]");
      if (btn) openRun(btn.dataset.run);
    });
    $("sqlBody").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-copy]");
      if (!btn) return;
      try { await navigator.clipboard.writeText(btn.dataset.copy); btn.textContent = "copied ✓"; } catch { btn.textContent = "copy failed"; }
    });
    $("btnNewRun").addEventListener("click", startCurrentMode);
    $("btnRefresh").addEventListener("click", () => {
      const id = state.executionId || sharedRun;
      if (id) openRun(id);
    });
    $("sqlTabs").addEventListener("click", (e) => {
      const btn = e.target.closest(".tab");
      if (btn) setTab(btn.dataset.tab);
    });

    // A shared link reopens its run from SQLite; otherwise auto-start so visitors see a real parked DO right away.
    const sharedRun = params.get("run");
    if (sharedRun !== null) {
      openRun(sharedRun);
    } else {
      startCurrentMode();
    }
    initResize();
    loadEditor();
  </script>
</body>
</html>`;
}
