/**
 * statusBar.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Drives:
 *  • The VS Code status bar item showing live quota %
 *  • The "Model Quotas" sidebar tree view
 * ─────────────────────────────────────────────────────────────────────────────
 */

import * as vscode from "vscode";
import { ModelQuota, QuotaSnapshot } from "./quotaMonitor";
import { RequestQueue } from "./requestQueue";

// ─── Status Bar ───────────────────────────────────────────────────────────────

export class StatusBarManager {
  private _item: vscode.StatusBarItem;
  private _queue: RequestQueue;

  constructor(queue: RequestQueue) {
    this._queue = queue;
    this._item = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      100
    );
    this._item.command = "quotaGuard.showDashboard";
    this._item.name = "Quota Guard";
    this.setDisconnected();
    this._item.show();
  }

  setDisconnected(): void {
    this._item.text = "$(shield) AG Quota: —";
    this._item.tooltip = "Quota Guard: Waiting for Antigravity to start";
    this._item.backgroundColor = undefined;
    this._item.color = new vscode.ThemeColor("statusBarItem.foreground");
  }

  update(snapshot: QuotaSnapshot): void {
    const config = vscode.workspace.getConfiguration("quotaGuard");
    const show = config.get<boolean>("showStatusBar") ?? true;
    if (!show) {
      this._item.hide();
      return;
    }
    this._item.show();

    const pauseThreshold = config.get<number>("pauseThreshold") ?? 10;
    const warnThreshold = config.get<number>("warningThreshold") ?? 25;

    // Find the lowest-quota active model
    const worst = snapshot.models
      .slice()
      .sort((a, b) => a.remainingPercent - b.remainingPercent)[0];

    if (!worst) {
      this.setDisconnected();
      return;
    }

    const pct = worst.remainingPercent;
    const queueLen = this._queue.length;
    const paused = snapshot.isPaused;

    let icon: string;
    let bg: vscode.ThemeColor | undefined;
    let color: vscode.ThemeColor | undefined;

    if (paused || pct <= pauseThreshold) {
      icon = "$(pause-circle)";
      bg = new vscode.ThemeColor("statusBarItem.errorBackground");
      color = new vscode.ThemeColor("statusBarItem.errorForeground");
    } else if (pct <= warnThreshold) {
      icon = "$(warning)";
      bg = new vscode.ThemeColor("statusBarItem.warningBackground");
      color = new vscode.ThemeColor("statusBarItem.warningForeground");
    } else {
      icon = "$(shield)";
      bg = undefined;
      color = undefined;
    }

    const queueBadge = queueLen > 0 ? ` [${queueLen} queued]` : "";
    this._item.text = `${icon} AG ${pct}%${queueBadge}`;
    this._item.backgroundColor = bg;
    this._item.color = color;

    // Tooltip
    const modelLines = snapshot.models
      .map((m) => {
        const bar = this._sparkBar(m.remainingPercent);
        const reset = m.secondsUntilReset
          ? ` · resets in ${this._formatDuration(m.secondsUntilReset)}`
          : "";
        return `${bar} **${m.label}** ${m.remainingPercent}%${reset}`;
      })
      .join("\n");

    const md = new vscode.MarkdownString(
      [
        `### Quota Guard — ${snapshot.planName}`,
        snapshot.accountEmail ? `*${snapshot.accountEmail}*` : "",
        "",
        modelLines,
        queueLen > 0 ? `\n---\n📋 **${queueLen}** request(s) queued` : "",
        paused ? "\n⏸ Queue is **paused** (quota low)" : "",
      ]
        .filter(Boolean)
        .join("\n")
    );
    md.isTrusted = true;
    this._item.tooltip = md;
  }

  private _sparkBar(pct: number): string {
    const filled = Math.round(pct / 10);
    return (
      "█".repeat(filled) +
      "░".repeat(10 - filled)
    );
  }

  private _formatDuration(seconds: number): string {
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  }

  dispose(): void {
    this._item.dispose();
  }
}

// ─── Model Quota Tree ─────────────────────────────────────────────────────────

interface ModelTreeNode {
  type: "header" | "model" | "detail";
  label: string;
  model?: ModelQuota;
  detail?: string;
}

export class ModelQuotaTreeProvider
  implements vscode.TreeDataProvider<ModelTreeNode>
{
  private _snapshot: QuotaSnapshot | null = null;
  private _onDidChangeTreeData = new vscode.EventEmitter<
    ModelTreeNode | undefined | null | void
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  update(snapshot: QuotaSnapshot): void {
    this._snapshot = snapshot;
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: ModelTreeNode): vscode.TreeItem {
    if (element.type === "header") {
      const item = new vscode.TreeItem(
        element.label,
        vscode.TreeItemCollapsibleState.Expanded
      );
      item.iconPath = new vscode.ThemeIcon("shield");
      return item;
    }

    if (element.type === "model" && element.model) {
      const m = element.model;
      const pct = m.remainingPercent;

      let icon: vscode.ThemeIcon;
      if (pct === 0) {
        icon = new vscode.ThemeIcon(
          "error",
          new vscode.ThemeColor("charts.red")
        );
      } else if (pct <= 10) {
        icon = new vscode.ThemeIcon(
          "warning",
          new vscode.ThemeColor("charts.orange")
        );
      } else if (pct <= 25) {
        icon = new vscode.ThemeIcon(
          "warning",
          new vscode.ThemeColor("charts.yellow")
        );
      } else {
        icon = new vscode.ThemeIcon(
          "check",
          new vscode.ThemeColor("charts.green")
        );
      }

      const item = new vscode.TreeItem(
        m.label,
        vscode.TreeItemCollapsibleState.Collapsed
      );
      item.description = `${pct}% remaining`;
      item.iconPath = icon;
      item.contextValue = "quotaGuard.modelItem";
      return item;
    }

    // detail row
    const item = new vscode.TreeItem(element.detail ?? element.label);
    item.iconPath = new vscode.ThemeIcon("info");
    return item;
  }

  getChildren(element?: ModelTreeNode): ModelTreeNode[] {
    if (!this._snapshot) {
      return [{ type: "header", label: "Waiting for Antigravity…" }];
    }

    if (!element) {
      // Root
      return [
        {
          type: "header",
          label: `Models (${this._snapshot.models.length})`,
        },
      ];
    }

    if (element.type === "header") {
      return this._snapshot.models.map((m) => ({
        type: "model" as const,
        label: m.label,
        model: m,
      }));
    }

    if (element.type === "model" && element.model) {
      const m = element.model;
      const details: ModelTreeNode[] = [
        { type: "detail", label: "", detail: `ID: ${m.modelId}` },
        {
          type: "detail",
          label: "",
          detail: `Remaining: ${m.remainingPercent}%`,
        },
        {
          type: "detail",
          label: "",
          detail: m.resetTime
            ? `Resets: ${m.resetTime.toLocaleString()}`
            : "Reset: unknown",
        },
      ];
      return details;
    }

    return [];
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
  }
}
