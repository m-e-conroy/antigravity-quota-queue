/**
 * dashboard.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * A VS Code WebviewPanel that renders a live quota dashboard with:
 *  • Per-model progress bars and reset countdowns
 *  • Live queue list with cancel/drain controls
 *  • Settings shortcuts
 * ─────────────────────────────────────────────────────────────────────────────
 */

import * as vscode from "vscode";
import { QuotaSnapshot } from "./quotaMonitor";
import { RequestQueue } from "./requestQueue";

export class DashboardPanel {
  static currentPanel: DashboardPanel | undefined;
  private readonly _panel: vscode.WebviewPanel;
  private _disposables: vscode.Disposable[] = [];
  private _lastSnapshot: QuotaSnapshot | null = null;
  private _queue: RequestQueue;

  static createOrShow(
    extensionUri: vscode.Uri,
    queue: RequestQueue,
    snapshot: QuotaSnapshot | null
  ): DashboardPanel {
    if (DashboardPanel.currentPanel) {
      DashboardPanel.currentPanel._panel.reveal(vscode.ViewColumn.Beside);
      if (snapshot) DashboardPanel.currentPanel.update(snapshot);
      return DashboardPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      "quotaGuardDashboard",
      "Quota Guard",
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        localResourceRoots: [extensionUri],
        retainContextWhenHidden: true,
      }
    );

    const instance = new DashboardPanel(panel, queue);
    if (snapshot) instance.update(snapshot);
    DashboardPanel.currentPanel = instance;
    return instance;
  }

  private constructor(panel: vscode.WebviewPanel, queue: RequestQueue) {
    this._panel = panel;
    this._queue = queue;

    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);

    this._panel.webview.onDidReceiveMessage(
      async (message: { command: string; id?: string; prompt?: string }) => {
        switch (message.command) {
          case "clearQueue":
            this._queue.clear();
            vscode.commands.executeCommand("quotaGuard.showQueue");
            break;
          case "drainQueue":
            vscode.commands.executeCommand("quotaGuard.drainQueue");
            break;
          case "cancelItem":
            if (message.id) this._queue.cancel(message.id);
            break;
          case "addPrompt":
            vscode.commands.executeCommand("quotaGuard.addToQueue");
            break;
          case "openSettings":
            vscode.commands.executeCommand(
              "workbench.action.openSettings",
              "quotaGuard"
            );
            break;
          case "refresh":
            vscode.commands.executeCommand("quotaGuard.refreshNow");
            break;
        }
      },
      null,
      this._disposables
    );

    this._render();
  }

  update(snapshot: QuotaSnapshot): void {
    this._lastSnapshot = snapshot;
    this._render();
  }

  refreshQueue(): void {
    this._render();
  }

  private _render(): void {
    this._panel.webview.html = this._buildHtml();
  }

  private _buildHtml(): string {
    const s = this._lastSnapshot;
    const queue = this._queue.all.filter(
      (i) => i.status !== "cancelled" && i.status !== "sent"
    );
    const config = vscode.workspace.getConfiguration("quotaGuard");
    const pauseThreshold = config.get<number>("pauseThreshold") ?? 10;
    const warnThreshold = config.get<number>("warningThreshold") ?? 25;

    const modelCards = s
      ? s.models
          .map((m) => {
            const pct = m.remainingPercent;
            const barColor =
              pct <= pauseThreshold
                ? "#f14c4c"
                : pct <= warnThreshold
                ? "#cca700"
                : "#4ec9b0";
            const resetText = m.secondsUntilReset
              ? `Resets in ${this._fmtDuration(m.secondsUntilReset)}`
              : m.resetTime
              ? `Resets ${m.resetTime.toLocaleString()}`
              : "Reset time unknown";

            return `
            <div class="model-card ${pct <= pauseThreshold ? "critical" : pct <= warnThreshold ? "warn" : "ok"}">
              <div class="model-header">
                <span class="model-name">${this._esc(m.label)}</span>
                <span class="model-pct">${pct}%</span>
              </div>
              <div class="bar-track">
                <div class="bar-fill" style="width:${pct}%;background:${barColor}"></div>
              </div>
              <div class="model-meta">${this._esc(resetText)}</div>
            </div>`;
          })
          .join("")
      : '<p class="muted">Waiting for Antigravity language server…</p>';

    const queueRows = queue
      .map((item) => {
        const statusIcon: Record<string, string> = {
          queued: "⏳",
          sending: "↗",
          failed: "✗",
        };
        return `
          <tr class="queue-row ${item.status}">
            <td>${statusIcon[item.status] ?? "·"}</td>
            <td class="queue-label" title="${this._esc(item.prompt)}">${this._esc(item.label)}</td>
            <td class="queue-time">${item.addedAt.toLocaleTimeString()}</td>
            <td>
              ${
                item.status === "queued"
                  ? `<button class="btn-sm" onclick="cancelItem('${item.id}')">✕</button>`
                  : ""
              }
            </td>
          </tr>`;
      })
      .join("");

    const paused = s?.isPaused ?? false;

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Quota Guard</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: var(--vscode-font-family, sans-serif);
    font-size: var(--vscode-font-size, 13px);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
    padding: 16px;
  }
  h1 { font-size: 16px; font-weight: 600; margin-bottom: 4px; }
  h2 { font-size: 13px; font-weight: 600; margin: 16px 0 8px; text-transform: uppercase;
       letter-spacing: .06em; opacity: .7; }
  .header { display: flex; align-items: center; gap: 10px; margin-bottom: 16px; }
  .badge {
    font-size: 11px; padding: 2px 8px; border-radius: 10px; font-weight: 600;
  }
  .badge-paused { background: #5a1d1d; color: #f14c4c; }
  .badge-ok { background: #1d3a2b; color: #4ec9b0; }
  .model-card {
    border: 1px solid var(--vscode-panel-border, #333);
    border-radius: 6px; padding: 10px 12px; margin-bottom: 8px;
  }
  .model-card.critical { border-color: #f14c4c44; background: #f14c4c0a; }
  .model-card.warn { border-color: #cca70044; background: #cca7000a; }
  .model-header { display: flex; justify-content: space-between; margin-bottom: 6px; }
  .model-name { font-weight: 500; }
  .model-pct { font-weight: 700; opacity: .9; }
  .bar-track { height: 6px; background: var(--vscode-panel-border,#333); border-radius: 3px; overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 3px; transition: width .4s ease; }
  .model-meta { font-size: 11px; opacity: .6; margin-top: 5px; }
  .muted { opacity: .5; font-style: italic; }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
  button {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    border: none; border-radius: 4px; padding: 5px 12px;
    cursor: pointer; font-size: 12px;
  }
  button:hover { background: var(--vscode-button-hoverBackground); }
  .btn-sm { padding: 2px 6px; font-size: 11px; }
  .btn-secondary {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  .btn-secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  table { width: 100%; border-collapse: collapse; }
  td { padding: 5px 6px; border-bottom: 1px solid var(--vscode-panel-border,#333);
       font-size: 12px; }
  .queue-label { max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .queue-time { opacity: .5; width: 70px; }
  .queue-row.failed td { opacity: .5; }
  .queue-row.sending td { font-style: italic; }
  .footer { margin-top: 20px; opacity: .5; font-size: 11px; }
  .last-updated { font-size: 11px; opacity: .5; }
</style>
</head>
<body>

<div class="header">
  <h1>🛡 Quota Guard</h1>
  ${paused ? '<span class="badge badge-paused">⏸ PAUSED</span>' : '<span class="badge badge-ok">▶ ACTIVE</span>'}
  ${s ? `<span class="last-updated">Updated ${s.timestamp.toLocaleTimeString()}</span>` : ""}
</div>

${s?.accountEmail ? `<div class="muted" style="margin-bottom:12px">${this._esc(s.accountEmail)} · ${this._esc(s.planName)}</div>` : ""}

<div class="actions">
  <button onclick="refresh()">↻ Refresh</button>
  ${paused ? `<button onclick="drainQueue()">▶ Send Queue Now</button>` : ""}
  ${queue.length > 0 ? `<button class="btn-secondary" onclick="clearQueue()">🗑 Clear Queue</button>` : ""}
  <button class="btn-secondary" onclick="addPrompt()">+ Queue Prompt</button>
  <button class="btn-secondary" onclick="openSettings()">⚙ Settings</button>
</div>

<h2>Model Quotas</h2>
${modelCards}

<h2>Request Queue (${queue.length})</h2>
${
  queue.length > 0
    ? `<table>
      <colgroup><col width="24"><col><col width="70"><col width="32"></colgroup>
      ${queueRows}
    </table>`
    : '<p class="muted">No pending requests — queue is empty.</p>'
}

<div class="footer">Quota Guard reads data from your local Antigravity language server. No data is sent externally.</div>

<script>
  const vscode = acquireVsCodeApi();
  function clearQueue()  { vscode.postMessage({ command: 'clearQueue' }); }
  function drainQueue()  { vscode.postMessage({ command: 'drainQueue' }); }
  function addPrompt()   { vscode.postMessage({ command: 'addPrompt' }); }
  function openSettings(){ vscode.postMessage({ command: 'openSettings' }); }
  function refresh()     { vscode.postMessage({ command: 'refresh' }); }
  function cancelItem(id){ vscode.postMessage({ command: 'cancelItem', id }); }
</script>
</body>
</html>`;
  }

  private _esc(s: string): string {
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  private _fmtDuration(seconds: number): string {
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  }

  dispose(): void {
    DashboardPanel.currentPanel = undefined;
    this._panel.dispose();
    this._disposables.forEach((d) => d.dispose());
    this._disposables = [];
  }
}
