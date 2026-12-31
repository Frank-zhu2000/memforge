/**
 * MemForge MemoryPanel HTML/CSS/JS console (embedded zero-build native web app).
 *
 * Crafted per `gemini-frontend-design` & `modern-web-guidance`:
 * - Adaptive `color-scheme: light dark` with `light-dark()` tokens + `@media` fallback
 * - Opens directly into the operational workspace (no marketing hero, no eyebrow kickers,
 *   no decorative chips/badges, no nested card cages, sentence-case UI labels)
 * - Native `<dialog>` confirmation modal with `overscroll-behavior: contain` and `closedby="any"` fallback
 * - Accessible sticky-header responsive `<table>` with `@container` stacked layout
 */

export function renderMemoryPanelHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>MemForge Control Panel</title>
  <style>
    :root {
      color-scheme: light dark;

      --bg-light: #f8f9fa;
      --bg-dark: #0e1116;
      --surface-light: #ffffff;
      --surface-dark: #151a22;
      --surface-subtle-light: #f1f3f5;
      --surface-subtle-dark: #1c222d;
      --border-light: #dde2e8;
      --border-dark: #28303d;
      --text-light: #111827;
      --text-dark: #edf1f7;
      --muted-light: #526071;
      --muted-dark: #94a3b8;
      --accent-light: #1453b8;
      --accent-dark: #6ba6ff;
      --accent-ink-light: #ffffff;
      --accent-ink-dark: #081326;
      --ok-light: #126b3f;
      --ok-dark: #4ade80;
      --warn-light: #9a5b00;
      --warn-dark: #fbbf24;
      --danger-light: #b42318;
      --danger-dark: #f87171;

      --bg: var(--bg-light);
      --surface: var(--surface-light);
      --surface-subtle: var(--surface-subtle-light);
      --border: var(--border-light);
      --text: var(--text-light);
      --muted: var(--muted-light);
      --accent: var(--accent-light);
      --accent-ink: var(--accent-ink-light);
      --ok: var(--ok-light);
      --warn: var(--warn-light);
      --danger: var(--danger-light);

      --text-heading: 1.125rem;
      --text-body: 0.9375rem;
      --text-sm: 0.8125rem;
      --radius: 6px;
      --ease: cubic-bezier(0.22, 1, 0.36, 1);

      accent-color: var(--accent);
      scrollbar-color: var(--border) var(--bg);
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: var(--bg-dark);
        --surface: var(--surface-dark);
        --surface-subtle: var(--surface-subtle-dark);
        --border: var(--border-dark);
        --text: var(--text-dark);
        --muted: var(--muted-dark);
        --accent: var(--accent-dark);
        --accent-ink: var(--accent-ink-dark);
        --ok: var(--ok-dark);
        --warn: var(--warn-dark);
        --danger: var(--danger-dark);
      }
    }

    @supports (color: light-dark(white, black)) {
      :root {
        --bg: light-dark(var(--bg-light), var(--bg-dark));
        --surface: light-dark(var(--surface-light), var(--surface-dark));
        --surface-subtle: light-dark(var(--surface-subtle-light), var(--surface-subtle-dark));
        --border: light-dark(var(--border-light), var(--border-dark));
        --text: light-dark(var(--text-light), var(--text-dark));
        --muted: light-dark(var(--muted-light), var(--muted-dark));
        --accent: light-dark(var(--accent-light), var(--accent-dark));
        --accent-ink: light-dark(var(--accent-ink-light), var(--accent-ink-dark));
        --ok: light-dark(var(--ok-light), var(--ok-dark));
        --warn: light-dark(var(--warn-light), var(--warn-dark));
        --danger: light-dark(var(--danger-light), var(--danger-dark));
      }
    }

    *, *::before, *::after { box-sizing: border-box; }

    body {
      margin: 0;
      font-family: "Inter", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", system-ui, -apple-system, sans-serif;
      font-size: var(--text-body);
      line-height: 1.5;
      color: var(--text);
      background: var(--bg);
      font-variant-numeric: tabular-nums;
      -webkit-font-smoothing: antialiased;
    }

    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1.5rem;
      padding: 0.75rem clamp(1rem, 3vw, 2.25rem);
      background: var(--surface);
      border-bottom: 1px solid var(--border);
    }

    .brand {
      display: flex;
      align-items: baseline;
      gap: 0.75rem;
      white-space: nowrap;
    }

    .brand-title {
      margin: 0;
      font-size: 1.25rem;
      font-weight: 700;
      letter-spacing: -0.025em;
    }

    .tabs {
      display: flex;
      align-items: center;
      gap: 0.25rem;
      overflow-x: auto;
    }

    .tab-btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--muted);
      font: inherit;
      font-size: var(--text-sm);
      font-weight: 500;
      padding: 0.45rem 0.85rem;
      border-radius: var(--radius);
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 160ms var(--ease), color 160ms var(--ease);
    }

    .tab-btn:hover { color: var(--text); background: var(--surface-subtle); }
    .tab-btn[aria-selected="true"] {
      color: var(--text);
      background: var(--surface-subtle);
      font-weight: 600;
    }

    .controls {
      display: flex;
      align-items: center;
      gap: 0.65rem;
    }

    select, input[type="text"] {
      font: inherit;
      font-size: var(--text-sm);
      color: var(--text);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 0.38rem 0.65rem;
    }

    .btn {
      appearance: none;
      font: inherit;
      font-size: var(--text-sm);
      font-weight: 500;
      padding: 0.4rem 0.8rem;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      cursor: pointer;
      transition: background-color 160ms var(--ease), border-color 160ms var(--ease), opacity 160ms var(--ease);
    }

    .btn:hover { background: var(--surface-subtle); }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
    .btn-primary:hover { opacity: 0.9; background: var(--accent); }
    .btn-danger { color: var(--danger); border-color: var(--danger); }

    main {
      max-width: 1320px;
      margin: 0 auto;
      padding: 1.5rem clamp(1rem, 3vw, 2.25rem) 3rem;
    }

    .metrics-strip {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 1px;
      background: var(--border);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
      margin-bottom: 1.75rem;
    }

    .metric-cell {
      background: var(--surface);
      padding: 1rem 1.15rem;
    }

    .metric-label {
      font-size: var(--text-sm);
      color: var(--muted);
    }

    .metric-value {
      font-size: 1.5rem;
      font-weight: 600;
      letter-spacing: -0.02em;
      margin-top: 0.2rem;
    }

    section.panel-view { display: none; }
    section.panel-view.active { display: block; }

    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      margin: 0 0 0.85rem;
    }

    h2 {
      margin: 0;
      font-size: var(--text-heading);
      font-weight: 600;
      letter-spacing: -0.015em;
    }

    .split-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
      gap: 1.5rem;
      margin-top: 1.5rem;
    }

    .table-wrapper {
      overflow: auto;
      max-inline-size: 100%;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
      container-type: inline-size;
    }

    table {
      width: 100%;
      border-collapse: separate;
      border-spacing: 0;
      font-size: var(--text-sm);
      text-align: left;
    }

    caption {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }

    thead {
      position: sticky;
      inset-block-start: 0;
      z-index: 1;
      background: var(--surface-subtle);
    }

    th, td {
      padding: 0.65rem 0.9rem;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }

    thead th {
      font-weight: 600;
      color: var(--muted);
      white-space: nowrap;
    }

    tbody tr:last-child th,
    tbody tr:last-child td { border-bottom: 0; }

    tbody th {
      font-weight: 600;
      color: var(--text);
      background: var(--surface);
    }

    .mono {
      font-family: ui-monospace, "Cascadia Code", Consolas, monospace;
      font-size: 0.8125rem;
    }

    .state-ok { color: var(--ok); font-weight: 600; }
    .state-warn { color: var(--warn); font-weight: 600; }
    .state-danger { color: var(--danger); font-weight: 600; }
    .muted { color: var(--muted); }

    .inline-actions {
      display: flex;
      gap: 0.45rem;
      flex-wrap: wrap;
    }

    .toast {
      position: fixed;
      inset-block-end: 1.25rem;
      inset-inline-end: 1.25rem;
      background: var(--text);
      color: var(--surface);
      padding: 0.6rem 1rem;
      border-radius: var(--radius);
      font-size: var(--text-sm);
      opacity: 0;
      pointer-events: none;
      transition: opacity 180ms var(--ease);
    }

    .toast.visible { opacity: 1; }

    dialog {
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
      color: var(--text);
      padding: 1.25rem 1.4rem;
      max-width: 460px;
      width: calc(100% - 2rem);
    }

    dialog:modal { overscroll-behavior: contain; }
    dialog td:last-child { overflow-wrap: anywhere; }
    dialog::backdrop {
      background: rgba(0, 0, 0, 0.45);
      overflow: hidden;
      overscroll-behavior: contain;
    }

    dialog h1 {
      margin: 0 0 0.75rem;
      font-size: var(--text-heading);
      font-weight: 600;
    }

    .dialog-fields {
      display: grid;
      gap: 0.65rem;
      margin: 0.9rem 0 1.2rem;
    }

    .dialog-fields label {
      display: grid;
      gap: 0.3rem;
      font-size: var(--text-sm);
      color: var(--muted);
    }

    .dialog-fields label.check-row {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      color: var(--text);
      cursor: pointer;
    }

    .cat-strip {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(125px, 1fr));
      gap: 1px;
      background: var(--border);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
      margin: 0 0 0.9rem;
    }

    .cat-cell {
      background: var(--surface-subtle);
      padding: 0.5rem 0.65rem;
      font-size: 0.75rem;
    }

    .cat-cell strong {
      display: block;
      font-size: var(--text-sm);
      margin-top: 0.1rem;
    }

    .score-meter {
      display: grid;
      gap: 0.2rem;
      min-width: 56px;
    }

    .score-track {
      height: 3px;
      width: 100%;
      background: var(--border);
      border-radius: 2px;
      overflow: hidden;
    }

    .score-fill {
      height: 100%;
      background: var(--ok);
    }

    .score-fill.low { background: var(--danger); }

    .diff-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      margin-bottom: 0.75rem;
      flex-wrap: wrap;
    }

    details.case-preview {
      margin-top: 0.3rem;
      font-size: 0.75rem;
      color: var(--muted);
    }

    details.case-preview summary {
      cursor: pointer;
      color: var(--accent);
      user-select: none;
    }

    details.case-preview p {
      margin: 0.35rem 0 0;
      padding: 0.45rem 0.6rem;
      background: var(--surface-subtle);
      border-radius: 4px;
      color: var(--text);
      white-space: pre-wrap;
    }

    .dialog-actions {
      display: flex;
      justify-content: flex-end;
      gap: 0.5rem;
    }

    pre.tool-output {
      margin: 0.75rem 0 0;
      padding: 0.9rem;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
      font-size: var(--text-sm);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      overflow: auto;
      max-height: 360px;
    }

    .tool-runner {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
      margin-bottom: 0.85rem;
    }

    @media (max-width: 820px) {
      .topbar {
        flex-wrap: wrap;
        gap: 0.6rem;
      }
      .controls {
        flex-shrink: 0;
      }
      .tabs {
        order: 3;
        flex: 1 0 100%;
        padding-top: 0.45rem;
        border-top: 1px solid var(--border);
      }
    }

    @container (width < 600px) {
      table, thead, tbody, tr, th, td { display: block; }
      thead { display: none; }
      tr { border-bottom: 1px solid var(--border); padding: 0.65rem 0; }
      th, td { border-bottom: 0; padding: 0.3rem 0.9rem; }
      td::before {
        content: attr(data-label);
        display: block;
        color: var(--muted);
        font-size: 0.75rem;
        font-weight: 500;
        margin-bottom: 0.1rem;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition-duration: 0.01ms !important; }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <h1 class="brand-title">MemForge</h1>
    </div>
    <nav class="tabs" role="tablist" aria-label="Control sections">
      <button class="tab-btn" role="tab" aria-selected="true" data-tab="domains">Domain Packs</button>
      <button class="tab-btn" role="tab" aria-selected="false" data-tab="cas">CAS &amp; Outer RSI</button>
      <button class="tab-btn" role="tab" aria-selected="false" data-tab="posttrain">PostTrain Approval</button>
      <button class="tab-btn" role="tab" aria-selected="false" data-tab="knowledge">Memory &amp; Tools</button>
      <button class="tab-btn" role="tab" aria-selected="false" data-tab="audit">Audit &amp; Live</button>
    </nav>
    <div class="controls">
      <span id="sse-status" class="mono muted" style="font-size:0.75rem">Connecting</span>
      <select id="domain-filter" aria-label="Filter by domain">
        <option value="">All domains</option>
      </select>
      <button type="button" class="btn" id="refresh-btn">Refresh</button>
    </div>
  </header>

  <main>
    <div class="metrics-strip" id="metrics-strip"></div>

    <section class="panel-view active" id="view-domains">
      <div class="section-head">
        <h2>Domain Packs &amp; Isolation ACL</h2>
        <button type="button" class="btn" id="reload-packs-btn">Reload packs</button>
      </div>
      <div tabindex="0" role="region" aria-labelledby="cap-domains" class="table-wrapper">
        <table>
          <caption id="cap-domains">Registered domain packs</caption>
          <thead>
            <tr>
              <th>Domain</th>
              <th>Version</th>
              <th>Visibility</th>
              <th>Cross-domain read</th>
              <th>PII rules</th>
              <th>Roles &amp; budget</th>
              <th>LoRA slots</th>
            </tr>
          </thead>
          <tbody id="domains-tbody"></tbody>
        </table>
      </div>
    </section>

    <section class="panel-view" id="view-cas">
      <div class="section-head">
        <h2>CAS Asset Versions &amp; 1-Second Rollback</h2>
        <div class="inline-actions">
          <button type="button" class="btn" id="run-hygiene-btn">Run hygiene</button>
          <button type="button" class="btn" id="gate-conflicts-btn">Gate conflicts</button>
          <button type="button" class="btn btn-primary" id="trigger-refine-btn">Run /refine</button>
        </div>
      </div>
      <div tabindex="0" role="region" aria-labelledby="cap-cas" class="table-wrapper">
        <table>
          <caption id="cap-cas">CAS tracked assets</caption>
          <thead>
            <tr>
              <th>Asset</th>
              <th>Domain</th>
              <th>Type</th>
              <th>Active</th>
              <th>Latest SHA-256</th>
              <th>Flywheel</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody id="cas-tbody"></tbody>
        </table>
      </div>

      <div class="section-head" style="margin-top:1.75rem"><h2>Active LoRA Canary Routes</h2></div>
      <div tabindex="0" role="region" aria-labelledby="cap-routes" class="table-wrapper">
        <table>
          <caption id="cap-routes">Active LoRA routes</caption>
          <thead>
            <tr>
              <th>Slot</th>
              <th>Domain</th>
              <th>Stage</th>
              <th>Canary %</th>
              <th>Target model</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody id="routes-tbody"></tbody>
        </table>
      </div>

      <div class="section-head" style="margin-top:1.75rem"><h2>Async Refine Jobs &amp; Auto Circuit Breaker</h2></div>
      <div tabindex="0" role="region" aria-labelledby="cap-jobs" class="table-wrapper">
        <table>
          <caption id="cap-jobs">Async flywheel jobs and circuit breaker events</caption>
          <thead>
            <tr>
              <th>ID</th>
              <th>Type</th>
              <th>Domain / Target</th>
              <th>Status</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody id="jobs-tbody"></tbody>
        </table>
      </div>
    </section>

    <section class="panel-view" id="view-posttrain">
      <div class="section-head"><h2>Blind Eval Pass-Rate &amp; Zero-Leak Trend</h2></div>
      <div class="cat-strip" id="eval-trend-strip" style="display:none"></div>

      <div class="section-head"><h2>Frozen Prepare Runs &amp; Native Approval</h2></div>
      <div tabindex="0" role="region" aria-labelledby="cap-pt" class="table-wrapper">
        <table>
          <caption id="cap-pt">Inner flywheel post-training runs</caption>
          <thead>
            <tr>
              <th>Run ID</th>
              <th>Domain / Slot</th>
              <th>Mode</th>
              <th>Samples</th>
              <th>Dataset SHA-256</th>
              <th>Blind eval</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody id="posttrain-tbody"></tbody>
        </table>
      </div>

      <div class="section-head" style="margin-top:1.75rem"><h2>Harvested Golden Eval Candidates</h2></div>
      <div tabindex="0" role="region" aria-labelledby="cap-golden" class="table-wrapper">
        <table>
          <caption id="cap-golden">Harvested golden eval failure candidates</caption>
          <thead>
            <tr>
              <th>Candidate</th>
              <th>Domain / Scenario</th>
              <th>As of</th>
              <th>Query &amp; correction</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody id="golden-tbody"></tbody>
        </table>
      </div>
    </section>

    <section class="panel-view" id="view-knowledge">
      <div class="section-head"><h2>L0-L3 Memory Layers &amp; /v3/tools Explorer</h2></div>
      <div class="tool-runner">
        <select id="tool-domain" aria-label="Tool domain"></select>
        <select id="tool-role" aria-label="Tool role"></select>
        <select id="tool-id" aria-label="Tool id"></select>
        <input type="text" id="tool-query" placeholder="Query or symbol" style="min-width:220px">
        <button type="button" class="btn btn-primary" id="tool-run-btn">Run tool</button>
      </div>
      <pre class="tool-output mono" id="tool-output">Select a domain, role, and tool to query.</pre>
    </section>

    <section class="panel-view" id="view-audit">
      <div class="section-head">
        <h2>Immutable Control-Plane Audit Log</h2>
        <div class="inline-actions">
          <button type="button" class="btn" id="audit-prev-btn">Prev</button>
          <span id="audit-page-label" class="mono muted" style="align-self:center;font-size:0.75rem">Page 1</span>
          <button type="button" class="btn" id="audit-next-btn">Next</button>
        </div>
      </div>
      <div tabindex="0" role="region" aria-labelledby="cap-audit" class="table-wrapper">
        <table>
          <caption id="cap-audit">Immutable admin audit log</caption>
          <thead>
            <tr>
              <th>Time (UTC)</th>
              <th>Action</th>
              <th>Actor</th>
              <th>Domain / Target</th>
              <th>Approval ref</th>
              <th>Outcome</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody id="audit-tbody"></tbody>
        </table>
      </div>
    </section>
  </main>

  <dialog id="confirm-dialog" closedby="any" aria-labelledby="confirm-title">
    <h1 id="confirm-title">Confirm action</h1>
    <p id="confirm-desc" class="muted" style="margin:0"></p>
    <form method="dialog" id="confirm-form">
      <div class="dialog-fields" id="dialog-fields"></div>
      <div class="dialog-actions">
        <button type="submit" value="cancel" class="btn" autofocus>Cancel</button>
        <button type="submit" value="confirm" class="btn btn-primary" id="confirm-submit">Confirm</button>
      </div>
    </form>
  </dialog>

  <dialog id="diff-dialog" closedby="any" aria-labelledby="diff-title" style="max-width:920px">
    <h1 id="diff-title">Blind evaluation case diff</h1>
    <div class="diff-toolbar">
      <p id="diff-meta" class="muted" style="margin:0"></p>
      <select id="diff-filter" aria-label="Filter diff status">
        <option value="all">All cases</option>
        <option value="regressed">Regressed</option>
        <option value="improved">Improved</option>
        <option value="still_failing">Still failing</option>
        <option value="leak">Security leaks</option>
      </select>
    </div>
    <div class="cat-strip" id="diff-cat-strip" style="display:none"></div>
    <div tabindex="0" role="region" aria-labelledby="diff-title" class="table-wrapper" style="max-height:52vh">
      <table>
        <thead>
          <tr>
            <th>Case</th>
            <th>Category</th>
            <th>Baseline / Cand</th>
            <th>Judge</th>
            <th>Diff</th>
            <th>Notes &amp; preview</th>
          </tr>
        </thead>
        <tbody id="diff-tbody"></tbody>
      </table>
    </div>
    <form method="dialog" style="margin-top:1rem">
      <div class="dialog-actions">
        <button type="submit" value="close" class="btn" autofocus>Close</button>
      </div>
    </form>
  </dialog>

  <dialog id="versions-dialog" closedby="any" aria-labelledby="versions-title" style="max-width:820px">
    <h1 id="versions-title">CAS asset versions</h1>
    <p id="versions-meta" class="muted" style="margin:0 0 0.85rem"></p>
    <div tabindex="0" role="region" aria-labelledby="versions-title" class="table-wrapper" style="max-height:52vh">
      <table>
        <thead>
          <tr>
            <th>Version</th>
            <th>Status</th>
            <th>Flywheel</th>
            <th>Eval / Approval</th>
            <th>SHA-256</th>
            <th>Diff summary</th>
          </tr>
        </thead>
        <tbody id="versions-tbody"></tbody>
      </table>
    </div>
    <form method="dialog" style="margin-top:1rem">
      <div class="dialog-actions">
        <button type="submit" value="close" class="btn" autofocus>Close</button>
      </div>
    </form>
  </dialog>

  <div class="toast" id="toast" role="status" aria-live="polite"></div>

  <script type="module">
    let state = null;
    let pendingAction = null;
    let activeDiffRun = null;
    let auditPageOffset = 0;
    const AUDIT_PAGE_SIZE = 50;

    const $ = (id) => document.getElementById(id);
    const toastEl = $("toast");
    const dialog = $("confirm-dialog");
    const diffDialog = $("diff-dialog");
    const versionsDialog = $("versions-dialog");

    function showToast(msg) {
      toastEl.textContent = msg;
      toastEl.classList.add("visible");
      setTimeout(() => toastEl.classList.remove("visible"), 2800);
    }

    function esc(s) {
      return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }

    // Progressive light-dismiss fallback when closedby is unsupported
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      const outside = (e) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let downOutside = false;
      dialog.addEventListener("pointerdown", (e) => { downOutside = outside(e); });
      dialog.addEventListener("pointerup", (e) => { if (downOutside && outside(e)) dialog.close(); });
    }

    dialog.addEventListener("close", async () => {
      const val = dialog.returnValue;
      dialog.returnValue = "";
      if (val === "confirm" && pendingAction) {
        const fn = pendingAction;
        pendingAction = null;
        await fn();
      } else {
        pendingAction = null;
      }
    });

    function openConfirm({ title, desc, fields = [], confirmLabel = "Confirm", danger = false, onConfirm }) {
      $("confirm-title").textContent = title;
      $("confirm-desc").textContent = desc;
      const box = $("dialog-fields");
      box.innerHTML = fields.map((f) => {
        if (f.type === "checkbox") {
          return '<label class="check-row"><input type="checkbox" id="fld-' + esc(f.id) + '"' + (f.checked ? " checked" : "") + '><span>' + esc(f.label) + '</span></label>';
        }
        return '<label>' + esc(f.label) + '<input type="text" id="fld-' + esc(f.id) + '" value="' + esc(f.value || "") + '" placeholder="' + esc(f.placeholder || "") + '"></label>';
      }).join("");
      const sub = $("confirm-submit");
      sub.textContent = confirmLabel;
      sub.className = danger ? "btn btn-danger" : "btn btn-primary";
      pendingAction = onConfirm;
      dialog.showModal();
    }

    function renderDiffTable() {
      if (!activeDiffRun) return;
      const mode = $("diff-filter").value;
      const allCases = activeDiffRun.case_diffs || [];
      const filtered = allCases.filter((c) => {
        if (mode === "all") return true;
        if (mode === "leak") return Boolean(c.security_leak);
        return c.diff_status === mode;
      });
      $("diff-tbody").innerHTML = filtered.length === 0
        ? '<tr><td colspan="6" class="muted">No cases match filter.</td></tr>'
        : filtered.map((c) => {
            const diffCls = c.diff_status === "improved" ? "state-ok" : (c.diff_status === "regressed" || c.security_leak ? "state-danger" : "muted");
            const bStr = c.baseline_passed ? "PASS" : "FAIL";
            const cStr = c.candidate_passed ? "PASS" : "FAIL";
            const scoreCell = typeof c.judge_score === "number"
              ? '<div class="score-meter"><span class="mono">' + c.judge_score.toFixed(2) + '</span><div class="score-track"><div class="score-fill' + (c.judge_score < 0.7 ? " low" : "") + '" style="width:' + Math.round(c.judge_score * 100) + '%"></div></div></div>'
              : '<span class="muted">-</span>';
            const previewHtml = c.candidate_answer_preview
              ? '<details class="case-preview"><summary>Candidate output</summary><p>' + esc(c.candidate_answer_preview) + '</p></details>'
              : "";
            const leakTag = c.security_leak ? '<div class="state-danger">SECURITY LEAK</div>' : "";
            return '<tr>' +
              '<th class="mono">' + esc(c.case_id) + '<div class="muted" style="font-weight:400">' + esc(c.scenario) + '</div></th>' +
              '<td data-label="Category">' + esc(c.category) + '</td>' +
              '<td data-label="Baseline / Cand" class="mono">' + bStr + ' &rarr; ' + cStr + '</td>' +
              '<td data-label="Judge">' + scoreCell + '</td>' +
              '<td data-label="Diff"><span class="' + diffCls + '">' + esc(c.diff_status) + '</span>' + leakTag + '</td>' +
              '<td data-label="Notes">' + esc(c.notes || "") + previewHtml + '</td>' +
            '</tr>';
          }).join("");
    }

    // Tab navigation
    for (const btn of document.querySelectorAll(".tab-btn")) {
      btn.addEventListener("click", () => {
        for (const b of document.querySelectorAll(".tab-btn")) b.setAttribute("aria-selected", String(b === btn));
        for (const v of document.querySelectorAll(".panel-view")) v.classList.remove("active");
        $("view-" + btn.dataset.tab).classList.add("active");
      });
    }

    async function loadOverview() {
      const resp = await fetch("/api/panel/overview");
      state = await resp.json();
      syncDomainSelectors();
      renderAll();
    }

    function syncDomainSelectors() {
      const filter = $("domain-filter");
      const current = filter.value;
      filter.innerHTML = '<option value="">All domains</option>' +
        state.domains.map((d) => '<option value="' + esc(d.domain_id) + '">' + esc(d.domain_id) + '</option>').join("");
      filter.value = current;

      const tDom = $("tool-domain");
      const prevTDom = tDom.value;
      tDom.innerHTML = state.domains.map((d) => '<option value="' + esc(d.domain_id) + '">' + esc(d.domain_id) + '</option>').join("");
      if (prevTDom && state.domains.some((d) => d.domain_id === prevTDom)) tDom.value = prevTDom;
      syncToolRoles();
    }

    function syncToolRoles() {
      const domId = $("tool-domain").value;
      const dom = state.domains.find((d) => d.domain_id === domId);
      const roleSel = $("tool-role");
      if (!dom) return;
      roleSel.innerHTML = dom.loadouts.map((l) => '<option value="' + esc(l.role_id) + '">' + esc(l.role_id) + '</option>').join("");
      syncRoleTools();
    }

    async function syncRoleTools() {
      const domId = $("tool-domain").value;
      const roleId = $("tool-role").value;
      if (!domId || !roleId) return;
      const resp = await fetch("/v3/tools/list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain_id: domId, role_id: roleId }),
      });
      if (!resp.ok) return;
      const data = await resp.json();
      $("tool-id").innerHTML = (data.tools || []).map((t) =>
        '<option value="' + esc(t.tool_id) + '">' + esc(t.tool_id) + ' (' + esc(t.engine) + ')</option>'
      ).join("");
    }

    function renderAll() {
      const filterDom = $("domain-filter").value;
      const domains = filterDom ? state.domains.filter((d) => d.domain_id === filterDom) : state.domains;
      const tracks = filterDom ? state.cas_tracks.filter((t) => t.domainId === filterDom) : state.cas_tracks;
      const routes = filterDom ? state.lora_routes.filter((r) => r.domainId === filterDom) : state.lora_routes;
      const runs = filterDom ? state.posttrain_runs.filter((r) => r.domain_id === filterDom) : state.posttrain_runs;

      const memTotal = Object.values(state.memory_layers).reduce((a, b) => a + b, 0);
      $("metrics-strip").innerHTML = [
        ["Domain Packs", domains.length],
        ["Ledger Rows", state.ledger.flushedRows + state.ledger.queuedRows],
        ["CAS Tracks", tracks.length],
        ["L0-L3 Memories", memTotal],
        ["PostTrain Runs", runs.length],
      ].map(([label, val]) =>
        '<div class="metric-cell"><div class="metric-label">' + esc(label) + '</div><div class="metric-value">' + esc(val) + '</div></div>'
      ).join("");

      $("domains-tbody").innerHTML = domains.map((d) =>
        '<tr>' +
          '<th>' + esc(d.domain_id) + '<div class="muted" style="font-weight:400">' + esc(d.name) + '</div></th>' +
          '<td data-label="Version" class="mono">' + esc(d.version) + '</td>' +
          '<td data-label="Visibility">' + esc(d.isolation.default_visibility) + '</td>' +
          '<td data-label="Cross-domain read" class="mono">' + esc(d.isolation.allow_cross_domain_read_from.join(", ") || "none") + '</td>' +
          '<td data-label="PII rules">' + esc(d.pii_rules_count.base + "+" + d.pii_rules_count.domain) + '</td>' +
          '<td data-label="Roles">' + d.loadouts.map((l) => esc(l.role_id + " (" + l.token_budget + ")")).join("<br>") + '</td>' +
          '<td data-label="LoRA slots" class="mono">' + d.lora_slots.map((s) => esc(s.slot_id)).join("<br>") + '</td>' +
        '</tr>'
      ).join("");

      $("cas-tbody").innerHTML = tracks.length === 0
        ? '<tr><td colspan="7" class="muted">No CAS asset versions recorded yet.</td></tr>'
        : tracks.map((t) => {
            const latest = t.versions[t.versions.length - 1];
            return '<tr>' +
              '<th class="mono">' + esc(t.assetId) + '</th>' +
              '<td data-label="Domain">' + esc(t.domainId) + '</td>' +
              '<td data-label="Type" class="mono">' + esc(t.assetType) + '</td>' +
              '<td data-label="Active">' + (t.activeVersion ? "v" + t.activeVersion : "none") + '</td>' +
              '<td data-label="SHA-256" class="mono">' + esc((latest?.contentSha256 || "").slice(0, 14)) + '</td>' +
              '<td data-label="Flywheel">' + esc(latest?.flywheelSource || "") + '</td>' +
              '<td data-label="Action"><div class="inline-actions">' +
                '<button class="btn" data-ver-domain="' + esc(t.domainId) + '" data-ver-type="' + esc(t.assetType) + '" data-ver-id="' + esc(t.assetId) + '">Versions (' + t.versions.length + ')</button>' +
                '<button class="btn btn-danger" ' + (t.canRollback ? "" : "disabled") +
                ' data-rb-domain="' + esc(t.domainId) + '" data-rb-type="' + esc(t.assetType) + '" data-rb-id="' + esc(t.assetId) + '">Rollback</button>' +
              '</div></td>' +
            '</tr>';
          }).join("");

      $("routes-tbody").innerHTML = routes.length === 0
        ? '<tr><td colspan="6" class="muted">No active LoRA canary routes configured.</td></tr>'
        : routes.map((r) =>
            '<tr>' +
              '<th class="mono">' + esc(r.slotId) + '</th>' +
              '<td data-label="Domain">' + esc(r.domainId) + '</td>' +
              '<td data-label="Stage">' + esc(r.stage) + '</td>' +
              '<td data-label="Canary %">' + esc(r.canaryPercent) + '%</td>' +
              '<td data-label="Target model" class="mono">' + esc(r.targetModel) + '</td>' +
              '<td data-label="Action"><button class="btn btn-danger" data-route-off-domain="' + esc(r.domainId) + '" data-route-off-slot="' + esc(r.slotId) + '">Drop to 0%</button></td>' +
            '</tr>'
          ).join("");

      const jobsAll = state.async_jobs || [];
      const tripsAll = state.circuit_breaker_trips || [];
      const jobRows = [
        ...tripsAll
          .filter((t) => !filterDom || t.domain_id === filterDom)
          .map((t) => ({
            id: t.event_id,
            kind: "circuit_breaker",
            target: t.domain_id + " / " + t.slot_id,
            status: "tripped",
            detail: t.reason + (t.refine_job_id ? " -> " + t.refine_job_id : ""),
          })),
        ...jobsAll
          .filter((j) => !filterDom || j.domain_id === filterDom)
          .map((j) => ({
            id: j.job_id,
            kind: "async_" + j.kind,
            target: j.domain_id + " / " + j.page_id,
            status: j.status,
            detail: j.error || (j.result && j.result.outcome ? "outcome=" + j.result.outcome : j.created_at),
          })),
      ];
      $("jobs-tbody").innerHTML = jobRows.length === 0
        ? '<tr><td colspan="5" class="muted">No async refine jobs or circuit breaker trips recorded.</td></tr>'
        : jobRows.map((row) => {
            const cls = row.status === "succeeded" ? "state-ok" : (row.status === "failed" || row.status === "tripped" ? "state-danger" : "state-warn");
            return '<tr>' +
              '<th class="mono">' + esc(row.id) + '</th>' +
              '<td data-label="Type" class="mono">' + esc(row.kind) + '</td>' +
              '<td data-label="Domain / Target">' + esc(row.target) + '</td>' +
              '<td data-label="Status"><span class="' + cls + '">' + esc(row.status) + '</span></td>' +
              '<td data-label="Detail">' + esc(row.detail) + '</td>' +
            '</tr>';
          }).join("");

      const trendsAll = state.eval_trends || [];
      const trends = filterDom ? trendsAll.filter((t) => t.domain_id === filterDom) : trendsAll;
      const trendStrip = $("eval-trend-strip");
      if (trends.length > 0) {
        trendStrip.style.display = "grid";
        trendStrip.innerHTML = trends.slice(0, 8).map((t) =>
          '<div class="cat-cell"><span class="muted">' + esc(t.domain_id + " / " + t.run_id) +
          '</span><strong class="' + (t.passed && t.security_leak_rate === 0 ? "state-ok" : "state-danger") + '">' +
          (t.pass_rate * 100).toFixed(1) + '% · leak ' + (t.security_leak_rate * 100).toFixed(1) + '%</strong></div>'
        ).join("");
      } else {
        trendStrip.style.display = "none";
        trendStrip.innerHTML = "";
      }

      $("posttrain-tbody").innerHTML = runs.length === 0
        ? '<tr><td colspan="8" class="muted">No frozen post-training runs found in data/posttrain/.</td></tr>'
        : runs.map((r) => {
            const evalTxt = r.blind_eval
              ? '<span class="' + (r.blind_eval.passed ? "state-ok" : "state-danger") + '">' +
                (r.blind_eval.pass_rate * 100).toFixed(1) + '% (+' + r.blind_eval.improved_count + '/-' + r.blind_eval.regressed_count + ')</span>'
              : '<span class="muted">pending</span>';
            const statusCls = r.status === "eval_passed" || r.status === "approved" || r.status === "full"
              ? "state-ok" : (r.status === "rejected" || r.status === "eval_failed" ? "state-danger" : "state-warn");
            const canApprove = r.status === "pending_approval";
            const hasDiff = Array.isArray(r.case_diffs) && r.case_diffs.length > 0;
            return '<tr>' +
              '<th class="mono">' + esc(r.run_id) + '</th>' +
              '<td data-label="Slot">' + esc(r.domain_id + " / " + r.lora_slot_id) + '</td>' +
              '<td data-label="Mode" class="mono">' + esc(r.training_mode) + '</td>' +
              '<td data-label="Samples">' + esc(r.total_samples + " (+" + r.positive_samples + "/-" + r.negative_samples + ")") + '</td>' +
              '<td data-label="SHA-256" class="mono">' + esc(r.dataset_sha256.slice(0, 14)) + '</td>' +
              '<td data-label="Blind eval">' + evalTxt + '</td>' +
              '<td data-label="Status"><span class="' + statusCls + '">' + esc(r.status) + '</span></td>' +
              '<td data-label="Action"><div class="inline-actions">' +
                (hasDiff ? '<button class="btn" data-diff-run="' + esc(r.run_id) + '">Diff</button>' : "") +
                '<button class="btn btn-primary" ' + (canApprove ? "" : "disabled") + ' data-approve-run="' + esc(r.run_id) + '">Approve</button>' +
                '<button class="btn btn-danger" ' + (canApprove ? "" : "disabled") + ' data-reject-run="' + esc(r.run_id) + '">Reject</button>' +
              '</div></td>' +
            '</tr>';
          }).join("");

      const goldenAll = state.golden_candidates || [];
      const goldenList = filterDom ? goldenAll.filter((g) => g.domain_id === filterDom) : goldenAll;
      $("golden-tbody").innerHTML = goldenList.length === 0
        ? '<tr><td colspan="6" class="muted">No harvested golden candidates pending review.</td></tr>'
        : goldenList.map((g) => {
            const pending = g.status === "pending_review";
            const cls = g.status === "approved_appended" ? "state-ok" : (g.status === "rejected" ? "state-danger" : "state-warn");
            return '<tr>' +
              '<th class="mono">' + esc(g.candidate_id) + '</th>' +
              '<td data-label="Domain / Scenario">' + esc(g.domain_id + " / " + g.scenario) + '</td>' +
              '<td data-label="As of" class="mono">' + esc((g.as_of || "").slice(0, 19)) + '</td>' +
              '<td data-label="Query &amp; correction"><div>' + esc(g.query) + '</div><div class="muted">' + esc(g.correction_text) + '</div></td>' +
              '<td data-label="Status"><span class="' + cls + '">' + esc(g.status) + '</span></td>' +
              '<td data-label="Action"><div class="inline-actions">' +
                '<button class="btn btn-primary" ' + (pending ? "" : "disabled") + ' data-gold-approve-domain="' + esc(g.domain_id) + '" data-gold-approve-id="' + esc(g.candidate_id) + '">Approve</button>' +
                '<button class="btn btn-danger" ' + (pending ? "" : "disabled") + ' data-gold-reject-domain="' + esc(g.domain_id) + '" data-gold-reject-id="' + esc(g.candidate_id) + '">Reject</button>' +
              '</div></td>' +
            '</tr>';
          }).join("");

      const auditAll = state.audit_logs || [];
      const auditList = filterDom ? auditAll.filter((a) => a.domain_id === filterDom || a.domain_id === "global") : auditAll;
      renderAuditRows(auditList);
    }

    function renderAuditRows(auditList) {
      $("audit-page-label").textContent = "Page " + (Math.floor(auditPageOffset / AUDIT_PAGE_SIZE) + 1);
      $("audit-prev-btn").disabled = auditPageOffset === 0;
      $("audit-tbody").innerHTML = auditList.length === 0
        ? '<tr><td colspan="7" class="muted">No control-plane audit entries recorded yet.</td></tr>'
        : auditList.map((a) => {
            const cls = a.outcome === "succeeded" ? "state-ok" : "state-danger";
            return '<tr>' +
              '<th class="mono">' + esc((a.created_at || "").slice(0, 19)) + '</th>' +
              '<td data-label="Action" class="mono">' + esc(a.action) + '</td>' +
              '<td data-label="Actor">' + esc(a.actor) + '</td>' +
              '<td data-label="Domain / Target" class="mono">' + esc(a.domain_id + " / " + a.target_id) + '</td>' +
              '<td data-label="Approval ref" class="mono">' + esc(a.approval_ref || "-") + '</td>' +
              '<td data-label="Outcome"><span class="' + cls + '">' + esc(a.outcome) + '</span></td>' +
              '<td data-label="Detail" class="mono">' + esc((a.detail_json || "{}").slice(0, 160)) + '</td>' +
            '</tr>';
          }).join("");
    }

    async function loadAuditPage(nextOffset) {
      auditPageOffset = Math.max(0, nextOffset);
      const filterDom = $("domain-filter").value;
      const qs = new URLSearchParams({ limit: String(AUDIT_PAGE_SIZE), offset: String(auditPageOffset) });
      if (filterDom) qs.set("domain_id", filterDom);
      const resp = await fetch("/api/panel/audit?" + qs.toString());
      if (!resp.ok) return;
      const data = await resp.json();
      renderAuditRows(data.events || []);
    }

    document.addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      if (btn.dataset.rbId) {
        const { rbDomain, rbType, rbId } = btn.dataset;
        openConfirm({
          title: "Roll back CAS asset",
          desc: "Restore previous active version for " + rbDomain + "/" + rbId + ".",
          fields: [{ id: "reason", label: "Reason", value: "panel 1-click rollback" }],
          confirmLabel: "Rollback now",
          danger: true,
          onConfirm: async () => {
            const reason = $("fld-reason").value;
            const r = await fetch("/v1/domains/" + encodeURIComponent(rbDomain) + "/assets/" + encodeURIComponent(rbType) + "/" + encodeURIComponent(rbId) + "/rollback", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ actor: "panel-operator", reason }),
            });
            showToast(r.ok ? "Rolled back " + rbId : "Rollback failed");
            await loadOverview();
          },
        });
      } else if (btn.dataset.routeOffSlot) {
        const { routeOffDomain, routeOffSlot } = btn.dataset;
        openConfirm({
          title: "Drop LoRA route to 0%",
          desc: "Route traffic for " + routeOffDomain + "/" + routeOffSlot + " back to base model immediately.",
          confirmLabel: "Drop to 0%",
          danger: true,
          onConfirm: async () => {
            const r = await fetch("/v1/domains/" + encodeURIComponent(routeOffDomain) + "/routes/lora", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ slot_id: routeOffSlot, stage: "off", actor: "panel-operator", reason: "panel emergency fallback" }),
            });
            showToast(r.ok ? "Route dropped to 0%" : "Failed to drop route");
            await loadOverview();
          },
        });
      } else if (btn.dataset.verId) {
        const track = state.cas_tracks.find(
          (t) => t.domainId === btn.dataset.verDomain && t.assetType === btn.dataset.verType && t.assetId === btn.dataset.verId,
        );
        if (!track) return;
        $("versions-title").textContent = "Versions: " + track.domainId + "/" + track.assetId;
        $("versions-meta").textContent = "Type: " + track.assetType + " | Active: " + (track.activeVersion ? "v" + track.activeVersion : "none");
        $("versions-tbody").innerHTML = (track.versions || []).slice().reverse().map((v) => {
          const stCls = v.status === "active" ? "state-ok" : (v.status === "rolled_back" || v.status === "rejected" ? "state-danger" : "state-warn");
          return '<tr>' +
            '<th class="mono">v' + esc(v.version) + '</th>' +
            '<td data-label="Status"><span class="' + stCls + '">' + esc(v.status) + '</span></td>' +
            '<td data-label="Flywheel">' + esc(v.flywheelSource || "") + '</td>' +
            '<td data-label="Eval / Approval" class="mono">' + esc((v.evalRunId || "-") + (v.approvalRef ? " / " + v.approvalRef : "")) + '</td>' +
            '<td data-label="SHA-256" class="mono">' + esc((v.contentSha256 || "").slice(0, 14)) + '</td>' +
            '<td data-label="Diff summary">' + esc(v.diffSummary || "") + '</td>' +
          '</tr>';
        }).join("");
        versionsDialog.showModal();
      } else if (btn.dataset.diffRun) {
        const run = state.posttrain_runs.find((r) => r.run_id === btn.dataset.diffRun);
        if (!run) return;
        activeDiffRun = run;
        $("diff-filter").value = "all";
        $("diff-title").textContent = "Blind eval diff: " + run.run_id;
        const be = run.blind_eval;
        const metaParts = [];
        if (be) {
          if (be.eval_mode) metaParts.push("Mode: " + be.eval_mode);
          metaParts.push("Pass: " + (be.pass_rate * 100).toFixed(1) + "%");
          metaParts.push("Leaks: " + (be.security_leak_rate * 100).toFixed(1) + "%");
          if (typeof be.clone_copy_ms === "number") metaParts.push("Clone: " + be.clone_copy_ms.toFixed(2) + "ms");
        }
        $("diff-meta").textContent = metaParts.join(" | ") || (be ? be.summary : "");
        const catStrip = $("diff-cat-strip");
        const cats = be && be.category_pass_rates ? Object.entries(be.category_pass_rates) : [];
        if (cats.length > 0) {
          catStrip.style.display = "grid";
          catStrip.innerHTML = cats.map(([cat, rate]) =>
            '<div class="cat-cell"><span class="muted">' + esc(cat) + '</span><strong class="' + (rate >= 0.85 ? "state-ok" : "state-danger") + '">' + (Number(rate) * 100).toFixed(0) + '%</strong></div>'
          ).join("");
        } else {
          catStrip.style.display = "none";
          catStrip.innerHTML = "";
        }
        renderDiffTable();
        diffDialog.showModal();
      } else if (btn.dataset.goldApproveId || btn.dataset.goldRejectId) {
        const gDom = btn.dataset.goldApproveDomain || btn.dataset.goldRejectDomain;
        const gId = btn.dataset.goldApproveId || btn.dataset.goldRejectId;
        const decision = btn.dataset.goldApproveId ? "approved" : "rejected";
        openConfirm({
          title: decision === "approved" ? "Approve & append Golden Eval case" : "Reject Golden Eval candidate",
          desc: (decision === "approved" ? "Appends verified case to eval_golden_seed.jsonl: " : "Marks candidate rejected: ") + gDom + "/" + gId,
          fields: [
            { id: "approver", label: "Approver", value: "qa-lead" },
            { id: "ref", label: "Approval ref", value: decision === "approved" ? "GOLD-" + Date.now() : "" },
            { id: "note", label: "Note", placeholder: "Optional review note" },
          ],
          confirmLabel: decision === "approved" ? "Approve & append" : "Reject",
          danger: decision === "rejected",
          onConfirm: async () => {
            const r = await fetch("/api/panel/golden/" + encodeURIComponent(gDom) + "/" + encodeURIComponent(gId) + "/decide", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                approver: $("fld-approver").value,
                approval_ref: $("fld-ref").value,
                decision,
                note: $("fld-note").value,
              }),
            });
            const body = await r.json();
            showToast(r.ok ? gId + " -> " + body.status : "Error: " + (body.message || r.status));
            await loadOverview();
          },
        });
      } else if (btn.id === "run-hygiene-btn") {
        const dom = $("domain-filter").value || (state.domains[0] && state.domains[0].domain_id) || "";
        openConfirm({
          title: "Run bi-temporal graph hygiene",
          desc: "Inspects stale low-evidence edges, duplicate entities, and conflicting facts for " + dom + ".",
          fields: [
            { id: "domain", label: "Domain ID", value: dom },
            { id: "dryrun", label: "Dry-run only (do not soft-decay stale edges)", type: "checkbox", checked: true },
          ],
          confirmLabel: "Run hygiene",
          onConfirm: async () => {
            const d = $("fld-domain").value.trim();
            const dry_run = Boolean($("fld-dryrun")?.checked);
            const r = await fetch("/api/panel/hygiene/" + encodeURIComponent(d) + "/run" + (dry_run ? "?dry_run=true" : ""), {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ dry_run }),
            });
            const body = await r.json();
            showToast(
              r.ok
                ? d + " hygiene: stale=" + (body.stale_candidates?.length ?? 0) + ", conflicts=" + (body.conflict_proposals?.length ?? 0)
                : "Hygiene failed: " + (body.message || r.status),
            );
            await loadOverview();
          },
        });
      } else if (btn.id === "gate-conflicts-btn") {
        const dom = $("domain-filter").value || (state.domains[0] && state.domains[0].domain_id) || "";
        openConfirm({
          title: "Gate conflict proposals in Clone Sandbox",
          desc: "Submits detected active edge conflicts to FalkorDB GRAPH.COPY regression gate before invalidating.",
          fields: [
            { id: "domain", label: "Domain ID", value: dom },
            { id: "apply", label: "Apply invalidations if clone-sandbox gate passes (0% leak)", type: "checkbox", checked: false },
          ],
          confirmLabel: "Run sandbox gate",
          onConfirm: async () => {
            const d = $("fld-domain").value.trim();
            const apply_if_passed = Boolean($("fld-apply")?.checked);
            const r = await fetch("/api/panel/hygiene/" + encodeURIComponent(d) + "/gate-conflicts", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ apply_if_passed }),
            });
            const body = await r.json();
            showToast(
              r.ok
                ? d + " conflicts=" + body.conflicts_found + ", applied=" + body.applied
                : "Gate failed: " + (body.message || r.status),
            );
            await loadOverview();
          },
        });
      } else if (btn.id === "reload-packs-btn") {
        openConfirm({
          title: "Hot-reload Domain Packs",
          desc: "Atomically validates all domain-packs/pack-* manifests, PII rules, and ontology schemas across both runtimes. Failures keep active packs untouched.",
          confirmLabel: "Reload now",
          onConfirm: async () => {
            const r = await fetch("/api/panel/domains/reload", { method: "POST" });
            const body = await r.json();
            showToast(r.ok ? "Reloaded packs (gen " + body.generation + ")" : "Reload failed: " + (body.message || r.status));
            await loadOverview();
          },
        });
      } else if (btn.id === "trigger-refine-btn") {
        const defaultDom = $("domain-filter").value || (state.domains[0] && state.domains[0].domain_id) || "";
        openConfirm({
          title: "Trigger Outer Flywheel /refine",
          desc: "Runs optional LLM auto-distill, 0.8B JEV gate, delta refresh, and clone-sandbox eval gate before CAS promotion.",
          fields: [
            { id: "domain", label: "Domain ID", value: defaultDom },
            { id: "page", label: "Page ID", value: defaultDom + "-l3-rules" },
            { id: "evidence", label: "Verified evidence summary", placeholder: "Describe verified rule update" },
            { id: "autodistill", label: "Auto-distill L1 & delta_ops via LLM", type: "checkbox", checked: false },
            { id: "asyncmode", label: "Run asynchronously (202 background job)", type: "checkbox", checked: true },
            { id: "rule", label: "Manual delta rule item (optional when auto-distill is checked)", placeholder: "New durable rule line" },
          ],
          confirmLabel: "Run /refine",
          onConfirm: async () => {
            const dom = $("fld-domain").value.trim();
            const autoDistill = Boolean($("fld-autodistill")?.checked);
            const asyncMode = Boolean($("fld-asyncmode")?.checked);
            const manualRule = $("fld-rule").value.trim();
            const payload = {
              page_id: $("fld-page").value.trim(),
              trigger_reason: "manual_refine",
              is_manual_refine: true,
              hard_verified: true,
              auto_distill: autoDistill,
              async: asyncMode,
              evidence_summary: $("fld-evidence").value.trim(),
              refresh_mode: "delta",
            };
            if (manualRule) {
              payload.delta_ops = [{ kind: "append_item", sectionId: "rules", item: manualRule }];
            }
            const r = await fetch("/v1/domains/" + encodeURIComponent(dom) + "/refine", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            });
            const body = await r.json();
            showToast(
              r.status === 202
                ? "Queued async job: " + body.job_id
                : r.ok
                  ? "Refine outcome: " + body.outcome
                  : "Refine error: " + (body.message || r.status),
            );
            await loadOverview();
          },
        });
      } else if (btn.dataset.approveRun || btn.dataset.rejectRun) {
        const runId = btn.dataset.approveRun || btn.dataset.rejectRun;
        const decision = btn.dataset.approveRun ? "approved" : "rejected";
        openConfirm({
          title: decision === "approved" ? "Approve frozen PostTrain run" : "Reject PostTrain run",
          desc: "Verifies frozen train.jsonl & eval.jsonl SHA-256 before writing approval receipt for " + runId + ".",
          fields: [
            { id: "approver", label: "Approver", value: "ops-lead" },
            { id: "ref", label: "Approval ticket ref", value: decision === "approved" ? "APPR-" + Date.now() : "" },
            { id: "reason", label: "Note", placeholder: "Optional review note" },
          ],
          confirmLabel: decision === "approved" ? "Verify & Approve" : "Reject",
          danger: decision === "rejected",
          onConfirm: async () => {
            const r = await fetch("/api/panel/posttrain/" + encodeURIComponent(runId) + "/approve", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                approver: $("fld-approver").value,
                approval_ref: $("fld-ref").value,
                decision,
                reason: $("fld-reason").value,
              }),
            });
            const body = await r.json();
            showToast(r.ok ? runId + " -> " + decision : "Error: " + (body.message || r.status));
            await loadOverview();
          },
        });
      }
    });

    $("domain-filter").addEventListener("change", () => { auditPageOffset = 0; renderAll(); });
    $("diff-filter").addEventListener("change", renderDiffTable);
    $("refresh-btn").addEventListener("click", loadOverview);
    $("audit-prev-btn").addEventListener("click", () => loadAuditPage(auditPageOffset - AUDIT_PAGE_SIZE));
    $("audit-next-btn").addEventListener("click", () => loadAuditPage(auditPageOffset + AUDIT_PAGE_SIZE));
    $("tool-domain").addEventListener("change", syncToolRoles);
    $("tool-role").addEventListener("change", syncRoleTools);

    $("tool-run-btn").addEventListener("click", async () => {
      const domain_id = $("tool-domain").value;
      const role_id = $("tool-role").value;
      const tool_id = $("tool-id").value;
      const query = $("tool-query").value.trim() || "overview";
      const resp = await fetch("/v3/tools/call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain_id, role_id, tool_id, args: { query } }),
      });
      const data = await resp.json();
      $("tool-output").textContent = JSON.stringify(data, null, 2);
    });

    let refreshTimer = null;
    function scheduleLiveRefresh() {
      if (refreshTimer) return;
      refreshTimer = setTimeout(async () => {
        refreshTimer = null;
        await loadOverview();
      }, 150);
    }

    function connectEventStream() {
      if (typeof EventSource === "undefined") return;
      const badge = $("sse-status");
      const es = new EventSource("/api/panel/events");
      es.addEventListener("connected", () => {
        badge.textContent = "Live";
        badge.className = "mono state-ok";
      });
      es.addEventListener("circuit_breaker", (ev) => {
        try {
          const d = JSON.parse(ev.data);
          showToast("Circuit breaker tripped: " + d.domain_id + "/" + d.slot_id);
        } catch {}
        scheduleLiveRefresh();
      });
      es.addEventListener("refine_job", (ev) => {
        try {
          const d = JSON.parse(ev.data);
          if (d.status === "succeeded" || d.status === "failed") {
            showToast("Job " + d.job_id + " " + d.status);
          }
        } catch {}
        scheduleLiveRefresh();
      });
      es.addEventListener("domain_reload", (ev) => {
        try {
          const d = JSON.parse(ev.data);
          showToast("Domain Packs reloaded (gen " + d.generation + ")");
        } catch {}
        scheduleLiveRefresh();
      });
      es.addEventListener("audit_log", () => {
        scheduleLiveRefresh();
      });
      es.addEventListener("hygiene_report", (ev) => {
        try {
          const d = JSON.parse(ev.data);
          showToast("Hygiene update: " + d.domain_id);
        } catch {}
        scheduleLiveRefresh();
      });
      es.onerror = () => {
        badge.textContent = "Reconnecting";
        badge.className = "mono state-warn";
      };
    }

    await loadOverview();
    connectEventStream();
  </script>
</body>
</html>`;
}
