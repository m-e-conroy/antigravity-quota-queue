/**
 * notifications.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Manages user-facing notifications for:
 *  • Warning when quota is getting low
 *  • Pause announcement (queue is now holding requests)
 *  • Resume countdown
 *  • Queue drained confirmation
 * ─────────────────────────────────────────────────────────────────────────────
 */

import * as vscode from "vscode";
import { QuotaSnapshot, ModelQuota } from "./quotaMonitor";

export class NotificationManager {
  /** Avoid spamming the same notification multiple times */
  private _lastWarnedPct: Map<string, number> = new Map();
  private _pauseNotified = false;
  private _resumeNotified = false;

  /**
   * Called on every quota snapshot. Decides whether to surface a notification.
   */
  async handleSnapshot(snapshot: QuotaSnapshot): Promise<void> {
    const config = vscode.workspace.getConfiguration("quotaGuard");
    const warnThreshold = config.get<number>("warningThreshold") ?? 25;
    const pauseThreshold = config.get<number>("pauseThreshold") ?? 10;

    for (const model of snapshot.models) {
      await this._checkModelThreshold(model, warnThreshold, pauseThreshold);
    }
  }

  private async _checkModelThreshold(
    model: ModelQuota,
    warnThreshold: number,
    pauseThreshold: number
  ): Promise<void> {
    const lastPct = this._lastWarnedPct.get(model.modelId) ?? 100;
    const pct = model.remainingPercent;

    // Only notify when crossing downward through a threshold
    if (pct <= warnThreshold && lastPct > warnThreshold) {
      const resetMsg = model.secondsUntilReset
        ? ` Resets in ${this._fmtDuration(model.secondsUntilReset)}.`
        : "";
      vscode.window.showWarningMessage(
        `Quota Guard ⚠️  ${model.label} is at ${pct}% remaining.${resetMsg}`,
        "View Dashboard"
      ).then((action) => {
        if (action === "View Dashboard") {
          vscode.commands.executeCommand("quotaGuard.showDashboard");
        }
      });
    }

    if (pct <= pauseThreshold && lastPct > pauseThreshold) {
      vscode.window.showErrorMessage(
        `Quota Guard ⏸  ${model.label} quota is critically low (${pct}%). New AI requests are now queued.`,
        "View Queue"
      ).then((action) => {
        if (action === "View Queue") {
          vscode.commands.executeCommand("quotaGuard.showQueue");
        }
      });
    }

    this._lastWarnedPct.set(model.modelId, pct);
  }

  notifyPaused(snapshot: QuotaSnapshot, queueLength: number): void {
    if (this._pauseNotified) return;
    this._pauseNotified = true;
    this._resumeNotified = false;

    const lowestModel = snapshot.models
      .slice()
      .sort((a, b) => a.remainingPercent - b.remainingPercent)[0];

    const resetMsg = lowestModel?.secondsUntilReset
      ? ` Queue will auto-resume in ~${this._fmtDuration(lowestModel.secondsUntilReset)}.`
      : " Auto-resume when quota replenishes.";

    vscode.window.showWarningMessage(
      `⏸ Quota Guard: Requests paused — ${queueLength} item(s) queued.${resetMsg}`,
      "View Queue",
      "Send Now Anyway"
    ).then((action) => {
      if (action === "View Queue") {
        vscode.commands.executeCommand("quotaGuard.showQueue");
      } else if (action === "Send Now Anyway") {
        vscode.commands.executeCommand("quotaGuard.drainQueue");
      }
    });
  }

  notifyResuming(cooldownSeconds: number, queueLength: number): void {
    if (this._resumeNotified) return;
    this._resumeNotified = true;
    this._pauseNotified = false;

    vscode.window.showInformationMessage(
      `▶️ Quota Guard: Quota replenished! Sending ${queueLength} queued request(s) in ${cooldownSeconds}s…`,
      "Send Now",
      "Cancel Resume"
    ).then((action) => {
      if (action === "Send Now") {
        vscode.commands.executeCommand("quotaGuard.drainQueue");
      } else if (action === "Cancel Resume") {
        vscode.commands.executeCommand("quotaGuard.togglePause");
      }
    });
  }

  notifyQueueDrained(sentCount: number): void {
    if (sentCount === 0) return;
    vscode.window.showInformationMessage(
      `✅ Quota Guard: All ${sentCount} queued request(s) sent successfully.`
    );
  }

  /** Reset warning history when quota fully replenishes (e.g. after a reset) */
  resetHistory(): void {
    this._lastWarnedPct.clear();
    this._pauseNotified = false;
    this._resumeNotified = false;
  }

  private _fmtDuration(seconds: number): string {
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
}
