/**
 * requestQueue.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Manages the queue of AI prompts that were submitted while quota was
 * exhausted. Provides:
 *
 *  • Enqueue  – add a new request (prompt text + optional context)
 *  • Pause    – block draining when quota is low
 *  • Resume   – auto-drain after a cooldown once quota replenishes
 *  • TreeView – surfaces queue items as a VS Code sidebar tree
 * ─────────────────────────────────────────────────────────────────────────────
 */

import * as vscode from "vscode";
import { QuotaSnapshot } from "./quotaMonitor";

// ─── Types ────────────────────────────────────────────────────────────────────

export type RequestStatus =
  | "queued"
  | "sending"
  | "sent"
  | "failed"
  | "cancelled";

export interface QueuedRequest {
  id: string;
  prompt: string;
  /** Optional label shown in the sidebar */
  label: string;
  addedAt: Date;
  sentAt: Date | null;
  status: RequestStatus;
  /** Which model was targeted */
  targetModel: string | null;
  /** Number of send attempts */
  attempts: number;
}

// ─── RequestQueue ─────────────────────────────────────────────────────────────

export class RequestQueue implements vscode.TreeDataProvider<QueuedRequest> {
  private _items: QueuedRequest[] = [];
  private _paused = false;
  private _drainTimer: ReturnType<typeof setTimeout> | null = null;

  private _onDidChangeTreeData = new vscode.EventEmitter<
    QueuedRequest | undefined | null | void
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private _onRequestSent = new vscode.EventEmitter<QueuedRequest>();
  readonly onRequestSent = this._onRequestSent.event;

  private _onQueueDrained = new vscode.EventEmitter<void>();
  readonly onQueueDrained = this._onQueueDrained.event;

  // ── Public API ─────────────────────────────────────────────────────────────

  get isPaused(): boolean {
    return this._paused;
  }

  get length(): number {
    return this._items.filter((i) => i.status === "queued").length;
  }

  get all(): QueuedRequest[] {
    return [...this._items];
  }

  enqueue(
    prompt: string,
    label?: string,
    targetModel?: string
  ): QueuedRequest {
    const config = vscode.workspace.getConfiguration("quotaGuard");
    const maxSize = config.get<number>("maxQueueSize") ?? 50;

    if (this._items.filter((i) => i.status === "queued").length >= maxSize) {
      throw new Error(
        `Queue is full (${maxSize} items). Increase quotaGuard.maxQueueSize or clear the queue.`
      );
    }

    const item: QueuedRequest = {
      id: `qg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      prompt,
      label: label ?? this._truncate(prompt, 60),
      addedAt: new Date(),
      sentAt: null,
      status: "queued",
      targetModel: targetModel ?? null,
      attempts: 0,
    };

    this._items.push(item);
    this._refresh();
    return item;
  }

  cancel(id: string): boolean {
    const item = this._items.find((i) => i.id === id);
    if (!item || item.status !== "queued") return false;
    item.status = "cancelled";
    this._refresh();
    return true;
  }

  clear(): void {
    this._items = this._items.filter(
      (i) => i.status === "sending" // keep in-flight items
    );
    this._refresh();
  }

  pause(): void {
    this._paused = true;
    if (this._drainTimer) {
      clearTimeout(this._drainTimer);
      this._drainTimer = null;
    }
    this._refresh();
  }

  /**
   * Resume draining after an optional cooldown delay (seconds).
   * If autoResume is false, the user must call drainNow() manually.
   */
  scheduleResume(snapshot: QuotaSnapshot): void {
    const config = vscode.workspace.getConfiguration("quotaGuard");
    const autoResume = config.get<boolean>("autoResumeQueue") ?? true;

    if (!autoResume) {
      this._paused = false;
      this._refresh();
      return;
    }

    const cooldown =
      (config.get<number>("autoResumeCooldownSeconds") ?? 15) * 1000;

    if (this._drainTimer) clearTimeout(this._drainTimer);

    this._drainTimer = setTimeout(async () => {
      this._drainTimer = null;
      this._paused = false;
      await this.drainNow(snapshot);
    }, cooldown);
  }

  /**
   * Send all queued items via the Antigravity chat command.
   * Items are processed sequentially with a small delay to avoid
   * flooding the language server immediately after a reset.
   */
  async drainNow(snapshot: QuotaSnapshot): Promise<void> {
    const pending = this._items.filter((i) => i.status === "queued");
    if (pending.length === 0) {
      this._onQueueDrained.fire();
      return;
    }

    for (const item of pending) {
      if (this._paused) break; // quota dropped again mid-drain

      item.status = "sending";
      item.attempts++;
      this._refresh();

      const success = await this._sendRequest(item, snapshot);

      if (success) {
        item.status = "sent";
        item.sentAt = new Date();
        this._onRequestSent.fire(item);
      } else {
        item.status = "failed";
      }

      this._refresh();

      // Brief pause between sends
      await this._delay(800);
    }

    if (!this._paused) {
      this._onQueueDrained.fire();
    }
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  /**
   * Attempt to send a single queued request.
   *
   * Strategy: execute the Antigravity "Send to Chat" command if available,
   * otherwise write to the active chat panel via the clipboard + paste
   * approach. This is the most compatible path across IDE versions.
   */
  private async _sendRequest(
    item: QueuedRequest,
    _snapshot: QuotaSnapshot
  ): Promise<boolean> {
    try {
      // Attempt 1: Use Antigravity's native sendMessage command
      await vscode.commands.executeCommand(
        "antigravity.sendMessage",
        item.prompt
      );
      return true;
    } catch {
      // Command not available — fall through
    }

    try {
      // Attempt 2: Write prompt to clipboard and open chat panel
      await vscode.env.clipboard.writeText(item.prompt);
      await vscode.commands.executeCommand("antigravity.openChat");
      // Give the panel time to open
      await this._delay(500);
      await vscode.commands.executeCommand("editor.action.clipboardPasteAction");
      return true;
    } catch {
      // Fall through
    }

    // Attempt 3: Show the prompt so the user can paste manually
    const action = await vscode.window.showInformationMessage(
      `Quota Guard: Ready to send queued request:\n"${item.label}"`,
      "Open Chat & Copy",
      "Skip"
    );

    if (action === "Open Chat & Copy") {
      await vscode.env.clipboard.writeText(item.prompt);
      await vscode.commands.executeCommand("antigravity.openChat").then(
        undefined,
        () =>
          vscode.commands.executeCommand("workbench.action.focusSideBar")
      );
      return true;
    }

    return false;
  }

  private _truncate(s: string, len: number): string {
    return s.length <= len ? s : s.slice(0, len - 1) + "…";
  }

  private _delay(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  private _refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  // ── TreeDataProvider ───────────────────────────────────────────────────────

  getTreeItem(element: QueuedRequest): vscode.TreeItem {
    const icons: Record<RequestStatus, vscode.ThemeIcon> = {
      queued: new vscode.ThemeIcon(
        "clock",
        new vscode.ThemeColor("charts.yellow")
      ),
      sending: new vscode.ThemeIcon(
        "loading~spin",
        new vscode.ThemeColor("charts.blue")
      ),
      sent: new vscode.ThemeIcon(
        "check",
        new vscode.ThemeColor("charts.green")
      ),
      failed: new vscode.ThemeIcon(
        "error",
        new vscode.ThemeColor("charts.red")
      ),
      cancelled: new vscode.ThemeIcon("circle-slash"),
    };

    const statusLabel: Record<RequestStatus, string> = {
      queued: "Queued",
      sending: "Sending…",
      sent: "Sent",
      failed: "Failed",
      cancelled: "Cancelled",
    };

    const item = new vscode.TreeItem(element.label);
    item.iconPath = icons[element.status];
    item.description = statusLabel[element.status];
    item.tooltip = new vscode.MarkdownString(
      [
        `**${element.label}**`,
        "",
        `Status: ${statusLabel[element.status]}`,
        `Added: ${element.addedAt.toLocaleTimeString()}`,
        element.sentAt ? `Sent: ${element.sentAt.toLocaleTimeString()}` : "",
        element.targetModel ? `Model: ${element.targetModel}` : "",
        "",
        "---",
        `\`\`\`\n${element.prompt.slice(0, 300)}${element.prompt.length > 300 ? "\n…" : ""}\n\`\`\``,
      ]
        .filter((l) => l !== null)
        .join("\n")
    );
    item.tooltip.isTrusted = true;

    if (element.status === "queued") {
      item.contextValue = "quotaGuard.queuedItem";
    }

    return item;
  }

  getChildren(): QueuedRequest[] {
    return this._items.filter(
      (i) => i.status !== "cancelled" && i.status !== "sent"
    );
  }

  dispose(): void {
    if (this._drainTimer) clearTimeout(this._drainTimer);
    this._onDidChangeTreeData.dispose();
    this._onRequestSent.dispose();
    this._onQueueDrained.dispose();
  }
}
