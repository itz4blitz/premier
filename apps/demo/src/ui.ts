// SPDX-License-Identifier: MIT OR Apache-2.0
// Full-viewport (100dvh, zero-scroll) realistic app + live Cloudflare DO X-Ray workbench for demo.premier.dev.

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

export function renderDemoHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>premier — Live Durable Object Demo</title>
  <meta name="description" content="Interactive refund approval and scheduled alarm demo running live on a Cloudflare SQLite Durable Object with real-time checkpoint inspection." />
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
      grid-template-rows: 48px minmax(0, 1fr) 26px;
      height: 100dvh;
      width: 100vw;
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
      grid-template-columns: minmax(430px, 46%) minmax(0, 1fr);
      min-height: 0;
      overflow: hidden;
    }

    /* LEFT: Realistic Product App */
    .app-pane {
      display: grid;
      grid-template-rows: 42px minmax(0, 1fr);
      border-right: 1px solid var(--border);
      background: #0a0a0e;
      min-height: 0;
      overflow: hidden;
    }

    .pane-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 16px;
      background: var(--bg-bar);
      border-bottom: 1px solid var(--border);
      gap: 10px;
    }

    .seg {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding: 2px;
      border-radius: 7px;
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid var(--border);
    }

    .seg-btn {
      font-family: var(--sans);
      font-size: 12px;
      font-weight: 500;
      color: var(--text-2);
      background: transparent;
      border: 0;
      border-radius: 5px;
      padding: 4px 10px;
      cursor: pointer;
      transition: all 0.12s;
      white-space: nowrap;
    }
    .seg-btn:hover { color: var(--text); }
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
      grid-template-rows: 42px auto minmax(0, 1fr);
      min-height: 0;
      overflow: hidden;
      background: var(--bg-pane);
    }

    .telemetry {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 14px;
      background: var(--bg-bar);
      border-bottom: 1px solid var(--border);
      gap: 10px;
      overflow: hidden;
    }

    .tel-group {
      display: flex;
      align-items: center;
      gap: 0;
      min-width: 0;
    }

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
      max-height: 48vh;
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
      align-items: center;
      justify-content: space-between;
      height: 32px;
      padding: 0 14px;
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
      align-items: center;
      gap: 2px;
      height: 34px;
      padding: 0 10px;
      background: var(--bg-bar);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
      overflow-x: auto;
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
    .log-ms { color: var(--ok); }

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
      align-items: center;
      justify-content: space-between;
      padding: 0 14px;
      background: #0b0b10;
      border-top: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 10.5px;
      color: var(--text-3);
    }

    .status-group { display: flex; align-items: center; gap: 12px; }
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
      .shell { height: auto; min-height: 100dvh; grid-template-rows: auto auto 28px; overflow: visible; }
      .split { grid-template-columns: 1fr; }
      .app-pane { border-right: 0; border-bottom: 1px solid var(--border); }
      .xray-pane { grid-template-rows: auto 280px 260px; }
      .top-right a { display: none; }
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
            <button class="seg-btn active" id="modeApproval" type="button" aria-label="Start Approval Workflow">Refund Approval</button>
            <button class="seg-btn" id="modeSleep" type="button" aria-label="Start 3s Real Alarm Workflow">3s Edge Alarm</button>
          </div>
          <button class="btn" id="btnNewRun" type="button" style="height:26px;padding:0 10px;font-size:11.5px;">↻ New Run</button>
        </div>
        <div class="app-body" id="appBody"></div>
      </section>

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
            <span id="execIdLabel" style="color:var(--text-3);">connecting to DO…</span>
          </div>
          <div class="code-scroll" id="codeView"></div>
        </div>

        <div class="sql-pane">
          <div class="tabs" id="sqlTabs">
            <button class="tab active" data-tab="frame" type="button">Checkpoint Frame</button>
            <button class="tab" data-tab="steps" type="button">_premier_steps <span class="tab-cnt" id="cntSteps">0</span></button>
            <button class="tab" data-tab="compensations" type="button">_premier_compensations <span class="tab-cnt" id="cntComps">0</span></button>
            <button class="tab" data-tab="fibers" type="button">_premier_fibers <span class="tab-cnt" id="cntFibers">0</span></button>
            <button class="tab" data-tab="timers" type="button">_premier_timers <span class="tab-cnt" id="cntTimers">0</span></button>
            <button class="tab" data-tab="log" type="button">Trace <span class="tab-cnt" id="cntLog">0</span></button>
          </div>
          <div class="sql-body" id="sqlBody"></div>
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

    const SOURCES = {
      approval: {
        file: "src/approval.cell.ts — compiled to switch($f.$pc)",
        lines: [
          { t: 'export const approvalDemo = premier.durable({ name: "approval-demo" }, async (ctx, input) => {' },
          { t: '  const paymentKey = ctx.secret("DEMO_PAYMENT_KEY");' },
          { t: '  const hold = await ctx.step("hold-funds", {', cp: "hold-funds" },
          { t: '    run: ({ secret }) => stripe.hold(secret(paymentKey), input.orderId, input.amountCents),' },
          { t: '    compensate: (h, { secret }) => stripe.release(secret(paymentKey), h.holdId),', comp: "hold-funds" },
          { t: '  });' },
          { t: '  const risk = await ctx.step("risk-check", {', cp: "risk-check" },
          { t: '    run: () => riskEngine.score(input.orderId, input.amountCents),' },
          { t: '    compensate: (r) => riskEngine.voidLock(r.checkId),', comp: "risk-check" },
          { t: '  });' },
          { t: '  const decision = await ctx.waitEvent("manager-approval", "manager-approval", { timeout: "1h" });', cp: "manager-approval", wait: true },
          { t: '  if (!decision.approved) throw new Error("Manager declined approval");' },
          { t: '  const capture = await ctx.step("capture-funds", ({ secret }) => stripe.capture(secret(paymentKey), hold.holdId));', cp: "capture-funds" },
          { t: '  return { status: "captured", holdId: hold.holdId, captureId: capture.captureId };', ret: true },
          { t: '});' },
        ],
      },
      sleep: {
        file: "src/alarm.cell.ts — real Cloudflare DO alarm()",
        lines: [
          { t: 'export const sleepDemo = premier.durable({ name: "sleep-demo" }, async (ctx, input) => {' },
          { t: '  const started = await ctx.step("prepare-alarm-job", () => ({', cp: "prepare-alarm-job" },
          { t: '    jobId: \`job_\${ctx.uuid().slice(0, 8)}\`, preparedAtMs: Date.now(),' },
          { t: '  }));' },
          { t: '  // Zero idle compute: frame written to SQLite, real Cloudflare DO alarm set for +3s' },
          { t: '  await ctx.sleep("edge-alarm", "3s");', cp: "edge-alarm", wait: true },
          { t: '  const finished = await ctx.step("finalize-alarm-job", () => ({', cp: "finalize-alarm-job" },
          { t: '    jobId: started.jobId, elapsedMs: Date.now() - started.preparedAtMs,' },
          { t: '  }));' },
          { t: '  return { status: "completed", jobId: started.jobId, elapsedMs: finished.elapsedMs };', ret: true },
          { t: '});' },
        ],
      },
    };

    const sessionKey = "premier_demo_session_v3";
    let sessionId = sessionStorage.getItem(sessionKey);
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
    };

    const $ = (id) => document.getElementById(id);
    $("sessionLabel").textContent = "demo:" + sessionId;

    function esc(s) {
      return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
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
      state.alarmText = "";
    }

    async function api(path, opts) {
      const t0 = performance.now();
      const res = await fetch(path, opts);
      const data = await res.json();
      state.lastEdgeRttMs = performance.now() - t0;
      if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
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
        const order = ORDERS[state.amountCents] || ORDERS[49000];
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
        ).join("");

        let approvalBody = '<div class="tl-desc">Waiting for preceding steps…</div>';
        if (waitingApproval) {
          approvalBody =
            '<div class="prompt-box">' +
              '<div class="prompt-title"><span>Manager Approval Required</span><span style="font-family:var(--mono);font-size:10.5px;color:#c4b5fd;">PARKED IN SQLITE</span></div>' +
              '<div class="prompt-copy">' + esc(order.customer) + ' requested a <strong>' + esc(order.amount) + '</strong> refund on <code>' + esc(order.id) + '</code> (“' + esc(order.reason) + '”). The workflow is suspended at <code>$pc=' + ins.frame.$pc + '</code> — zero CPU running.</div>' +
              '<div class="prompt-actions">' +
                '<button class="btn btn-primary" id="btnApprove" type="button"' + (state.busy ? ' disabled' : '') + '>Approve ' + esc(order.amount) + '</button>' +
                '<button class="btn btn-danger" id="btnDecline" type="button"' + (state.busy ? ' disabled' : '') + '>Decline &amp; Roll Back</button>' +
                '<button class="btn btn-link" id="btnCancel" type="button"' + (state.busy ? ' disabled' : '') + '>Cancel</button>' +
              '</div>' +
            '</div>';
        } else if (snap?.status === "COMPLETED") {
          approvalBody = '<div class="tl-desc">Approved by reviewer. Workflow woke directly at <code>$pc=' + ins.frame.$pc + '</code> with <strong>0 replayed steps</strong>.</div>';
        } else if (failedOrCancelled) {
          approvalBody = '<div class="tl-desc" style="color:#fda4af;">' + (snap.status === "CANCELLED" ? "Request cancelled." : "Manager declined.") + ' Premier automatically ran registered compensations in reverse (LIFO) order.</div>';
        }

        let outcomeHtml = "";
        if (snap?.status === "COMPLETED") {
          outcomeHtml =
            '<div class="outcome-banner ok">' +
              '<div><div class="outcome-title">Refund captured — ' + esc(order.amount) + ' settled</div>' +
              '<div class="outcome-sub">Resumed in ' + esc(fmtMs(state.lastLatencyMs, state.lastEdgeRttMs)) + ' · wakeCount=' + snap.wakeCount + ' · 0 steps replayed</div></div>' +
              '<button class="btn btn-primary" id="btnAgain" type="button">Run Another</button>' +
            '</div>';
        } else if (failedOrCancelled) {
          outcomeHtml =
            '<div class="outcome-banner unwound">' +
              '<div><div class="outcome-title">Automatic LIFO rollback complete</div>' +
              '<div class="outcome-sub">1. risk-lock voided → 2. Stripe hold released · ' + esc(fmtMs(state.lastLatencyMs, state.lastEdgeRttMs)) + '</div></div>' +
              '<button class="btn" id="btnAgain" type="button">Try Again</button>' +
            '</div>';
        } else if (waitingApproval && ins) {
          outcomeHtml =
            '<div class="proof-box">' +
              '<strong>Live Cloudflare DO checkpoint proof:</strong> All ' + ins.frame.liveSlotKeys.length + ' live variables (<code>' + ins.frame.frameCdeBytes + ' B</code> CBOR) are committed in SQLite at <code>$pc=' + ins.frame.$pc + '</code>. ' +
              'Notice <code>paymentKey</code> stores only <code>tag 40965</code> (the secret name, never the raw Stripe key). Clicking <strong>Approve</strong> wakes straight at line 12 with <strong>0 replayed steps</strong>; clicking <strong>Decline</strong> runs registered compensations in strict reverse (LIFO) order.' +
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
          b.addEventListener("click", () => {
            state.amountCents = Number(b.dataset.cents);
            startCurrentMode();
          });
        });
        const btnApprove = $("btnApprove");
        const btnDecline = $("btnDecline");
        const btnCancel = $("btnCancel");
        const btnAgain = $("btnAgain");
        if (btnApprove) btnApprove.addEventListener("click", () => sendDecision(true));
        if (btnDecline) btnDecline.addEventListener("click", () => sendDecision(false));
        if (btnCancel) btnCancel.addEventListener("click", cancelWorkflow);
        if (btnAgain) btnAgain.addEventListener("click", startCurrentMode);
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
              '<div class="tl-head"><span class="tl-title">Cloudflare Durable Object Alarm (3s)</span><span class="tl-meta">' + (sleeping ? esc(state.alarmText || 'SLEEPING') : completed ? 'ALARM FIRED' : 'WAITING') + '</span></div>' +
              (sleeping
                ? '<div class="prompt-box">' +
                    '<div class="prompt-title"><span>Sleeping at $pc=' + ins.frame.$pc + '</span><span style="font-family:var(--mono);font-size:11px;color:#c4b5fd;">' + esc(state.alarmText || '3.0s') + '</span></div>' +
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

    function renderCode() {
      const spec = SOURCES[state.mode];
      const snap = state.snapshot;
      const ins = state.inspect;
      const stepMap = new Map((ins?.tables?.steps || []).map((r) => [stepLabelOf(r), r.status]));
      const compMap = new Map((ins?.tables?.compensations || []).map((r) => [compLabelOf(r), r.status]));

      $("codeTitle").textContent = spec.file;
      $("codeView").innerHTML = spec.lines.map((line, i) => {
        let cls = "code-line";
        let gutter = "";
        let tag = "";

        if (snap && ins) {
          if (line.wait && snap.status === "RUNNING" && ins.frame.waitLabel === line.cp) {
            cls += " st-parked";
            gutter = "▶";
            tag = '<span class="line-tag parked">PARKED · $pc=' + ins.frame.$pc + ' · ' + ins.frame.frameCdeBytes + ' B SQLite</span>';
          } else if (line.comp && compMap.get(line.comp) === "EXECUTED") {
            cls += " st-unwound";
            gutter = "↩";
            tag = '<span class="line-tag unwound">LIFO EXECUTED</span>';
          } else if (line.cp && stepMap.get(line.cp) === "COMPLETED") {
            cls += " st-done";
            gutter = "✓";
            tag = '<span class="line-tag done">COMMITTED</span>';
          } else if (line.ret && snap.status === "COMPLETED") {
            cls += " st-done";
            gutter = "✓";
            tag = '<span class="line-tag done">RETURNED</span>';
          }
        }

        return '<div class="' + cls + '">' +
          '<span class="gutter">' + gutter + '</span>' +
          '<span class="ln">' + (i + 1) + '</span>' +
          '<span class="src"><span>' + highlight(line.t) + '</span>' + tag + '</span>' +
          '</div>';
      }).join("");
    }

    function renderSql() {
      const ins = state.inspect;
      const tables = ins?.tables;
      $("cntSteps").textContent = String(tables?.steps?.length ?? 0);
      $("cntComps").textContent = String(tables?.compensations?.length ?? 0);
      $("cntFibers").textContent = String(tables?.fibers?.length ?? 0);
      $("cntTimers").textContent = String(tables?.timers?.length ?? 0);

      if (state.activeTab === "log") {
        if (!state.logs.length) {
          $("sqlBody").innerHTML = '<div class="empty">No events yet.</div>';
          return;
        }
        $("sqlBody").innerHTML = '<div class="log-list">' + state.logs.map((l) =>
          '<div class="log-row"><span class="log-ts">' + l.ts + '</span><span class="log-msg">' + esc(l.msg) + '</span><span class="log-ms">' + (l.ms != null ? Number(l.ms).toFixed(2) + ' ms' : '') + '</span></div>'
        ).join("") + '</div>';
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
      const badge = (v) => {
        const s = String(v);
        if (s === "COMPLETED") return '<span class="badge b-ok">' + esc(s) + '</span>';
        if (s === "WAITING" || s === "RUNNING") return '<span class="badge b-wait">' + esc(s) + '</span>';
        if (s === "EXECUTED" || s === "FAILED" || s === "CANCELLED") return '<span class="badge b-danger">' + esc(s) + '</span>';
        if (s === "PENDING") return '<span class="badge b-warn">' + esc(s) + '</span>';
        return esc(s);
      };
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
      $("modeApproval").classList.toggle("active", state.mode === "approval");
      $("modeSleep").classList.toggle("active", state.mode === "sleep");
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
      $("doMeta").textContent = "DO #" + ins.isolate.requests + " (" + (ins.isolate.warm ? "warm" : "cold") + ") · sql inspect " + sqlMs;
    }

    function renderAll() {
      renderTelemetry();
      renderApp();
      renderCode();
      renderSql();
    }

    function setTab(tab) {
      state.activeTab = tab;
      document.querySelectorAll("#sqlTabs .tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
      renderSql();
    }

    function watchAlarm(wakeAtMs) {
      stopPolling();
      state.alarmStartMs = Date.now();
      state.alarmWakeMs = wakeAtMs;
      const total = Math.max(1000, wakeAtMs - state.alarmStartMs);
      const tick = () => {
        const left = Math.max(0, wakeAtMs - Date.now());
        state.alarmPct = Math.min(100, Math.round(((total - left) / total) * 100));
        state.alarmText = left > 0 ? "wakes in " + (left / 1000).toFixed(1) + "s" : "firing DO alarm…";
        const fill = $("alarmFill");
        if (fill) fill.style.width = state.alarmPct + "%";
        renderApp();
      };
      tick();
      state.countdownTimer = setInterval(tick, 140);
      state.pollTimer = setInterval(async () => {
        if (!state.executionId) return;
        try {
          const data = await api("/api/inspect?sessionId=" + encodeURIComponent(state.sessionId) + "&executionId=" + encodeURIComponent(state.executionId));
          state.snapshot = data.snapshot;
          state.inspect = data.inspect;
          if (data.snapshot && data.snapshot.status !== "RUNNING") {
            stopPolling();
            state.lastLatencyMs = data.inspect?.alarmMetrics?.lastAlarmResumeMs ?? data.inspect?.inspectMs;
            addLog("Cloudflare DO alarm() fired → resumed at $pc=" + data.inspect.frame.$pc + " → COMPLETED", state.lastLatencyMs);
          }
          renderAll();
        } catch (err) {
          stopPolling();
          addLog("Poll error: " + err.message);
        }
      }, 320);
    }

    async function startCurrentMode() {
      if (state.busy) return;
      stopPolling();
      state.busy = true;
      renderAll();
      try {
        const body = state.mode === "approval"
          ? { kind: "approval", sessionId: state.sessionId, amountCents: state.amountCents }
          : { kind: "sleep", sessionId: state.sessionId };
        const data = await api("/api/start", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        state.executionId = data.executionId;
        state.snapshot = data.snapshot;
        state.inspect = data.inspect;
        state.lastLatencyMs = data.turnMs;
        setTab("frame");
        if (state.mode === "approval") {
          addLog("Started approvalDemo (" + (ORDERS[state.amountCents]?.amount || "$490") + ") → parked at $pc=" + data.inspect.frame.$pc + " (" + data.inspect.frame.frameCdeBytes + " B CBOR)", data.turnMs);
        } else {
          addLog("Started sleepDemo → scheduled real 3s Cloudflare DO alarm at $pc=" + data.inspect.frame.$pc, data.turnMs);
          watchAlarm(data.snapshot.wakeAtMs);
        }
      } catch (err) {
        addLog("Error: " + err.message);
      } finally {
        state.busy = false;
        renderAll();
      }
    }

    async function sendDecision(approved) {
      if (!state.executionId || state.busy) return;
      state.busy = true;
      renderApp();
      try {
        const data = await api("/api/event", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: state.sessionId, executionId: state.executionId, approved }),
        });
        state.snapshot = data.snapshot;
        state.inspect = data.inspect;
        state.lastLatencyMs = data.resumeMs;
        if (!approved) setTab("compensations");
        addLog(
          approved
            ? "Approved → resumed at $pc=" + data.inspect.frame.$pc + " → COMPLETED (0 replayed)"
            : "Declined → LIFO rollback ran compensate:risk-check then compensate:hold-funds",
          data.resumeMs,
        );
      } catch (err) {
        addLog("Error: " + err.message);
      } finally {
        state.busy = false;
        renderAll();
      }
    }

    async function cancelWorkflow() {
      if (!state.executionId || state.busy) return;
      stopPolling();
      state.busy = true;
      renderApp();
      try {
        const data = await api("/api/cancel", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: state.sessionId, executionId: state.executionId }),
        });
        state.snapshot = data.snapshot;
        state.inspect = data.inspect;
        state.lastLatencyMs = data.resumeMs;
        setTab("compensations");
        addLog("Cancelled → unwound pending compensations in LIFO order", data.resumeMs);
      } catch (err) {
        addLog("Error: " + err.message);
      } finally {
        state.busy = false;
        renderAll();
      }
    }

    $("modeApproval").addEventListener("click", () => {
      state.mode = "approval";
      startCurrentMode();
    });
    $("modeSleep").addEventListener("click", () => {
      state.mode = "sleep";
      startCurrentMode();
    });
    $("btnNewRun").addEventListener("click", startCurrentMode);
    $("btnRefresh").addEventListener("click", async () => {
      try {
        const q = "?sessionId=" + encodeURIComponent(state.sessionId) + (state.executionId ? "&executionId=" + encodeURIComponent(state.executionId) : "");
        const data = await api("/api/inspect" + q);
        if (data.executionId) state.executionId = data.executionId;
        state.snapshot = data.snapshot;
        state.inspect = data.inspect;
        addLog("Inspected DO SQLite (" + data.inspect.tables.steps.length + " steps, " + data.inspect.tables.compensations.length + " compensations)", data.inspect.inspectMs);
        renderAll();
      } catch (err) {
        addLog("Inspect: " + err.message);
      }
    });
    $("sqlTabs").addEventListener("click", (e) => {
      const btn = e.target.closest(".tab");
      if (btn) setTab(btn.dataset.tab);
    });

    // Auto-start a live workflow immediately on page load so visitors see a real parked DO right away.
    startCurrentMode();
  </script>
</body>
</html>`;
}
