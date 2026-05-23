# 🛡 Quota Guard for Antigravity

> Monitors your AI model quotas in real time and **queues requests before they
> hit the wall** — then automatically replays them once your quota replenishes.

---

## The Problem

Antigravity's quota errors arrive mid-task. An agent can be halfway through
writing a feature, refactoring a file, or running a test loop when it suddenly
hits the limit. The result: half-written code, broken state, confused agents.

## The Solution

Quota Guard sits between you and the language server. When any model's quota
drops below your configured threshold, it:

1. **Pauses** new requests from being sent
2. **Queues** them locally with a label and timestamp
3. **Notifies** you with a banner showing the reset countdown
4. **Auto-resumes** the queue after a brief cooldown once quota replenishes

---

## Installation

### From VSIX (recommended)

```bash
cd antigravity-quota-guard
npm install
npm run compile
npx vsce package
```

Then in Antigravity / VS Code:
**Extensions → ⋯ → Install from VSIX…** → select `quota-guard-1.0.0.vsix`

### Requirements

- Antigravity IDE must be running (the extension reads from its local language
  server process)
- Node.js 18+ for building

---

## How It Works

```
┌─────────────────────────────────────────────────────────┐
│                   Antigravity IDE                       │
│                                                         │
│  You type a prompt                                      │
│         │                                               │
│         ▼                                               │
│  ┌─────────────────────────────────────────────┐        │
│  │            Quota Guard Plugin               │        │
│  │                                             │        │
│  │  ┌─────────────┐    ┌───────────────────┐   │        │
│  │  │ QuotaMonitor│───▶│  pauseThreshold?  │   │        │
│  │  │ polls every │    │  e.g. < 10%       │   │        │
│  │  │ 30 seconds  │    └────────┬──────────┘   │        │
│  │  └─────────────┘             │               │        │
│  │                      YES ◀───┘               │        │
│  │                       │        NO            │        │
│  │                       ▼         │            │        │
│  │               ┌──────────────┐  │            │        │
│  │               │RequestQueue  │  ▼            │        │
│  │               │holds prompt  │ Language      │        │
│  │               │+ notifies    │ Server        │        │
│  │               │you           │ (sent now)    │        │
│  │               └──────┬───────┘               │        │
│  │                      │                       │        │
│  │               quota replenishes              │        │
│  │                      │                       │        │
│  │               wait cooldown (15s)            │        │
│  │                      │                       │        │
│  │               drain queue ──────────────────▶│        │
│  └─────────────────────────────────────────────┘        │
└─────────────────────────────────────────────────────────┘
```

### Quota Source

The plugin connects **only to localhost**. It discovers the Antigravity language
server process, extracts its CSRF token and port from the process arguments,
then calls:

```
POST https://127.0.0.1:{port}/exa.language_server_pb.LanguageServerService/GetUserStatus
```

This is the same internal endpoint used by tools like AntigravityQuotaWatcher
and Antigravity Monitor. It is **not** an official public API and may change
with IDE updates.

---

## Configuration

Open Settings (`Cmd+,`) and search **Quota Guard**:

| Setting | Default | Description |
|---|---|---|
| `quotaGuard.pauseThreshold` | `10` | Queue requests when quota ≤ this % |
| `quotaGuard.warningThreshold` | `25` | Show warning banner at this % |
| `quotaGuard.pollIntervalSeconds` | `30` | How often to check quota |
| `quotaGuard.autoResumeQueue` | `true` | Auto-send queue after reset |
| `quotaGuard.autoResumeCooldownSeconds` | `15` | Seconds to wait before auto-resume |
| `quotaGuard.maxQueueSize` | `50` | Max queued requests |
| `quotaGuard.modelsToWatch` | `[]` | Specific model IDs to watch (empty = all) |
| `quotaGuard.showStatusBar` | `true` | Show % in status bar |

---

## Commands

| Command | Description |
|---|---|
| `Quota Guard: Open Quota Dashboard` | Visual panel with model bars + queue list |
| `Quota Guard: Refresh Quota Now` | Force an immediate poll |
| `Quota Guard: Show Request Queue` | Focus the sidebar queue tree |
| `Quota Guard: Add Prompt to Queue` | Manually queue a prompt |
| `Quota Guard: Send All Queued Requests Now` | Drain queue immediately |
| `Quota Guard: Clear Request Queue` | Remove all pending items |
| `Quota Guard: Toggle Queue Pause` | Manually pause/resume the queue |

---

## Status Bar

The status bar item (bottom-right) shows live quota at a glance:

| Display | Meaning |
|---|---|
| `🛡 AG 82%` | All models healthy |
| `⚠ AG 18%` | Getting low — warning threshold crossed |
| `⏸ AG 4% [3 queued]` | Paused — 3 requests in the queue |
| `🛡 AG —` | Antigravity not detected |

Click the status bar item to open the dashboard.

---

## Limitations & Caveats

- **Unofficial API**: The language server endpoint is internal and undocumented.
  IDE updates may change it. The port and CSRF token change on every restart —
  the plugin re-detects automatically.

- **Request delivery**: Antigravity doesn't expose a stable "send message"
  API for extensions. The plugin tries three approaches in order:
  1. `antigravity.sendMessage` command (if available in your IDE version)
  2. Clipboard paste into the chat panel
  3. Shows you the queued prompt with a "Copy & Open Chat" button

- **Multi-agent tasks**: The queue holds individual prompts. If you're running
  a multi-step agent mission, it's better to let the agent finish a logical
  checkpoint before queuing further work.

---

## Architecture

```
src/
├── extension.ts       # Entry point, command registration, wiring
├── quotaMonitor.ts    # Language server detection + GetUserStatus polling
├── requestQueue.ts    # Queue data structure + TreeDataProvider
├── statusBar.ts       # Status bar item + Model quota tree
├── notifications.ts   # Warning / pause / resume banners
└── dashboard.ts       # Webview panel (interactive quota + queue UI)
```

---

## Contributing

Issues and PRs welcome. When the Antigravity language server API changes,
the relevant code is in `quotaMonitor.ts` → `parseUserStatus()` and
`probeApiPort()`.
