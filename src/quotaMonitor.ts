/**
 * quotaMonitor.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Discovers the running Antigravity language server process, extracts its
 * local HTTPS endpoint and CSRF token, then polls GetUserStatus to surface
 * per-model quota data.
 *
 * The language server is the same binary used by Windsurf (Codeium), so the
 * technique works on all platforms where Antigravity runs.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { exec } from "child_process";
import { promisify } from "util";
import * as https from "https";
import * as vscode from "vscode";

const execAsync = promisify(exec);

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ModelQuota {
  modelId: string;
  label: string;
  /** 0–100 (remaining %) */
  remainingPercent: number;
  isExhausted: boolean;
  resetTime: Date | null;
  /** Seconds until quota resets. null = unknown */
  secondsUntilReset: number | null;
  /** Raw fraction returned by the server, e.g. 0.8 */
  remainingFraction: number;
}

export interface QuotaSnapshot {
  timestamp: Date;
  models: ModelQuota[];
  /** True when at least one watched model is below the pause threshold */
  isPaused: boolean;
  planName: string;
  accountEmail: string;
}

export interface LanguageServerInfo {
  pid: number;
  csrfToken: string;
  /** The Connect-RPC / gRPC-Web port (extensionServerPort + 1 typically) */
  apiPort: number;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const LS_PROCESS_NAMES: Record<NodeJS.Platform, string> = {
  darwin: "language_server_macos",
  linux: "language_server_linux",
  win32: "language_server_windows",
  aix: "language_server_linux",
  android: "language_server_linux",
  cygwin: "language_server_windows",
  freebsd: "language_server_linux",
  haiku: "language_server_linux",
  netbsd: "language_server_linux",
  openbsd: "language_server_linux",
  sunos: "language_server_linux",
};

const GRPC_ENDPOINT =
  "exa.language_server_pb.LanguageServerService/GetUserStatus";

// Self-signed cert on localhost — we must disable rejection
const INSECURE_AGENT = new https.Agent({ rejectUnauthorized: false });

// ─── Process Detection ────────────────────────────────────────────────────────

async function findLanguageServerProcess(): Promise<LanguageServerInfo | null> {
  const platform = process.platform;
  const processName =
    LS_PROCESS_NAMES[platform] ?? "language_server";

  let psOutput = "";

  try {
    if (platform === "win32") {
      const { stdout } = await execAsync(
        `powershell -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -like '*language_server*' } | Select-Object ProcessId, CommandLine | ConvertTo-Json"`,
        { timeout: 8000 }
      );
      psOutput = stdout;
    } else {
      const { stdout } = await execAsync(
        `ps -ax -o pid=,command= | grep '${processName}' | grep -v grep`,
        { timeout: 5000 }
      );
      psOutput = stdout;
    }
  } catch {
    return null;
  }

  const servers = parseProcessOutput(psOutput, platform);
  return servers.length > 0 ? servers[0] : null;
}

function parseProcessOutput(
  raw: string,
  platform: NodeJS.Platform
): LanguageServerInfo[] {
  const results: LanguageServerInfo[] = [];

  if (platform === "win32") {
    // PowerShell JSON output
    try {
      const procs = JSON.parse(raw);
      const arr = Array.isArray(procs) ? procs : [procs];
      for (const p of arr) {
        const info = extractFromCommandLine(String(p.ProcessId), p.CommandLine ?? "");
        if (info) results.push(info);
      }
    } catch {
      // Fallback: treat as plain text
      for (const line of raw.split("\n").filter(Boolean)) {
        const pidMatch = line.match(/^\s*(\d+)/);
        if (!pidMatch) continue;
        const info = extractFromCommandLine(pidMatch[1], line);
        if (info) results.push(info);
      }
    }
  } else {
    for (const line of raw.split("\n").filter(Boolean)) {
      const parts = line.trim().split(/\s+/);
      const pid = parts[0];
      const cmdLine = parts.slice(1).join(" ");
      const info = extractFromCommandLine(pid, cmdLine);
      if (info) results.push(info);
    }
  }

  return results;
}

function extractFromCommandLine(
  pidStr: string,
  cmdLine: string
): LanguageServerInfo | null {
  const pid = parseInt(pidStr, 10);
  if (isNaN(pid)) return null;

  // Extract CSRF token
  const csrfMatch = cmdLine.match(/--csrf_token\s+([^\s]+)/);
  if (!csrfMatch) return null;

  // Extract extension server port (we'll probe API port next)
  const portMatch = cmdLine.match(/--extension_server_port\s+(\d+)/);
  const basePort = portMatch ? parseInt(portMatch[1], 10) : null;

  // We'll discover the real API port via probing
  return {
    pid,
    csrfToken: csrfMatch[1],
    apiPort: basePort ? basePort + 1 : 0, // will be refined by probing
  };
}

// ─── Port Discovery ───────────────────────────────────────────────────────────

async function probeApiPort(
  info: LanguageServerInfo
): Promise<LanguageServerInfo | null> {
  // Try known port first, then scan a range
  const candidatePorts: number[] = [];

  if (info.apiPort > 0) {
    candidatePorts.push(info.apiPort);
  }

  // Scan ports returned by lsof/netstat for this PID
  try {
    let listeningPorts: number[] = [];
    if (process.platform !== "win32") {
      const cmd =
        process.platform === "darwin"
          ? `lsof -nP -iTCP -sTCP:LISTEN -a -p ${info.pid} 2>/dev/null | awk 'NR>1{print $9}' | grep -oE '[0-9]+$'`
          : `ss -tlnp 2>/dev/null | grep 'pid=${info.pid}' | awk '{print $4}' | grep -oE '[0-9]+$'`;
      const { stdout } = await execAsync(cmd, { timeout: 5000 });
      listeningPorts = stdout
        .trim()
        .split("\n")
        .map((p) => parseInt(p, 10))
        .filter((p) => !isNaN(p) && p > 1024);
    } else {
      const { stdout } = await execAsync(
        `powershell -Command "Get-NetTCPConnection -State Listen | Where-Object { (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).Id -eq ${info.pid} } | Select-Object -ExpandProperty LocalPort"`,
        { timeout: 6000 }
      );
      listeningPorts = stdout
        .trim()
        .split("\n")
        .map((p) => parseInt(p.trim(), 10))
        .filter((p) => !isNaN(p));
    }
    candidatePorts.push(...listeningPorts);
  } catch {
    // Ignore, fallback to known port
  }

  // Deduplicate
  const unique = [...new Set(candidatePorts)];

  for (const port of unique) {
    if (await isApiPort(port, info.csrfToken)) {
      return { ...info, apiPort: port };
    }
  }

  return null;
}

async function isApiPort(port: number, csrfToken: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: "127.0.0.1",
        port,
        path: `/${GRPC_ENDPOINT}`,
        method: "POST",
        headers: {
          "Content-Type": "application/connect+json",
          "X-CSRF-Token": csrfToken,
          "Content-Length": 2,
        },
        agent: INSECURE_AGENT,
        timeout: 2000,
      },
      (res) => {
        // Any response (including errors) means we found the right port
        resolve(res.statusCode !== undefined && res.statusCode < 500);
        res.resume();
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.write("{}");
    req.end();
  });
}

// ─── Quota Fetching ───────────────────────────────────────────────────────────

async function fetchUserStatus(
  info: LanguageServerInfo
): Promise<QuotaSnapshot | null> {
  return new Promise((resolve) => {
    const body = Buffer.from("{}");

    const req = https.request(
      {
        hostname: "127.0.0.1",
        port: info.apiPort,
        path: `/${GRPC_ENDPOINT}`,
        method: "POST",
        headers: {
          "Content-Type": "application/connect+json",
          "X-CSRF-Token": info.csrfToken,
          "Content-Length": body.length,
        },
        agent: INSECURE_AGENT,
        timeout: 8000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          try {
            const raw = Buffer.concat(chunks).toString("utf-8");
            resolve(parseUserStatus(raw));
          } catch {
            resolve(null);
          }
        });
      }
    );

    req.on("error", () => resolve(null));
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });

    req.write(body);
    req.end();
  });
}

function parseUserStatus(raw: string): QuotaSnapshot | null {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }

  const models: ModelQuota[] = [];
  const now = new Date();

  // Antigravity returns a `models` or `modelUsage` array
  const rawModels =
    (data["models"] as unknown[]) ??
    (data["modelUsage"] as unknown[]) ??
    [];

  for (const m of rawModels) {
    const model = m as Record<string, unknown>;

    const modelId = String(model["id"] ?? model["modelId"] ?? "unknown");
    const label = String(model["label"] ?? model["name"] ?? modelId);

    // remainingPercentage: may be 0–100 or 0–1 fraction
    let remaining = Number(
      model["remainingPercentage"] ??
      model["remainingFraction"] ??
      model["remaining"] ??
      100
    );

    // Normalise to 0–100
    const fraction = remaining <= 1.0 ? remaining : remaining / 100;
    const remainingPercent = Math.round(fraction * 100);

    // Reset time
    let resetTime: Date | null = null;
    let secondsUntilReset: number | null = null;

    const resetRaw =
      model["resetTime"] ??
      model["quotaResetTime"] ??
      model["nextResetAt"] ??
      null;

    if (resetRaw) {
      try {
        resetTime = new Date(String(resetRaw));
        secondsUntilReset = Math.max(
          0,
          Math.floor((resetTime.getTime() - now.getTime()) / 1000)
        );
      } catch {
        /* ignore */
      }
    }

    models.push({
      modelId,
      label,
      remainingPercent,
      remainingFraction: fraction,
      isExhausted: remainingPercent === 0,
      resetTime,
      secondsUntilReset,
    });
  }

  const pauseThreshold =
    vscode.workspace
      .getConfiguration("quotaGuard")
      .get<number>("pauseThreshold") ?? 10;

  const isPaused = models.some((m) => m.remainingPercent <= pauseThreshold);

  return {
    timestamp: now,
    models,
    isPaused,
    planName: String((data["plan"] as Record<string,unknown>)?.["name"] ?? (data["planName"] ?? "Unknown")),
    accountEmail: String((data["user"] as Record<string,unknown>)?.["email"] ?? (data["email"] ?? "")),
  };
}

// ─── QuotaMonitor Class ───────────────────────────────────────────────────────

export class QuotaMonitor {
  private _serverInfo: LanguageServerInfo | null = null;
  private _lastSnapshot: QuotaSnapshot | null = null;
  private _pollTimer: ReturnType<typeof setInterval> | null = null;
  private _detectionRetries = 0;
  private readonly MAX_RETRIES = 5;

  private _onQuotaChanged = new vscode.EventEmitter<QuotaSnapshot>();
  readonly onQuotaChanged = this._onQuotaChanged.event;

  private _onPauseStateChanged = new vscode.EventEmitter<boolean>();
  readonly onPauseStateChanged = this._onPauseStateChanged.event;

  get lastSnapshot(): QuotaSnapshot | null {
    return this._lastSnapshot;
  }

  get isConnected(): boolean {
    return this._serverInfo !== null;
  }

  async start(context: vscode.ExtensionContext): Promise<void> {
    await this._detectAndPoll();

    const config = vscode.workspace.getConfiguration("quotaGuard");
    const intervalMs =
      (config.get<number>("pollIntervalSeconds") ?? 30) * 1000;

    this._pollTimer = setInterval(() => this._detectAndPoll(), intervalMs);

    // Re-read interval if config changes
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("quotaGuard.pollIntervalSeconds")) {
          this._restartPollTimer();
        }
      })
    );
  }

  stop(): void {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  async refresh(): Promise<QuotaSnapshot | null> {
    await this._detectAndPoll();
    return this._lastSnapshot;
  }

  private async _detectAndPoll(): Promise<void> {
    if (!this._serverInfo) {
      const raw = await findLanguageServerProcess();
      if (raw) {
        const probed = await probeApiPort(raw);
        this._serverInfo = probed;
        this._detectionRetries = 0;
      } else {
        this._detectionRetries++;
        if (this._detectionRetries >= this.MAX_RETRIES) {
          // IDE may not be running, back off polling
        }
        return;
      }
    }

    if (!this._serverInfo) return;

    const snapshot = await fetchUserStatus(this._serverInfo);

    if (!snapshot) {
      // Token or port may have changed after IDE restart
      this._serverInfo = null;
      return;
    }

    const prevPaused = this._lastSnapshot?.isPaused ?? false;
    this._lastSnapshot = snapshot;

    this._onQuotaChanged.fire(snapshot);

    if (prevPaused !== snapshot.isPaused) {
      this._onPauseStateChanged.fire(snapshot.isPaused);
    }
  }

  private _restartPollTimer(): void {
    if (this._pollTimer) clearInterval(this._pollTimer);
    const config = vscode.workspace.getConfiguration("quotaGuard");
    const intervalMs =
      (config.get<number>("pollIntervalSeconds") ?? 30) * 1000;
    this._pollTimer = setInterval(() => this._detectAndPoll(), intervalMs);
  }

  dispose(): void {
    this.stop();
    this._onQuotaChanged.dispose();
    this._onPauseStateChanged.dispose();
  }
}
