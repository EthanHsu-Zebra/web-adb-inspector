# Local ADB Bridge (`adb-bridge`)

A tiny localhost-only WebSocket bridge (`ws://127.0.0.1:5038` → `adb` server on `127.0.0.1:5037`) that lets **Web ADB Inspector** connect to **any device visible in `adb devices`** — including USB devices, Wi-Fi (`adb tcpip 5555` / `adb connect <ip>:5555`), and Android emulators — **without running `adb kill-server`**.

> **When do you need this?**
> - **Don't need it** if you only connect via USB and can run `adb kill-server` — just click **`+ Connect Device`** (pure WebUSB, zero installs).
> - **Use ADB Bridge** if you need to keep `adb` / Android Studio / `adb tcpip 5555` running, or want to inspect/share wireless TCP devices or emulators.
> - **Remote Viewers never need this** — only the Host PC sharing the device runs the bridge.

---

## Prerequisites

1. **Android Platform Tools (`adb`)** installed and running (`adb devices` shows your device as `device`).
2. **Node.js 18+ LTS** — if not installed yet, download from https://nodejs.org/ (choose LTS).

---

## Quick Start (Windows / macOS / Linux)

1. Clone the repository (or copy just the `adb-bridge/` folder):
   ```bash
   git clone https://github.com/Ethanhsu/web-adb-inspector.git
   cd web-adb-inspector/adb-bridge
   ```
2. Install the single dependency (`ws`):
   ```bash
   npm install
   ```
3. Start the bridge:
   ```bash
   npm start
   ```
   You should see:
   ```text
   [adb-bridge] listening on ws://127.0.0.1:5038 -> adb tcp://127.0.0.1:5037
   ```
4. Open https://ethanhsu.github.io/web-adb-inspector/ in Chrome/Edge and click **`+ ADB Bridge`**, then pick the device you want to connect.

Keep that terminal window open while using **`+ ADB Bridge`**.

---

## Optional: Auto-Start Silently on Windows Login

The included `start-hidden.vbs` launches `node.exe server.mjs` silently with no console window.

**Enable auto-start (run once in PowerShell, adjusting the path if you cloned elsewhere):**
```powershell
$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument '"C:\Projects\web-adb-inspector\adb-bridge\start-hidden.vbs"' -WorkingDirectory "C:\Projects\web-adb-inspector\adb-bridge"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName "WebAdbInspectorBridge" -Action $action -Trigger $trigger -Settings $settings -Description "Silent localhost WebSocket bridge for Web ADB Inspector" -Force
Start-ScheduledTask -TaskName "WebAdbInspectorBridge"
```

**Disable auto-start (keeps the task, stops future login starts):**
```powershell
Disable-ScheduledTask -TaskName "WebAdbInspectorBridge"
```

**Remove auto-start completely:**
```powershell
Unregister-ScheduledTask -TaskName "WebAdbInspectorBridge" -Confirm:$false
```

**Stop the currently running background bridge process:**
```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like "*adb-bridge*server.mjs*" } | ForEach-Object { Stop-Process -Id $_.ProcessId }
```

---

## Security & Configuration

- Binds strictly to **`127.0.0.1:5038`** (never exposed to your LAN or the internet).
- Enforces **`ALLOWED_ORIGINS`** (defaults to `https://ethanhsu.github.io`, `https://ethanhsu-zebra.github.io`, `http://localhost`, `http://127.0.0.1`) so unrelated websites cannot access your local `adb` server.
- Optional environment variables:
  - `BRIDGE_PORT` (default `5038`)
  - `ADB_HOST` / `ADB_PORT` (default `127.0.0.1` / `5037`)
  - `ALLOWED_ORIGINS` (comma-separated list)
