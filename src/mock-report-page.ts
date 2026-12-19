/**
 * Standalone local HTML test target for the v0.1 Report App (Section 05).
 * Open in Chrome/Edge on Windows to exercise real Windows UIA (`dsh-cua-windows`)
 * and local Qwen Jev routing against a controllable report-generation page.
 *
 * @module @deepseek-ai/dsh-realtime-agent/mock-report-page
 */

import { createServer, type Server } from 'node:http'

/** Render a self-contained HTML test page with controllable R17/R18 report state and ticking clock. */
export function renderMockReportHtml(subjectId = 'R17'): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Report App — ${subjectId}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; background: #0f172a; color: #e2e8f0; }
    .bar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 16px; margin-bottom: 16px; }
    button { padding: 8px 14px; border-radius: 6px; border: none; cursor: pointer; font-weight: 600; }
    button:disabled { opacity: 0.4; cursor: not-allowed; }
    .primary { background: #38bdf8; color: #0f172a; }
    .ctrl { background: #475569; color: #f8fafc; margin-right: 8px; }
    #preview-pane { min-height: 80px; }
  </style>
</head>
<body>
  <div class="bar">
    <h1>Report App</h1>
    <div id="clock" aria-label="Clock">00:00:00</div>
  </div>
  <div class="card" role="region" aria-label="Report ${subjectId} Row" id="report-row">
    <p id="status-line">Report <strong id="subject-id">${subjectId}</strong>: <span id="status-text">Generating...</span></p>
    <button id="btn-preview" class="primary" disabled aria-label="Preview ${subjectId}">Preview ${subjectId}</button>
  </div>
  <div class="card" id="preview-pane" role="region" aria-label="Preview Pane">
    <em id="preview-placeholder">No report opened yet.</em>
  </div>
  <div class="card">
    <button class="ctrl" id="sim-ready">Mark Ready Now</button>
    <button class="ctrl" id="sim-move">Move Preview Button</button>
    <button class="ctrl" id="sim-switch">Switch to R18</button>
    <button class="ctrl" id="sim-reset">Reset</button>
  </div>
  <script>
    let subject = ${JSON.stringify(subjectId)};
    let moved = false;
    const clockEl = document.getElementById('clock');
    const rowEl = document.getElementById('report-row');
    const subjectEl = document.getElementById('subject-id');
    const statusEl = document.getElementById('status-text');
    const previewBtn = document.getElementById('btn-preview');
    const paneEl = document.getElementById('preview-pane');

    setInterval(() => {
      clockEl.textContent = new Date().toLocaleTimeString();
    }, 250);

    function syncRow(ready) {
      rowEl.setAttribute('aria-label', 'Report ' + subject + ' Row');
      subjectEl.textContent = subject;
      statusEl.textContent = ready ? 'Ready' : 'Generating...';
      previewBtn.textContent = 'Preview ' + subject;
      previewBtn.setAttribute('aria-label', 'Preview ' + subject);
      previewBtn.disabled = !ready;
    }

    previewBtn.addEventListener('click', () => {
      paneEl.innerHTML = '<h2 id="report-title" aria-label="Report ' + subject + ' Title">Report ' + subject + ' Title</h2>';
    });
    document.getElementById('sim-ready').addEventListener('click', () => syncRow(true));
    document.getElementById('sim-move').addEventListener('click', () => {
      moved = !moved;
      previewBtn.style.marginLeft = moved ? '120px' : '0px';
    });
    document.getElementById('sim-switch').addEventListener('click', () => {
      subject = subject === 'R17' ? 'R18' : 'R17';
      paneEl.innerHTML = '<em id="preview-placeholder">No report opened yet.</em>';
      syncRow(true);
    });
    document.getElementById('sim-reset').addEventListener('click', () => {
      subject = ${JSON.stringify(subjectId)};
      paneEl.innerHTML = '<em id="preview-placeholder">No report opened yet.</em>';
      syncRow(false);
    });
  </script>
</body>
</html>`
}

/** Start a local HTTP server serving the controllable Report App test page. */
export async function startMockReportServer(
  options: { readonly port?: number; readonly subjectId?: string } = {},
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const html = renderMockReportHtml(options.subjectId ?? 'R17')
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr !== null ? addr.port : (options.port ?? 0)
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => (error ? reject(error) : resolve()))
    }),
  }
}
