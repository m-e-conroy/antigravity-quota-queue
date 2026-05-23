/**
 * extension.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Extension entry point for Quota Guard.
 *
 * Activation flow:
 *  1. QuotaMonitor starts polling the Antigravity language server
 *  2. Each snapshot is routed to: StatusBar, ModelTree, Notifications
 *  3. When quota drops below pause threshold → RequestQueue pauses
 *  4. When quota replenishes → RequestQueue.scheduleResume() fires
 *  5. Commands are registered for manual control
 * ─────────────────────────────────────────────────────────────────────────────
 */

import * as vscode from "vscode";
import { QuotaMonitor, QuotaSnapshot } from "./quotaMonitor";
import { RequestQueue } from "./requestQueue";
import { StatusBarManager, ModelQuotaTreeProvider } from "./statusBar";
import { NotificationManager } from "./notifications";
import { DashboardPanel } from "./dashboard";

export async function activate(
  context: vscode.ExtensionContext
): Promise<void> {
  // ── Bootstrap ───────────────────────────────────────────────────────────────

  const monitor = new QuotaMonitor();
  const queue = new RequestQueue();
  const statusBar = new StatusBarManager(queue);
  const modelTree = new ModelQuotaTreeProvider();
  const notifications = new NotificationManager();

  context.subscriptions.push(
    monitor,
    queue,
    statusBar,
    modelTree,
    { dispose: () => DashboardPanel.currentPanel?.dispose() }
  );

  // ── Register tree views ────────────────────────────────────────────────────

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("quotaGuard.queueView", queue),
    vscode.window.registerTreeDataProvider("quotaGuard.modelView", modelTree)
  );

  // ── Quota change handler ───────────────────────────────────────────────────

  const prevPaused = { value: false };

  monitor.onQuotaChanged(async (snapshot: QuotaSnapshot) => {
    statusBar.update(snapshot);
    modelTree.update(snapshot);
    await notifications.handleSnapshot(snapshot);
    DashboardPanel.currentPanel?.update(snapshot);

    const config = vscode.workspace.getConfiguration("quotaGuard");
    const pauseThreshold = config.get<number>("pauseThreshold") ?? 10;

    // Check if any watched model is now at or below the pause threshold
    const watchedModels = config.get<string[]>("modelsToWatch") ?? [];
    const relevantModels =
      watchedModels.length > 0
        ? snapshot.models.filter((m) => watchedModels.includes(m.modelId))
        : snapshot.models;

    const shouldPause = relevantModels.some(
      (m) => m.remainingPercent <= pauseThreshold
    );

    if (shouldPause && !prevPaused.value) {
      // Quota just dropped into the pause zone
      queue.pause();
      notifications.notifyPaused(snapshot, queue.length);
      prevPaused.value = true;
    } else if (!shouldPause && prevPaused.value) {
      // Quota has replenished — schedule the resume
      const cooldown =
        config.get<number>("autoResumeCooldownSeconds") ?? 15;

      if (queue.length > 0) {
        notifications.notifyResuming(cooldown, queue.length);
      } else {
        notifications.resetHistory();
      }

      queue.scheduleResume(snapshot);
      prevPaused.value = false;
    }
  });

  // ── Queue event handlers ───────────────────────────────────────────────────

  let drainedCount = 0;
  queue.onRequestSent(() => drainedCount++);
  queue.onQueueDrained(() => {
    if (drainedCount > 0) {
      notifications.notifyQueueDrained(drainedCount);
      drainedCount = 0;
    }
    notifications.resetHistory();
    DashboardPanel.currentPanel?.refreshQueue();
  });

  // ── Commands ───────────────────────────────────────────────────────────────

  context.subscriptions.push(
    // Show Dashboard
    vscode.commands.registerCommand("quotaGuard.showDashboard", () => {
      DashboardPanel.createOrShow(
        context.extensionUri,
        queue,
        monitor.lastSnapshot
      );
    }),

    // Refresh quota immediately
    vscode.commands.registerCommand("quotaGuard.refreshNow", async () => {
      const snapshot = await monitor.refresh();
      if (snapshot) {
        vscode.window.showInformationMessage(
          `Quota Guard: Refreshed — lowest model at ${Math.min(
            ...snapshot.models.map((m) => m.remainingPercent)
          )}% remaining.`
        );
      } else {
        vscode.window.showWarningMessage(
          "Quota Guard: Could not reach the Antigravity language server. Is Antigravity running?"
        );
      }
    }),

    // Show queue in sidebar
    vscode.commands.registerCommand("quotaGuard.showQueue", () => {
      vscode.commands.executeCommand(
        "workbench.view.extension.quotaGuard"
      );
    }),

    // Clear queue
    vscode.commands.registerCommand("quotaGuard.clearQueue", async () => {
      const answer = await vscode.window.showWarningMessage(
        `Clear all ${queue.length} queued request(s)?`,
        { modal: true },
        "Yes, Clear All"
      );
      if (answer === "Yes, Clear All") {
        queue.clear();
        vscode.window.showInformationMessage("Quota Guard: Queue cleared.");
      }
    }),

    // Drain queue now (bypass pause)
    vscode.commands.registerCommand("quotaGuard.drainQueue", async () => {
      const snapshot = monitor.lastSnapshot;
      if (!snapshot) {
        vscode.window.showWarningMessage(
          "Quota Guard: No quota data yet — try refreshing first."
        );
        return;
      }
      const count = queue.length;
      if (count === 0) {
        vscode.window.showInformationMessage("Quota Guard: Queue is empty.");
        return;
      }
      vscode.window.showInformationMessage(
        `Quota Guard: Sending ${count} queued request(s)…`
      );
      drainedCount = 0;
      await queue.drainNow(snapshot);
    }),

    // Add a prompt to the queue manually
    vscode.commands.registerCommand("quotaGuard.addToQueue", async () => {
      const prompt = await vscode.window.showInputBox({
        title: "Queue a Prompt",
        prompt:
          "Enter the prompt you want to send once quota replenishes",
        placeHolder: "Explain this function…",
        ignoreFocusOut: true,
      });

      if (!prompt?.trim()) return;

      const label = await vscode.window.showInputBox({
        title: "Label (optional)",
        prompt: "Short label for this queued request",
        placeHolder: prompt.slice(0, 50),
        ignoreFocusOut: true,
      });

      try {
        const item = queue.enqueue(prompt, label || undefined);
        vscode.window.showInformationMessage(
          `Quota Guard: "${item.label}" added to the queue.`
        );
      } catch (err: unknown) {
        vscode.window.showErrorMessage(
          `Quota Guard: ${(err as Error).message}`
        );
      }
    }),

    // Toggle pause manually
    vscode.commands.registerCommand("quotaGuard.togglePause", () => {
      if (queue.isPaused) {
        const snapshot = monitor.lastSnapshot;
        if (snapshot) queue.scheduleResume(snapshot);
        else {
          vscode.window.showWarningMessage(
            "Quota Guard: No quota data — refresh first."
          );
        }
      } else {
        queue.pause();
        vscode.window.showInformationMessage(
          "Quota Guard: Queue manually paused."
        );
      }
    })
  );

  // ── Start polling ──────────────────────────────────────────────────────────

  await monitor.start(context);

  // Greet the user on first activation
  const hasGreeted = context.globalState.get<boolean>("quotaGuard.greeted");
  if (!hasGreeted) {
    await context.globalState.update("quotaGuard.greeted", true);
    vscode.window.showInformationMessage(
      "🛡 Quota Guard is active! It will queue AI requests when your model quota runs low.",
      "Open Dashboard"
    ).then((a) => {
      if (a === "Open Dashboard") {
        vscode.commands.executeCommand("quotaGuard.showDashboard");
      }
    });
  }
}

export function deactivate(): void {
  // Cleanup handled via context.subscriptions
}
