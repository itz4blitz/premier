// SPDX-License-Identifier: MIT OR Apache-2.0
// Self-contained dark editorial interactive web UI for demo.premier.dev.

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
  <path d="M 94 37.7 L 94 69.8 L 64 87.1 L 55.5 82.2 L 55.5 63.7 L 64 68.6 L 78 60.5 L 78 47.0 Z" stroke="url(#p-prism-rim)" stroke-width="1.8" stroke-linejoin="miter" />
  <path d="M 93 38.4 L 78.4 46.9 L 78.4 60.7 L 64 69 L 56.2 64.5" stroke="#E0E7FF" stroke-opacity="0.7" stroke-width="1" stroke-linejoin="miter" />
</svg>`;

export function renderDemoHtml(): string {
  return `<!doctype html>
<html lang="en" class="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Premier Live Demo — Replay-Free Durable Objects</title>
  <meta name="description" content="Interactive Cloudflare SQLite Durable Object demo running compiled @premierdev/core + @premierdev/runtime workflows with live SQLite checkpoint inspection." />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
  <style>
    :root {
      --bg: #09090b;
      --surface: #101014;
      --surface-2: #16161c;
      --surface-3: #1c1c24;
      --border: rgba(255, 255, 255, 0.08);
      --border-strong: rgba(255, 255, 255, 0.14);
      --text: #fafafa;
      --text-2: #e4e4e7;
      --muted: #a1a1aa;
      --dim: #71717a;
      --accent: #7c6bff;
      --accent-hi: #c4b5fd;
      --accent-lo: rgba(124, 107, 255, 0.14);
      --emerald: #34d399;
      --amber: #fbbf24;
      --rose: #fb7185;
      --sky: #38bdf8;
      --font: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      --mono: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
    }

    * { box-sizing: border-box; }

    html, body {
      margin: 0;
      padding: 0;
      background:
        radial-gradient(900px 460px at 18% -8%, rgba(124, 107, 255, 0.13), transparent 62%),
        radial-gradient(640px 380px at 88% 0%, rgba(124, 107, 255, 0.07), transparent 60%),
        var(--bg);
      color: var(--text);
      font-family: var(--font);
      -webkit-font-smoothing: antialiased;
      min-height: 100vh;
    }

    a { color: inherit; text-decoration: none; }

    .wrap {
      max-width: 1200px;
      margin: 0 auto;
      padding: 1.5rem 1.5rem 4rem;
    }

    /* Header */
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      padding-bottom: 1.25rem;
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 0.75rem;
    }

    .brand-badge {
      width: 44px;
      height: 44px;
      padding: 7px;
      border-radius: 11px;
      display: grid;
      place-items: center;
      background: linear-gradient(180deg, rgba(255, 255, 255, 0.07), rgba(124, 107, 255, 0.15));
      border: 1px solid rgba(167, 139, 250, 0.28);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
      flex-shrink: 0;
    }

    .brand-badge svg {
      width: 100%;
      height: 100%;
      display: block;
    }

    .brand-title {
      display: flex;
      align-items: center;
      gap: 0.6rem;
      font-size: 1.25rem;
      font-weight: 600;
      letter-spacing: -0.03em;
    }

    .pill {
      font-family: var(--mono);
      font-size: 0.68rem;
      font-weight: 500;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      padding: 0.22rem 0.55rem;
      border-radius: 999px;
      border: 1px solid rgba(124, 107, 255, 0.36);
      background: rgba(124, 107, 255, 0.14);
      color: var(--accent-hi);
    }

    .topbar-right {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      flex-wrap: wrap;
    }

    .session-chip {
      font-family: var(--mono);
      font-size: 0.76rem;
      color: var(--muted);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.42rem 0.7rem;
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
    }

    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--emerald);
      box-shadow: 0 0 8px rgba(52, 211, 153, 0.7);
    }

    .nav-link {
      font-size: 0.84rem;
      color: var(--muted);
      padding: 0.42rem 0.75rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      transition: color 0.15s, border-color 0.15s, background 0.15s;
    }

    .nav-link:hover {
      color: var(--text);
      border-color: var(--border-strong);
      background: rgba(255, 255, 255, 0.03);
    }

    /* Hero */
    .hero {
      padding: 2rem 0 1.5rem;
      display: flex;
      align-items: flex-end;
      justify-content: space-between;
      gap: 1.5rem;
      flex-wrap: wrap;
    }

    .hero h1 {
      margin: 0;
      font-size: clamp(1.7rem, 3vw, 2.35rem);
      font-weight: 600;
      letter-spacing: -0.035em;
      line-height: 1.12;
    }

    .hero h1 span {
      color: var(--accent-hi);
    }

    .hero p {
      margin: 0.65rem 0 0;
      max-width: 62ch;
      color: var(--muted);
      font-size: 0.95rem;
      line-height: 1.55;
    }

    /* Control Deck */
    .deck {
      display: grid;
      grid-template-columns: 1.35fr 1fr;
      gap: 1rem;
      margin-bottom: 1rem;
    }

    @media (max-width: 860px) {
      .deck { grid-template-columns: 1fr; }
    }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 1.15rem 1.25rem;
    }

    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      margin-bottom: 0.65rem;
    }

    .card-title {
      font-size: 0.92rem;
      font-weight: 600;
      letter-spacing: -0.01em;
      display: flex;
      align-items: center;
      gap: 0.5rem;
    }

    .card-sub {
      margin: 0 0 1rem;
      font-size: 0.82rem;
      color: var(--muted);
      line-height: 1.48;
    }

    .mono-tag {
      font-family: var(--mono);
      font-size: 0.72rem;
      color: var(--dim);
      background: var(--surface-2);
      border: 1px solid var(--border);
      padding: 0.16rem 0.48rem;
      border-radius: 6px;
    }

    .row {
      display: flex;
      align-items: center;
      gap: 0.55rem;
      flex-wrap: wrap;
    }

    .amount-input {
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      color: var(--text);
      font-family: var(--mono);
      font-size: 0.82rem;
      padding: 0.52rem 0.7rem;
      border-radius: 9px;
      width: 138px;
      outline: none;
    }

    .amount-input:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 2px rgba(124, 107, 255, 0.22);
    }

    button {
      font-family: var(--font);
      font-size: 0.82rem;
      font-weight: 500;
      border-radius: 9px;
      padding: 0.55rem 0.92rem;
      border: 1px solid var(--border-strong);
      background: var(--surface-2);
      color: var(--text);
      cursor: pointer;
      transition: transform 0.08s ease, background 0.15s, border-color 0.15s, opacity 0.15s;
      display: inline-flex;
      align-items: center;
      gap: 0.42rem;
    }

    button:hover:not(:disabled) {
      background: var(--surface-3);
      border-color: rgba(255, 255, 255, 0.24);
    }

    button:active:not(:disabled) { transform: translateY(1px); }

    button:disabled {
      opacity: 0.38;
      cursor: not-allowed;
    }

    .btn-primary {
      background: var(--accent);
      border-color: rgba(196, 181, 253, 0.45);
      color: #ffffff;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22);
    }

    .btn-primary:hover:not(:disabled) {
      background: #6c59f5;
      border-color: var(--accent-hi);
    }

    .btn-approve {
      background: rgba(52, 211, 153, 0.14);
      border-color: rgba(52, 211, 153, 0.38);
      color: #a7f3d0;
    }
    .btn-approve:hover:not(:disabled) { background: rgba(52, 211, 153, 0.22); }

    .btn-decline {
      background: rgba(251, 113, 133, 0.14);
      border-color: rgba(251, 113, 133, 0.38);
      color: #fecdd3;
    }
    .btn-decline:hover:not(:disabled) { background: rgba(251, 113, 133, 0.22); }

    .btn-cancel {
      background: rgba(251, 191, 36, 0.12);
      border-color: rgba(251, 191, 36, 0.34);
      color: #fde68a;
    }
    .btn-cancel:hover:not(:disabled) { background: rgba(251, 191, 36, 0.2); }

    .divider {
      height: 1px;
      background: var(--border);
      margin: 0.85rem 0;
    }

    /* Telemetry Strip */
    .metrics {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 0.85rem;
      margin-bottom: 1rem;
    }

    @media (max-width: 900px) {
      .metrics { grid-template-columns: repeat(2, 1fr); }
    }

    .metric {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 0.9rem 1rem;
    }

    .metric-label {
      font-family: var(--mono);
      font-size: 0.7rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--dim);
      margin-bottom: 0.38rem;
    }

    .metric-val {
      font-family: var(--mono);
      font-size: 1.32rem;
      font-weight: 600;
      letter-spacing: -0.02em;
      color: var(--text);
    }

    .metric-sub {
      margin-top: 0.28rem;
      font-family: var(--mono);
      font-size: 0.73rem;
      color: var(--muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .status-COMPLETED { color: var(--emerald); }
    .status-RUNNING { color: var(--amber); }
    .status-FAILED { color: var(--rose); }
    .status-CANCELLED { color: var(--muted); }

    /* Pipeline bar */
    .pipeline {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      overflow-x: auto;
      padding: 0.35rem 0;
    }

    .cp {
      flex: 1 0 150px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 0.65rem 0.8rem;
      font-family: var(--mono);
      transition: border-color 0.2s, background 0.2s;
    }

    .cp.done {
      border-color: rgba(52, 211, 153, 0.35);
      background: rgba(52, 211, 153, 0.07);
    }

    .cp.parked {
      border-color: rgba(124, 107, 255, 0.65);
      background: rgba(124, 107, 255, 0.14);
      box-shadow: 0 0 0 1px rgba(124, 107, 255, 0.25);
    }

    .cp.rolled-back {
      border-color: rgba(251, 113, 133, 0.45);
      background: rgba(251, 113, 133, 0.08);
    }

    .cp-top {
      display: flex;
      justify-content: space-between;
      font-size: 0.68rem;
      color: var(--dim);
      margin-bottom: 0.22rem;
    }

    .cp-name {
      font-size: 0.8rem;
      font-weight: 600;
      color: var(--text);
    }

    .cp-arrow {
      color: var(--dim);
      font-family: var(--mono);
      font-size: 0.85rem;
      flex: 0 0 auto;
    }

    /* Main Inspector Grid */
    .grid-2 {
      display: grid;
      grid-template-columns: 1fr 1.25fr;
      gap: 1rem;
      margin-top: 1rem;
    }

    @media (max-width: 960px) {
      .grid-2 { grid-template-columns: 1fr; }
    }

    .slot-pills {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
      margin-bottom: 0.75rem;
    }

    .slot-pill {
      font-family: var(--mono);
      font-size: 0.72rem;
      padding: 0.2rem 0.52rem;
      border-radius: 6px;
      background: rgba(124, 107, 255, 0.14);
      border: 1px solid rgba(124, 107, 255, 0.3);
      color: var(--accent-hi);
    }

    pre {
      margin: 0;
      background: #0b0b0e;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 0.85rem;
      font-family: var(--mono);
      font-size: 0.74rem;
      line-height: 1.5;
      color: var(--text-2);
      overflow-x: auto;
      max-height: 320px;
    }

    .tabs {
      display: flex;
      gap: 0.35rem;
      flex-wrap: wrap;
      margin-bottom: 0.8rem;
    }

    .tab {
      font-family: var(--mono);
      font-size: 0.72rem;
      padding: 0.36rem 0.65rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--muted);
    }

    .tab.active {
      background: rgba(124, 107, 255, 0.18);
      border-color: rgba(124, 107, 255, 0.45);
      color: var(--accent-hi);
    }

    .tbl-wrap {
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: #0b0b0e;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-family: var(--mono);
      font-size: 0.73rem;
    }

    th, td {
      text-align: left;
      padding: 0.55rem 0.72rem;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }

    th {
      color: var(--dim);
      font-weight: 500;
      background: rgba(255, 255, 255, 0.02);
      white-space: nowrap;
    }

    tr:last-child td { border-bottom: none; }

    .badge {
      display: inline-block;
      padding: 0.12rem 0.45rem;
      border-radius: 999px;
      font-size: 0.68rem;
      font-weight: 500;
      border: 1px solid var(--border);
    }

    .badge-ok { color: #a7f3d0; background: rgba(52, 211, 153, 0.14); border-color: rgba(52, 211, 153, 0.3); }
    .badge-wait { color: #fde68a; background: rgba(251, 191, 36, 0.14); border-color: rgba(251, 191, 36, 0.3); }
    .badge-comp { color: #fecdd3; background: rgba(251, 113, 133, 0.15); border-color: rgba(251, 113, 133, 0.35); }
    .badge-pend { color: var(--accent-hi); background: rgba(124, 107, 255, 0.15); border-color: rgba(124, 107, 255, 0.35); }

    .log-list {
      display: flex;
      flex-direction: column;
      gap: 0.42rem;
      max-height: 220px;
      overflow-y: auto;
      font-family: var(--mono);
      font-size: 0.74rem;
    }

    .log-item {
      display: flex;
      gap: 0.65rem;
      padding: 0.45rem 0.65rem;
      background: #0b0b0e;
      border: 1px solid var(--border);
      border-radius: 8px;
      color: var(--text-2);
    }

    .log-ts { color: var(--dim); flex-shrink: 0; }
    .log-ms { color: var(--accent-hi); margin-left: auto; flex-shrink: 0; }

    .empty {
      padding: 1.4rem;
      text-align: center;
      color: var(--dim);
      font-family: var(--mono);
      font-size: 0.78rem;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="topbar">
      <div class="brand">
        <div class="brand-badge">${PREMIER_MARK_SVG}</div>
        <div>
          <div class="brand-title">
            <span>Premier</span>
            <span class="pill">Live SQLite DO</span>
          </div>
        </div>
      </div>
      <div class="topbar-right">
        <span class="session-chip"><span class="dot"></span><span id="sessionLabel">demo:…</span></span>
        <button id="btnRefresh" type="button">Inspect SQLite</button>
        <a class="nav-link" href="https://premier.dev" target="_blank" rel="noreferrer">premier.dev ↗</a>
      </div>
    </header>

    <section class="hero">
      <div>
        <h1>Replay-free workflows on <span>Cloudflare Durable Objects</span>.</h1>
        <p>
          Every button below drives a real compiled <code>switch($f.$pc)</code> state machine backed by
          <code>ctx.storage.sql</code>. Pause on an event, unwind a LIFO saga rollback, or hibernate on a real
          3-second DO Alarm—then inspect the exact SQLite rows and CDE frame bytes.
        </p>
      </div>
    </section>

    <section class="deck">
      <div class="card">
        <div class="card-head">
          <div class="card-title">1. Payment Approval &amp; LIFO Saga Rollback</div>
          <span class="mono-tag">approvalDemo</span>
        </div>
        <p class="card-sub">
          Runs <code>hold-funds</code> (with <code>compensate</code>) + <code>risk-check</code> (with <code>compensate</code>),
          then parks at <code>waitEvent("manager-approval", { timeout: "1h" })</code> with zero replay on resume.
        </p>
        <div class="row">
          <label class="mono-tag" for="amountSelect">Amount</label>
          <select id="amountSelect" class="amount-input">
            <option value="14900">$149.00 (Low)</option>
            <option value="49000" selected>$490.00 (Elevated)</option>
            <option value="125000">$1,250.00 (High)</option>
          </select>
          <button id="btnStartApproval" class="btn-primary" type="button">Start Approval Workflow</button>
        </div>
        <div class="divider"></div>
        <div class="row">
          <button id="btnApprove" class="btn-approve" type="button" disabled>Approve</button>
          <button id="btnDecline" class="btn-decline" type="button" disabled>Decline (LIFO Rollback)</button>
          <button id="btnCancel" class="btn-cancel" type="button" disabled>Cancel &amp; Unwind</button>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div class="card-title">2. Real 3-Second Cloudflare DO Alarm</div>
          <span class="mono-tag">sleepDemo</span>
        </div>
        <p class="card-sub">
          Persists the frame, schedules a real Cloudflare Durable Object Alarm via <code>ctx.sleep("edge-alarm", "3s")</code>,
          hibernates at $0 CPU, and resumes directly at <code>$pc = 2</code> when the alarm fires.
        </p>
        <div class="row">
          <button id="btnStartSleep" class="btn-primary" type="button">Start 3s Real Alarm Workflow</button>
          <span id="alarmCountdown" class="mono-tag">idle</span>
        </div>
      </div>
    </section>

    <section class="metrics">
      <div class="metric">
        <div class="metric-label">Program Counter ($pc)</div>
        <div class="metric-val" id="mPc">—</div>
        <div class="metric-sub" id="mPcSub">Start a workflow to inspect</div>
      </div>
      <div class="metric">
        <div class="metric-label">Frame CDE Payload</div>
        <div class="metric-val" id="mBytes">—</div>
        <div class="metric-sub" id="mSlots">0 live slots</div>
      </div>
      <div class="metric">
        <div class="metric-label">DO Turn / Resume Latency</div>
        <div class="metric-val" id="mLatency">—</div>
        <div class="metric-sub" id="mInspect">inspect: —</div>
      </div>
      <div class="metric">
        <div class="metric-label">Execution State</div>
        <div class="metric-val" id="mStatus">IDLE</div>
        <div class="metric-sub" id="mWake">wakeCount: 0 · 0 replayed steps</div>
      </div>
    </section>

    <section class="card" style="margin-bottom: 1rem;">
      <div class="card-head">
        <div class="card-title">Compiled State Machine Checkpoints</div>
        <span class="mono-tag" id="execIdLabel">execution: none</span>
      </div>
      <div class="pipeline" id="pipeline">
        <div class="empty" style="width:100%;">Start either workflow above to watch live $pc transitions.</div>
      </div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-head">
          <div class="card-title">Decoded Checkpoint Frame</div>
          <span class="mono-tag" id="frameMeta">slots_cde</span>
        </div>
        <div class="slot-pills" id="slotPills"></div>
        <pre id="frameJson">// No active frame yet.</pre>
        <div class="divider"></div>
        <div class="card-head" style="margin-bottom:0.45rem;">
          <div class="card-title" style="font-size:0.82rem;">Raw CDE Bytes (Hex)</div>
          <span class="mono-tag" id="hexLen">0 B</span>
        </div>
        <pre id="frameHex" style="max-height:92px; color:#c4b5fd;">—</pre>
      </div>

      <div class="card">
        <div class="card-head">
          <div class="card-title">Live DO SQLite Tables (<code>ctx.storage.sql</code>)</div>
          <span class="mono-tag" id="sqliteFreshness">real rows</span>
        </div>
        <div class="tabs" id="sqlTabs">
          <button class="tab active" data-table="steps" type="button">_premier_steps</button>
          <button class="tab" data-table="compensations" type="button">_premier_compensations</button>
          <button class="tab" data-table="fibers" type="button">_premier_fibers</button>
          <button class="tab" data-table="executions" type="button">_premier_executions</button>
          <button class="tab" data-table="timers" type="button">_premier_timers</button>
        </div>
        <div class="tbl-wrap" id="sqlTable">
          <div class="empty">No SQLite rows loaded yet.</div>
        </div>
      </div>
    </section>

    <section class="card" style="margin-top: 1rem;">
      <div class="card-head">
        <div class="card-title">Turn &amp; Output Chronicle</div>
        <span class="mono-tag" id="resultTag">output</span>
      </div>
      <div class="grid-2" style="margin-top: 0;">
        <div class="log-list" id="activityLog">
          <div class="empty">Ready. Your browser is bound to an isolated Cloudflare Durable Object session.</div>
        </div>
        <pre id="resultJson">// Workflow result or rollback error will appear here.</pre>
      </div>
    </section>
  </div>

  <script>
    const sessionKey = "premier_demo_session_v1";
    let sessionId = sessionStorage.getItem(sessionKey);
    if (!sessionId) {
      sessionId = "s_" + Math.random().toString(36).slice(2, 10);
      sessionStorage.setItem(sessionKey, sessionId);
    }

    const state = {
      sessionId,
      executionId: null,
      snapshot: null,
      inspect: null,
      lastLatencyMs: null,
      lastLatencyLabel: "turn",
      activeTable: "steps",
      pollTimer: null,
      countdownTimer: null,
      logs: [],
    };

    const $ = (id) => document.getElementById(id);
    $("sessionLabel").textContent = "demo:" + sessionId;

    function addLog(msg, ms) {
      const ts = new Date().toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
      state.logs.unshift({ ts, msg, ms });
      state.logs = state.logs.slice(0, 25);
      $("activityLog").innerHTML = state.logs.map((l) =>
        '<div class="log-item"><span class="log-ts">' + l.ts + '</span><span>' + esc(l.msg) + '</span>' +
        (l.ms != null ? '<span class="log-ms">' + Number(l.ms).toFixed(2) + ' ms</span>' : '') + '</div>'
      ).join("");
    }

    function esc(s) {
      return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }

    function stopPolling() {
      if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
      if (state.countdownTimer) { clearInterval(state.countdownTimer); state.countdownTimer = null; }
    }

    async function api(path, opts) {
      const res = await fetch(path, opts);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
      return data;
    }

    function renderPipeline(snap, inspect) {
      const cps = inspect?.workflowMeta?.checkpoints || [];
      if (!cps.length || !snap) {
        $("pipeline").innerHTML = '<div class="empty" style="width:100%;">Start either workflow above to watch live $pc transitions.</div>';
        return;
      }
      const stepStatus = new Map((inspect.tables.steps || []).map((r) => [r.step_key, r.status]));
      const compRolled = (inspect.tables.compensations || []).some((c) => c.status === "EXECUTED");
      $("pipeline").innerHTML = cps.map((cp, idx) => {
        let cls = "cp";
        let tag = "pc=" + cp.pc;
        if (snap.status === "RUNNING" && snap.pc === cp.resume_pc && (cp.kind === "WaitEvent" || cp.kind === "Sleep")) {
          cls += " parked";
          tag = "PARKED · $pc=" + snap.pc;
        } else if (stepStatus.get(cp.label) === "COMPLETED" || (snap.status === "COMPLETED" && snap.pc >= cp.resume_pc)) {
          cls += compRolled && snap.status !== "COMPLETED" ? " rolled-back" : " done";
          tag = compRolled && snap.status !== "COMPLETED" ? "UNWOUND" : "COMMITTED";
        } else if (snap.pc > cp.resume_pc) {
          cls += " done";
          tag = "PASSED";
        }
        return (idx > 0 ? '<span class="cp-arrow">→</span>' : '') +
          '<div class="' + cls + '"><div class="cp-top"><span>' + esc(cp.kind) + '</span><span>' + esc(tag) + '</span></div>' +
          '<div class="cp-name">' + esc(cp.label) + '</div></div>';
      }).join("");
    }

    function renderSqlTable() {
      const tables = state.inspect?.tables;
      if (!tables) {
        $("sqlTable").innerHTML = '<div class="empty">No SQLite rows loaded yet.</div>';
        return;
      }
      const rows = tables[state.activeTable] || [];
      if (!rows.length) {
        $("sqlTable").innerHTML = '<div class="empty">0 rows in _premier_' + esc(state.activeTable) + '</div>';
        return;
      }
      const cols = Object.keys(rows[0]);
      const badge = (v) => {
        const s = String(v);
        if (s === "COMPLETED") return '<span class="badge badge-ok">' + esc(s) + '</span>';
        if (s === "WAITING" || s === "RUNNING") return '<span class="badge badge-wait">' + esc(s) + '</span>';
        if (s === "EXECUTED" || s === "FAILED") return '<span class="badge badge-comp">' + esc(s) + '</span>';
        if (s === "PENDING") return '<span class="badge badge-pend">' + esc(s) + '</span>';
        return esc(s);
      };
      const head = "<tr>" + cols.map((c) => "<th>" + esc(c) + "</th>").join("") + "</tr>";
      const body = rows.map((r) => "<tr>" + cols.map((c) => {
        const val = r[c];
        if (c === "status") return "<td>" + badge(val) + "</td>";
        const txt = typeof val === "object" && val !== null ? JSON.stringify(val) : String(val ?? "null");
        return "<td>" + esc(txt.length > 96 ? txt.slice(0, 93) + "…" : txt) + "</td>";
      }).join("") + "</tr>").join("");
      $("sqlTable").innerHTML = "<table><thead>" + head + "</thead><tbody>" + body + "</tbody></table>";
    }

    function render() {
      const snap = state.snapshot;
      const ins = state.inspect;
      const waitingEvent = snap && snap.status === "RUNNING" && snap.waitKind === "WaitEvent";
      const canCancel = snap && snap.status === "RUNNING";

      $("btnApprove").disabled = !waitingEvent;
      $("btnDecline").disabled = !waitingEvent;
      $("btnCancel").disabled = !canCancel;

      if (!snap || !ins) return;

      $("execIdLabel").textContent = snap.durableName + " · " + snap.executionId;
      $("mPc").textContent = "$pc = " + ins.frame.$pc;
      $("mPcSub").textContent = "$loop=" + ins.frame.$loop + " · $rng=" + ins.frame.$rng + (ins.frame.waitLabel ? " · wait=" + ins.frame.waitLabel : "");
      $("mBytes").textContent = ins.frame.frameCdeBytes + " B";
      $("mSlots").textContent = ins.frame.liveSlotKeys.length + " live slots (" + (ins.frame.liveSlotKeys.join(", ") || "empty") + ")";

      const lat = state.lastLatencyMs ?? ins.alarmMetrics?.lastAlarmResumeMs ?? ins.inspectMs;
      $("mLatency").textContent = lat != null ? Number(lat).toFixed(2) + " ms" : "—";
      $("mInspect").textContent = "inspect: " + Number(ins.inspectMs).toFixed(2) + " ms (" + (ins.isolate.warm ? "warm" : "cold") + " DO)";

      $("mStatus").textContent = snap.status + (snap.waitKind ? " · " + snap.waitKind : "");
      $("mStatus").className = "metric-val status-" + snap.status;
      $("mWake").textContent = "wakeCount: " + snap.wakeCount + " · 0 replayed steps";

      $("slotPills").innerHTML = ins.frame.liveSlotKeys.length
        ? ins.frame.liveSlotKeys.map((k) => '<span class="slot-pill">' + esc(k) + '</span>').join("")
        : '<span class="mono-tag">no live slots (pruned)</span>';

      $("frameMeta").textContent = "slots_cde · " + ins.frame.frameCdeBytes + " bytes";
      $("frameJson").textContent = JSON.stringify({
        $pc: ins.frame.$pc,
        $loop: ins.frame.$loop,
        $rng: ins.frame.$rng,
        $resSlot: ins.frame.$resSlot,
        slots: ins.frame.slots,
      }, null, 2);

      $("hexLen").textContent = ins.frame.frameCdeBytes + " B";
      $("frameHex").textContent = ins.frame.frameCdeHex || "(empty)";

      $("sqliteFreshness").textContent = "DO #" + ins.isolate.requests + " · " + Number(ins.inspectMs).toFixed(2) + " ms";
      $("resultJson").textContent = JSON.stringify(
        snap.error ? { status: snap.status, error: snap.error } : { status: snap.status, result: snap.result ?? null, wakeCount: snap.wakeCount },
        null,
        2,
      );

      renderPipeline(snap, ins);
      renderSqlTable();
    }

    function watchAlarm(wakeAtMs) {
      stopPolling();
      const tick = () => {
        if (!wakeAtMs) return;
        const left = Math.max(0, wakeAtMs - Date.now());
        $("alarmCountdown").textContent = left > 0 ? "alarm in " + (left / 1000).toFixed(1) + "s" : "firing DO alarm…";
      };
      tick();
      state.countdownTimer = setInterval(tick, 120);
      state.pollTimer = setInterval(async () => {
        if (!state.executionId) return;
        try {
          const data = await api("/api/inspect?sessionId=" + encodeURIComponent(state.sessionId) + "&executionId=" + encodeURIComponent(state.executionId));
          state.snapshot = data.snapshot;
          state.inspect = data.inspect;
          if (data.snapshot && data.snapshot.status !== "RUNNING") {
            stopPolling();
            $("alarmCountdown").textContent = "woke & completed!";
            state.lastLatencyMs = data.inspect?.alarmMetrics?.lastAlarmResumeMs ?? data.inspect?.inspectMs;
            addLog("Cloudflare DO Alarm fired → resumed at $pc=" + data.inspect.frame.$pc + " → " + data.snapshot.status, state.lastLatencyMs);
          }
          render();
        } catch (err) {
          stopPolling();
          addLog("Poll error: " + err.message);
        }
      }, 400);
    }

    $("btnStartApproval").addEventListener("click", async () => {
      stopPolling();
      $("alarmCountdown").textContent = "idle";
      try {
        const amountCents = Number($("amountSelect").value || 49000);
        const data = await api("/api/start", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "approval", sessionId: state.sessionId, amountCents }),
        });
        state.executionId = data.executionId;
        state.snapshot = data.snapshot;
        state.inspect = data.inspect;
        state.lastLatencyMs = data.turnMs;
        addLog("Started approvalDemo ($" + (amountCents / 100).toFixed(2) + ") → parked at $pc=" + data.inspect.frame.$pc + " (" + data.inspect.frame.frameCdeBytes + " B CDE)", data.turnMs);
        render();
      } catch (err) {
        addLog("Error: " + err.message);
      }
    });

    async function sendDecision(approved) {
      if (!state.executionId) return;
      try {
        const data = await api("/api/event", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: state.sessionId, executionId: state.executionId, approved }),
        });
        state.snapshot = data.snapshot;
        state.inspect = data.inspect;
        state.lastLatencyMs = data.resumeMs;
        if (!approved) state.activeTable = "compensations";
        addLog(
          approved
            ? "Delivered manager-approval=true → resumed at $pc=" + data.inspect.frame.$pc + " → COMPLETED"
            : "Delivered manager-approval=false → LIFO Saga rollback executed → " + data.snapshot.status,
          data.resumeMs,
        );
        document.querySelectorAll("#sqlTabs .tab").forEach((b) => b.classList.toggle("active", b.dataset.table === state.activeTable));
        render();
      } catch (err) {
        addLog("Error: " + err.message);
      }
    }

    $("btnApprove").addEventListener("click", () => sendDecision(true));
    $("btnDecline").addEventListener("click", () => sendDecision(false));

    $("btnCancel").addEventListener("click", async () => {
      if (!state.executionId) return;
      stopPolling();
      try {
        const data = await api("/api/cancel", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: state.sessionId, executionId: state.executionId }),
        });
        state.snapshot = data.snapshot;
        state.inspect = data.inspect;
        state.lastLatencyMs = data.resumeMs;
        state.activeTable = "compensations";
        document.querySelectorAll("#sqlTabs .tab").forEach((b) => b.classList.toggle("active", b.dataset.table === state.activeTable));
        addLog("Cancelled execution → unwound compensations in LIFO order → " + data.snapshot.status, data.resumeMs);
        render();
      } catch (err) {
        addLog("Error: " + err.message);
      }
    });

    $("btnStartSleep").addEventListener("click", async () => {
      stopPolling();
      try {
        const data = await api("/api/start", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "sleep", sessionId: state.sessionId }),
        });
        state.executionId = data.executionId;
        state.snapshot = data.snapshot;
        state.inspect = data.inspect;
        state.lastLatencyMs = data.turnMs;
        addLog("Started sleepDemo → scheduled real 3s Cloudflare DO Alarm at $pc=" + data.inspect.frame.$pc, data.turnMs);
        render();
        watchAlarm(data.snapshot.wakeAtMs);
      } catch (err) {
        addLog("Error: " + err.message);
      }
    });

    $("btnRefresh").addEventListener("click", async () => {
      try {
        const q = "?sessionId=" + encodeURIComponent(state.sessionId) + (state.executionId ? "&executionId=" + encodeURIComponent(state.executionId) : "");
        const data = await api("/api/inspect" + q);
        if (data.executionId) state.executionId = data.executionId;
        state.snapshot = data.snapshot;
        state.inspect = data.inspect;
        addLog("Inspected DO SQLite (" + data.inspect.tables.steps.length + " steps, " + data.inspect.tables.compensations.length + " compensations)", data.inspect.inspectMs);
        render();
      } catch (err) {
        addLog("Inspect: " + err.message);
      }
    });

    $("sqlTabs").addEventListener("click", (e) => {
      const btn = e.target.closest(".tab");
      if (!btn) return;
      state.activeTable = btn.dataset.table;
      document.querySelectorAll("#sqlTabs .tab").forEach((b) => b.classList.toggle("active", b === btn));
      renderSqlTable();
    });
  </script>
</body>
</html>`;
}
