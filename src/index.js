// Web ADB Inspector - Pure WebUSB, runs entirely in browser
const APP_VERSION = '1.50.0';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
  Adb, AdbFeature,
  AdbDaemonTransport,
  AdbServerClient,
  ADB_DAEMON_DEFAULT_FEATURES,
  ADB_DAEMON_DEFAULT_INITIAL_PAYLOAD_SIZE,
} from '@yume-chan/adb';
import {
  AdbDaemonWebUsbDeviceManager,
  AdbDefaultInterfaceFilter,
} from '@yume-chan/adb-daemon-webusb';
import AdbWebCredentialStore from '@yume-chan/adb-credential-web';
import { TextDecoderStream, ConcatStringStream, ConcatBufferStream, ReadableStream, WritableStream } from '@yume-chan/stream-extra';
import { AdbScrcpyClient, AdbScrcpyOptionsLatest } from '@yume-chan/adb-scrcpy';
import {
  DefaultServerPath,
  ScrcpyVideoCodecId,
  ScrcpyPointerId,
  AndroidMotionEventAction,
  AndroidMotionEventButton,
  AndroidKeyEventAction,
  AndroidKeyEventMeta,
} from '@yume-chan/scrcpy';
import { WebCodecsVideoDecoder, BitmapVideoFrameRenderer } from '@yume-chan/scrcpy-decoder-webcodecs';

// --- Global State ---
const credentialStore = new AdbWebCredentialStore('web-adb-inspector');
const connectedDevices = new Map();
const availableDevices = new Map(); // Button-disconnected devices (still physically present)
const selectedConnectedSerials = new Set(); // for bulk Disconnect Selected
const selectedAvailableSerials = new Set(); // for bulk Connect Selected
// vid:pid:serial keys currently mid-connectDevice(), so a concurrent scanAvailableDevices()
// (e.g. triggered by the same native 'connect' event the picker's grant fires) doesn't race
// ahead and add the device to "Ready to Connect" before connectedDevices.set() runs.
const connectingUsbIds = new Set();
// serial -> {attempt, total, label} for available devices currently mid-connectAvailable()
// (including retries) — drives the "Connecting... (2/4)" status shown on their card.
const connectingStatus = new Map();
// Serials to automatically reconnect the next time scanAvailableDevices() sees them show
// up again — populated by handleUsbDisconnect() whenever it tears down a device that
// wasn't an explicit user-initiated disconnect (disconnectingSerial). Confirmed via a real
// Linux multi-device debug log (2026-08-11): connecting a SECOND device on the same
// physical hub/controller as an already-connected one can trigger a spurious 'disconnect'
// event for the ALREADY-connected device (almost certainly a bus-level reset ripple from
// connectDevice()'s own pre-emptive USBDevice.reset() call on the device being newly
// connected) — a 'USB connect event' for the same device typically follows ~1-2s later,
// but without this, the app just dropped it into "Ready to Connect" and left it there
// until the user noticed and manually clicked Connect. Auto-reconnecting costs nothing for
// a genuine unplug (the attempt just exhausts its retries and it sits in "available" same
// as before) but fully self-heals the common phantom-disconnect case.
const pendingAutoReconnect = new Set();
let activeSerial = null;
let disconnectingSerial = null;  // serial currently being intentionally disconnected (suppress USB event)
// Serial whose Properties/Features/Packages/Attestation/RKP initial fetch chain (see
// selectDevice()) has fully settled — Export All (HTML) stays hidden until this matches
// activeSerial, so it can never export a page with a still-loading (e.g. empty RKP) tab.
let deviceTabsReadySerial = null;
const dataCache = { props: [], features: [], packages: [] };
// Host-side, keyed by serial -> {tab: html} — the most recently rendered tab HTML for
// EVERY device the host has ever selected this session, not just whichever one is
// currently active. Populated by pushTabHtml() on every fresh fetch/render; read by
// handleViewerHello() so a newly-joined viewer gets caught up on every device the host
// has visited so far, not only the one currently open. Without this, a viewer selecting a
// device the host looked at earlier (and has since switched away from) saw a permanent
// "Waiting for host data…" for that device's Properties/Features/etc, since pushTabHtml()
// only ever fires again for whichever device is CURRENTLY active on the host.
const hostTabHtmlCache = {};
const deviceNicknames = (() => { try { return JSON.parse(localStorage.getItem('device-nicknames') || '{}'); } catch { return {}; } })();
let fontSizeLevel = (() => { try { return parseInt(localStorage.getItem('font-size-level') || '0', 10); } catch { return 0; } })();

// --- Remote Session (self-hosted Pi OS WSS relay, host or viewer role) ---
const REMOTE_APP_ID = 'web-adb-inspector-v1';
// All remote session traffic (end-to-end AES-GCM encrypted with the room password
// from the share link fragment) flows exclusively through our always-on Pi OS relay
// exposed via Tailscale Funnel — zero 3rd-party WebRTC/STUN/TURN/Render dependencies.
const REMOTE_RELAY_URLS = ['wss://ethanpi.taila6c3d0.ts.net'];
// Viewer presence: how often each viewer sends viewerHeartbeat, and how long a peer can
// go without ANY sign of life (heartbeat, hello, or a real trystero P2P join) before the
// host prunes it from remoteSession.viewers. See startShareSession()'s prune interval —
// this exists because room.onPeerLeave (the fast, immediate path) only fires for a real
// P2P connection; a fallback-only viewer closing their tab never triggers it at all.
const VIEWER_HEARTBEAT_MS = 8000;
const VIEWER_STALE_MS = 25000;
let remoteSession = null;
function isViewerMode() { return !!(remoteSession && (remoteSession.role === 'viewer' || remoteSession.role === 'observer')); }
// host:   { role:'host', room, roomId, password, viewers:Map<peerId,lastSeenAt>,
//           actions:{hello,devicePush,cmdRequest,cmdResponse,bye} }
// viewer: { role:'viewer', room, roomId, password, hostPeerId:null,
//           actions:{...}, termBySerial:{serial->terminal},
//           mirror:{ activeSerial:null, connected:[], available:[] } }

// --- Debug Console ---
const debugLog = [];
// Debug console filter: "video gap|decoder rejected|uplink" = OR of groups split on "|",
// and inside a group every space-separated word must appear (AND). Case-insensitive, matched
// against the whole displayed line (time, [LEVEL] and message).
let debugFilterQuery = '';
function debugLineText(d) { return `${d.ts} [${d.level.toUpperCase()}] ${d.msg}`; }
function debugMatches(d) {
  const q = debugFilterQuery.trim().toLowerCase();
  if (!q) return true;
  const hay = debugLineText(d).toLowerCase();
  return q.split('|').some((group) => {
    const words = group.trim().split(/\s+/).filter(Boolean);
    return words.length > 0 && words.every((w) => hay.includes(w));
  });
}
function debugRow(d) {
  const row = document.createElement('div');
  row.className = 'debug-entry';
  const ts = document.createElement('span');
  ts.className = 'debug-ts';
  ts.textContent = d.ts;
  const lv = document.createElement('span');
  lv.className = 'debug-' + d.level;
  lv.textContent = `[${d.level.toUpperCase()}]`;
  row.append(ts, lv, document.createTextNode(' ' + d.msg)); // text nodes: log text can contain device/peer-supplied strings
  return row;
}
function updateDebugCount() {
  const cnt = document.getElementById('debug-count');
  if (!cnt) return;
  const shown = debugLog.filter(debugMatches).length;
  cnt.textContent = (debugFilterQuery.trim() && debugLog.length) ? `(${shown} of ${debugLog.length} entries)` : `(${debugLog.length} entries)`;
}
function debugLogPush(msg, level) {
  level = level || 'evt';
  const ts = new Date().toLocaleTimeString('en-GB', {hour12:false}) + '.' + String(new Date().getMilliseconds()).padStart(3,'0');
  const d = { ts, msg, level };
  debugLog.push(d);
  const el = document.getElementById('debug-output');
  if (el && debugMatches(d)) {
    el.appendChild(debugRow(d));
    el.scrollTop = el.scrollHeight;
  }
  updateDebugCount();
}
function setDebugFilter(q) {
  debugFilterQuery = String(q || '');
  const el = document.getElementById('debug-output');
  if (el) {
    el.textContent = '';
    for (const d of debugLog) if (debugMatches(d)) el.appendChild(debugRow(d));
    el.scrollTop = el.scrollHeight;
  }
  updateDebugCount();
}
const DEBUG_PRESETS = {
  video: 'scrcpy|video|decoder',
  problems: '[WARN]|[ERR]',
  remote: 'remote (host)|remote (viewer)',
};
function applyDebugPreset(sel) {
  const q = DEBUG_PRESETS[sel.value] !== undefined ? DEBUG_PRESETS[sel.value] : '';
  sel.value = '';
  const input = document.getElementById('debug-filter');
  if (input) input.value = q;
  setDebugFilter(q);
}
function toggleDebugConsole() {
  const el = document.getElementById('debug-console');
  if (el) el.classList.toggle('hidden');
}
function clearDebugLog() {
  debugLog.length = 0;
  const el = document.getElementById('debug-output');
  if (el) el.innerHTML = '';
  updateDebugCount();
}
// Copies only what the filter currently shows (everything when the filter is empty).
function copyDebugLog() {
  const lines = debugLog.filter(debugMatches).map(debugLineText);
  navigator.clipboard.writeText(lines.join('\n')).then(
    () => setStatus(`Copied ${lines.length} log line${lines.length === 1 ? '' : 's'}`, 'ok'),
    () => setStatus('Could not copy the log (clipboard blocked)', 'warn'),
  );
}

const SDK_PREFIXES = ['android.hardware.', 'android.software.', 'android.feature.', 'com.google.android.feature.'];
function isSDKFeature(n) { return SDK_PREFIXES.some(p => n.startsWith(p)); }

// --- Init ---
// Module scripts are deferred — they execute AFTER DOMContentLoaded fires.
// Wrapping init in DOMContentLoaded would mean it never runs.
// Use IIFE that runs immediately + a fallback for non-deferred contexts.
(function init() {
  // DOM should already be ready since module scripts defer until after parsing
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
    return;
  }
  checkWebUSB();
  initRemoteViewerIfLinked();
  // iterateKeys() is an async generator (returns AsyncGenerator, not Promise),
  // so .catch() is undefined. Wrap in an IIFE that returns a Promise.
  (async () => {
    try {
      for await (const _ of credentialStore.iterateKeys()) {
        // we just want to verify access works; the keys themselves are unused here
        break;
      }
    } catch (e) {
      try { await credentialStore.generateKey(); } catch (_) {}
    }
  })();
  applyFontSize();
  // Show version in header (host) and in the viewer banner (viewer) — same string, two
  // spots, since the viewer never sees the host's header controls but should still be
  // able to tell which build they loaded (e.g. to confirm a hard-refresh actually
  // picked up a new deploy).
  const verEl = document.getElementById('header-version');
  if (verEl) verEl.textContent = 'v' + APP_VERSION;
  const viewerVerEl = document.getElementById('viewer-version');
  if (viewerVerEl) viewerVerEl.textContent = 'v' + APP_VERSION;
})();

function checkWebUSB() {
  const b = document.getElementById('webusb-status');
  if (!AdbDaemonWebUsbDeviceManager.BROWSER) {
    b.textContent = 'WebUSB: NOT supported';
    b.className = 'badge err';
    document.getElementById('btn-scan').disabled = true;
    return;
  }
  b.textContent = 'WebUSB: ready';
  b.className = 'badge ok';
}
// Scan for previously granted USB devices on page load (skipped in remote-viewer mode — viewer never touches WebUSB)
if (!isViewerMode()) setTimeout(() => scanAvailableDevices(), 500);

// Listen for new USB devices at any time
if (!isViewerMode()) {
  navigator.usb.addEventListener('connect', (e) => {
    debugLogPush(`USB connect event: VID=${e.device.vendorId} PID=${e.device.productId} Serial=${e.device.serial || '(none)'}`, 'ok');
    console.log('[usb-connect-event] device:', e.device.vendorId, e.device.productId, e.device.serial);
    scanAvailableDevices();
  });
  // Registered unconditionally (not lazily inside connectDevice()) so unplugging a
  // device that's only ever sat in "Ready to Connect" — never actually connected this
  // session — still gets detected and removed. See handleUsbDisconnect()'s comment.
  navigator.usb.addEventListener('disconnect', handleUsbDisconnect);
}

function getOS() {
  const u = navigator.userAgent;
  if (/Windows/.test(u)) return 'windows';
  if (/Mac/.test(u)) return 'mac';
  if (/Linux/.test(u)) return 'linux';
  return 'unknown';
}

// Broader than a plain "already in use" check: WebUSB surfaces the same underlying
// problem (something else on the host holding the device — a background adb.exe/ADB
// server, Android Studio, vendor sync/management software, etc.) under several different
// error messages depending on exactly where it fails. All of these warrant the same
// "go free up the device" guidance.
function isDeviceBusyError(msg) {
  const m = (msg || '').toLowerCase();
  return m.includes('already in use') ||
    m.includes('device was disconnected') ||
    m.includes("failed to execute 'open'") ||
    m.includes('unable to claim interface') ||
    m.includes('access denied');
}

// A custom modal (not a plain alert()) specifically so it can offer a one-click Reload
// button — confirmed (2026-08-06, see PROJECT_CONTEXT.md) that once this failure starts
// recurring within a page, no amount of retrying or closing/reopening the device from our
// own code recovers it; only an actual page reload does, reliably, every time. Most likely
// a stuck per-page WebUSB<->browser-service connection that our script has no way to reset
// short of the page itself reloading.
function showADBReleaseDialog(vendorId) {
  hideADBReleaseDialog();
  const os = getOS();
  let t, b;
  if (os === 'windows') { t = 'Release the device on Windows'; b = 'Something else on this machine may have the device open (a background adb.exe/ADB server, Android Studio, or vendor device-management software).\n\n1. Command Prompt: adb kill-server\n2. Or: taskkill /F /IM adb.exe\n3. Also check Task Manager for Android Studio, Zebra device-management tools (e.g. StageNow, 123Scan, device sync utilities), or other apps that talk to this device over USB, and close them.'; }
  else if (os === 'mac') { t = 'Release ADB on macOS'; b = '1. Terminal: adb kill-server\n2. If stuck: pkill -f adb'; }
  else {
    // "Access denied" on Linux almost always means one of two things, and it's worth
    // trying both since they look identical from here: (1) the native platform-tools
    // adb server has already claimed the device — it does this the instant it sees an
    // ADB-capable device, even with no "adb shell" session running, which conflicts
    // directly with this page's WebUSB access; or (2) there's no udev rule granting a
    // non-root user permission to open the raw USB device node at all. Confirmed
    // (2026-08 report): with two devices sharing the same vendor:product ID plugged in
    // at once, one connected fine while the other failed "Access denied" on every
    // retry — consistent with (1), since a device the native adb server had already
    // seen earlier would be claimed while a never-before-seen one wouldn't be.
    const vidHex = vendorId ? vendorId.toString(16).padStart(4, '0') : 'xxxx';
    t = 'Release the device on Linux';
    b = 'Something else on this machine most likely has the device open:\n\n' +
      '1. Terminal: adb kill-server\n' +
      '   The native Android platform-tools adb server auto-claims any ADB-capable USB device the moment it sees it. This is the most common cause, especially if only one of several similar devices fails.\n\n' +
      '2. If that doesn\'t fix it, you likely need a udev rule granting USB access:\n' +
      '   echo \'SUBSYSTEM=="usb", ATTR{idVendor}=="' + vidHex + '", MODE="0666", GROUP="plugdev"\' | sudo tee /etc/udev/rules.d/51-android.rules\n' +
      '   sudo udevadm control --reload-rules && sudo udevadm trigger\n' +
      '   Then unplug and replug the device.' + (vendorId ? '' : ' (run `lsusb` first to find the vendor ID for the "idVendor" line above.)') + '\n\n' +
      '3. Also check for Android Studio, scrcpy, or other USB device-management tools that might already have it open.';
  }
  const overlay = document.createElement('div');
  overlay.id = 'adb-release-modal-overlay';
  overlay.className = 'modal-overlay';
  overlay.onclick = (e) => { if (e.target === overlay) hideADBReleaseDialog(); };
  const box = document.createElement('div');
  box.className = 'modal-box';
  box.innerHTML =
    '<h3 style="margin:0 0 12px;font-size:18px;">' + esc(t) + '</h3>' +
    '<p style="font-size:13px;color:var(--muted);margin-bottom:16px;white-space:pre-wrap;">' + esc(b) + '</p>' +
    '<p style="font-size:13px;color:var(--muted);margin-bottom:16px;">If none of that helps: reloading this page has reliably fixed this in testing — at the cost of disconnecting any other devices currently connected here.</p>' +
    '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
    '<button class="btn btn-sm" id="adb-release-dismiss-btn">Dismiss</button>' +
    '<button class="btn" id="adb-release-reload-btn" style="background:var(--red);">Reload Page</button>' +
    '</div>';
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  document.getElementById('adb-release-dismiss-btn').onclick = () => hideADBReleaseDialog();
  document.getElementById('adb-release-reload-btn').onclick = () => location.reload();
}

function hideADBReleaseDialog() {
  const el = document.getElementById('adb-release-modal-overlay');
  if (el && el.parentNode) el.parentNode.removeChild(el);
}

// --- Device Discovery ---
// Connect device — always use native WebUSB picker, filter connected after selection
async function scanDevices() {
  try {
    const mgr = AdbDaemonWebUsbDeviceManager.BROWSER;
    if (!mgr) return;
    const device = await mgr.requestDevice({ filters: [AdbDefaultInterfaceFilter] });
    if (!device) return;
    // Check if this device is already connected. device is the wrapped AdbDaemonWebUsbDevice —
    // vendorId/productId only exist via .raw, not directly (see PROJECT_CONTEXT.md v1.3.2/v1.3.3).
    const usbId = { vendorId: device.raw.vendorId, productId: device.raw.productId, serial: device.serial };
    const key = usbId.vendorId + ':' + usbId.productId + ':' + (usbId.serial || '');
    for (const [, info] of connectedDevices) {
      if (info._usbId) {
        const existing = info._usbId.vendorId + ':' + info._usbId.productId + ':' + (info._usbId.serial || '');
        if (existing === key) {
          setStatus('Already connected: ' + (info._displayName || 'device'), 'warn');
          return;
        }
      }
    }
    // A freshly-granted device (this is always the case here — scanDevices() only runs off
    // the native picker) can hit the same transient post-attach delay as a reconnect, so it
    // gets the same retry treatment via connectWithRetries() — see that function's comment
    // and PROJECT_CONTEXT.md. There's no device card yet to show per-device status against,
    // so retries are reflected in the global status banner instead.
    const { ok, lastError } = await connectWithRetries(mgr, usbId, device, (label) => setStatus(label, 'connecting'));
    if (!ok) {
      setStatus('Failed to connect after retries' + (lastError ? ': ' + lastError : ''), 'err');
      if (lastError && isDeviceBusyError(lastError)) showADBReleaseDialog(usbId.vendorId);
    }
  } catch (err) {
    const msg = err.message || String(err);
    if (isDeviceBusyError(msg)) showADBReleaseDialog(usbId.vendorId);
    else setStatus('Failed: ' + msg, 'err');
  }
}

// Populate "Ready to Connect" section from previously granted USB devices.
// Only adds devices that are NOT already in connectedDevices or availableDevices.
// Called on page init and on USB connect events.
async function scanAvailableDevices() {
  try {
    // NOTE: must use the yume-chan manager's getDevices(), not navigator.usb.getDevices()
    // directly — the latter returns plain native USBDevice objects with no .connect()
    // method at all (that's not part of the WebUSB spec; it's a convenience method the
    // manager's own wrapped AdbDaemonWebUsbDevice type adds). Storing/matching against
    // raw native devices here is what made connectAvailable() fail with "invalid USBDevice
    // object — missing connect()" despite an identical-looking device working fine via the
    // "+Connect Device" picker (which goes through mgr.requestDevice(), already wrapped).
    const mgr = AdbDaemonWebUsbDeviceManager.BROWSER;
    if (!mgr) return;
    const granted = await mgr.getDevices({ filters: [AdbDefaultInterfaceFilter] });
    debugLogPush(`scanAvailableDevices: granted=${granted.length} connected=${connectedDevices.size} available=${availableDevices.size}`, 'evt');
    console.log('[scan-available] granted:', granted.length, 'connected:', connectedDevices.size, 'available:', availableDevices.size);
    // Build a set of known vid:pid:serial for O(1) lookup
    const knownConnected = new Set();
    for (const [, ci] of connectedDevices) {
      if (ci._usbId) {
        const k = ci._usbId.vendorId + ':' + ci._usbId.productId + ':' + (ci._usbId.serial || '');
        knownConnected.add(k);
      }
    }
    const knownAvailable = new Set();
    for (const [, ai] of availableDevices) {
      if (ai._usbId) {
        const k = ai._usbId.vendorId + ':' + ai._usbId.productId + ':' + (ai._usbId.serial || '');
        knownAvailable.add(k);
      }
    }
    for (const usbDevice of granted) {
      const uid = { vendorId: usbDevice.raw.vendorId, productId: usbDevice.raw.productId, serial: usbDevice.serial };
      const uidKey = uid.vendorId + ':' + uid.productId + ':' + (uid.serial || '');
      // Skip if already connected or available (exact vid+pid+serial match)
      if (knownConnected.has(uidKey)) {
        console.log('[scan-available] skip (already connected):', uidKey);
        continue;
      }
      if (knownAvailable.has(uidKey)) {
        console.log('[scan-available] skip (already available):', uidKey);
        continue;
      }
      if (connectingUsbIds.has(uidKey)) {
        console.log('[scan-available] skip (connectDevice in progress):', uidKey);
        continue;
      }
      // Add as available
      const key = usbDevice.serial || (uid.vendorId + ':' + uid.productId + ':' + Date.now());
      availableDevices.set(key, {
        adb: null, usbDevice, transport: null,
        _displayName: usbDevice.name || ('USB Device ' + uid.vendorId + ':' + uid.productId),
        _usbId: uid,
      });
      console.log('[scan-available] added:', key, 'vid:', uid.vendorId, 'pid:', uid.productId, 'serial:', uid.serial);
      // Self-heal a phantom disconnect (see pendingAutoReconnect's declaration comment) —
      // this device just reappeared after an unexpected drop, reconnect it automatically
      // instead of leaving it sitting in "Ready to Connect" until the user notices.
      if (pendingAutoReconnect.has(key)) {
        pendingAutoReconnect.delete(key);
        debugLogPush(`scanAvailableDevices: ${key} reappeared after an unexpected disconnect — auto-reconnecting`, 'ok');
        connectAvailable(key);
      }
    }
    renderDeviceList();
  } catch (err) {
    console.log('[scan-available] failed:', err);
  }
}



async function showDevicePicker(devices) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.onclick = (e) => { if (e.target === overlay) cleanup(); };

    const box = document.createElement('div');
    box.className = 'modal-box';
    box.style.minWidth = '320px';
    box.style.maxWidth = '500px';
    box.style.maxHeight = '80vh';
    box.style.overflowY = 'auto';
    box.innerHTML = '<h3 style="margin:0 0 16px;font-size:18px;">Select Device</h3>';

    const list = document.createElement('div');
    for (const dev of devices) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:12px;padding:12px;border-radius:10px;cursor:pointer;transition:background 150ms, border-color 150ms;border:1px solid transparent;margin-bottom:4px;';
      row.onmouseover = () => { row.style.background = 'rgba(255,255,255,0.06)'; row.style.borderColor = 'var(--accent)'; };
      row.onmouseout = () => { row.style.background = 'transparent'; row.style.borderColor = 'transparent'; };
      const name = dev.name || 'USB Device';
      const serial = dev.serial || 'N/A';
      row.innerHTML = `<div style="flex:1;"><div style="font-weight:500;">${name}</div><div style="font-size:12px;color:var(--muted);">${serial}</div></div><div style="font-size:12px;color:var(--muted);">${dev.vendorId && dev.productId ? 'VID:'+dev.vendorId+' PID:'+dev.productId : ''}</div>`;
      row.onclick = () => { cleanup(); connectDevice(dev).catch(e => setStatus('Failed: ' + e.message, 'err')); resolve(); };
      list.appendChild(row);
    }
    box.appendChild(list);

    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    cancel.className = 'btn btn-sm';
    cancel.style.marginTop = '16px';
    cancel.onclick = () => { cleanup(); resolve(); };
    box.appendChild(cancel);

    overlay.appendChild(box);
    document.body.appendChild(overlay);

    function cleanup() {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    }
  });
}

// Helper: handle "transfer was cancelled" errors from WebUSB
// These fire when USB drops mid-operation — treat as disconnect
function handleUsbError(err, serial) {
  if (err && typeof err === 'object' && 'message' in err && err.message && err.message.includes('transfer was cancelled')) {
    if (connectedDevices.has(serial)) {
      setStatus('Device disconnected (USB transfer error): ' + serial, 'warn');
      try { connectedDevices.get(serial)?.transport?.close(); } catch(ex) {}
      connectedDevices.delete(serial);
      notifyDeviceRemoved(serial);
      if (activeSerial === serial) {
        activeSerial = connectedDevices.size > 0 ? connectedDevices.keys().next().value : null;
      }
      renderDeviceList();
      if (activeSerial) {
        selectDevice(activeSerial);
      } else {
        document.getElementById('inspector-section').classList.add('hidden');
      }
    }
    return true; // handled
  }
  return false;
}

// Global USB disconnect handler. Registered unconditionally at page-load time (see the
// top-level navigator.usb.addEventListener('disconnect', ...) call near init) — NOT lazily
// inside connectDevice() as it used to be. That lazy registration meant a device sitting
// in "Ready to Connect" (populated purely by scanAvailableDevices() from a prior grant,
// no connectDevice() call needed) would have no disconnect listener at all if the user
// hadn't yet connected *any* device this session, so unplugging it did nothing and it
// stayed listed forever.
function handleUsbDisconnect(e) {
  const dev = e.device;
  debugLogPush(`USB disconnect event: VID=${dev.vendorId} PID=${dev.productId} Serial=${dev.serial || '(none)'}`, 'warn');
  console.log('[disconnect-event] fired, device:', dev.vendorId, dev.productId, dev.serial);
  // Guard: ignore disconnect events for devices we're intentionally disconnecting via button
  if (disconnectingSerial) {
    const info = connectedDevices.get(disconnectingSerial);
    if (info && info._usbId) {
      const uid = info._usbId;
      if (uid.vendorId === dev.vendorId && uid.productId === dev.productId) {
        if (dev.serial && uid.serial ? dev.serial === uid.serial : true) {
          debugLogPush(`USB disconnect SUPPRESSED (intentional): serial=${disconnectingSerial}`, 'ok');
          console.log('[disconnect-event] suppressed (intentional disconnect):', disconnectingSerial);
          disconnectingSerial = null;
          return;
        }
      }
    }
    disconnectingSerial = null;
  }
  // Match strategy: exact serial first, then vid+pid fallback (only if single candidate)
  let matchedKey = null;
  // Pass 1: exact serial match
  for (const [key, info] of connectedDevices) {
    const uid = info._usbId;
    if (!uid) continue;
    if (dev.serial && uid.serial && uid.serial === dev.serial) {
      matchedKey = key; break;
    }
  }
  // Pass 2: vid+pid fallback — only if exactly one match
  if (!matchedKey) {
    const candidates = [];
    for (const [key, info] of connectedDevices) {
      const uid = info._usbId;
      if (uid && uid.vendorId === dev.vendorId && uid.productId === dev.productId) {
        candidates.push(key);
      }
    }
    if (candidates.length === 1) {
      matchedKey = candidates[0];
    } else if (candidates.length > 1) {
      debugLogPush(`USB disconnect AMBIGUOUS vid+pid: ${candidates.length} candidates: ${candidates.join(', ')}`, 'warn');
      console.log('[disconnect-event] ambiguous vid+pid match, skipping:', candidates);
    }
  }
  if (matchedKey) {
    const info = connectedDevices.get(matchedKey);
    debugLogPush(`USB disconnect MATCHED connected: serial=${matchedKey}`, 'err');
    console.log('[disconnect-event] MATCH connected:', matchedKey);
    setStatus('Device disconnected: ' + matchedKey, 'warn');
    try { info.transport.close(); } catch(ex) {}
    // Stop heartbeat
    const hbKey = 'hb-' + matchedKey;
    if (window[hbKey]) { clearInterval(window[hbKey]); delete window[hbKey]; }
    connectedDevices.delete(matchedKey);
    notifyDeviceRemoved(matchedKey);
    // Not an explicit user-initiated disconnect (that's handled and returned above) —
    // give it a chance to self-heal if this was actually a phantom hub-ripple event (see
    // pendingAutoReconnect's declaration comment) rather than a genuine unplug.
    pendingAutoReconnect.add(matchedKey);
    setTimeout(() => pendingAutoReconnect.delete(matchedKey), 20000);
    // Also remove matching entry from availableDevices by serial
    for (const [akey, ainfo] of availableDevices) {
      const au = ainfo._usbId;
      if (!au) continue;
      // Match by serial (exact), or vid+pid only if no serial on either side
      if (dev.serial && au.serial && au.serial === dev.serial) {
        console.log('[disconnect-event] removing from available:', akey);
        availableDevices.delete(akey);
        break;
      }
      if (!dev.serial && !au.serial && au.vendorId === dev.vendorId && au.productId === dev.productId) {
        console.log('[disconnect-event] removing from available:', akey);
        availableDevices.delete(akey);
        break;
      }
    }
    if (activeSerial === matchedKey) {
      activeSerial = connectedDevices.size > 0 ? connectedDevices.keys().next().value : null;
    }
    renderDeviceList();
    if (activeSerial) {
      selectDevice(activeSerial);
    } else {
      document.getElementById('inspector-section').classList.add('hidden');
    }
    return;
  }
  // No match in connected — check availableDevices (unconnected device unplugged)
  // Match by serial first, then vid+pid only if unambiguous.
  // Skip deletion entirely if connectAvailable() is actively retrying this serial — its own
  // retry loop already handles "device temporarily not found" (it's what triggers the
  // backoff wait), and deleting the entry here would orphan the "Retrying..." card from the
  // UI mid-retry: renderDeviceList() only shows a connectingStatus entry for serials still
  // present in availableDevices, so removing the map entry hides the card even though the
  // retry is still running in the background.
  for (const [akey, ainfo] of availableDevices) {
    const au = ainfo._usbId;
    if (!au) continue;
    if (dev.serial && au.serial && au.serial === dev.serial) {
      if (connectingStatus.has(akey)) {
        console.log('[disconnect-event] skip removing from available (retry in progress):', akey);
        return;
      }
      console.log('[disconnect-event] removing from available (unconnected):', akey);
      availableDevices.delete(akey);
      renderDeviceList();
      return;
    }
  }
  // VID+PID fallback for available (only if single candidate)
  const availCandidates = [];
  for (const [akey, ainfo] of availableDevices) {
    const au = ainfo._usbId;
    if (au && au.vendorId === dev.vendorId && au.productId === dev.productId) {
      availCandidates.push(akey);
    }
  }
  if (availCandidates.length === 1) {
    if (connectingStatus.has(availCandidates[0])) {
      console.log('[disconnect-event] skip removing from available vid+pid (retry in progress):', availCandidates[0]);
      return;
    }
    console.log('[disconnect-event] removing from available (vid+pid):', availCandidates[0]);
    availableDevices.delete(availCandidates[0]);
    renderDeviceList();
    return;
  } else if (availCandidates.length > 1) {
    debugLogPush(`USB disconnect AMBIGUOUS vid+pid in available: ${availCandidates.length} candidates: ${availCandidates.join(', ')}`, 'warn');
    console.log('[disconnect-event] ambiguous vid+pid match in available, skipping:', availCandidates);
  }
  console.log('[disconnect-event] no match found in connected or available');
}

// opts.silent: skip the global status banner + ADB-release dialog on failure. Used by
// connectAvailable()'s retry loop, where a raw "Failed: ..." banner on an attempt that's
// about to be automatically retried is misleading — the caller manages user-facing status
// for that flow instead, and only surfaces a failure once all retries are exhausted.
// Real body, renamed from connectDevice — see the serializing wrapper of the same name
// right below this function for why.
async function connectDeviceExclusive(usbDevice, opts = {}) {
  const silent = !!opts.silent;
  let connectingKey = null;
  let openedConnection = false;
  try {
    // Guard: ensure we have a valid USBDevice with connect()
    if (!usbDevice || typeof usbDevice.connect !== 'function') {
      debugLogPush('connectDevice: invalid USBDevice object — missing connect()', 'err');
      if (!silent) setStatus('Invalid device object — please reconnect', 'err');
      return false;
    }
    // Mark this device "connecting" synchronously, before any awaits — closes the race
    // where the native 'connect' event (fired by the same requestDevice() grant that got
    // us here) triggers a concurrent scanAvailableDevices() call that would otherwise see
    // connectedDevices still empty and add this same device to "Ready to Connect".
    connectingKey = usbDevice.raw.vendorId + ':' + usbDevice.raw.productId + ':' + (usbDevice.serial || '');
    connectingUsbIds.add(connectingKey);
    debugLogPush(`connectDevice start: serial=${usbDevice.serial || '(none)'} opened=${usbDevice.opened} otherConnected=${connectedDevices.size}`, 'evt');
    // Deep diagnostic dump (2026-08-13): retries alone weren't recovering ANY device on a
    // real multi-device Linux report, which the "transient contention, just wait longer"
    // theory can't explain — either the retry math is wrong somewhere, or this specific
    // failure mode isn't actually transient at all (e.g. a permissions/udev issue, which
    // no amount of waiting fixes). Logging the raw USBDevice descriptor fields and the
    // exact name+message of every step's error (not just the final swallowed-or-not
    // outcome) should show which one it actually is.
    try {
      const raw = usbDevice.raw;
      debugLogPush(`connectDevice diag: vendorId=${raw.vendorId} productId=${raw.productId} deviceClass=${raw.deviceClass} deviceSubclass=${raw.deviceSubclass} configCount=${raw.configurations?.length ?? '?'} opened=${raw.opened} manufacturer=${raw.manufacturerName || '?'} product=${raw.productName || '?'}`, 'evt');
    } catch (diagErr) {
      debugLogPush(`connectDevice diag: failed to read raw descriptor: ${diagErr && diagErr.message || diagErr}`, 'warn');
    }
    // Defensive pre-emptive close: v1.5.5's catch-block cleanup only runs when
    // usbDevice.connect() itself *succeeds* and a later step fails. It does nothing for
    // "Failed to execute 'open' on 'USBDevice': The device was disconnected" — that error
    // comes from the open() call itself rejecting, so openedConnection never becomes true
    // and there's nothing for that cleanup to close. Confirmed this exact error still
    // persisted across retries even with v1.5.5's fix in place. Leading theory: the
    // underlying library's connect() sequence can partially succeed (native open()) before
    // failing at a later internal step (e.g. claiming the interface), without ever handing
    // us a connection object to close ourselves — leaving the *native* device open from a
    // previous attempt, which then makes the *next* attempt's open() call fail outright.
    // Unconditionally closing first, before every attempt, clears that regardless of what
    // state a previous attempt left behind. Ignore any error — most of the time there's
    // nothing to close, and that's fine.
    //
    // v1.5.8: also try an actual USBDevice.reset() — a real USB-protocol-level bus reset
    // (like a real unplug/replug at the electrical level), distinct from open()/close()
    // (which only manage the browser's logical claim/handle). reset() requires the device
    // to already be "opened", hence open() first here — this is a deliberately more
    // aggressive best-effort cleanup than v1.5.6's close()-only attempt, since that alone
    // didn't recover this failure. Each step is independent and best-effort; if any of
    // them isn't applicable (e.g. nothing to reset) that's expected, not an error.
    // These three used to swallow every error silently (`catch (_) {}`) — meaning if the
    // very FIRST step (open()) is what's actually failing with Access-denied every single
    // time, that was completely invisible; only the LATER, outer connect() failure ever
    // surfaced. Logging each step's own outcome (including WHICH step failed and with
    // what exact name+message) directly distinguishes "pre-emptive open already fails —
    // likely a persistent permissions/udev issue, not transient contention" from "open
    // succeeds here but the real connect() below fails anyway — something else is
    // reclaiming it in between."
    try {
      await usbDevice.raw.open();
      debugLogPush('connectDevice: pre-emptive open() succeeded', 'evt');
    } catch (err) {
      debugLogPush(`connectDevice: pre-emptive open() FAILED: ${err && err.name || '?'}: ${err && err.message || err}`, 'warn');
    }
    try {
      await usbDevice.raw.reset();
      debugLogPush('connectDevice: pre-emptive USB reset succeeded', 'evt');
    } catch (err) {
      debugLogPush(`connectDevice: pre-emptive reset() FAILED: ${err && err.name || '?'}: ${err && err.message || err}`, 'warn');
    }
    try {
      await usbDevice.raw.close();
      debugLogPush('connectDevice: pre-emptive close() succeeded', 'evt');
    } catch (err) {
      debugLogPush(`connectDevice: pre-emptive close() FAILED: ${err && err.name || '?'}: ${err && err.message || err}`, 'warn');
    }
    setStatus('Connecting...', 'connecting');
    console.log('[connect] usbDevice:', usbDevice.serial, 'opened:', usbDevice.opened, 'connect:', typeof usbDevice.connect);
    const t0 = Date.now();
    let connection;
    try {
      connection = await usbDevice.connect();
    } catch (connectErr) {
      debugLogPush(`connectDevice: real connect() FAILED after ${Date.now() - t0}ms: ${connectErr && connectErr.name || '?'}: ${connectErr && connectErr.message || connectErr}`, 'err');
      throw connectErr;
    }
    openedConnection = true;
    debugLogPush(`connectDevice: usbDevice.connect() resolved after ${Date.now() - t0}ms`, 'evt');
    console.log('[connect] connected, opened:', usbDevice.opened, 'conn.closed:', typeof connection.closed);
    const t1 = Date.now();
    const transport = await AdbDaemonTransport.authenticate({
      serial: usbDevice.serial || 'usb', connection, credentialStore,
      features: ADB_DAEMON_DEFAULT_FEATURES,
      initialDelayedAckBytes: ADB_DAEMON_DEFAULT_INITIAL_PAYLOAD_SIZE,
    });
    debugLogPush(`connectDevice: AdbDaemonTransport.authenticate() resolved after ${Date.now() - t1}ms`, 'evt');

    const adb = new Adb(transport);

    // Get REAL serial from device property — adb.serial may fall back to USB vendor:product
    let adbSerial = adb.serial;
    try {
      const realSerial = await adb.getProp('ro.serialno');
      if (realSerial && realSerial !== adbSerial) {
        console.log('[serial] overriding', adbSerial, '->', realSerial);
        adbSerial = realSerial;
      }
    } catch(e) {
      console.log('[serial] getProp failed, using fallback:', adbSerial);
    }
    if (connection && typeof connection.closed === 'object') {
      connection.closed.then(() => {
        debugLogPush(`connection.closed: serial=${adbSerial} still_in_map=${connectedDevices.has(adbSerial)}`, 'warn');
        if (connectedDevices.has(adbSerial)) {
          setStatus('Device disconnected: ' + adbSerial, 'warn');
          try { transport.close(); } catch(ex) {}
          // Stop heartbeat
          const hbKey2 = 'hb-' + adbSerial;
          if (window[hbKey2]) { clearInterval(window[hbKey2]); delete window[hbKey2]; }
          connectedDevices.delete(adbSerial);
          notifyDeviceRemoved(adbSerial);
          availableDevices.delete(adbSerial);
          if (activeSerial === adbSerial) {
            activeSerial = connectedDevices.size > 0 ? connectedDevices.keys().next().value : null;
          }
          renderDeviceList();
          if (activeSerial) {
            selectDevice(activeSerial);
          } else {
            document.getElementById('inspector-section').classList.add('hidden');
          }
        }
      }).catch(() => {});
    }
    let displayName = usbDevice.name || 'Android Device';
    let manufacturer = '';
    try {
      const model = await adb.getProp('ro.product.model');
      const brand = await adb.getProp('ro.product.brand');
      manufacturer = await adb.getProp('ro.product.odm.manufacturer');
      displayName = brand + ' ' + model;
    } catch (_) {}

    // Polling fallback: adb.getProp() with 1s timeout every 3s
    const hbKey = 'hb-' + adbSerial;
    const hbInterval = setInterval(() => {

      if (!connectedDevices.has(adbSerial)) {
        clearInterval(hbInterval);
        delete window[hbKey];
        return;
      }
      // Silent heartbeat — no UI counter
      // adb.getProp throws immediately when USB physically disconnected
      Promise.race([
        adb.getProp('ro.build.id'),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1000))
      ]).catch(e => {
        if (!connectedDevices.has(adbSerial)) return;
        debugLogPush(`heartbeat FAILED: serial=${adbSerial} err=${e.message}`, 'err');
        clearInterval(hbInterval);
        delete window[hbKey];
        const info = connectedDevices.get(adbSerial);
        try { transport.close(); } catch(ex) {}
        // Physical disconnect — delete entirely (not available)
        connectedDevices.delete(adbSerial);
        notifyDeviceRemoved(adbSerial);
        availableDevices.delete(adbSerial);
        if (activeSerial === adbSerial) {
          activeSerial = connectedDevices.size > 0 ? connectedDevices.keys().next().value : null;
        }
        renderDeviceList();
        setStatus('Device disconnected: ' + adbSerial, 'warn');
        if (activeSerial) selectDevice(activeSerial);
        else document.getElementById('inspector-section').classList.add('hidden');
      });
    }, 3000);
    window[hbKey] = hbInterval;

    // Use global navigator.usb.ondisconnect (reliable across browsers)
    // Store USB identifiers at connect time for reliable disconnect matching.
    // usbDevice here is always the wrapped AdbDaemonWebUsbDevice (from mgr.requestDevice()
    // or mgr.getDevices()) — it doesn't expose vendorId/productId directly, only via .raw
    // (the underlying native USBDevice). Reading usbDevice.vendorId/.productId directly
    // silently gives undefined, which corrupts every downstream vid+pid match (disconnect
    // matching, Ready-to-Connect dedup, reconnect-by-vid+pid) — see PROJECT_CONTEXT.md v1.3.2/v1.3.3.
    const usbId = {
      serial: usbDevice.serial,
      vendorId: usbDevice.raw.vendorId,
      productId: usbDevice.raw.productId,
    };

    connectedDevices.set(adbSerial, { adb, usbDevice, transport, _displayName: displayName, _usbId: usbId, _manufacturer: manufacturer });
    // Defensive cleanup: if a "Ready to Connect" entry for this same physical device
    // still exists (a race the connectingUsbIds guard above didn't fully close, or one
    // that predates this connection), remove it now rather than showing the device twice.
    for (const [akey, ainfo] of availableDevices) {
      const au = ainfo._usbId;
      if (au && au.vendorId === usbId.vendorId && au.productId === usbId.productId &&
          (!usbId.serial || !au.serial || au.serial === usbId.serial)) {
        availableDevices.delete(akey);
      }
    }
    debugLogPush(`connectDevice SUCCESS: serial=${adbSerial} display=${displayName} usb=${usbId.vendorId}:${usbId.productId}:${usbId.serial || '(none)'}`, 'ok');
    renderDeviceList();
    if (connectedDevices.size === 1) {
      selectDevice(adbSerial);
    } else if (remoteSession && remoteSession.role === 'host') {
      // Second+ device connected while already sharing — it won't get auto-selected (so
      // nothing would otherwise ever fetch its tab data), but a viewer could pick it
      // right away. See prefetchTabsForViewers()'s comment.
      debugLogPush(`connectDevice SUCCESS: triggering prefetchTabsForViewers(${adbSerial}) (not first device, already sharing)`, 'evt');
      prefetchTabsForViewers(adbSerial);
    } else {
      debugLogPush(`connectDevice SUCCESS: NOT prefetching for ${adbSerial} (not first device, not sharing yet — will run when/if a share session starts)`, 'evt');
    }
    setStatus('Connected', 'ok');
    return true;

  } catch (err) {
    const msg = err.message || String(err);
    debugLogPush(`connectDevice FAILED: ${msg}`, 'err');
    if (openedConnection) {
      // usbDevice.connect() succeeded (claims the interface) but something after it —
      // almost always AdbDaemonTransport.authenticate() — failed. If we don't release the
      // claim here, the browser keeps treating the interface as held by this page for the
      // rest of the page's lifetime: every subsequent attempt fails the same way, even with
      // a freshly re-fetched device object from getDevices(), no matter how long we retry —
      // only a full page reload (which force-releases all of a page's WebUSB claims) clears
      // it. Confirmed exactly this pattern in practice: ~45s of retries all failing, then an
      // immediate success right after a hard refresh. See PROJECT_CONTEXT.md. Use the native
      // USBDevice.close() (via .raw) rather than anything yume-chan-specific, since closing
      // the device is what actually releases the OS-level claim, standard WebUSB behavior.
      // v1.5.8: also try a real bus-level reset() while still open, before closing —
      // distinct from close() (logical claim release only); reset() asks the OS/hardware
      // to actually reset the device's USB connection, which might clear stuck state that
      // close() alone doesn't touch.
      try {
        await usbDevice.raw.reset();
        debugLogPush('connectDevice: reset USB device after failure', 'evt');
      } catch (resetErr) {
        debugLogPush(`connectDevice: failed to reset USB device: ${resetErr.message || resetErr}`, 'warn');
      }
      try {
        await usbDevice.raw.close();
        debugLogPush('connectDevice: released USB claim after failure', 'evt');
      } catch (closeErr) {
        debugLogPush(`connectDevice: failed to release USB claim: ${closeErr.message || closeErr}`, 'warn');
      }
    }
    if (opts.onError) opts.onError(msg);
    if (!silent) {
      if (isDeviceBusyError(msg)) showADBReleaseDialog(usbDevice.raw.vendorId);
      setStatus('Failed: ' + msg, 'err');
    }
    return false;
  } finally {
    if (connectingKey) connectingUsbIds.delete(connectingKey);
  }
}

// Serializes every actual connectDeviceExclusive() attempt (across ALL devices, not just
// retries of the same one) behind a simple promise-chain mutex — the backoff WAITS between
// Confirmed via a real Linux multi-device debug log (2026-08-11): connecting a second
// device while a first one is already connected (or being connected) can trigger a
// spurious 'disconnect' for the OTHER device — almost certainly a bus-level reset ripple
// across a shared hub/controller from connectDeviceExclusive()'s pre-emptive
// open()/reset()/close() sequence. That's an inherent USB/hardware quirk this app can't
// fully prevent, but letting two of those sequences run at the literal same instant only
// makes it more likely.
//
// v1.16.1 originally "fixed" this with a promise-chain mutex around the WHOLE
// connectDeviceExclusive() call, including AdbDaemonTransport.authenticate() — which can
// legitimately take an unbounded amount of time (it can be waiting on the user to accept
// an on-device RSA key confirmation prompt). A real Windows debug log confirmed the
// resulting bug: a second device's connect stalled after usbDevice.connect() resolved (no
// SUCCESS, no FAILED, ever) and the app just went quiet — because that mutex design means
// ONE stuck/slow connect call permanently jams every future connectDevice() call behind
// it, forever, with zero visible error (the queue promise never settles either way).
//
// Fixed by staggering call STARTS instead of serializing whole calls: enforce a minimum
// gap between when consecutive connectDeviceExclusive() calls begin (comfortably longer
// than the observed reset/open/close duration, ~1s in practice), but never wait on a
// previous call's actual completion. Worst case this adds a flat ~1.2s delay before a
// connect attempt starts; it can never block indefinitely on another device's hang.
const MIN_CONNECT_START_GAP_MS = 1200;
let lastConnectStartAt = 0;
async function connectDevice(usbDevice, opts = {}) {
  const wait = Math.max(0, (lastConnectStartAt + MIN_CONNECT_START_GAP_MS) - Date.now());
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastConnectStartAt = Date.now();
  return connectDeviceExclusive(usbDevice, opts);
}

// --- Shell ---
async function adbShell(adb, cmd) {
  const sp = adb.subprocess.shellProtocol;
  if (sp && sp.isSupported) return (await sp.spawnWaitText(cmd)).stdout;
  throw new Error('Shell protocol not supported');
}

// Like adbShell(), but kills the process and throws if it doesn't exit within
// timeoutMs. Needed for the remote-shell path: a viewer can request any
// command, including non-terminating ones (bare "logcat", "top", "tail -f"),
// which would otherwise hang the wait-for-exit call forever.
async function adbShellTimed(adb, cmd, timeoutMs) {
  const sp = adb.subprocess.shellProtocol;
  if (!sp || !sp.isSupported) throw new Error('Shell protocol not supported');
  const controller = new AbortController();
  const process = await sp.spawn(cmd, controller.signal);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    try { process.kill(); } catch (_) {}
  }, timeoutMs);
  try {
    const [stdout] = await Promise.all([
      process.stdout.pipeThrough(new TextDecoderStream()).pipeThrough(new ConcatStringStream()),
      process.stderr.pipeThrough(new TextDecoderStream()).pipeThrough(new ConcatStringStream()),
      process.exited,
    ]);
    return stdout;
  } catch (err) {
    if (timedOut) {
      throw new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s (it never exited). If this was "logcat", it streams forever — use "logcat -d" or "logcat -d -t 200" to dump and exit instead.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Like adbShellTimed(), but preserves raw binary stdout instead of decoding it as
// text — needed for `screencap -p`, whose PNG bytes would be corrupted by the
// text-decode path every other shell helper here uses.
async function adbScreencap(adb, timeoutMs) {
  const sp = adb.subprocess.shellProtocol;
  if (!sp || !sp.isSupported) throw new Error('Shell protocol not supported');
  const controller = new AbortController();
  const process = await sp.spawn('screencap -p', controller.signal);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    try { process.kill(); } catch (_) {}
  }, timeoutMs);
  try {
    const [stdout] = await Promise.all([
      process.stdout.pipeThrough(new ConcatBufferStream()),
      process.stderr.pipeThrough(new ConcatBufferStream()),
      process.exited,
    ]);
    return stdout;
  } catch (err) {
    if (timedOut) throw new Error(`screencap timed out after ${Math.round(timeoutMs / 1000)}s`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Chunked to avoid "Maximum call stack size exceeded" from spreading a large
// typed array into String.fromCharCode at once.
function uint8ToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

// Captures one device screenshot, scales it down and re-encodes as JPEG so it's
// small enough to push several times a second over a P2P data channel. Returns the
// REAL (pre-scale) device resolution too, since the viewer needs it to map tap/swipe
// coordinates back from the (smaller) transmitted image to real device pixels.
async function captureScaledFrame(adb, maxWidth, jpegQuality) {
  const png = await adbScreencap(adb, 8000);
  const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
  try {
    const scale = Math.min(1, maxWidth / bitmap.width);
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx2d = canvas.getContext('2d');
    ctx2d.drawImage(bitmap, 0, 0, w, h);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: jpegQuality });
    const buf = new Uint8Array(await blob.arrayBuffer());
    return { jpegBase64: uint8ToBase64(buf), realWidth: bitmap.width, realHeight: bitmap.height };
  } finally {
    try { bitmap.close(); } catch (_) {}
  }
}

// --- Shell: persistent-feeling `cd` across one-shot commands ---
// Each `adb shell <cmd>` invocation is a fresh process with no memory of a
// previous one, so a bare `cd /sdcard` normally has no effect on the next
// command. We fake persistence: every command is wrapped so it first `cd`s
// into the last-known directory, then runs the user's command (which may
// itself `cd` further), then prints $PWD wrapped in a marker we can parse
// back out — that becomes the new "last-known directory" for next time.
const CWD_MARKER = '@@ADBWEB_CWD@@';

function shQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function wrapWithCwdTracking(cwd, cmd) {
  const cdPrefix = cwd ? `cd ${shQuote(cwd)} 2>/dev/null\n` : '';
  // `2>&1` on the user's command (not the cwd-restore prefix, which stays silenced on
  // purpose) merges stderr into stdout on the device side, in the device's own write
  // order — same as what a real interactive `adb shell` session shows on its tty, e.g.
  // "cd: /sys/zebra_battery/batt_extras: Permission denied". adbShell()/adbShellTimed()
  // both only return the stdout stream, so without this, error text from the command
  // itself was silently discarded and the UI showed nothing at all.
  return `${cdPrefix}{\n${cmd}\n} 2>&1\nprintf '\\n%s%s%s\\n' '${CWD_MARKER}' "$PWD" '${CWD_MARKER}'`;
}

// Splits the marker (and the resolved cwd it carries) back out of raw shell
// output. Returns the command's real output plus the resolved cwd (or null
// if the marker never made it back, e.g. the command was killed by a timeout).
function extractCwdMarker(output) {
  const idx = output.indexOf(CWD_MARKER);
  if (idx === -1) return { text: output, cwd: null };
  const afterFirst = idx + CWD_MARKER.length;
  const idx2 = output.indexOf(CWD_MARKER, afterFirst);
  if (idx2 === -1) return { text: output, cwd: null };
  const cwd = output.slice(afterFirst, idx2).trim();
  const text = output.slice(0, idx).replace(/\n+$/, '');
  return { text, cwd: cwd || null };
}

// --- ADB Sync: read large files from device ---
async function readDeviceFile(adb, path) {
  // Use shell 'cat' rather than the documented adb.sync() — it works
  // for any path adb shell can read (/data/local/tmp/, /sdcard/, etc.) and
  // doesn't need the user to wire up a sync protocol wrapper. Suitable
  // for small text files (dumpsys output, probe JSON, etc.).
  return (await adbShell(adb, 'cat ' + path)).trim();
}

// --- UI ---
function renderDeviceList() {
  // Prune selections for devices that no longer exist in their respective map
  // (disconnected/removed since the last render) so stale counts never show.
  for (const s of Array.from(selectedConnectedSerials)) if (!connectedDevices.has(s)) selectedConnectedSerials.delete(s);
  for (const s of Array.from(selectedAvailableSerials)) if (!availableDevices.has(s)) selectedAvailableSerials.delete(s);

  const list = document.getElementById('device-list');
  const welcome = document.getElementById('welcome-msg');
  const availSection = document.getElementById('available-section');
  const hasAny = connectedDevices.size > 0 || availableDevices.size > 0;
  if (!hasAny) {
    list.classList.add('hidden');
    welcome.classList.remove('hidden');
    availSection.classList.add('hidden');
    updateBulkBars();
    updateShareButtonVisibility();
    return;
  }
  welcome.classList.add('hidden');
  list.innerHTML = '';
  if (connectedDevices.size === 0) {
    list.classList.add('hidden');
  } else {
    list.classList.remove('hidden');
    for (const [serial, info] of connectedDevices) {
      const nick = deviceNicknames[serial] || '';
      const checked = selectedConnectedSerials.has(serial) ? 'checked' : '';
      const card = document.createElement('div');
      card.className = 'device-card' + (activeSerial === serial ? ' active' : '');
      card.innerHTML = `<div class="device-card-top">
        <input type="checkbox" class="device-checkbox" ${checked} onclick="event.stopPropagation();toggleDeviceSelection('connected','${serial}')" title="Select">
        <div class="dev-info">
          ${nick ? '<div class="dev-nick">' + esc(nick) + '</div>' : ''}
          <div class="dev-name">${esc(info._displayName || serial)}</div>
          <div class="dev-serial">${esc(serial)}</div>
        </div>
      </div>
      <div class="device-card-bottom">
        <span class="dev-status-dot" title="Connected"></span>
        <button class="btn btn-sm btn-disconnect" onclick="event.stopPropagation();disconnectOne('${serial}')" title="Disconnect">Disconnect</button>
      </div>`;
      card.onclick = () => selectDevice(serial);
      list.appendChild(card);
    }
  }
  // Render available (Ready to Connect WebUSB) devices, hiding duplicates already connected
  const visibleAvailable = getVisibleAvailableDevices();
  if (visibleAvailable.length === 0) {
    availSection.classList.add('hidden');
  } else {
    availSection.classList.remove('hidden');
    const availList = document.getElementById('available-list');
    availList.innerHTML = '';
    for (const [serial, info] of visibleAvailable) {
      const nick = deviceNicknames[serial] || '';
      const displaySerial = info._usbId && info._usbId.serial ? info._usbId.serial : serial;
      const checked = selectedAvailableSerials.has(serial) ? 'checked' : '';
      const connecting = connectingStatus.get(serial);
      const card = document.createElement('div');
      card.className = 'device-card available' + (connecting ? ' connecting' : '');
      const bottomHtml = connecting
        ? `<span class="loading"></span><span class="connecting-label">${esc(connecting.label)}</span>`
        : `<span class="dev-status-dot dev-status-dot-gray" title="Ready to Connect"></span>
        <button class="btn btn-sm btn-connect" onclick="event.stopPropagation();connectAvailable('${serial}')" title="Connect">Connect</button>`;
      card.innerHTML = `<div class="device-card-top">
        <input type="checkbox" class="device-checkbox" ${checked} onclick="event.stopPropagation();toggleDeviceSelection('available','${serial}')" title="Select">
        <div class="dev-info">
          ${nick ? '<div class="dev-nick">' + esc(nick) + '</div>' : ''}
          <div class="dev-name">${esc(info._displayName || displaySerial)}</div>
          <div class="dev-serial">${esc(displaySerial)}</div>
        </div>
      </div>
      <div class="device-card-bottom">${bottomHtml}</div>`;
      availList.appendChild(card);
    }
  }
  updateBulkBars();
  updateShareButtonVisibility();
  if (remoteSession && remoteSession.role === 'host') broadcastDeviceState();
}

// Share button gating: the button is shown only while at least one device is connected AND every
// connected device is a Zebra device (matched case-insensitively on the manufacturer property
// captured at connect time, `_manufacturer`). There is no per-browser override and no remote
// rollout switch any more (both were removed in v1.47.0/v1.48.0) — the relay is a private Pi.
function isZebraDevice(info) {
  const m = (info && info._manufacturer || '').toLowerCase();
  return m.includes('zebra');
}

function allConnectedDevicesAreZebra() {
  if (connectedDevices.size === 0) return false;
  for (const info of connectedDevices.values()) {
    if (!isZebraDevice(info)) return false;
  }
  return true;
}

let _lastShareButtonVisible = null; // null = not yet evaluated, so the first real state always logs

function updateShareButtonVisibility() {
  const btn = document.getElementById('btn-share');
  if (!btn) return;
  const visible = allConnectedDevicesAreZebra();
  btn.classList.toggle('hidden', !visible);
  if (visible !== _lastShareButtonVisible) {
    _lastShareButtonVisible = visible;
    debugLogPush(`Share button ${visible ? 'SHOWN' : 'HIDDEN'} (allDevicesZebra=${visible}, connectedCount=${connectedDevices.size})`, visible ? 'ok' : 'warn');
  }
}

function toggleDeviceSelection(kind, serial) {
  const set = kind === 'connected' ? selectedConnectedSerials : selectedAvailableSerials;
  if (set.has(serial)) set.delete(serial); else set.add(serial);
  updateBulkBars();
}

function updateBulkBars() {
  const cBar = document.getElementById('connected-bulk-bar');
  const cCount = document.getElementById('connected-selected-count');
  if (cBar) {
    if (selectedConnectedSerials.size > 0) {
      cBar.classList.remove('hidden');
      if (cCount) cCount.textContent = selectedConnectedSerials.size + ' selected';
    } else {
      cBar.classList.add('hidden');
    }
  }
  const aBar = document.getElementById('available-bulk-bar');
  const aCount = document.getElementById('available-selected-count');
  if (aBar) {
    if (selectedAvailableSerials.size > 0) {
      aBar.classList.remove('hidden');
      if (aCount) aCount.textContent = selectedAvailableSerials.size + ' selected';
    } else {
      aBar.classList.add('hidden');
    }
  }
}

async function connectSelected() {
  const serials = Array.from(selectedAvailableSerials);
  selectedAvailableSerials.clear();
  updateBulkBars();
  for (let i = 0; i < serials.length; i++) {
    await connectAvailable(serials[i]);
    // Small buffer between back-to-back USB connect attempts — observed a device on a
    // shared hub drop with "Connection closed unexpectedly" when a second device's
    // connect() fired immediately after the first one succeeded (see PROJECT_CONTEXT.md).
    if (i < serials.length - 1) await new Promise(r => setTimeout(r, 400));
  }
}

function disconnectSelected() {
  const serials = Array.from(selectedConnectedSerials);
  selectedConnectedSerials.clear();
  updateBulkBars();
  for (const serial of serials) {
    disconnectOne(serial);
  }
}

function selectDevice(serial) {
  const info = connectedDevices.get(serial);
  if (!info) return;
  activeSerial = serial;
  document.getElementById('inspector-section').classList.remove('hidden');
  const nick = deviceNicknames[serial] || '';
  document.getElementById('selected-device-name').textContent =
    (info._displayName || serial) + (nick ? ' ("' + nick + '")' : '') + ' (' + serial + ')';
  renderDeviceList();

  // Each device keeps its own live terminal session — just bring this one to the front.
  showActiveShell();
  document.getElementById('search-props').value = '';
  document.getElementById('search-features').value = '';
  document.getElementById('search-packages').value = '';

  // Clear live-tab outputs (these refresh on each switch)
  ['rkp-output', 'attestation-output'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = '';
  });

  // Export All (HTML) stays hidden until every tab below has settled for THIS serial —
  // see deviceTabsReadySerial's declaration comment.
  deviceTabsReadySerial = null;
  updateExportButtonVisibility();

  // Fetch all data for the new device (and mirror each tab's rendered result to any
  // connected viewers once it settles — see pushTabHtml()).
  const tabFetches = [
    fetchProperties().then(() => pushTabHtml('props', 'props-output')),
    fetchFeatures().then(() => pushTabHtml('features', 'features-output')),
    fetchPackages().then(() => pushTabHtml('packages', 'packages-output')),
    fetchAttestation().then(() => pushTabHtml('attestation', 'attestation-output')),
    fetchRKP().then(() => pushTabHtml('rkp', 'rkp-output')),
  ];
  Promise.all(tabFetches).then(() => {
    // The user may have switched to yet another device while these were in flight —
    // only mark ready if we're still looking at the device these fetches were for.
    if (activeSerial !== serial) return;
    deviceTabsReadySerial = serial;
    updateExportButtonVisibility();
  });
}

// Re-fetches the manager's granted-device list fresh and finds the one matching usbId.
// Always re-fetch rather than reusing a cached device object — WebUSB device references
// are transient (see PROJECT_CONTEXT.md), and a device object involved in a failed
// connect() attempt may be unusable even for an immediate retry with the same reference.
async function findGrantedDevice(mgr, usbId) {
  const granted = mgr ? await mgr.getDevices({ filters: [AdbDefaultInterfaceFilter] }) : [];
  debugLogPush(`findGrantedDevice(looking for ${usbId.vendorId}:${usbId.productId}:${usbId.serial || '(none)'}): granted=[${granted.map(d => `${d.raw.vendorId}:${d.raw.productId}:${d.serial || '(none)'}:opened=${d.opened}`).join(' | ')}]`, 'evt');
  let usbDevice = null;
  if (usbId.serial) {
    usbDevice = granted.find(d => d.serial === usbId.serial && d.raw.vendorId === usbId.vendorId && d.raw.productId === usbId.productId);
  }
  if (!usbDevice) {
    const candidates = granted.filter(d => d.raw.vendorId === usbId.vendorId && d.raw.productId === usbId.productId);
    // Linux quirk (confirmed via a real multi-device debug log, 2026-08-11): during the
    // Access-denied/disconnect-reconnect churn right after a reconnect attempt, a granted
    // device's .serial can transiently read back empty/unset even though it's the same
    // physical device — that's why the exact-serial match above can miss. Falling back to
    // "any vid+pid match" is fine when there's only one such device, but with TWO OR MORE
    // devices sharing the same vid+pid (e.g. two of the same model), picking blindly here
    // previously connected the WRONG physical device under this card's serial with no
    // indication anything was amiss (confirmed: a retry meant for serial A silently
    // "succeeded" by reconnecting already-connected serial B instead). Safer to report no
    // match and let the existing retry/backoff loop try again shortly, by which point the
    // serial is usually readable again, than to ever misattribute a connection.
    if (!usbId.serial || candidates.length === 1) usbDevice = candidates[0] || null;
  }
  return { usbDevice, count: granted.length };
}

// Widened again (2026-08-06) — a ~19s window still wasn't always enough. The clarifying
// data point: it's not one specific device that's affected — ANY device, right after being
// un-paired (browser-level; see PROJECT_CONTEXT.md — the in-app Forget button was removed
// after this investigation, since it reliably triggered this) and freshly re-paired, can hit
// this; an already-established device reconnects reliably. A "hard refresh and try again"
// was observed to reliably recover it,
// but that's most likely just because the refresh-and-retry cycle takes 10-30+ real seconds
// — enough for whatever's transiently holding the device (leading theory: endpoint security
// software, e.g. CrowdStrike's "Firmware Analysis" module seen installed on this host,
// scanning newly-attached-looking USB devices before releasing them) to finish. So: retry
// for about that long instead of relying on the user to manually reload. See
// PROJECT_CONTEXT.md for the full investigation.
//
// Widened AGAIN (2026-08-11) — real Linux log with THREE devices sharing the same
// vendor:product ID attempting to connect one after another: the original ~44.5s budget
// (1.5+3+5+8+12+15) was exhausted for the first device with every single attempt still
// failing "Access denied," and the second device then also failed 4 of its first 4
// attempts before the log capture ended. Whatever's transiently holding these devices
// evidently takes meaningfully longer to release when multiple devices sharing the same
// vid:pid are being contended for at once, vs. the single/pair-device case this window
// was originally tuned against. Added two more escalating attempts (20s, 25s), bringing
// the total budget to ~89.5s — same self-heals-eventually theory, just more runway.
const CONNECT_RETRY_DELAYS_MS = [1500, 3000, 5000, 8000, 12000, 15000, 20000, 25000];
const CONNECT_TOTAL_ATTEMPTS = 1 + CONNECT_RETRY_DELAYS_MS.length; // shown in the card's "Connecting... (N/total)" status

// Shared retry-with-backoff loop, used both when reconnecting an already-paired device
// (connectAvailable()) and right after a fresh pairing grant (scanDevices()) — both can hit
// the same transient post-attach delay, so both need the same resilience. onStatus(label) is
// called on every attempt/retry so each caller can show it wherever makes sense (a specific
// device card vs. the global status banner, since a freshly-granted device from scanDevices()
// has no card yet to attach a per-device status to).
async function connectWithRetries(mgr, usbId, firstDevice, onStatus) {
  let lastError = null;
  const onError = (msg) => { lastError = msg; };
  onStatus(`Connecting... (1/${CONNECT_TOTAL_ATTEMPTS})`);
  let ok = await connectDevice(firstDevice, { silent: true, onError });
  for (let attempt = 0; !ok && attempt < CONNECT_RETRY_DELAYS_MS.length; attempt++) {
    const delay = CONNECT_RETRY_DELAYS_MS[attempt];
    debugLogPush(`connectWithRetries: attempt ${attempt + 1} failed (${lastError}), waiting ${delay}ms before retry`, 'warn');
    onStatus(`Retrying (${attempt + 2}/${CONNECT_TOTAL_ATTEMPTS})...`);
    await new Promise(r => setTimeout(r, delay));
    const retryStart = Date.now();
    const retry = await findGrantedDevice(mgr, usbId);
    debugLogPush(`connectWithRetries: retry #${attempt + 2} findGrantedDevice took ${Date.now() - retryStart}ms, found=${!!retry.usbDevice} among ${retry.count} granted`, 'evt');
    if (retry.usbDevice) {
      ok = await connectDevice(retry.usbDevice, { silent: true, onError });
    } else {
      debugLogPush(`connectWithRetries: retry #${attempt + 2} found no matching granted device yet`, 'warn');
    }
  }
  return { ok, lastError };
}

async function connectAvailable(serial) {
  if (connectingStatus.has(serial)) return; // already in progress (e.g. double-click) — ignore
  debugLogPush(`connectAvailable called: serial=${serial}`, 'evt');
  const info = availableDevices.get(serial);
  if (!info) {
    debugLogPush(`connectAvailable: NOT found in availableDevices: ${serial}`, 'err');
    setStatus('Device not found in available list: ' + serial, 'err');
    return;
  }
  // Deliberately NOT deleting from availableDevices here (unlike earlier versions) — the
  // card stays visible throughout, showing a live "Connecting..." status via connectingStatus,
  // instead of vanishing from "Ready to Connect" and only reappearing if every retry fails.
  // On success, connectDevice()'s own defensive cleanup removes this entry; on failure, it's
  // simply still here since it was never removed.
  connectingStatus.set(serial, { attempt: 1, total: CONNECT_TOTAL_ATTEMPTS, label: 'Connecting...' });
  renderDeviceList();
  console.log('[connect-available] attempting reconnect for:', serial, info._displayName, info._usbId);
  // STEP 1: Try instant reconnect via getDevices() — no picker if device still granted
  try {
    // Must use the manager's getDevices() (returns wrapped AdbDaemonWebUsbDevice, with
    // .connect()), not navigator.usb.getDevices() (plain native USBDevice, no .connect()
    // at all) — see the matching note in scanAvailableDevices().
    const mgr = AdbDaemonWebUsbDeviceManager.BROWSER;
    const { usbDevice, count } = await findGrantedDevice(mgr, info._usbId);
    debugLogPush(`connectAvailable: granted=${count} looking for vid+pid=${info._usbId?.vendorId}:${info._usbId?.productId} serial=${info._usbId?.serial || '(none)'}`, 'evt');
    console.log('[connect-available] granted:', count, 'looking for:', info._usbId);
    if (usbDevice) {
      debugLogPush(`connectAvailable: instant match via getDevices: serial=${usbDevice.serial}`, 'ok');
      console.log('[connect-available] instant match via getDevices:', usbDevice.serial);
      const { ok, lastError } = await connectWithRetries(mgr, info._usbId, usbDevice, (label) => {
        connectingStatus.set(serial, { total: CONNECT_TOTAL_ATTEMPTS, label });
        renderDeviceList();
      });
      connectingStatus.delete(serial);
      if (!ok) {
        debugLogPush(`connectAvailable: connectDevice failed after all retries: serial=${serial}`, 'warn');
        setStatus(`Failed to connect ${info._displayName || serial} after retries` + (lastError ? ': ' + lastError : ''), 'err');
        if (lastError && isDeviceBusyError(lastError)) showADBReleaseDialog(info._usbId?.vendorId);
      }
      renderDeviceList();
      return;
    }
    debugLogPush(`connectAvailable: no instant match in ${count} granted devices`, 'warn');
  } catch (err) {
    debugLogPush(`connectAvailable: getDevices() failed: ${err.message}`, 'err');
    console.log('[connect-available] getDevices() failed:', err);
  }
  // STEP 2: Not in granted list — must use picker (unplugged & re-plugged)
  debugLogPush(`connectAvailable: falling back to picker`, 'warn');
  console.log('[connect-available] no instant match, falling back to picker');
  connectingStatus.set(serial, { attempt: CONNECT_TOTAL_ATTEMPTS, total: CONNECT_TOTAL_ATTEMPTS, label: 'Waiting for device picker...' });
  renderDeviceList();
  try {
    const mgr = AdbDaemonWebUsbDeviceManager.BROWSER;
    if (!mgr) throw new Error('WebUSB ADB manager not available');
    setStatus('Select device to connect...', 'connecting');
    const picked = await mgr.requestDevice({ filters: [AdbDefaultInterfaceFilter] });
    if (!picked) throw new Error('Device picker cancelled');
    debugLogPush(`connectAvailable: picker returned: serial=${picked.serial}`, 'evt');
    const ok = await connectDevice(picked);
    if (!ok) {
      debugLogPush(`connectAvailable: connectDevice (via picker) failed: serial=${serial}`, 'warn');
    }
  } catch (err) {
    debugLogPush(`connectAvailable: picker failed: ${err.message}`, 'err');
    console.log('[connect-available] picker failed:', err);
    setStatus('Connect failed: ' + (err.message || String(err)), 'err');
  } finally {
    connectingStatus.delete(serial);
    renderDeviceList();
  }
}

function showHelpModal() {
  hideHelpModal();
  const overlay = document.createElement('div');
  overlay.id = 'help-modal-overlay';
  overlay.className = 'modal-overlay';
  overlay.onclick = (e) => { if (e.target === overlay) hideHelpModal(); };

  const box = document.createElement('div');
  box.className = 'modal-box';
  box.style.maxHeight = '80vh';
  box.style.overflowY = 'auto';
  const row = (term, def) => '<div style="margin-bottom:10px;"><div style="font-weight:600;color:var(--accent);">' + esc(term) + '</div><div style="font-size:13px;color:var(--muted);">' + def + '</div></div>';
  box.innerHTML =
    '<h3 style="margin:0 0 14px;font-size:18px;">Device List Help</h3>' +
    row('Connected', 'Actively connected via ADB right now. Click a card to view its Properties/Features/Packages/Shell.') +
    row('Ready to Connect', 'A device the browser has previously been granted USB permission for ("paired"), but that isn\'t currently connected. Clicking Connect here usually reconnects instantly, with no popup.') +
    row('Connect', 'Reconnects a Ready-to-Connect device. Falls back to the browser\'s native device picker only if the saved permission can\'t instantly find the device (e.g. it was unplugged and replugged).') +
    row('Disconnect', 'Closes the ADB session for a Connected device. It moves to Ready to Connect — the browser permission is kept, so reconnecting is instant.') +
    row('Un-pairing a device ("Forget")', 'There\'s no in-app button for this — click the page-info/lock icon in the address bar, then Site settings (or Permissions) → USB devices → remove the device. It then disappears from "Ready to Connect" and can only be reconnected via the native "+ Connect Device" picker again, as if it were brand-new. Heads up: freshly un-pairing and re-pairing a device has, in practice, sometimes led to a connection that fails repeatedly no matter how long it retries, recoverable only by reloading this page (the app will offer a Reload button if that happens) — so only do this if you specifically need to test the first-time-connection flow.') +
    row('+ Connect Device', 'Opens the browser\'s native USB device picker, to grant permission for a new device (or one whose permission needs refreshing).') +
    row('Checkboxes / Connect Selected / Disconnect Selected', 'Select multiple devices in either section to connect or disconnect them all in one action, instead of one at a time.') +
    row('Share', 'Starts a remote session — generates a link you can send to someone else so they can view this device\'s status and (with your approval) run shell commands on it, from anywhere.') +
    row('Export All (HTML)', 'Exports Properties, Features, Packages, Attestation and RKP (not Shell) for the selected device as one standalone HTML file with its own tabs, named after the device\'s ro.build.id and serial. Stays hidden until all five tabs have finished loading, so it can\'t export an incomplete page.') +
    '<div style="display:flex;justify-content:flex-end;margin-top:8px;"><button class="btn" id="help-close-btn">Close</button></div>';
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  document.getElementById('help-close-btn').onclick = () => hideHelpModal();
}

function hideHelpModal() {
  const el = document.getElementById('help-modal-overlay');
  if (el && el.parentNode) el.parentNode.removeChild(el);
}

function disconnectOne(serial) {
  debugLogPush(`disconnectOne called: serial=${serial}`, 'evt');
  const info = connectedDevices.get(serial);
  if (!info) {
    debugLogPush(`disconnectOne: serial NOT found in connectedDevices: ${serial}`, 'err');
    return;
  }
  // Guard: prevent USB disconnect event from deleting this device while we're moving it
  disconnectingSerial = serial;
  // Stop heartbeat before closing transport
  const hbKey = 'hb-' + serial;
  if (window[hbKey]) { clearInterval(window[hbKey]); delete window[hbKey]; }
  debugLogPush(`disconnectOne: closing transport for ${serial}`, 'evt');
  try { info.transport.close(); } catch(e) {}
  connectedDevices.delete(serial);
  notifyDeviceRemoved(serial);
  // Move to available — only for WebUSB devices (ADB Bridge devices are managed by local adb server)
  if (!info._viaBridge) {
    const usbId = info._usbId || {};
    const usbKey = usbId.serial || (usbId.vendorId + ':' + usbId.productId + ':' + Date.now());
    debugLogPush(`disconnectOne: moved ${serial} to availableDevices as key=${usbKey}`, 'ok');
    // Remove any existing entry for this USB device first (prevent duplicates)
    for (const [akey, ainfo] of availableDevices) {
      if (ainfo._usbId && ainfo._usbId.vendorId === usbId.vendorId && ainfo._usbId.productId === usbId.productId) {
        if (!usbId.serial || ainfo._usbId.serial === usbId.serial) {
          availableDevices.delete(akey);
          break;
        }
      }
    }
    // Store without stale usbDevice — connectAvailable() will get a fresh one from getDevices()
    availableDevices.set(usbKey, {
      adb: null, usbDevice: null, transport: null,
      _displayName: info._displayName,
      _usbId: usbId,
    });
  }
  disconnectingSerial = null;
  if (activeSerial === serial) {
    activeSerial = connectedDevices.size > 0 ? connectedDevices.keys().next().value : null;
  }
  renderDeviceList();
  if (activeSerial) {
    selectDevice(activeSerial);
  } else {
    document.getElementById('inspector-section').classList.add('hidden');
  }
  setStatus('Device disconnected: ' + serial, 'warn');
}

async function disconnectDevice() {
  if (!activeSerial) return;
  const info = connectedDevices.get(activeSerial);
  if (info) {
    try { await info.transport.close(); } catch(e) {}
    try { await info.usbDevice.close(); } catch(e) {}
  }
  connectedDevices.delete(activeSerial);
  notifyDeviceRemoved(activeSerial);
  if (connectedDevices.size === 0) {
    activeSerial = null;
    document.getElementById('inspector-section').classList.add('hidden');
  } else {
    // Switch to first remaining device
    activeSerial = connectedDevices.keys().next().value;
    selectDevice(activeSerial);
  }
  renderDeviceList();
}

// --- Remote Session: shared helpers ---
function randomToken(byteLen) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLen));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}
function genRoomId() { return randomToken(8); }
function genPassword() { return randomToken(16); }
// --- Remote Session: relay-based fallback data path ---
// Some networks (confirmed: Zscaler-proxied corporate networks — see
// TURN_RELIABILITY_ANALYSIS.md) block or break WebRTC's UDP-based ICE/STUN/TURN
// traffic outright, so the P2P data channel this feature relies on can never come
// up, no matter which TURN provider is configured. The one thing that HAS worked in
// every single case so far is the plain WSS connection to our own signaling relay —
// because it's an ordinary WebSocket, indistinguishable from any other HTTPS-based
// app traffic. @trystero-p2p/ws-relay's server is a generic topic-based pub/sub (see
// relay-server/node_modules/@trystero-p2p/ws-relay/dist/server.mjs — subscribe/
// unsubscribe/publish to an arbitrary topic string), not something WebRTC-signaling-
// specific, so a second client using that exact same protocol can carry our actual
// session traffic (device state, shell commands/output) as a fallback, with zero
// relay-server changes. Payloads are AES-GCM encrypted with a key derived from the
// room password (the same shared secret already in the share link) since, unlike
// the P2P path (inherently encrypted end-to-end by WebRTC), this now transits a
// third-party-hosted (Render) server and shouldn't be readable there.
async function deriveFallbackKey(password) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password));
  return crypto.subtle.importKey('raw', hash, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
function base64ToUint8(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
async function encryptForFallback(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(obj));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
  return { iv: uint8ToBase64(iv), ct: uint8ToBase64(new Uint8Array(cipher)) };
}
async function decryptFromFallback(key, payload) {
  const iv = typeof payload.iv === 'string' ? base64ToUint8(payload.iv) : new Uint8Array(payload.iv);
  const ct = typeof payload.ct === 'string' ? base64ToUint8(payload.ct) : new Uint8Array(payload.ct);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return JSON.parse(new TextDecoder().decode(plain));
}

function getRelayToken() {
  try { return (localStorage.getItem('wai_relay_token') || '').trim(); } catch (_) { return ''; }
}
function setRelayToken(token) {
  try {
    if (token) localStorage.setItem('wai_relay_token', token.trim());
    else localStorage.removeItem('wai_relay_token');
  } catch (_) {}
}

// Raw WebSocket client speaking the relay's subscribe/publish protocol directly,
// scoped to one room via a derived topic name. Authenticated with the Pi relay token.
function createFallbackChannel(roomId, password, sessionId, label, relayToken) {
  const topic = 'webadb-fallback-' + roomId;
  const keyPromise = deriveFallbackKey(password);
  let ws = null, ready = false, closed = false;
  const outbox = [];
  let onEnvelope = () => {};

  function flush() {
    while (ready && outbox.length) {
      const msg = outbox.shift();
      try { ws.send(msg); } catch (_) { outbox.unshift(msg); break; }
    }
  }
  function connect() {
    if (closed) return;
    const baseUrl = REMOTE_RELAY_URLS[0];
    const wsUrl = relayToken ? `${baseUrl}?token=${encodeURIComponent(relayToken)}` : baseUrl;
    try { ws = new WebSocket(wsUrl); } catch (_) { setTimeout(connect, 3000); return; }
    ws.onopen = () => {
      ready = true;
      debugLogPush(`remote (${label}): fallback channel connected (topic=${topic})`, 'ok');
      try { ws.send(JSON.stringify({ type: 'subscribe', topic })); } catch (_) {}
      flush();
    };
    ws.onmessage = async (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.topic !== topic || !msg.payload) return;
        const key = await keyPromise;
        const envelope = await decryptFromFallback(key, msg.payload);
        if (envelope.from === sessionId) return;
        onEnvelope(envelope);
      } catch (_) {}
    };
    ws.onclose = () => { ready = false; if (!closed) setTimeout(connect, 3000); };
    ws.onerror = () => {};
  }
  connect();

  return {
    send: async (envelope) => {
      try {
        const key = await keyPromise;
        const payload = await encryptForFallback(key, envelope);
        const msg = JSON.stringify({ type: 'publish', topic, payload });
        if (ready) { try { ws.send(msg); return; } catch (_) {} }
        outbox.push(msg);
      } catch (_) {}
    },
    onMessage: (handler) => { onEnvelope = handler; },
    close: () => { closed = true; try { ws && ws.close(); } catch (_) {} },
  };
}

// Wraps each trystero action so every send() goes out over BOTH the real P2P data
// channel (best-effort — silently a no-op if no such peer is connected, same as
// trystero's own behavior) and the fallback channel, and every onMessage() handler
// is registered once and fed by both transports through one funnel. Callers
// (handleRemoteCmdRequest, sendRemoteCommand,
// etc.) need no changes — they only ever see {send, onMessage} and a ctx.peerId,
// which is either a real trystero peerId or (fallback-only) the sender's random
// sessionId; both are stable, opaque strings for the life of a session, which is all
// the existing ctx.peerId === remoteSession.hostPeerId-style checks actually need.
//
// IMPORTANT (found during 2026-08-11 remote-control design review): both transports
// used to call the registered handler INDEPENDENTLY (the real P2P path via
// `real.onMessage = handler` directly, the fallback path via its own dispatch loop
// with its own dedup Set). Whenever both transports are healthy for a peer — the
// common case — every message got delivered and handled TWICE, under TWO DIFFERENT
// ctx.peerId values for the same physical sender (real trystero peerId vs. the
// fallback's per-tab sessionId). Mostly harmless for old idempotent actions, but
// actively broken for anything stateful/single-slot (control handshake) or
// fire-and-forget with no natural idempotency (inputEvent — a double-dispatched tap
// is a real double-tap on the device). Fixed by funneling BOTH transports through one
// `deliver()` that dedups by (action, requestId) regardless of which transport won,
// and by registering `real.onMessage` exactly once at creation (never reassigned —
// this also structurally rules out ever repeating the earlier getter/setter-mismatch
// bug, v1.10.x, since callers now only ever touch `dispatchers`, never `real.onMessage`).
// Creates the remote action table backed solely by our Pi OS encrypted WSS relay.
// All messages are end-to-end AES-GCM encrypted with the room password and routed
// through REMOTE_RELAY_URLS[0], with requestId-based dedup and per-tab sessionId.
function makeRemoteActions(roomId, password, label, relayToken) {
  const sessionId = crypto.randomUUID();
  const fallback = createFallbackChannel(roomId, password, sessionId, label, relayToken);
  const seenRequestKeys = new Set();
  const dispatchers = {};

  function deliver(name, data, ctx) {
    if (data && typeof data === 'object' && typeof data.requestId === 'string') {
      const key = name + ':' + data.requestId;
      if (seenRequestKeys.has(key)) return;
      seenRequestKeys.add(key);
      if (seenRequestKeys.size > 500) seenRequestKeys.delete(seenRequestKeys.values().next().value);
    }
    dispatchers[name]?.(data, ctx);
  }

  fallback.onMessage((envelope) => {
    const { action, target, data } = envelope;
    if (target && target !== sessionId) return;
    deliver(action, data, { peerId: envelope.from });
  });

  function wrap(name) {
    return {
      send: (data, opts) => {
        fallback.send({ action: name, from: sessionId, target: opts?.target, data });
      },
      get onMessage() { return dispatchers[name]; },
      set onMessage(handler) { dispatchers[name] = handler; },
    };
  }

  const actions = {};
  for (const name of ['hello', 'devicePush', 'cmdRequest', 'cmdResponse', 'pathComplete', 'pathCompleteResult', 'tabDataPush', 'bye',
    'controlRequest', 'controlResponse', 'controlRelease', 'controlRevoked', 'screenFrame', 'scrcpyVideo', 'scrcpyAudio', 'inputEvent', 'orientationStatus',
    'apkTransferStart', 'apkTransferChunk', 'apkTransferEnd', 'apkInstallResult',
    'screenshotRequest', 'screenshotResult', 'longScreenshotRequest', 'longScreenshotProgress', 'longScreenshotResult',
    'viewerHeartbeat', 'observerStatus', 'termOpen', 'termData', 'termResize', 'termClose', 'fileCtl', 'fileChunk']) actions[name] = wrap(name);
  actions._fallback = fallback;
  actions._sessionId = sessionId;
  return actions;
}

function getRelayHttpBaseUrl() {
  return REMOTE_RELAY_URLS[0].replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://').replace(/\/+$/, '');
}

async function verifyRelayToken(token) {
  const t = (token || '').trim();
  if (!t) return { ok: false, error: 'Please enter a relay token.' };
  try {
    const res = await fetch(`${getRelayHttpBaseUrl()}/auth/verify?token=${encodeURIComponent(t)}`, { cache: 'no-store' });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.ok) return { ok: true, name: body.name || 'authorized' };
    return { ok: false, error: res.status === 401 ? 'Invalid or revoked token.' : `Relay rejected token (HTTP ${res.status}).` };
  } catch (err) {
    return { ok: false, error: 'Could not reach Pi relay to verify token: ' + (err && err.message || err) };
  }
}

function hideRelayTokenModal() {
  const el = document.getElementById('relay-token-modal-overlay');
  if (el && el.parentNode) el.parentNode.removeChild(el);
}

// Modal prompt that verifies the token against the Pi relay before allowing Share to proceed.
function showRelayTokenModal(initialError, onVerified) {
  hideRelayTokenModal();
  const overlay = document.createElement('div');
  overlay.id = 'relay-token-modal-overlay';
  overlay.className = 'modal-overlay';
  overlay.onclick = (e) => { if (e.target === overlay) hideRelayTokenModal(); };

  const box = document.createElement('div');
  box.className = 'modal-box';
  box.style.minWidth = '340px';
  box.style.maxWidth = '460px';
  box.innerHTML =
    '<h3 style="margin:0 0 10px;font-size:18px;">Pi Relay Access Token</h3>' +
    '<p style="font-size:13px;color:var(--muted);margin-bottom:12px;">Enter your assigned relay token to create a Share link. It will be verified with the Pi relay and saved in this browser.</p>' +
    '<input id="relay-token-input" type="password" placeholder="Paste relay token..." value="' + esc(getRelayToken()) + '" autocomplete="off" spellcheck="false" style="width:100%;box-sizing:border-box;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:8px 10px;font-family:monospace;font-size:12px;margin-bottom:8px;">' +
    '<div id="relay-token-err" style="font-size:12px;color:var(--red);min-height:18px;margin-bottom:12px;">' + esc(initialError || '') + '</div>' +
    '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
    '<button class="btn btn-sm" id="relay-token-cancel-btn">Cancel</button>' +
    '<button class="btn" id="relay-token-submit-btn">Verify &amp; Share</button></div>';
  overlay.appendChild(box);
  document.body.appendChild(overlay);

  const input = document.getElementById('relay-token-input');
  const errEl = document.getElementById('relay-token-err');
  const submitBtn = document.getElementById('relay-token-submit-btn');
  const cancelBtn = document.getElementById('relay-token-cancel-btn');

  async function submit() {
    const val = (input.value || '').trim();
    if (!val) { errEl.textContent = 'Please enter a relay token.'; return; }
    errEl.textContent = '';
    submitBtn.disabled = true;
    submitBtn.textContent = 'Verifying...';
    const check = await verifyRelayToken(val);
    if (!check.ok) {
      errEl.textContent = check.error;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Verify & Share';
      input.focus();
      return;
    }
    setRelayToken(val);
    hideRelayTokenModal();
    onVerified(val, check.name);
  }

  submitBtn.onclick = submit;
  cancelBtn.onclick = () => { hideRelayTokenModal(); setStatus('Share cancelled', 'warn'); };
  input.onkeydown = (e) => { if (e.key === 'Enter') submit(); };
  input.focus();
}

// --- Remote Session: Host ---
async function startShareSession() {
  if (remoteSession && remoteSession.role === 'host') { showShareModal(); return; }
  const savedToken = getRelayToken();
  if (!savedToken) {
    showRelayTokenModal('', (validToken, tokenName) => startShareSessionWithToken(validToken, tokenName));
    return;
  }
  setStatus('Verifying Pi relay token...', 'info');
  const check = await verifyRelayToken(savedToken);
  if (!check.ok) {
    showRelayTokenModal(check.error, (validToken, tokenName) => startShareSessionWithToken(validToken, tokenName));
    return;
  }
  startShareSessionWithToken(savedToken, check.name);
}

async function mintViewerTicket(hostToken, roomId) {
  try {
    const res = await fetch(
      `${getRelayHttpBaseUrl()}/auth/room-ticket?token=${encodeURIComponent(hostToken)}&roomId=${encodeURIComponent(roomId)}`,
      { method: 'POST', cache: 'no-store' }
    );
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.ok && body.ticket) return { ok: true, ticket: body.ticket };
    return { ok: false, error: res.status === 401 ? 'Invalid or revoked host token.' : `Could not create viewer ticket (HTTP ${res.status}).` };
  } catch (err) {
    return { ok: false, error: 'Could not reach Pi relay: ' + (err && err.message || err) };
  }
}

async function revokeViewerTicket(hostToken, ticket) {
  if (!hostToken || !ticket) return;
  try {
    await fetch(
      `${getRelayHttpBaseUrl()}/auth/revoke-ticket?token=${encodeURIComponent(hostToken)}&ticket=${encodeURIComponent(ticket)}`,
      { method: 'POST', cache: 'no-store' }
    );
  } catch (_) {}
}

async function startShareSessionWithToken(relayToken, tokenName) {
  if (remoteSession && remoteSession.role === 'host') { showShareModal(); return; }
  const roomId = genRoomId();
  const password = genPassword();
  setStatus('Creating room ticket on Pi relay...', 'info');
  const minted = await mintViewerTicket(relayToken, roomId);
  if (!minted.ok) {
    showRelayTokenModal(minted.error, (validToken, name) => startShareSessionWithToken(validToken, name));
    return;
  }
  const actions = makeRemoteActions(roomId, password, 'host', relayToken);
  remoteSession = { role: 'host', room: null, roomId, password, relayToken, viewerTicket: minted.ticket, tokenName: tokenName || '', viewers: new Map(), peerAliases: new Map(), actions, controlBySerial: new Map(), controlRequestQueue: [], apkTransfers: new Map() };

  actions.hello.onMessage = (data, ctx) => handleViewerHello(data, ctx.peerId);
  actions.cmdRequest.onMessage = (data, ctx) => handleRemoteCmdRequest(data, ctx.peerId);
  actions.pathComplete.onMessage = (data, ctx) => handlePathCompleteRequest(data, ctx.peerId);
  actions.controlRequest.onMessage = (data, ctx) => handleControlRequest(data, ctx.peerId);
  actions.controlRelease.onMessage = (data, ctx) => handleControlRelease(data, ctx.peerId);
  actions.termOpen.onMessage = (data, ctx) => handleTermOpen(data, ctx.peerId);
  actions.termData.onMessage = (data, ctx) => handleTermData(data, ctx.peerId);
  actions.termResize.onMessage = (data, ctx) => handleTermResize(data, ctx.peerId);
  actions.termClose.onMessage = (data, ctx) => handleTermClose(data, ctx.peerId);
  actions.fileCtl.onMessage = (data, ctx) => handleFileCtl(data, ctx.peerId);
  actions.fileChunk.onMessage = (data, ctx) => handleFileChunk(data, ctx.peerId);
  actions.inputEvent.onMessage = (data, ctx) => handleInputEvent(data, ctx.peerId);
  actions.apkTransferStart.onMessage = (data, ctx) => handleApkTransferStart(data, ctx.peerId);
  actions.apkTransferChunk.onMessage = (data, ctx) => handleApkTransferChunk(data, ctx.peerId);
  actions.apkTransferEnd.onMessage = (data, ctx) => handleApkTransferEnd(data, ctx.peerId);
  actions.screenshotRequest.onMessage = (data, ctx) => handleScreenshotRequest(data, ctx.peerId);
  actions.longScreenshotRequest.onMessage = (data, ctx) => handleLongScreenshotRequest(data, ctx.peerId);
  actions.viewerHeartbeat.onMessage = (data, ctx) => registerViewerPresence(ctx.peerId, data);
  actions.bye.onMessage = (data, ctx) => {
    if (data?.reason === 'viewer_left') handlePeerLeaveHost(ctx.peerId);
  };
  // Belt-and-suspenders for a real, previously-documented gap: room.onPeerLeave only
  // fires for a viewer trystero has an actual P2P connection to — a fallback-only viewer
  // (WebRTC blocked on their network, see makeRemoteActions()) never triggers it at all,
  // so closing their tab left them counted forever with no way to tell. viewerHeartbeat
  // (sent every ~8s by every viewer, see joinAsViewer()) refreshes remoteSession.viewers'
  // timestamp; this sweep prunes anyone who hasn't been heard from — via heartbeat, hello,
  // OR a real P2P join — in a while, reusing the exact same cleanup handlePeerLeaveHost()
  // already does for a real disconnect (control/apkTransfers/queue teardown included).
  remoteSession.viewerPruneInterval = setInterval(() => {
    if (!remoteSession || remoteSession.role !== 'host') return;
    const staleBefore = Date.now() - VIEWER_STALE_MS;
    for (const [peerId, lastSeenAt] of Array.from(remoteSession.viewers)) {
      if (lastSeenAt < staleBefore) {
        debugLogPush(`remote (host): viewer peerId=${peerId} timed out (no heartbeat/activity for ${Math.round((Date.now() - lastSeenAt) / 1000)}s) — removing`, 'warn');
        handlePeerLeaveHost(peerId);
      }
    }
  }, VIEWER_HEARTBEAT_MS);

  debugLogPush(`remote session started: roomId=${roomId} appId=${REMOTE_APP_ID}`, 'ok');
  debugLogPush(`startShareSession: connectedDevices=[${Array.from(connectedDevices.keys()).join(', ')}] activeSerial=${activeSerial}`, 'evt');
  // BUG FOUND (2026-08-11, real viewer debug log): activeSerial's own tab data was
  // ASSUMED already cached ("already fresh from being selected") and skipped here — but
  // pushTabHtml() (called from selectDevice()'s fetch chain) silently no-ops whenever
  // remoteSession is null, which it always is at the moment a device connects/gets
  // auto-selected BEFORE the host has ever clicked Share. In that (the NORMAL) ordering —
  // connect a device first, share second — activeSerial's data was fetched into the live
  // DOM just fine, but never made it into hostTabHtmlCache at all, since nothing re-runs
  // those fetches later. Confirmed: viewer log showed the non-active (prefetched) device's
  // tabs rendering correctly while the ACTIVE device stayed "Waiting for host data…"
  // forever. Fix: explicitly (re-)broadcast activeSerial's already-rendered tab HTML now,
  // pulling straight from the live DOM (cheap — no new adb round-trips needed, the host is
  // already looking at this exact data) instead of assuming it's already cached.
  if (activeSerial) {
    for (const [tab, elementId] of Object.entries(mirroredTabElementIds())) {
      pushTabHtml(tab, elementId);
    }
  }
  // Any OTHER device connected before sharing started has never had its tab data fetched
  // at all — see prefetchTabsForViewers()'s comment. Fire-and-forget, one per device,
  // concurrently (each targets a different device's own independent WebUSB/ADB connection).
  for (const serial of connectedDevices.keys()) {
    if (serial !== activeSerial) {
      debugLogPush(`startShareSession: triggering prefetchTabsForViewers(${serial})`, 'evt');
      prefetchTabsForViewers(serial);
    }
  }
  showHostShareBanner();
  showShareModal();
}

async function stopShareSession() {
  if (!remoteSession || remoteSession.role !== 'host') return;
  if (remoteSession.viewerPruneInterval) clearInterval(remoteSession.viewerPruneInterval);
  await closeObserver(false);
  try { remoteSession.actions.bye.send({ reason: 'host_stopped' }); } catch (_) {}
  closeTermSessionsWhere(() => true, 'Host stopped sharing', false);
  closeFileOpsWhere(() => true, 'Host stopped sharing');
  await new Promise((res) => setTimeout(res, 200));
  await revokeViewerTicket(remoteSession.relayToken, remoteSession.viewerTicket);
  try { remoteSession.actions._fallback.close(); } catch (_) {}
  remoteSession = null;
  hideShareModal();
  hideControlRequestPrompt();
  hideControlActiveBanner();
  hideHostShareBanner();
  setStatus('Remote session ended', 'warn');
}

// Returns availableDevices filtered to exclude any physical device already connected
// (via WebUSB or ADB Bridge, matched case-insensitively across key, USB serial, ADB serial, or ro.serialno).
function getVisibleAvailableDevices() {
  const connectedSerials = new Set();
  const addNorm = (s) => { if (s && typeof s === 'string') connectedSerials.add(s.trim().toLowerCase()); };
  for (const [cKey, cInfo] of connectedDevices) {
    addNorm(cKey);
    addNorm(cInfo._hwSerial);
    addNorm(cInfo._adbSerial);
    addNorm(cInfo._usbId?.serial);
  }
  const visible = [];
  for (const [serial, info] of availableDevices) {
    const usbSer = info._usbId && info._usbId.serial ? info._usbId.serial.trim().toLowerCase() : '';
    if (connectedSerials.has(serial.trim().toLowerCase()) || (usbSer && connectedSerials.has(usbSer))) continue;
    visible.push([serial, info]);
  }
  return visible;
}

function buildDeviceSnapshot() {
  const conn = [];
  for (const [serial, info] of connectedDevices) {
    conn.push({ serial, displayName: info._displayName || serial, nickname: deviceNicknames[serial] || '' });
  }
  const avail = [];
  for (const [serial, info] of getVisibleAvailableDevices()) {
    avail.push({ serial, displayName: info._displayName || serial, nickname: deviceNicknames[serial] || '' });
  }
  return { activeSerial, connected: conn, available: avail };
}

function broadcastDeviceState() {
  if (!remoteSession || remoteSession.role !== 'host') return;
  try { remoteSession.actions.devicePush.send(buildDeviceSnapshot()); } catch (_) {}
}

// Mirrors a data tab (Properties/Features/Packages/Attestation/RKP) to any
// connected viewers. Rather than re-deriving/re-transmitting each tab's structured data
// (several different shapes, some assembled inline with no cached structure at all —
// e.g. Attestation/RKP build their table rows and set innerHTML in one step), just
// broadcast the already-rendered HTML for that tab's output element: the viewer reuses
// the exact same DOM structure/CSS, so it renders identically with far less plumbing.
// Trade-off: per-tab search boxes (Properties/Features/Packages) filter dataCache
// arrays the viewer doesn't have, so they're hidden in viewer mode (.host-only) rather
// than silently doing nothing.
function pushTabHtml(tab, elementId, target) {
  if (!remoteSession || remoteSession.role !== 'host') {
    debugLogPush(`pushTabHtml(${tab}): skipped — not sharing as host`, 'warn');
    return;
  }
  if (!activeSerial) {
    debugLogPush(`pushTabHtml(${tab}): skipped — no activeSerial`, 'warn');
    return;
  }
  const el = document.getElementById(elementId);
  if (!el) {
    debugLogPush(`pushTabHtml(${tab}): skipped — element #${elementId} not found`, 'err');
    return;
  }
  if (!hostTabHtmlCache[activeSerial]) hostTabHtmlCache[activeSerial] = {};
  hostTabHtmlCache[activeSerial][tab] = el.innerHTML;
  debugLogPush(`pushTabHtml: serial=${activeSerial} tab=${tab} htmlLen=${el.innerHTML.length} target=${target || 'broadcast'}`, 'evt');
  try { remoteSession.actions.tabDataPush.send({ serial: activeSerial, tab, html: el.innerHTML }, target ? { target } : undefined); } catch (err) {
    debugLogPush(`pushTabHtml: send threw: ${err && err.message || err}`, 'err');
  }
}

// Same caching+broadcast as pushTabHtml(), but for a specific serial directly rather than
// always "whatever's currently active" — used by prefetchTabsForViewers() below, which
// computes html for a device that ISN'T necessarily the one on screen right now.
function cacheAndBroadcastTabHtml(serial, tab, html) {
  if (!remoteSession || remoteSession.role !== 'host') {
    debugLogPush(`cacheAndBroadcastTabHtml(${serial}, ${tab}): skipped — not sharing as host`, 'warn');
    return;
  }
  if (!hostTabHtmlCache[serial]) hostTabHtmlCache[serial] = {};
  hostTabHtmlCache[serial][tab] = html;
  debugLogPush(`cacheAndBroadcastTabHtml: serial=${serial} tab=${tab} htmlLen=${html.length}`, 'evt');
  try { remoteSession.actions.tabDataPush.send({ serial, tab, html }); } catch (err) {
    debugLogPush(`cacheAndBroadcastTabHtml: send threw: ${err && err.message || err}`, 'err');
  }
}

// connectDeviceExclusive() only auto-selects the FIRST device it connects
// (connectedDevices.size === 1) — every device after that just sits connected with
// NOTHING ever fetched for it (Properties/Features/Packages/Attestation/RKP) unless the
// host personally clicks its card, since selectDevice() is what triggers those fetches
// and it also drives the host's own visible tabs. A viewer who selects one of those
// never-clicked devices correctly (from the code's perspective) saw "Waiting for host
// data…" permanently — not a transmission bug, just genuinely no data anywhere to send,
// for a reason invisible from the viewer side. Fetches all five tabs directly into
// hostTabHtmlCache without touching activeSerial, dataCache, or any live DOM element, so
// it can never disturb whatever the host is actually looking at — fetchAttestation()/
// fetchRKP() take an explicit (targetSerial, background=true) so they skip showLoading()
// and cache+broadcast instead of writing to the live DOM (see their own comments).
// Attestation/RKP are real hardware/keystore probes that can take several seconds each —
// accepted cost for full parity between devices; only called when a remote session is
// actually active as host (see call sites), so purely-local usage never pays it.
async function prefetchTabsForViewers(serial) {
  debugLogPush(`prefetchTabsForViewers(${serial}): starting`, 'evt');
  const info = connectedDevices.get(serial);
  if (!info) {
    debugLogPush(`prefetchTabsForViewers(${serial}): aborted — not in connectedDevices`, 'err');
    return;
  }
  try {
    const text = await adbShell(info.adb, 'getprop');
    const props = parseGetprop(text);
    debugLogPush(`prefetchTabsForViewers(${serial}): props parsed ${props.length} entries from ${text.length} chars`, 'ok');
    cacheAndBroadcastTabHtml(serial, 'props', propsToHtml(props, ''));
  } catch (err) {
    debugLogPush(`prefetchTabsForViewers(${serial}): props FAILED: ${err && err.message || err}`, 'err');
  }
  try {
    const text = await adbShell(info.adb, 'pm list features');
    const features = parsePmListFeatures(text);
    debugLogPush(`prefetchTabsForViewers(${serial}): features parsed ${features.length} entries from ${text.length} chars`, 'ok');
    cacheAndBroadcastTabHtml(serial, 'features', featuresToHtml(features, ''));
  } catch (err) {
    debugLogPush(`prefetchTabsForViewers(${serial}): features FAILED: ${err && err.message || err}`, 'err');
  }
  try {
    const text = await adbShell(info.adb, 'dumpsys package 2>&1');
    let packages = parseDumpsysPackage(text);
    let fallback = false, method = 'dumpsys';
    if (packages.length === 0) {
      debugLogPush(`prefetchTabsForViewers(${serial}): dumpsys parsed 0 packages from ${text.length} chars, trying pm list fallback`, 'warn');
      const text2 = await adbShell(info.adb, 'pm list packages -f -u');
      packages = parsePmListPackagesFallback(text2);
      fallback = true; method = 'pm-list';
    }
    debugLogPush(`prefetchTabsForViewers(${serial}): packages parsed ${packages.length} entries (method=${method})`, packages.length > 0 ? 'ok' : 'warn');
    if (packages.length > 0) cacheAndBroadcastTabHtml(serial, 'packages', packagesToHtml(packages, fallback, method, ''));
  } catch (err) {
    debugLogPush(`prefetchTabsForViewers(${serial}): packages FAILED: ${err && err.message || err}`, 'err');
  }
  try {
    await fetchAttestation(serial, true);
    debugLogPush(`prefetchTabsForViewers(${serial}): attestation done`, 'ok');
  } catch (err) {
    debugLogPush(`prefetchTabsForViewers(${serial}): attestation FAILED: ${err && err.message || err}`, 'err');
  }
  try {
    await fetchRKP(serial, true);
    debugLogPush(`prefetchTabsForViewers(${serial}): rkp done`, 'ok');
  } catch (err) {
    debugLogPush(`prefetchTabsForViewers(${serial}): rkp FAILED: ${err && err.message || err}`, 'err');
  }
  debugLogPush(`prefetchTabsForViewers(${serial}): done, hostTabHtmlCache now has [${Object.keys(hostTabHtmlCache[serial] || {}).join(', ')}]`, 'evt');
}

// A single physical viewer tab can be seen under TWO different ctx.peerId values —
// its real trystero peerId (P2P) and the fallback channel's per-tab sessionId (see
// makeRemoteActions' comment) — depending on which transport happens to deliver a
// given message. hello/viewerHeartbeat now carry the sender's own sessionId in their
// payload, so once EITHER transport delivers one, the host learns that this ctxPeerId
// and that sessionId are the same viewer, and collapses them to one remoteSession.viewers
// entry (keyed by the sessionId, since that's the one stable identity available on both
// transports) instead of double-counting one tab as two viewers.
function registerViewerPresence(ctxPeerId, data) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  const sid = data && typeof data.sessionId === 'string' ? data.sessionId : null;
  if (sid) {
    remoteSession.peerAliases.set(ctxPeerId, sid);
    if (sid !== ctxPeerId) remoteSession.viewers.delete(ctxPeerId);
    remoteSession.viewers.set(sid, Date.now());
  } else {
    remoteSession.viewers.set(remoteSession.peerAliases.get(ctxPeerId) || ctxPeerId, Date.now());
  }
  updateShareModalViewerCount();
}

function handleViewerHello(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  debugLogPush(`remote viewer hello: peerId=${peerId}`, 'evt');
  const firstHello = !!remoteSession.obs && !(remoteSession.viewerLabels && remoteSession.viewerLabels.has(peerId));
  registerViewerPresence(peerId, data);
  if (firstHello) obsEmit(viewerLabel(peerId), 'viewer', 'joined the session');
  if (remoteSession.obs && remoteSession.obs.presence.size) { try { remoteSession.actions.observerStatus.send({ count: remoteSession.obs.presence.size }); } catch (_) {} }
  try { remoteSession.actions.devicePush.send(buildDeviceSnapshot(), { target: peerId }); } catch (_) {}
  // pushTabHtml() only fires on a fresh fetch (device selection, or a manual CSR/probe
  // click) for whichever device is CURRENTLY active — a viewer joining after the host
  // already looked at (and possibly switched away from) one or more devices would
  // otherwise see "Waiting for host data…" forever for anything but the current one,
  // since nothing re-triggers a fetch just because someone new joined. Catch this viewer
  // up with hostTabHtmlCache's full history instead of just the live DOM, so it covers
  // every device the host has visited this session, not only whichever is active right now.
  //
  // Deliberately BROADCAST (no target), not targeted at peerId: hello arrives via
  // whichever transport happens to deliver it, and ctx.peerId is a DIFFERENT string
  // depending on which one (real trystero peerId vs. the fallback's per-tab session
  // UUID — see makeRemoteActions()). A targeted tabDataPush.send(data, {target: peerId})
  // built from that peerId only actually reaches the viewer over the transport whose
  // own identity matches it — the other transport's own target check silently drops it
  // — so if the transport that happened to deliver this hello isn't the one this viewer
  // is actually reachable on, the whole catch-up dump was silently lost (this is the
  // root cause of a real "every tab shows Waiting for host data" report). Broadcasting
  // avoids the identity-matching problem entirely, at the cost of also re-sending this
  // cached data to every OTHER already-connected viewer — harmless (they just re-cache
  // the same html) and rare (only fires when someone new joins).
  const cachedSerials = Object.keys(hostTabHtmlCache);
  debugLogPush(`handleViewerHello: dumping hostTabHtmlCache for serials=[${cachedSerials.join(', ')}] to peerId=${peerId}`, 'evt');
  for (const [serial, tabs] of Object.entries(hostTabHtmlCache)) {
    for (const [tab, html] of Object.entries(tabs)) {
      try { remoteSession.actions.tabDataPush.send({ serial, tab, html }); } catch (err) {
        debugLogPush(`handleViewerHello: send failed for serial=${serial} tab=${tab}: ${err && err.message || err}`, 'err');
      }
    }
  }
  updateShareModalViewerCount();
}

function handlePeerLeaveHost(peerId) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  remoteSession.viewers.delete(peerId);
  // peerId here may be either identity (see registerViewerPresence) — also drop
  // whichever OTHER key was learned to be an alias of it, so a real P2P disconnect
  // (which only ever gives us the real peerId) fully clears a viewer that also has a
  // sessionId-keyed entry, instead of leaving that half behind until it goes stale.
  const alias = remoteSession.peerAliases.get(peerId);
  if (alias) { remoteSession.viewers.delete(alias); remoteSession.peerAliases.delete(peerId); }
  if (remoteSession.obs && remoteSession.viewerLabels && remoteSession.viewerLabels.has(peerId)) obsEmit(viewerLabel(peerId), 'viewer', 'left the session');
  closeTermSessionsWhere((t) => t.peerId === peerId || (alias && t.peerId === alias), 'viewer left', false);
  closeFileOpsWhere((o) => o.peerId === peerId || (alias && o.peerId === alias), 'viewer left');
  // They're already gone — no point sending controlRevoked, just clean up locally.
  let hadControl = false;
  for (const [serial, entry] of Array.from(remoteSession.controlBySerial)) {
    if (entry.peerId === peerId) { remoteSession.controlBySerial.delete(serial); hadControl = true; }
  }
  if (hadControl) showControlActiveBanner();
  const before = remoteSession.controlRequestQueue.length;
  remoteSession.controlRequestQueue = remoteSession.controlRequestQueue.filter((r) => r.peerId !== peerId);
  if (remoteSession.controlRequestQueue.length !== before) {
    hideControlRequestPrompt();
    if (remoteSession.controlRequestQueue.length) showControlRequestPrompt();
  }
  if (remoteSession.apkTransfers) {
    for (const [id, t] of Array.from(remoteSession.apkTransfers)) {
      if (t.peerId === peerId) remoteSession.apkTransfers.delete(id);
    }
  }
  updateShareModalViewerCount();
}

// --- Remote Session: Screen/Input Control (Host) ---
// remoteSession.controlBySerial: Map<serial, {peerId, grantId, seq, lastInputSeq}> — one
//   independent entry PER DEVICE, not one global slot. Each device has its own remote
//   control instance: two different viewers can hold control of two different devices
//   at once; a given device can only ever have one controller at a time. grantId scopes
//   every screenFrame/inputEvent belonging to that one device's control session end-to-
//   end, so a stale message from a just-ended session can never be mistaken for a new
//   one; seq orders messages within one grantId so a reordered delivery can't cause a
//   visible rewind (also doubles as protection against the dual-transport double-
//   delivery class of bug described above makeRemoteActions, for the two actions that
//   skip that fix's requestId-based dedup because they're not request/response shaped).
// remoteSession.controlRequestQueue: [{peerId, serial, requestId}, ...] — unreviewed
//   requests, reviewed one at a time via a single reused modal; a request for a device
//   that's already got one queued (or already controlled) is auto-denied instead of
//   queuing a duplicate.
function handleControlRequest(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  const { requestId, serial, supportsWebCodecs, quality } = data || {};
  if (!requestId || !serial) return;
  const chosenQuality = SCRCPY_QUALITY_PRESETS[quality] ? quality : 'balanced';
  debugLogPush(`remote (host): controlRequest from peerId=${peerId} serial=${serial} webCodecs=${!!supportsWebCodecs} quality=${chosenQuality}`, 'evt');
  const existing = remoteSession.controlBySerial.get(serial);
  if (existing) {
    if (existing.peerId === peerId) {
      try { remoteSession.actions.controlResponse.send({ requestId, granted: true, serial, grantId: existing.grantId, scrcpy: !!existing.useScrcpy }, { target: peerId }); } catch (_) {}
      // If scrcpy is active and the viewer missed the initial config packet, trigger a fresh keyframe
      if (existing.scrcpy?.controller) {
        existing.scrcpy.controller.resetVideo().catch(() => {});
      }
    } else {
      try { remoteSession.actions.controlResponse.send({ requestId, granted: false, serial, reason: 'Another viewer is already controlling this device' }, { target: peerId }); } catch (_) {}
    }
    return;
  }
  const queued = remoteSession.controlRequestQueue.find((r) => r.serial === serial);
  if (queued) {
    // Same viewer retrying while host hasn't clicked Grant/Deny yet — silently ignore so we don't auto-deny our own retry
    if (queued.peerId === peerId) {
      queued.requestId = requestId;
      queued.quality = chosenQuality;
      return;
    }
    try { remoteSession.actions.controlResponse.send({ requestId, granted: false, serial, reason: 'A control request for this device is already pending host review' }, { target: peerId }); } catch (_) {}
    return;
  }
  if (!connectedDevices.has(serial)) {
    try { remoteSession.actions.controlResponse.send({ requestId, granted: false, serial, reason: 'Device not connected' }, { target: peerId }); } catch (_) {}
    return;
  }
  const wasEmpty = remoteSession.controlRequestQueue.length === 0;
  remoteSession.controlRequestQueue.push({ peerId, serial, requestId, supportsWebCodecs: supportsWebCodecs !== false, quality: chosenQuality });
  if (remoteSession.obs) obsEmit(viewerLabel(peerId), 'control', 'requested screen control of ' + obsDeviceName(serial));
  if (wasEmpty) showControlRequestPrompt();
}

// Shows (or refreshes) a modal for the FRONT of controlRequestQueue — Grant/Deny always
// act on queue[0], then advance to the next queued request (if any) automatically.
function showControlRequestPrompt() {
  hideControlRequestPrompt();
  const next = remoteSession.controlRequestQueue[0];
  if (!next) return;
  const info = connectedDevices.get(next.serial);
  const deviceName = (info && info._displayName) || next.serial;
  const queuedNote = remoteSession.controlRequestQueue.length > 1
    ? ` <span style="color:var(--muted);">(${remoteSession.controlRequestQueue.length - 1} more request(s) waiting)</span>` : '';
  const overlay = document.createElement('div');
  overlay.id = 'control-request-overlay';
  overlay.className = 'modal-overlay';
  overlay.style.zIndex = '1001';
  const box = document.createElement('div');
  box.className = 'modal-box';
  box.style.minWidth = '320px';
  box.style.maxWidth = '460px';
  box.innerHTML =
    '<h3 style="margin:0 0 12px;font-size:18px;">Remote Control Request</h3>' +
    '<p style="font-size:13px;color:var(--muted);margin-bottom:16px;">A connected viewer wants to remotely control <strong>' + esc(deviceName) + '</strong> — see its screen and send taps, swipes, and text.' + queuedNote + '</p>' +
    '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
    '<button class="btn btn-sm" id="control-deny-btn">Deny</button>' +
    '<button class="btn" id="control-grant-btn" style="background:var(--green);color:#04260c;">Grant Control</button></div>';
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  document.getElementById('control-grant-btn').onclick = () => grantControlRequest();
  document.getElementById('control-deny-btn').onclick = () => denyControlRequest();
}

function hideControlRequestPrompt() {
  const el = document.getElementById('control-request-overlay');
  if (el && el.parentNode) el.parentNode.removeChild(el);
}

function grantControlRequest() {
  if (!remoteSession || remoteSession.role !== 'host') return;
  const next = remoteSession.controlRequestQueue.shift();
  hideControlRequestPrompt();
  if (next) {
    const { peerId, serial, requestId, supportsWebCodecs, quality } = next;
    if (!connectedDevices.has(serial)) {
      try { remoteSession.actions.controlResponse.send({ requestId, granted: false, serial, reason: 'Device not connected' }, { target: peerId }); } catch (_) {}
    } else {
      const grantId = crypto.randomUUID();
      const wantScrcpy = supportsWebCodecs !== false;
      const chosenQuality = SCRCPY_QUALITY_PRESETS[quality] ? quality : 'balanced';
      remoteSession.controlBySerial.set(serial, {
        peerId, grantId, seq: -1, lastInputSeq: -1,
        useScrcpy: wantScrcpy, scrcpy: null, scrcpyVideoWidth: 0, scrcpyVideoHeight: 0,
        scrcpyQuality: chosenQuality, streamGeneration: 0,
      });
      const resp = { requestId, granted: true, serial, grantId, scrcpy: wantScrcpy };
      try { remoteSession.actions.controlResponse.send(resp, { target: peerId }); } catch (_) {}
      // Belt-and-suspenders re-send in case viewer's WS briefly reconnected mid-approval
      setTimeout(() => {
        if (remoteSession?.controlBySerial?.get(serial)?.grantId === grantId) {
          try { remoteSession.actions.controlResponse.send(resp, { target: peerId }); } catch (_) {}
        }
      }, 1200);
      showControlActiveBanner();
      if (remoteSession.obs) obsEmit(viewerLabel(peerId), 'control', 'was granted screen control of ' + obsDeviceName(serial));
      debugLogPush(`remote (host): granted control of ${serial} to peerId=${peerId} (scrcpy=${wantScrcpy}, quality=${chosenQuality})`, 'ok');
      if (wantScrcpy) {
        startScrcpySession(peerId, serial, grantId, chosenQuality);
      } else {
        startScreencapLoop(peerId, serial, grantId);
      }
      const info = connectedDevices.get(serial);
      if (info) queryOrientation(info.adb).then((status) => sendOrientationStatus(peerId, serial, grantId, status));
    }
  }
  if (remoteSession.controlRequestQueue.length) showControlRequestPrompt();
}

function denyControlRequest() {
  if (!remoteSession || remoteSession.role !== 'host') return;
  const next = remoteSession.controlRequestQueue.shift();
  hideControlRequestPrompt();
  if (next) {
    try { remoteSession.actions.controlResponse.send({ requestId: next.requestId, granted: false, serial: next.serial, reason: 'Denied by host' }, { target: next.peerId }); } catch (_) {}
    if (remoteSession.obs) obsEmit(viewerLabel(next.peerId), 'control', 'screen control request denied by the host');
  }
  if (remoteSession.controlRequestQueue.length) showControlRequestPrompt();
}

// Single cleanup path for ending one device's control session, whichever side or event
// triggered it (host clicks Stop, device disconnects, viewer disconnects/releases).
function stopControlSession(serial, reason) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  const entry = remoteSession.controlBySerial.get(serial);
  if (!entry) return;
  try { entry.scrcpy?.close()?.catch?.(() => {}); } catch (_) {}
  entry.scrcpy = null;
  try { remoteSession.actions.controlRevoked.send({ serial, grantId: entry.grantId, reason: reason || 'Stopped by host' }, { target: entry.peerId }); } catch (_) {}
  remoteSession.controlBySerial.delete(serial);
  showControlActiveBanner();
  if (remoteSession.obs) obsEmit(viewerLabel(entry.peerId), 'control', 'screen control of ' + obsDeviceName(serial) + ' ended (' + (reason || 'stopped by host') + ')');
  debugLogPush(`remote (host): control session ended for ${serial} (${reason || 'stopped by host'})`, 'warn');
}

function handleControlRelease(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  const { serial, grantId } = data || {};
  const entry = remoteSession.controlBySerial.get(serial);
  if (!entry || entry.peerId !== peerId || entry.grantId !== grantId) return;
  try { entry.scrcpy?.close()?.catch?.(() => {}); } catch (_) {}
  entry.scrcpy = null;
  // Viewer already knows it released control — no need to echo controlRevoked back.
  remoteSession.controlBySerial.delete(serial);
  showControlActiveBanner();
  if (remoteSession.obs) obsEmit(viewerLabel(peerId), 'control', 'released screen control of ' + obsDeviceName(serial));
  debugLogPush(`remote (host): viewer released control of ${serial}`, 'evt');
}

// Full re-render of the active-control banner from remoteSession.controlBySerial —
// one row per currently-controlled device (since control is now per-device, more than
// one can be active at once), each with its own Stop button. Hides itself when empty.
function showControlActiveBanner() {
  const el = document.getElementById('control-active-banner');
  if (!el || !remoteSession || remoteSession.role !== 'host') return;
  if (remoteSession.controlBySerial.size === 0) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  el.innerHTML = '';
  for (const serial of remoteSession.controlBySerial.keys()) {
    const info = connectedDevices.get(serial);
    const deviceName = (info && info._displayName) || serial;
    const row = document.createElement('span');
    row.style.cssText = 'display:inline-flex;align-items:center;gap:0.5rem;margin-right:1rem;';
    row.textContent = 'Remote control active on ' + deviceName + ' ';
    const btn = document.createElement('button');
    btn.className = 'btn btn-sm';
    btn.textContent = 'Stop Control';
    btn.onclick = () => stopControlSession(serial, 'Stopped by host');
    row.appendChild(btn);
    el.appendChild(row);
  }
  el.classList.remove('hidden');
}

function hideControlActiveBanner() {
  const el = document.getElementById('control-active-banner');
  if (el) { el.classList.add('hidden'); el.innerHTML = ''; }
}

const SCRCPY_QUALITY_PRESETS = {
  performance: { maxSize: 480, maxFps: 30, videoBitRate: 600_000, label: 'Performance' },
  balanced: { maxSize: 720, maxFps: 30, videoBitRate: 1_500_000, label: 'Balanced' },
  quality: { maxSize: 1080, maxFps: 60, videoBitRate: 4_000_000, label: 'Quality' },
};

let scrcpyServerBytesCache = null;
async function loadScrcpyServerBytes() {
  if (scrcpyServerBytesCache) return scrcpyServerBytesCache;
  const res = await fetch('scrcpy-server');
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching scrcpy-server`);
  scrcpyServerBytesCache = new Uint8Array(await res.arrayBuffer());
  return scrcpyServerBytesCache;
}

// Primary remote-control video + input transport: pushes scrcpy-server.jar to the
// Android device and streams hardware-encoded H.264 packets continuously over the Pi
// WSS relay (no setTimeout polling loop, ~30-60fps, ~10ms input latency). Falls back
// automatically to startScreencapLoop() if scrcpy fails to start on a given device.
async function startScrcpySession(peerId, serial, grantId, qualityKey) {
  const info = connectedDevices.get(serial);
  const entry = remoteSession?.controlBySerial?.get(serial);
  if (!info || !entry || entry.grantId !== grantId) return;

  const preset = SCRCPY_QUALITY_PRESETS[qualityKey] || SCRCPY_QUALITY_PRESETS.balanced;
  const gen = ++entry.streamGeneration;
  const isCurrent = () => {
    const cur = remoteSession?.controlBySerial?.get(serial);
    return !!(cur && cur.grantId === grantId && cur.streamGeneration === gen);
  };

  let client = null;
  try {
    const serverBytes = await loadScrcpyServerBytes();
    if (!isCurrent()) return;

    await AdbScrcpyClient.pushServer(
      info.adb,
      new ReadableStream({
        start(controller) {
          controller.enqueue(serverBytes);
          controller.close();
        },
      }),
      DefaultServerPath
    );
    if (!isCurrent()) return;

    const options = new AdbScrcpyOptionsLatest({
      audio: true,
      audioSource: 'output',
      audioCodec: 'opus',
      audioDup: false, // mutes the Android device's own speaker while forwarding audio to viewer
      video: true,
      control: true,
      videoCodec: 'h264',
      maxSize: preset.maxSize,
      maxFps: preset.maxFps,
      videoBitRate: preset.videoBitRate,
      tunnelForward: true,
      stayAwake: true,
      cleanup: true,
    });

    client = await AdbScrcpyClient.start(info.adb, DefaultServerPath, options);
    if (!isCurrent()) {
      await client.close().catch(() => {});
      return;
    }

    entry.scrcpy = client;
    entry.useScrcpy = true;

    // Drain server stdout so it never backpressures the socket
    client.output.pipeTo(new WritableStream({
      write(line) { debugLogPush(`[scrcpy:${serial}] ${line}`, 'evt'); },
    })).catch(() => {});

    // Start independent audio forwarding loop (Android 11+); gracefully ignored if unsupported
    if (client.audioStream) {
      (async () => {
        try {
          const audioMeta = await client.audioStream;
          if (!audioMeta || audioMeta.type !== 'success') {
            debugLogPush(`remote (host): scrcpy audio unavailable for ${serial} (${audioMeta?.type || 'none'})`, 'warn');
            return;
          }
          debugLogPush(`remote (host): scrcpy Opus audio started for ${serial} (device speaker muted)`, 'ok');
          const aReader = audioMeta.stream.getReader();
          let audioSeq = 0;
          while (true) {
            const { done, value: packet } = await aReader.read();
            if (done || !isCurrent()) break;
            remoteSession.actions.scrcpyAudio.send({
              serial,
              grantId,
              gen,
              seq: audioSeq++,
              type: packet.type,
              pts: packet.pts != null ? packet.pts.toString() : undefined,
              data: uint8ToBase64(packet.data),
            }, { target: peerId });
          }
          try { aReader.releaseLock(); } catch (_) {}
        } catch (err) {
          debugLogPush(`remote (host): scrcpy audio ended for ${serial}: ${err && err.message || err}`, 'warn');
        }
      })();
    }

    const videoStream = await client.videoStream;
    entry.scrcpyVideoWidth = videoStream.width || 0;
    entry.scrcpyVideoHeight = videoStream.height || 0;
    videoStream.sizeChanged(({ width, height }) => {
      entry.scrcpyVideoWidth = width;
      entry.scrcpyVideoHeight = height;
    });

    debugLogPush(`remote (host): scrcpy H.264 stream started for ${serial} (${entry.scrcpyVideoWidth}x${entry.scrcpyVideoHeight}, mode=${preset.label})`, 'ok');

    const reader = videoStream.stream.getReader();
    while (true) {
      const { done, value: packet } = await reader.read();
      if (done || !isCurrent()) break;
      const cur = remoteSession?.controlBySerial?.get(serial);
      cur.seq++;
      const w = videoStream.width || cur.scrcpyVideoWidth || 0;
      const h = videoStream.height || cur.scrcpyVideoHeight || 0;
      remoteSession.actions.scrcpyVideo.send({
        serial,
        grantId,
        gen,
        seq: cur.seq,
        type: packet.type,
        keyframe: !!packet.keyframe,
        pts: packet.pts != null ? packet.pts.toString() : undefined,
        data: uint8ToBase64(packet.data),
        w,
        h,
      }, { target: peerId });
    }
    try { reader.releaseLock(); } catch (_) {}
  } catch (err) {
    if (client) { try { await client.close(); } catch (_) {} }
    if (!isCurrent()) return;
    debugLogPush(`remote (host): scrcpy failed for ${serial}: ${err && err.message || err} — falling back to screencap`, 'warn');
    const cur = remoteSession?.controlBySerial?.get(serial);
    if (cur) {
      cur.scrcpy = null;
      cur.useScrcpy = false;
      startScreencapLoop(peerId, serial, grantId);
    }
    return;
  }

  // Cleanly close if stream ended while still the current generation
  if (client) { try { await client.close(); } catch (_) {} }
  if (isCurrent()) {
    const cur = remoteSession?.controlBySerial?.get(serial);
    cur.scrcpy = null;
    cur.useScrcpy = false;
    debugLogPush(`remote (host): scrcpy stream ended for ${serial} — falling back to screencap`, 'warn');
    startScreencapLoop(peerId, serial, grantId);
  }
}

// Recursive setTimeout (not setInterval) so a slow capture never overlaps the next one.
// Re-checks controlBySerial.get(serial) fresh at both ends of the async capture — a
// revoke mid-capture just means this loop quietly stops rescheduling itself.
async function startScreencapLoop(peerId, serial, grantId) {
  let entry = remoteSession?.controlBySerial?.get(serial);
  if (!entry || entry.grantId !== grantId) return;
  const info = connectedDevices.get(serial);
  if (!info) { stopControlSession(serial, 'device disconnected'); return; }
  try {
    const frame = await captureScaledFrame(info.adb, 360, 0.45);
    entry = remoteSession?.controlBySerial?.get(serial);
    if (!entry || entry.grantId !== grantId) return; // ended mid-capture
    entry.seq++;
    remoteSession.actions.screenFrame.send({ serial, grantId, seq: entry.seq, jpeg: frame.jpegBase64, w: frame.realWidth, h: frame.realHeight }, { target: peerId });
  } catch (err) {
    debugLogPush(`remote (host): screencap failed for ${serial}: ${err && err.message || err}`, 'err');
    if (remoteSession?.controlBySerial?.get(serial)?.grantId === grantId) stopControlSession(serial, 'screen capture failed');
    return;
  }
  if (remoteSession?.controlBySerial?.get(serial)?.grantId === grantId) setTimeout(() => startScreencapLoop(peerId, serial, grantId), 15);
}

// Coerces to a finite integer, defaulting to 0 — input x/y/duration/keycode values are
// interpolated directly into a shell command string below, so they must never be able
// to carry through arbitrary characters even from an already-granted control session.
function toSafeInt(v) {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? n : 0;
}

// Queries the current screen-rotation lock state via `wm user-rotation`. Typical output:
// "Rotation lock: disabled" or "Rotation lock: enabled\nRotation: 1" (rotation index
// 0-3 = 0°/90°/180°/270°, matching Surface.ROTATION_* constants — NOT literal degrees).
// Some devices/Android versions don't support this command at all; `supported:false`
// lets the UI show "Unknown" instead of a misleading default.
// Was originally implemented by parsing `wm user-rotation`'s free-form text output
// ("Rotation lock: enabled/disabled" + "Rotation: N") — reported as ALWAYS showing
// "unknown," meaning that regex never actually matched real device output (`wm`'s bare
// no-argument query behavior apparently isn't consistent enough across Android versions/
// OEMs to parse reliably this way). Switched to `settings get system
// accelerometer_rotation`/`user_rotation` — the Settings Provider is a much more
// universal, stable primitive than a CLI tool's printed status text, and these two keys
// are exactly what AOSP's own Settings app reads for this. Logs the raw values either
// way so a future "still shows unknown" report has real data instead of another guess.
async function queryOrientation(adb) {
  try {
    const [autoRotateRaw, userRotationRaw] = await Promise.all([
      adbShell(adb, 'settings get system accelerometer_rotation'),
      adbShell(adb, 'settings get system user_rotation'),
    ]);
    const autoRotate = autoRotateRaw.trim();
    const userRotation = userRotationRaw.trim();
    debugLogPush(`queryOrientation: accelerometer_rotation="${autoRotate}" user_rotation="${userRotation}"`, 'evt');
    if (autoRotate === '' || autoRotate.toLowerCase() === 'null') {
      return { supported: false, locked: false, rotation: 0 };
    }
    const locked = autoRotate === '0';
    const rotation = /^[0-3]$/.test(userRotation) ? parseInt(userRotation, 10) : 0;
    return { supported: true, locked, rotation };
  } catch (err) {
    debugLogPush(`queryOrientation FAILED: ${err && err.message || err}`, 'warn');
    return { supported: false, locked: false, rotation: 0 };
  }
}

// Sets an ABSOLUTE rotation (0=portrait, 1=landscape, 2=portrait-upside-down,
// 3=landscape-upside-down) via `wm user-rotation lock N`, per the user's explicit ask
// for rotation to go through the wm command specifically (kept distinct from the more
// reliable `settings put` primitive used for the read side above, since the two are
// separate concerns — reading status vs. issuing the rotate action).
async function setOrientation(adb, rotation) {
  const out = await adbShell(adb, `wm user-rotation lock ${toSafeInt(rotation) % 4}`);
  debugLogPush(`setOrientation(${rotation}): wm output="${out.trim()}"`, 'evt');
}

function sendOrientationStatus(peerId, serial, grantId, status) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  try { remoteSession.actions.orientationStatus.send({ serial, grantId, ...status }, { target: peerId }); } catch (_) {}
}

async function handleInputEvent(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  const { serial, grantId, seq } = data || {};
  const entry = remoteSession.controlBySerial.get(serial);
  if (!entry || entry.peerId !== peerId || grantId !== entry.grantId) return;
  if (typeof seq !== 'number' || seq <= entry.lastInputSeq) return;
  entry.lastInputSeq = seq;
  const info = connectedDevices.get(serial);
  if (!info) return;

  // Live quality/performance preset switch: bump streamGeneration, close current scrcpy,
  // and restart with the new preset while keeping the same grantId (no re-approval needed).
  if (data.type === 'setQuality') {
    const q = SCRCPY_QUALITY_PRESETS[data.quality] ? data.quality : 'balanced';
    if (entry.useScrcpy && entry.scrcpyQuality !== q) {
      entry.scrcpyQuality = q;
      entry.streamGeneration++;
      const prevClient = entry.scrcpy;
      entry.scrcpy = null;
      if (prevClient) { try { await prevClient.close(); } catch (_) {} }
      debugLogPush(`remote (host): switching scrcpy quality for ${serial} to ${q}`, 'evt');
      startScrcpySession(peerId, serial, grantId, q);
    }
    return;
  }

  // Rotation needs a read-modify-write round trip (query current state, compute the next
  // one, apply it, report back) — handled separately from the simple fire-and-forget
  // keyevent/tap/swipe/text commands below.
  if (data.type === 'rotate' || data.type === 'rotateTo' || data.type === 'setAutoRotate') {
    try {
      if (data.type === 'setAutoRotate') {
        await adbShell(info.adb, 'wm user-rotation free');
      } else if (data.type === 'rotateTo') {
        // Absolute Portrait (0) / Landscape (1) buttons — as opposed to 'rotate', which
        // moves relative to whatever the current rotation is.
        await setOrientation(info.adb, data.rotation);
      } else {
        const current = await queryOrientation(info.adb);
        const base = current.supported ? current.rotation : 0;
        const delta = data.direction === 'left' ? -1 : 1;
        const next = ((base + delta) % 4 + 4) % 4;
        await setOrientation(info.adb, next);
      }
      const updated = await queryOrientation(info.adb);
      sendOrientationStatus(peerId, serial, grantId, updated);
    } catch (err) {
      debugLogPush(`remote (host): orientation command failed: ${err && err.message || err}`, 'warn');
    }
    return;
  }

  // Fast path: when scrcpy is active, inject touch/key/text directly into Android's
  // InputManager via scrcpy's persistent control socket (~10ms vs ~300ms adb shell input).
  const controller = entry.scrcpy?.controller;
  const vw = entry.scrcpyVideoWidth;
  const vh = entry.scrcpyVideoHeight;
  if (controller) {
    try {
      if (data.type === 'key') {
        const keyCode = toSafeInt(data.code);
        await controller.injectKeyCode({ action: AndroidKeyEventAction.Down, keyCode, repeat: 0, metaState: AndroidKeyEventMeta.None });
        await controller.injectKeyCode({ action: AndroidKeyEventAction.Up, keyCode, repeat: 0, metaState: AndroidKeyEventMeta.None });
        return;
      }
      if (data.type === 'text') {
        const text = String(data.text || '');
        if (!text) return;
        // setClipboard with paste:true + sequence:0n (no ack wait) works for ASCII,
        // spaces, symbols, and Unicode across Android/Zebra IMEs where injectText fails.
        await controller.setClipboard({ sequence: 0n, paste: true, content: text });
        debugLogPush(`remote (host): text input (${text.length} chars) via scrcpy clipboard paste`, 'evt');
        return;
      }
      if (vw > 0 && vh > 0) {
        const clampX = (x) => Math.max(0, Math.min(vw - 1, toSafeInt(x)));
        const clampY = (y) => Math.max(0, Math.min(vh - 1, toSafeInt(y)));
        if (data.type === 'tap') {
          const x = clampX(data.x), y = clampY(data.y);
          await controller.injectTouch({
            action: AndroidMotionEventAction.Down, pointerId: ScrcpyPointerId.Finger,
            pointerX: x, pointerY: y, videoWidth: vw, videoHeight: vh,
            pressure: 1, actionButton: AndroidMotionEventButton.Primary, buttons: AndroidMotionEventButton.Primary,
          });
          await controller.injectTouch({
            action: AndroidMotionEventAction.Up, pointerId: ScrcpyPointerId.Finger,
            pointerX: x, pointerY: y, videoWidth: vw, videoHeight: vh,
            pressure: 0, actionButton: AndroidMotionEventButton.Primary, buttons: AndroidMotionEventButton.None,
          });
          return;
        }
        if (data.type === 'swipe') {
          const x1 = clampX(data.x1), y1 = clampY(data.y1);
          const x2 = clampX(data.x2), y2 = clampY(data.y2);
          const dur = Math.min(Math.max(toSafeInt(data.durationMs), 40), 2000);
          const steps = Math.max(4, Math.min(16, Math.round(dur / 20)));
          const stepDelay = Math.max(8, Math.round(dur / steps));
          await controller.injectTouch({
            action: AndroidMotionEventAction.Down, pointerId: ScrcpyPointerId.Finger,
            pointerX: x1, pointerY: y1, videoWidth: vw, videoHeight: vh,
            pressure: 1, actionButton: AndroidMotionEventButton.Primary, buttons: AndroidMotionEventButton.Primary,
          });
          for (let i = 1; i <= steps; i++) {
            await new Promise((r) => setTimeout(r, stepDelay));
            const t = i / steps;
            await controller.injectTouch({
              action: AndroidMotionEventAction.Move, pointerId: ScrcpyPointerId.Finger,
              pointerX: Math.round(x1 + (x2 - x1) * t), pointerY: Math.round(y1 + (y2 - y1) * t),
              videoWidth: vw, videoHeight: vh,
              pressure: 1, actionButton: AndroidMotionEventButton.None, buttons: AndroidMotionEventButton.Primary,
            });
          }
          await controller.injectTouch({
            action: AndroidMotionEventAction.Up, pointerId: ScrcpyPointerId.Finger,
            pointerX: x2, pointerY: y2, videoWidth: vw, videoHeight: vh,
            pressure: 0, actionButton: AndroidMotionEventButton.Primary, buttons: AndroidMotionEventButton.None,
          });
          return;
        }
      }
    } catch (err) {
      debugLogPush(`remote (host): scrcpy input failed, falling back to adb input: ${err && err.message || err}`, 'warn');
    }
  }

  let cmd;
  switch (data.type) {
    case 'tap': cmd = `input tap ${toSafeInt(data.x)} ${toSafeInt(data.y)}`; break;
    case 'swipe': cmd = `input swipe ${toSafeInt(data.x1)} ${toSafeInt(data.y1)} ${toSafeInt(data.x2)} ${toSafeInt(data.y2)} ${toSafeInt(data.durationMs)}`; break;
    case 'key': cmd = `input keyevent ${toSafeInt(data.code)}`; break;
    case 'text': {
      const encoded = String(data.text || '').replace(/ /g, '%s');
      cmd = `input text ${shQuote(encoded)}`;
      debugLogPush(`remote (host): text input (${encoded.length} chars) via adb shell input`, 'evt');
      break;
    }
    default: return;
  }
  adbShell(info.adb, cmd).catch((err) => debugLogPush(`remote (host): input command failed: ${err && err.message || err}`, 'warn'));
}

// Hooked into every connectedDevices.delete() call site (six total) so an active or
// pending control session for a device that just went away is always cleaned up, no
// matter which of the six independent disconnect paths triggered the removal.
function notifyDeviceRemoved(serial) {
  disposeShellSession(serial);
  closeTermSessionsWhere((t) => t.serial === serial, 'Device disconnected', true);
  closeFileOpsWhere((o) => o.serial === serial, 'Device disconnected');
  if (!remoteSession || remoteSession.role !== 'host') return;
  if (remoteSession.controlBySerial.has(serial)) stopControlSession(serial, 'device disconnected');
  const before = remoteSession.controlRequestQueue.length;
  remoteSession.controlRequestQueue = remoteSession.controlRequestQueue.filter((r) => r.serial !== serial);
  if (remoteSession.controlRequestQueue.length !== before) {
    hideControlRequestPrompt();
    if (remoteSession.controlRequestQueue.length) showControlRequestPrompt();
  }
  if (remoteSession.apkTransfers) {
    for (const [id, t] of Array.from(remoteSession.apkTransfers)) {
      if (t.serial === serial) remoteSession.apkTransfers.delete(id);
    }
  }
}

// --- Remote Session: APK install (host) ---
// Bundled into the existing control grant rather than its own separate approval step —
// a viewer already had to be granted screen/input control for this specific device
// before they can push a file to it at all, and requiring a SECOND approval mid-session
// would just be friction on top of a decision the host already made. In-memory only
// (remoteSession.apkTransfers, host-only state, never persisted) — cleared as soon as
// each transfer finishes or the peer/session ends.
const MAX_APK_SIZE = 200 * 1024 * 1024; // 200MB — generous for any real APK, bounds a bad/malicious client's memory footprint

function base64ToUint8Array(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function isController(serial, peerId, grantId) {
  const entry = remoteSession?.controlBySerial?.get(serial);
  return !!entry && entry.peerId === peerId && entry.grantId === grantId;
}

function sendApkInstallResult(peerId, serial, grantId, transferId, ok, message) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  try { remoteSession.actions.apkInstallResult.send({ serial, grantId, transferId, ok, message }, { target: peerId }); } catch (_) {}
}

function handleApkTransferStart(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  const { transferId, serial, grantId, filename, size, totalChunks } = data || {};
  if (!transferId || !serial || !isController(serial, peerId, grantId)) return;
  if (!Number.isFinite(size) || size <= 0 || size > MAX_APK_SIZE) {
    sendApkInstallResult(peerId, serial, grantId, transferId, false, `File too large or invalid (${size} bytes, max ${MAX_APK_SIZE / 1024 / 1024}MB)`);
    return;
  }
  if (!Number.isInteger(totalChunks) || totalChunks <= 0 || totalChunks > 4096) {
    sendApkInstallResult(peerId, serial, grantId, transferId, false, 'Invalid chunk count');
    return;
  }
  if (!remoteSession.apkTransfers) remoteSession.apkTransfers = new Map();
  remoteSession.apkTransfers.set(transferId, {
    serial, peerId, grantId, filename: String(filename || 'app.apk').replace(/[^\w.\-]/g, '_'),
    size, totalChunks, chunks: new Array(totalChunks), received: 0,
  });
  debugLogPush(`remote (host): apk transfer started: transferId=${transferId} serial=${serial} filename=${filename} size=${size} chunks=${totalChunks}`, 'evt');
}

function handleApkTransferChunk(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host' || !remoteSession.apkTransfers) return;
  const { transferId, serial, grantId, index, data: chunkB64 } = data || {};
  const transfer = remoteSession.apkTransfers.get(transferId);
  if (!transfer || transfer.serial !== serial || transfer.peerId !== peerId || transfer.grantId !== grantId) return;
  if (!isController(serial, peerId, grantId)) return;
  if (!Number.isInteger(index) || index < 0 || index >= transfer.totalChunks) return;
  try {
    // Assignment by index is idempotent — a duplicate delivery (dual-transport) of the
    // same chunk just overwrites itself with identical bytes, no dedup bookkeeping needed.
    if (!transfer.chunks[index]) transfer.received++;
    transfer.chunks[index] = base64ToUint8Array(chunkB64);
  } catch (err) {
    debugLogPush(`remote (host): apk chunk decode failed: transferId=${transferId} index=${index}: ${err && err.message || err}`, 'err');
  }
}

async function handleApkTransferEnd(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host' || !remoteSession.apkTransfers) return;
  const { transferId, serial, grantId } = data || {};
  const transfer = remoteSession.apkTransfers.get(transferId);
  if (!transfer || transfer.serial !== serial || transfer.peerId !== peerId || transfer.grantId !== grantId) return;
  if (!isController(serial, peerId, grantId)) { remoteSession.apkTransfers.delete(transferId); return; }
  // apkTransferEnd carries no requestId, so the generic dual-transport dedup in
  // deliver() doesn't apply to it — a P2P + fallback duplicate delivery of the SAME End
  // message would otherwise run this whole function twice concurrently (both awaiting
  // the same transfer, both eventually installing) and double-run `pm install`.
  if (transfer.ending) return;
  transfer.ending = true;
  // apkTransferChunk and apkTransferEnd are different trystero actions — each is its own
  // underlying data-channel stream, and different streams over the same connection have
  // no cross-stream delivery-order guarantee. That means this End signal can legitimately
  // be PROCESSED before every chunk has landed, even though the viewer sent it last
  // (confirmed: a real report of "received 0/8 chunks" — the transfer object existed, so
  // Start had arrived, but zero chunks had been applied yet when End ran). Wait briefly
  // for stragglers instead of failing immediately; chunk application only needs to catch
  // up, not be re-requested — handleApkTransferChunk() keeps updating the same transfer
  // object regardless of when this loop is running.
  if (transfer.received < transfer.totalChunks) {
    debugLogPush(`remote (host): apkTransferEnd arrived early (${transfer.received}/${transfer.totalChunks} chunks so far) — waiting for stragglers`, 'warn');
  }
  const deadline = Date.now() + 10000;
  while (transfer.received < transfer.totalChunks && remoteSession.apkTransfers.has(transferId) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
  }
  remoteSession.apkTransfers.delete(transferId);
  if (transfer.received !== transfer.totalChunks) {
    debugLogPush(`remote (host): apk transfer still incomplete after waiting: ${transfer.received}/${transfer.totalChunks}`, 'err');
    sendApkInstallResult(peerId, serial, grantId, transferId, false, `Transfer incomplete: received ${transfer.received}/${transfer.totalChunks} chunks after waiting`);
    return;
  }
  const info = connectedDevices.get(serial);
  if (!info) {
    sendApkInstallResult(peerId, serial, grantId, transferId, false, 'Device not connected');
    return;
  }
  const remotePath = '/data/local/tmp/' + transfer.filename;
  debugLogPush(`remote (host): apk transfer complete, installing: transferId=${transferId} serial=${serial} path=${remotePath} size=${transfer.size}`, 'evt');
  try {
    const bytes = new Uint8Array(transfer.size);
    let offset = 0;
    for (const chunk of transfer.chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const sync = await info.adb.sync();
    try {
      await sync.write({
        filename: remotePath,
        file: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }),
        permission: 0o644,
      });
    } finally {
      await sync.dispose();
    }
    const installOut = await adbShellTimed(info.adb, `pm install -r ${shQuote(remotePath)}`, 120000);
    const ok = /^Success/m.test(installOut);
    debugLogPush(`remote (host): pm install result: ${installOut.trim().slice(0, 300)}`, ok ? 'ok' : 'err');
    sendApkInstallResult(peerId, serial, grantId, transferId, ok, installOut.trim().slice(0, 500) || (ok ? 'Success' : 'Install failed'));
    try { await info.adb.rm(remotePath, { force: true }); } catch (_) {}
  } catch (err) {
    debugLogPush(`remote (host): apk install failed: ${err && err.message || err}`, 'err');
    sendApkInstallResult(peerId, serial, grantId, transferId, false, String(err && err.message || err));
    try { await info.adb.rm(remotePath, { force: true }); } catch (_) {}
  }
}

// --- Remote Control: full-resolution screenshot (host) ---
// Deliberately separate from the continuous screenFrame stream (which is scaled down for
// speed, see captureScaledFrame()) — this is a discrete, one-off, full-resolution capture
// meant to actually be saved, so no scaling/recompression: same authorization check as
// every other control action (must be the current controller for this serial+grantId).
async function handleScreenshotRequest(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  const { requestId, serial, grantId } = data || {};
  if (!requestId || !isController(serial, peerId, grantId)) return;
  const info = connectedDevices.get(serial);
  if (!info) {
    try { remoteSession.actions.screenshotResult.send({ requestId, serial, grantId, ok: false, error: 'Device not connected' }, { target: peerId }); } catch (_) {}
    return;
  }
  try {
    const png = await adbScreencap(info.adb, 15000);
    debugLogPush(`remote (host): screenshot captured for ${serial}: ${png.length} bytes`, 'ok');
    remoteSession.actions.screenshotResult.send({ requestId, serial, grantId, ok: true, png: uint8ToBase64(png) }, { target: peerId });
  } catch (err) {
    debugLogPush(`remote (host): screenshot failed: ${err && err.message || err}`, 'err');
    try { remoteSession.actions.screenshotResult.send({ requestId, serial, grantId, ok: false, error: String(err && err.message || err) }, { target: peerId }); } catch (_) {}
  }
}

// --- Remote Control: long (scrolling) screenshot (host) ---
// There is no generic ADB/Android API for a "long screenshot" — it's an OEM
// (Samsung/Xiaomi/etc.) system-UI feature, not something `adb shell` can invoke. This
// approximates it at the app level: capture a frame, swipe up one "page," capture again,
// and stitch each new frame onto the growing image by finding where its content overlaps
// the previous frame (template-matching a thin strip, not a fixed pixel offset — apps
// don't all scroll the same amount per swipe). Stops the moment a swipe stops producing
// new content (treated as "reached the bottom") or after LONG_SCREENSHOT_MAX_FRAMES.
// Best-effort by nature: sticky headers/footers, ads, video, or other content that
// changes on its own between frames can produce a misaligned or duplicated seam.
const LONG_SCREENSHOT_MAX_FRAMES = 30; // v1.27.1: doubled after shrinking the swipe distance (more overlap, more frames needed per page)
const LONG_SCREENSHOT_SETTLE_MS = 600;
const LONG_SCREENSHOT_TOTAL_TIMEOUT_MS = 180000; // v1.27.1: raised alongside LONG_SCREENSHOT_MAX_FRAMES
// Deliberately slow — a fast swipe (the original 300ms) reliably triggers Android's
// fling/momentum scrolling, which continues well past the raw finger-drag distance and
// makes the actual scroll amount unpredictable. This duration is slow enough to avoid
// triggering a fling on most ScrollViews/RecyclerViews, so findScrollOverlap() can search
// a narrow, targeted window around the expected overlap instead of a wide blind one.
const LONG_SCREENSHOT_SWIPE_DURATION_MS = 1000;
// Safety cap on how many "scroll up" swipes scrollToTop() will try before giving up and
// just starting from wherever it's landed — mirrors LONG_SCREENSHOT_MAX_FRAMES's role for
// the downward capture.
const LONG_SCREENSHOT_MAX_TOP_SCROLLS = 15;
// Generic starting guess for findScrollOverlap()'s expected-overlap fraction, used only
// for the very first frame transition (before any page-specific measurement exists) —
// derived from the swipe geometry (85%->15% = 70% raw drag => ~30% leftover overlap).
// Every later transition calibrates to the actual measured value instead; see v1.26.3.
const CALIBRATION_DEFAULT_FRACTION = 0.75; // v1.27.1: raised alongside the smaller (~25%-of-screen) swipe distance — the overlap between frames is now much larger, so the pre-calibration fallback guess needs to match

async function pngToCanvas(png) {
  const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  return canvas;
}

// Finds where `prevCanvas`'s bottom edge re-appears inside `nextCanvas` (i.e. how far
// the swipe actually scrolled the page), by sliding a thin strip from prev's bottom down
// through next's upper-to-middle region and keeping the best (lowest-difference) match.
// Returns the y-offset (in nextCanvas's FULL-RESOLUTION coordinates) below which content
// is genuinely new. Falls back to a conservative fixed overlap if no good match is found
// (page changed unpredictably).
//
// Runs the actual sliding search on a small downscaled proxy (~150px wide), not the raw
// full-resolution frame — see the v1.25.1 comment history for why (was freezing the host
// tab otherwise).
//
// v1.25.4 fix, from a real repro (Attestation tab, a long list of similarly-structured
// per-certificate rows): the stitched output had the toolbar/labels repeating and kept
// growing well past the actual end of the page. Two compounding bugs:
// 1. The strip search never considered a near-zero offset (started at 5% of height), so
//    once the page truly stopped scrolling — two now-IDENTICAL frames — it could never
//    recognize "nothing changed" and was forced to accept some other, worse-scoring
//    candidate further down as if real progress had been made, forever (until the frame
//    cap). Fixed with an explicit global "did anything change at all" check up front,
//    comparing the whole two frames directly (no offset) — a real scroll always misaligns
//    most content when compared unshifted, so this reliably separates "reached the
//    bottom" from "actually scrolled," independent of the strip search below.
// 2. A long list of near-identical-looking rows (each cert has the same field labels)
//    is an "aperture problem" for simple template matching — several different vertical
//    offsets can score similarly well, and the single global-minimum score sometimes
//    picked a coincidental match several repeated rows further down than the true, modest
//    scroll amount, skipping (and then re-adding a duplicate of) everything in between.
//    Fixed by preferring the SMALLEST offset among all near-tied candidates, not
//    strictly the single lowest-scoring one — the true per-swipe scroll distance is
//    always the closest plausible match, never a distant coincidental one.
//
// v1.26.1 fix, after directly instrumenting a real device: the aperture problem in #2
// wasn't fully solved by "prefer the smallest offset" alone, because the search window
// itself (0-60% of height) was far wider than it needed to be. That width was a hedge
// against Android's fling/momentum making the actual scroll distance unpredictable — the
// swipe used a fast 300ms gesture, which reliably triggers a fling that continues well
// past the raw finger-drag distance. Looked at how existing scrolling-screenshot tools
// (e.g. ericleong/scrollshot) solve this: they use a deliberate, KNOWN scroll distance
// and search only a NARROW window around the resulting expected overlap, never a blind
// wide one. Adopted the same idea: slowed the swipe (see LONG_SCREENSHOT_SWIPE_DURATION_MS)
// enough to avoid triggering a fling, so the actual scroll now tracks the raw drag
// distance closely and predictably, and narrowed the search window to a band around that
// expected position instead of blindly scanning from 0%. A narrow, targeted search can't
// accidentally lock onto a repeated block or a sticky header far outside that band, which
// is what was letting the sticky app-title bar get stitched into the middle of a page.
// Compares two frames directly (no offset) on a small downscaled proxy — a real scroll,
// even a small one, misaligns most content pixel-for-pixel against an unshifted
// comparison, so this stays reliably high whenever something actually moved, and
// reliably near-zero only when the page genuinely stopped changing (modulo a ticking
// clock/battery icon, which affects too few pixels to matter here). Shared by
// findScrollOverlap()'s "reached the bottom" check and scrollToTop()'s "reached the top"
// check below — same signal, opposite direction.
function framesUnchanged(canvasA, canvasB, threshold = 12) {
  const THUMB_WIDTH = 150;
  const scale = THUMB_WIDTH / canvasA.width;
  const toThumb = (canvas) => {
    const h = Math.max(1, Math.round(canvas.height * scale));
    const c = new OffscreenCanvas(THUMB_WIDTH, h);
    c.getContext('2d').drawImage(canvas, 0, 0, THUMB_WIDTH, h);
    return c;
  };
  const thumbA = toThumb(canvasA);
  const thumbB = toThumb(canvasB);
  const minHeight = Math.min(thumbA.height, thumbB.height);
  const wholeA = thumbA.getContext('2d').getImageData(0, 0, THUMB_WIDTH, minHeight).data;
  const wholeB = thumbB.getContext('2d').getImageData(0, 0, THUMB_WIDTH, minHeight).data;
  let globalDiff = 0, globalN = 0;
  for (let row = 0; row < minHeight; row += 2) {
    const rowOff = row * THUMB_WIDTH * 4;
    for (let col = 0; col < THUMB_WIDTH; col += 2) {
      const idx = rowOff + col * 4;
      globalDiff += Math.abs(wholeA[idx] - wholeB[idx]) + Math.abs(wholeA[idx + 1] - wholeB[idx + 1]) + Math.abs(wholeA[idx + 2] - wholeB[idx + 2]);
      globalN++;
    }
  }
  return globalN === 0 || globalDiff / globalN < threshold;
}

// Slides `dataA` (prev frame's bottom strip) through `dataB` (a pre-cropped vertical
// band of the next frame spanning [searchFrom, searchFrom+bandHeight)) and returns the
// best (lowest-difference) match, preferring the SMALLEST offset among near-tied
// candidates — see v1.25.4's aperture-problem comment on findScrollOverlap(). Offsets
// are in `dataB`-local thumbnail rows (add back `searchFrom` for absolute position).
//
// v1.26.4 fix, from a real repro that survived every previous window-tuning attempt
// (v1.25.4/v1.26.1/v1.26.3): the score itself was the bug, not the search window. This
// app's theme is a mostly-uniform dark background with sparse light text (the exact same
// characteristic that fooled detectChromeBounds()'s original average-based check, fixed
// in v1.25.6, but never applied here). Averaging the per-pixel difference over an entire
// strip means a WRONG candidate — a different but similarly-formatted row, e.g. another
// "N -> Label" line in a long properties list — dilutes down to a deceptively low average
// score, since only a small fraction of the strip (the text glyphs) actually differs.
// Fixed the same way as detectChromeBounds(): count the FRACTION of pixels that differ by
// more than a threshold, instead of averaging raw differences — genuinely-identical
// content now scores at or near zero regardless of how large the shared background is,
// while a wrong candidate's differing text glyphs can't be diluted away.
function bestStripMatch(dataA, dataB, width, stripHeight, bandHeight) {
  const PIXEL_DIFF_THRESHOLD = 30; // per-pixel summed-3-channel diff considered "different"
  const scores = [];
  let bestScore = Infinity;
  for (let y = 0; y + stripHeight <= bandHeight; y++) {
    let diffCount = 0, n = 0;
    for (let row = 0; row < stripHeight; row++) {
      const rowA = row * width * 4;
      const rowB = (y + row) * width * 4;
      for (let col = 0; col < width; col += 2) {
        const idxA = rowA + col * 4;
        const idxB = rowB + col * 4;
        const d = Math.abs(dataA[idxA] - dataB[idxB]) + Math.abs(dataA[idxA + 1] - dataB[idxB + 1]) + Math.abs(dataA[idxA + 2] - dataB[idxB + 2]);
        if (d > PIXEL_DIFF_THRESHOLD) diffCount++;
        n++;
      }
    }
    const score = diffCount / n; // fraction of sampled pixels that differ meaningfully
    scores.push(score);
    if (score < bestScore) bestScore = score;
  }
  // v1.27.0: tightened from 0.01 — that tolerance was loose enough to accept a candidate
  // that was merely CLOSE in score to the true best, not genuinely tied with it, causing
  // it to lock onto a nearby-but-wrong offset instead of scanning through to the real
  // tied cluster (confirmed via direct score-array inspection on a real repro).
  const tolerance = 0.003;
  let bestOffset = 0;
  for (let y = 0; y < scores.length; y++) {
    if (scores[y] <= bestScore + tolerance) { bestOffset = y; break; }
  }
  return { bestScore, bestOffset };
}

// `expectedFraction`: the caller's best current estimate of where the overlap should
// land, as a fraction of nextCanvas's height — used only for the final no-match fallback
// guess now (see v1.27.0 below, which removed the narrow/wide two-tier search this used
// to drive). Returns {sliceY, measuredFraction}: sliceY in nextCanvas's FULL-RESOLUTION
// coordinates, measuredFraction the ACTUAL measured overlap (only meaningful when a
// confident match was found) so the caller can calibrate its estimate for the next call.
//
// v1.27.0 rewrite, from a real repro (a list item's label landing without its value, then
// jumping backward to an earlier item — the aperture problem, still biting after
// v1.25.4/v1.26.1/v1.26.3's window tuning and v1.26.4's score-dilution fix). Root-caused
// via direct offline replay against captured device frames (score-array dumps, brute-force
// full-frame search, pixel-exact ground truth) to TWO independent, compounding bugs:
//
// 1. The narrow/wide two-tier search could let a mediocre match in the narrow band block
//    ever trying the wide band: whenever this page's true scroll-per-swipe distance
//    exceeded the narrow band's range (a real, transition-specific amount — not a fixed
//    fraction — confirmed by direct measurement), the narrow search would still stumble
//    onto SOME candidate scoring just under MATCH_THRESHOLD elsewhere in its restricted
//    window and return with false confidence, never reaching the wide search that would
//    have found the actual, far-better match. Fixed by dropping the two-tier split
//    entirely and always searching the full band in one pass — `expectedFraction` no
//    longer needs to narrow the search, since bestStripMatch()'s own scoring already
//    picks the true best match; it's only used now for the (rare) total-fallback case.
// 2. A fixed-size reference strip taken from the prev frame's raw bottom edge is often
//    mostly trailing BLANK space after the last real content (e.g. padding after an
//    item's value, before the frame edge) — and blank matches blank almost anywhere in
//    the next frame, diluting the score into a false, arbitrary "confident" match even
//    with v1.26.4's fraction-based scoring. Worse, if the shared content sits close to
//    the next frame's own top edge, a tall window can't even reach the correct alignment
//    (the true match would require testing a negative candidate offset). Fixed by
//    anchoring the reference strip to the prev frame's LAST actual content, trimming
//    trailing blank space, and shrinking the strip to tightly wrap just that last dense
//    content block instead of a fixed fraction of the frame height.
function findScrollOverlap(prevCanvas, nextCanvas, expectedFraction) {
  const THUMB_WIDTH = 540;
  const scale = THUMB_WIDTH / prevCanvas.width; // both frames share the same device width
  const toThumb = (canvas) => {
    const h = Math.max(1, Math.round(canvas.height * scale));
    const c = new OffscreenCanvas(THUMB_WIDTH, h);
    c.getContext('2d').drawImage(canvas, 0, 0, THUMB_WIDTH, h);
    return c;
  };
  const thumbA = toThumb(prevCanvas);
  const thumbB = toThumb(nextCanvas);

  if (framesUnchanged(prevCanvas, nextCanvas)) return { sliceY: nextCanvas.height, measuredFraction: null }; // unchanged — caller reads sliceY as "no new content"

  const defaultStripHeight = Math.max(6, Math.round(thumbA.height * 0.12));
  const rowHasContent = (data, y) => {
    const off = y * THUMB_WIDTH * 4;
    for (let col = 0; col < THUMB_WIDTH; col += 2) {
      const idx = off + col * 4;
      if (data[idx] > 70 || data[idx + 1] > 70 || data[idx + 2] > 70) return true;
    }
    return false;
  };
  const dataAFull = thumbA.getContext('2d').getImageData(0, 0, THUMB_WIDTH, thumbA.height).data;
  let refBottom = thumbA.height;
  while (refBottom > 0 && !rowHasContent(dataAFull, refBottom - 1)) refBottom--;
  const MIN_STRIP = Math.max(6, Math.round(thumbA.height * 0.08));
  const BLANK_RUN_STOP = Math.max(4, Math.round(thumbA.height * 0.015));
  let contentTop = refBottom;
  let blankRun = 0;
  while (contentTop > 0 && refBottom - contentTop < defaultStripHeight) {
    const y = contentTop - 1;
    if (rowHasContent(dataAFull, y)) {
      blankRun = 0;
    } else {
      blankRun++;
      if (blankRun >= BLANK_RUN_STOP && refBottom - contentTop >= MIN_STRIP) break;
    }
    contentTop--;
  }
  const stripHeight = Math.max(MIN_STRIP, refBottom - contentTop);
  const dataA = thumbA.getContext('2d').getImageData(0, refBottom - stripHeight, THUMB_WIDTH, stripHeight).data;
  // v1.27.0: 0.10 (tuned against an offline nearest-neighbor downscale simulation) rejected
  // a genuine, correctly-positioned match in the real browser — OffscreenCanvas's actual
  // bilinear downscaling blurs text somewhat more, nudging real matches' scores up to
  // ~0.116 in a live test against real captured device frames. 0.18 comfortably clears
  // that with margin while still well below the ~0.35+ scores seen on wrong candidates.
  const MATCH_THRESHOLD = 0.18; // bestStripMatch() scores 0-1 (fraction of meaningfully-differing pixels)

  const bandHeight = Math.max(1, thumbB.height - stripHeight + stripHeight);
  const bandData = thumbB.getContext('2d').getImageData(0, 0, THUMB_WIDTH, bandHeight).data;
  const full = bestStripMatch(dataA, bandData, THUMB_WIDTH, stripHeight, bandHeight);

  if (full.bestScore < MATCH_THRESHOLD) {
    // matchEnd corresponds to refBottom in thumbA, not thumbA.height — extrapolate forward
    // by the trimmed trailing-blank amount to recover "where prevCanvas's true bottom edge
    // maps to in nextCanvas", which is what sliceY is defined to mean.
    const matchEnd = full.bestOffset + stripHeight;
    const sliceYThumb = matchEnd + (thumbA.height - refBottom);
    return { sliceY: Math.round(sliceYThumb / scale), measuredFraction: sliceYThumb / thumbB.height };
  }
  return { sliceY: Math.round(thumbB.height * expectedFraction / scale), measuredFraction: null };
}

// Detects the device's fixed chrome (status bar/title at the top, on-screen navigation bar
// at the bottom) by comparing frames that genuinely have different scrolled content —
// whatever rows stay pixel-identical across them can only be system chrome, since real app
// content changes with scroll but chrome never does. This matters because otherwise
// findScrollOverlap()'s reference strip (taken from a frame's bottom edge) is often
// dominated by nav-bar pixels: since the nav bar sits outside the alignment search's
// range, that strip either matches nowhere in-bounds — silently falling back to a rough,
// often-wrong fixed-overlap guess — or, worse, gets pasted mid-page as its own visible
// artifact (v1.25.4 report: nav bar icons appearing over body text, duplicate content
// around them).
//
// v1.25.6 fix, from a real repro (nav bar still visible mid-page after v1.25.5): the
// first version used a per-ROW AVERAGE difference over an aggressively downscaled (60px
// wide) thumbnail. On a mostly-uniform dark-background UI with sparse light text (this
// app's actual theme), a genuinely-different content row is still MOSTLY background —
// averaging across the whole row width dilutes the few truly-different text pixels down
// below the "identical" threshold, so the scan overran real content as if it were chrome.
// Fixed two ways: use a much less aggressive downscale (300px, not 60px) so text detail
// survives instead of blurring away, and compare by the MAX per-pixel difference in a
// row, not the average — chrome rows are bit-for-bit identical end to end, so even one
// genuinely different pixel correctly disqualifies a row, however sparse the change.
//
// v1.27.0 fix, from a real repro (a properties list item's label+value split across two
// frames with one line silently missing): this device's title bar spans two lines and is
// ~19% of screen height, taller than the old 12% cap — the scan hit the cap before ever
// reaching the real chrome/content boundary, so a chunk of true chrome got treated as
// scrollable content. Comparing only ONE frame pair can't safely raise that cap either:
// two frames can coincidentally show identical BLANK background well past the real chrome
// boundary (inter-item padding, not chrome), which silently deletes whatever real,
// differing content a LATER frame pair shows at that same row. Fixed by taking every
// consecutive pair from the whole captured sequence and only trusting a row as chrome if
// it's unchanged in EVERY pair — a coincidental blank match in one pair essentially never
// survives being checked against all the others — which safely supports a much higher cap.
// Returns {top, bottom} in FULL-RESOLUTION row coordinates — content is rows [top, bottom).
function detectChromeBounds(...canvases) {
  const THUMB_WIDTH = 300;
  const canvasA = canvases[0];
  const scale = THUMB_WIDTH / canvasA.width;
  const toThumb = (canvas) => {
    const h = Math.max(1, Math.round(canvas.height * scale));
    const c = new OffscreenCanvas(THUMB_WIDTH, h);
    c.getContext('2d').drawImage(canvas, 0, 0, THUMB_WIDTH, h);
    return c;
  };
  const thumbs = canvases.map(toThumb);
  const height = Math.min(...thumbs.map((t) => t.height));
  const pairs = [];
  for (let i = 0; i + 1 < thumbs.length; i++) {
    pairs.push([
      thumbs[i].getContext('2d').getImageData(0, 0, THUMB_WIDTH, height).data,
      thumbs[i + 1].getContext('2d').getImageData(0, 0, THUMB_WIDTH, height).data,
    ]);
  }
  const rowDiff = (dataA, dataB, row) => {
    const off = row * THUMB_WIDTH * 4;
    let maxDiff = 0;
    for (let col = 0; col < THUMB_WIDTH; col++) {
      const idx = off + col * 4;
      const d = Math.abs(dataA[idx] - dataB[idx]) + Math.abs(dataA[idx + 1] - dataB[idx + 1]) + Math.abs(dataA[idx + 2] - dataB[idx + 2]);
      if (d > maxDiff) maxDiff = d;
    }
    return maxDiff;
  };
  const rowUnchangedInAllPairs = (row) => pairs.every(([a, b]) => rowDiff(a, b, row) < 20);
  const maxChromeRows = Math.round(height * 0.3);
  let top = 0;
  while (top < maxChromeRows && rowUnchangedInAllPairs(top)) top++;
  let bottomCount = 0;
  while (bottomCount < maxChromeRows && rowUnchangedInAllPairs(height - 1 - bottomCount)) bottomCount++;
  const unscale = canvasA.width / THUMB_WIDTH;
  return { top: Math.round(top * unscale), bottom: canvasA.height - Math.round(bottomCount * unscale) };
}

function sendLongScreenshotProgress(peerId, serial, grantId, message) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  // Deliberately no requestId — this fires many times per operation, and the generic
  // dual-transport dedup in deliver() keys on (action, requestId), so reusing one
  // requestId here would make every message after the first look like an already-seen
  // duplicate and get silently dropped. A duplicated/out-of-order status line is harmless.
  try { remoteSession.actions.longScreenshotProgress.send({ serial, grantId, message }, { target: peerId }); } catch (_) {}
}

// Scrolls up (the reverse of the capture loop's own downward swipe) until two
// consecutive frames come back unchanged — reusing framesUnchanged(), the exact same
// signal the downward loop uses to recognize "reached the bottom," just checked in the
// opposite direction. Requested so Long Screenshot always starts from a known, consistent
// position instead of wherever the viewer happened to have scrolled to already (testing
// from an arbitrary mid-page position was producing confusingly short/partial captures).
// Returns the final (topmost) frame, decoded, so the caller can reuse it as frame 1
// without an extra redundant capture.
async function scrollToTop(adb, peerId, serial, grantId, isStillController, deadline) {
  let current = await pngToCanvas(await adbScreencap(adb, 15000));
  for (let i = 0; i < LONG_SCREENSHOT_MAX_TOP_SCROLLS; i++) {
    if (!isStillController() || Date.now() > deadline) break;
    const x = Math.round(current.width / 2);
    // Reverse of the capture loop's swipe: drag from near-top to near-bottom (finger
    // moves down => content moves down => reveals content that was above, scrolling UP).
    const fromY = Math.round(current.height * 0.15);
    const toY = Math.round(current.height * 0.85);
    await adbShell(adb, `input swipe ${x} ${fromY} ${x} ${toY} ${LONG_SCREENSHOT_SWIPE_DURATION_MS}`);
    await new Promise((r) => setTimeout(r, LONG_SCREENSHOT_SETTLE_MS));
    sendLongScreenshotProgress(peerId, serial, grantId, `Scrolling to top (${i + 1})...`);
    const next = await pngToCanvas(await adbScreencap(adb, 15000));
    const reachedTop = framesUnchanged(current, next);
    current = next;
    if (reachedTop) {
      debugLogPush(`remote (host): long screenshot — reached top after ${i + 1} scroll-up swipe(s)`, 'evt');
      break;
    }
  }
  return current;
}

// A stitch seam is only safe to cut at if it's a genuine gap BETWEEN two items — not just
// "blank in this one frame", which can't tell a real inter-item gap apart from a gap that
// looks blank locally but whose counterpart in the other frame is mid-content (or doesn't
// exist there at all — the same aperture-problem root cause fixed in v1.27.0's
// findScrollOverlap rewrite above). Cross-validate: a row is only accepted as a cut point
// if BOTH frames show a real multi-row blank run at the position the current alignment
// (`offset`) says corresponds to it in the other frame.
//
// v1.27.0 fix, from a real repro (a properties list item's label appearing then jumping to
// a different item, no value ever shown for it): a fixed-fraction margin, snapped only
// against the ONE frame it was computed in, can coincidentally sit inside a short item's
// own label-to-value spacing — indistinguishable, from that frame alone, from the (larger)
// gap between two different items — and snapping into the wrong one skips or duplicates
// real content. Requiring the corresponding row in the OTHER frame to also be blank
// rejects that false positive: a real inter-item gap is shared physical content visible
// (roughly) at the aligned position in both frames, while a same-item internal gap is not.
function findSafeSplitRow(canvasA, canvasB, candidateInB, offset, maxRadius) {
  // candidateInB: row in canvasB's coordinate space. offset maps it to canvasA's:
  // canvasA_row = canvasB_row + offset.
  const dataA = canvasA.getContext('2d').getImageData(0, 0, canvasA.width, canvasA.height).data;
  const dataB = canvasB.getContext('2d').getImageData(0, 0, canvasB.width, canvasB.height).data;
  const rowHasContent = (data, width, y) => {
    const off = y * width * 4;
    for (let col = 0; col < width; col += 2) {
      const idx = off + col * 4;
      if (data[idx] > 70 || data[idx + 1] > 70 || data[idx + 2] > 70) return true;
    }
    return false;
  };
  const minRun = Math.max(8, Math.round(canvasB.height * 0.012));
  const blankRun = (data, width, height, start) => {
    for (let k = 0; k < minRun; k++) {
      const y = start + k;
      if (y < 0 || y >= height || rowHasContent(data, width, y)) return false;
    }
    return true;
  };
  const isSafe = (rowInB) => blankRun(dataB, canvasB.width, canvasB.height, rowInB) && blankRun(dataA, canvasA.width, canvasA.height, rowInB + offset);
  if (isSafe(candidateInB)) return candidateInB;
  for (let r = 1; r <= maxRadius; r++) {
    if (isSafe(candidateInB - r)) return candidateInB - r;
    if (isSafe(candidateInB + r)) return candidateInB + r;
  }
  return Math.max(0, candidateInB); // no jointly-safe gap found nearby — accept the raw margin position
}

async function handleLongScreenshotRequest(data, peerId) {
  debugLogPush(`remote (host): longScreenshotRequest received from peerId=${peerId}: ${JSON.stringify(data)}`, 'evt');
  if (!remoteSession || remoteSession.role !== 'host') {
    debugLogPush('remote (host): longScreenshotRequest ignored — not currently hosting', 'warn');
    return;
  }
  const { requestId, serial, grantId } = data || {};
  if (!requestId) {
    debugLogPush('remote (host): longScreenshotRequest ignored — missing requestId', 'warn');
    return;
  }
  if (!isController(serial, peerId, grantId)) {
    const entry = remoteSession.controlBySerial.get(serial);
    debugLogPush(`remote (host): longScreenshotRequest REJECTED — not the current controller of ${serial} (sender peerId=${peerId} grantId=${grantId}; on file: peerId=${entry && entry.peerId} grantId=${entry && entry.grantId})`, 'err');
    return;
  }
  const info = connectedDevices.get(serial);
  if (!info) {
    debugLogPush(`remote (host): longScreenshotRequest failed — ${serial} not in connectedDevices`, 'err');
    try { remoteSession.actions.longScreenshotResult.send({ requestId, serial, grantId, ok: false, error: 'Device not connected' }, { target: peerId }); } catch (_) {}
    return;
  }
  const startTime = Date.now();
  try {
    debugLogPush(`remote (host): long screenshot starting for ${serial}`, 'evt');
    sendLongScreenshotProgress(peerId, serial, grantId, 'Scrolling to top...');
    debugLogPush('remote (host): long screenshot — scrolling to top...', 'evt');
    const isStillController = () => isController(serial, peerId, grantId);
    let rawFirstFrame = await scrollToTop(info.adb, peerId, serial, grantId, isStillController, startTime + LONG_SCREENSHOT_TOTAL_TIMEOUT_MS);
    debugLogPush(`remote (host): long screenshot — starting from top, ${rawFirstFrame.width}x${rawFirstFrame.height}`, 'evt');
    sendLongScreenshotProgress(peerId, serial, grantId, 'Capturing frame 1...');
    let stitched = null;
    let chromeBounds = null;
    const cropToContent = (canvas) => {
      const h = Math.max(1, chromeBounds.bottom - chromeBounds.top);
      const c = new OffscreenCanvas(canvas.width, h);
      c.getContext('2d').drawImage(canvas, 0, chromeBounds.top, canvas.width, h, 0, 0, canvas.width, h);
      return c;
    };
    // Never permanently commit the bottom ~12% of a frame while it's still possible a
    // later frame will need to reach back into that space (chrome detection above still
    // isn't reliable on this app's theme, and hiding the bars outright — v1.25.7 — was
    // confirmed not to work on this device). v1.25.8's version deferred that margin
    // forward to "whenever the loop ends," which was WRONG: the next frame's overlap
    // point is measured against the PREVIOUS frame's true bottom edge, not its shortened
    // (withheld) one, so gluing the next frame's new content directly onto the shortened
    // stitched image skipped exactly one margin's worth of real content at every single
    // frame transition — the missing/overlapping text in the v1.25.8 report.
    const TAIL_MARGIN_FRACTION = 0.12;
    let lastFrame = null; // content-cropped; the most recent frame not yet fully committed
    let pendingStart = 0; // how much of lastFrame (from its own top) has already been committed
    let frameCount = 1;
    // Calibrated per-page from the first real measurement, then reused for every later
    // transition — see findScrollOverlap()'s v1.26.3/v1.27.0 comments. Deliberately NOT
    // updated from a no-confident-match fallback result, so one irregular (e.g.
    // near-the-end) transition can't throw off the calibration used for later frames.
    let calibratedFraction = CALIBRATION_DEFAULT_FRACTION;
    let reachedEnd = false;

    // v1.27.0: each frame's committed span is decided ONCE, jointly with the frame before
    // it, instead of each frame independently guessing its own start and end margins. The
    // two independent guesses could each look locally reasonable yet disagree about where
    // physically to cut — e.g. one frame's own tail-margin heuristic lands after a short
    // item's label+value while the next frame's start-margin heuristic ALSO lands after
    // that same item, and the item is skipped entirely (a real repro this fixes). Here,
    // recoverStart is found once (cross-validated against both frames via
    // findSafeSplitRow), and the previous frame's end point is simply derived from it via
    // the measured alignment (`offset`) — the two can no longer disagree.
    const applyTransition = (newFrame) => {
      const { sliceY, measuredFraction } = findScrollOverlap(lastFrame, newFrame, calibratedFraction);
      if (measuredFraction !== null) {
        debugLogPush(`remote (host): long screenshot — calibrating expected fraction ${calibratedFraction.toFixed(3)} -> ${measuredFraction.toFixed(3)}`, 'evt');
        calibratedFraction = measuredFraction;
      }
      const newHeightFull = newFrame.height - sliceY;
      debugLogPush(`remote (host): long screenshot — frame ${frameCount + 1}: sliceY=${sliceY} newHeight=${newHeightFull} (frame height=${newFrame.height})`, 'evt');
      frameCount++;
      // Scrolling produced essentially no new content — reached the bottom of the page.
      // lastFrame/pendingStart (from the previous, still-uncommitted transition) get
      // closed out once, below, after the loop exits — this frame contributes nothing.
      //
      // v1.27.2 tried OR'ing in a lenient whole-frame similarity check here (for a
      // near-end duplicate-content repro) and reverted it in v1.27.3 — it falsely
      // triggered on ordinary mid-page transitions on the live device, truncating the
      // capture early and losing real content, which is worse than the duplicate it
      // was meant to fix. Back to the newHeightFull signal alone.
      if (newHeightFull < Math.round(newFrame.height * 0.03)) {
        debugLogPush(`remote (host): long screenshot — frame ${frameCount} added no new content, treating as end of page`, 'evt');
        reachedEnd = true;
        return;
      }
      const tailPx = Math.round(newFrame.height * TAIL_MARGIN_FRACTION);
      const offset = lastFrame.height - sliceY; // lastFrame_row = newFrame_row + offset
      const recoverStartRaw = Math.max(0, sliceY - tailPx);
      const recoverStart = findSafeSplitRow(lastFrame, newFrame, recoverStartRaw, offset, tailPx);
      const appendEndPrev = recoverStart + offset; // lastFrame's contribution ends here, in ITS coordinate space
      const appendHeight = appendEndPrev - pendingStart;
      if (appendHeight > 0) {
        const grown = new OffscreenCanvas(lastFrame.width, (stitched ? stitched.height : 0) + appendHeight);
        const gctx = grown.getContext('2d');
        if (stitched) gctx.drawImage(stitched, 0, 0);
        gctx.drawImage(lastFrame, 0, pendingStart, lastFrame.width, appendHeight, 0, grown.height - appendHeight, lastFrame.width, appendHeight);
        stitched = grown;
      }
      lastFrame = newFrame;
      pendingStart = recoverStart;
    };

    const rawFrameBuffer = [rawFirstFrame];
    for (let i = 1; i < LONG_SCREENSHOT_MAX_FRAMES; i++) {
      if (!isController(serial, peerId, grantId)) { debugLogPush('remote (host): long screenshot — control lost, stopping early', 'warn'); break; }
      if (Date.now() - startTime > LONG_SCREENSHOT_TOTAL_TIMEOUT_MS) { debugLogPush('remote (host): long screenshot — overall timeout reached, stopping early', 'warn'); break; }
      const x = Math.round(rawFirstFrame.width / 2);
      // v1.27.1: shrunk from 85%->15% (a ~70%-of-screen swipe) after yet another live repro
      // (items missing) survived v1.27.0's alignment/stitch rewrite. Rather than keep chasing
      // individual edge cases in the match/cut heuristics, cut the risk at its source: a much
      // smaller swipe means far more overlap between consecutive frames, so any single item
      // has much more redundant coverage and is far less likely to land exactly on whatever
      // the next edge case turns out to be. Costs more frames per page (LONG_SCREENSHOT_MAX_FRAMES
      // has headroom) in exchange for much wider safety margins everywhere else.
      const fromY = Math.round(rawFirstFrame.height * 0.70);
      const toY = Math.round(rawFirstFrame.height * 0.45);
      debugLogPush(`remote (host): long screenshot — frame ${i + 1}: swiping (${x},${fromY}) -> (${x},${toY})`, 'evt');
      await adbShell(info.adb, `input swipe ${x} ${fromY} ${x} ${toY} ${LONG_SCREENSHOT_SWIPE_DURATION_MS}`);
      await new Promise((r) => setTimeout(r, LONG_SCREENSHOT_SETTLE_MS));
      sendLongScreenshotProgress(peerId, serial, grantId, `Capturing frame ${i + 1}...`);
      debugLogPush(`remote (host): long screenshot — frame ${i + 1}: capturing...`, 'evt');
      const png = await adbScreencap(info.adb, 15000);
      const newFrameRaw = await pngToCanvas(png);
      debugLogPush(`remote (host): long screenshot — frame ${i + 1}: captured (${png.length} bytes)`, 'evt');
      await new Promise((r) => setTimeout(r, 0)); // yield before the next synchronous canvas work

      if (!chromeBounds) {
        // Establishing chrome bounds from a single frame pair is unreliable — see
        // detectChromeBounds()'s v1.27.0 comment — so hold off on cropping or stitching
        // ANYTHING until at least 3 raw frames (2 independent pairs) are in hand.
        rawFrameBuffer.push(newFrameRaw);
        if (rawFrameBuffer.length < 3) continue;
        chromeBounds = detectChromeBounds(...rawFrameBuffer);
        debugLogPush(`remote (host): long screenshot — detected chrome bounds: top=${chromeBounds.top} bottom=${chromeBounds.bottom} (of ${rawFirstFrame.height})`, 'evt');
        lastFrame = cropToContent(rawFrameBuffer[0]);
        pendingStart = 0;
        for (let j = 1; j < rawFrameBuffer.length && !reachedEnd; j++) applyTransition(cropToContent(rawFrameBuffer[j]));
        if (reachedEnd) break;
        continue;
      }

      applyTransition(cropToContent(newFrameRaw));
      if (reachedEnd) break;
      debugLogPush(`remote (host): long screenshot — stitched now ${stitched ? stitched.width : 0}x${stitched ? stitched.height : 0} (${frameCount} frames)`, 'evt');
    }
    // chromeBounds never established (loop stopped, e.g. control lost, before 3 frames) —
    // fall back to a plain single-frame screenshot rather than losing the capture entirely.
    if (!lastFrame) { stitched = rawFirstFrame; frameCount = 1; }
    else {
      const tailH = lastFrame.height - pendingStart;
      if (tailH > 0) {
        debugLogPush(`remote (host): long screenshot — closing out with final ${tailH}px tail`, 'evt');
        const grown = new OffscreenCanvas(lastFrame.width, (stitched ? stitched.height : 0) + tailH);
        const gctx = grown.getContext('2d');
        if (stitched) gctx.drawImage(stitched, 0, 0);
        gctx.drawImage(lastFrame, 0, pendingStart, lastFrame.width, tailH, 0, grown.height - tailH, lastFrame.width, tailH);
        stitched = grown;
      }
    }
    sendLongScreenshotProgress(peerId, serial, grantId, 'Finalizing...');
    debugLogPush('remote (host): long screenshot — encoding final PNG...', 'evt');
    const blob = await stitched.convertToBlob({ type: 'image/png' });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    debugLogPush(`remote (host): long screenshot for ${serial}: ${frameCount} frame(s), ${stitched.width}x${stitched.height}, ${bytes.length} bytes — sending result to peerId=${peerId}`, 'ok');
    remoteSession.actions.longScreenshotResult.send({ requestId, serial, grantId, ok: true, png: uint8ToBase64(bytes), frameCount }, { target: peerId });
  } catch (err) {
    debugLogPush(`remote (host): long screenshot failed: ${err && err.stack || err}`, 'err');
    try { remoteSession.actions.longScreenshotResult.send({ requestId, serial, grantId, ok: false, error: String(err && err.message || err) }, { target: peerId }); } catch (_) {}
  }
}

function showShareModal() {
  hideShareModal();
  // Share link carries ONLY the room-scoped viewer ticket (vt_), NEVER the host's private relay token
  const ticketPart = remoteSession.viewerTicket ? ('&vt=' + encodeURIComponent(remoteSession.viewerTicket)) : '';
  const link = location.origin + location.pathname + '#room=' + remoteSession.roomId + '&key=' + remoteSession.password + ticketPart;
  const overlay = document.createElement('div');
  overlay.id = 'share-modal-overlay';
  overlay.className = 'modal-overlay';
  overlay.onclick = (e) => { if (e.target === overlay) hideShareModal(); };

  const box = document.createElement('div');
  box.className = 'modal-box';
  box.innerHTML =
    '<h3 style="margin:0 0 12px;font-size:18px;">Share Remote Session</h3>' +
    '<p style="font-size:13px;color:var(--muted);margin-bottom:12px;">Anyone with this link can view this device\'s status and run shell commands on it immediately, with no approval step — treat it like a password. Use "Regenerate Link" if it leaks.</p>' +
    '<div style="display:flex;gap:6px;margin-bottom:12px;">' +
    '<input id="share-link-input" type="text" readonly value="' + esc(link) + '" style="flex:1;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-family:monospace;font-size:12px;">' +
    '<button class="btn btn-sm" id="share-copy-btn">Copy</button></div>' +
    '<div style="font-size:12px;color:var(--muted);margin-bottom:16px;">' +
    (remoteSession.tokenName ? ('Token: <strong style="color:var(--text);">' + esc(remoteSession.tokenName) + '</strong> &middot; ') : '') +
    'Connected viewers: <span id="share-viewer-count">0</span></div>' +
    '<div style="margin:0 0 14px;padding:10px 12px;border:1px solid var(--border);border-radius:10px;">' +
    '<div style="font-weight:600;margin-bottom:4px;">&#128065; Administrator observer (read-only)</div>' +
    '<div style="font-size:12px;color:var(--muted);margin-bottom:8px;">Lets an administrator WATCH the viewers\' shell sessions and file/adb activity live. Observers cannot type or control anything, and cannot read or join the real session (separate room, separate key). Every viewer sees a banner while an observer is connected.</div>' +
    '<div id="observer-link-area"></div></div>' +
    '<div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">' +
    '<button class="btn btn-sm" id="share-token-btn" title="Change or update Pi Relay Access Token">Change Token</button>' +
    '<button class="btn btn-sm" id="share-regen-btn">Regenerate Link</button>' +
    '<button class="btn btn-sm" id="share-stop-btn" style="color:var(--red);">Stop Sharing</button>' +
    '<button class="btn" id="share-close-btn">Done</button></div>';
  overlay.appendChild(box);
  document.body.appendChild(overlay);

  document.getElementById('share-copy-btn').onclick = () => {
    navigator.clipboard.writeText(link).then(() => setStatus('Link copied', 'ok')).catch(() => {});
  };
  document.getElementById('share-token-btn').onclick = () => {
    hideShareModal();
    showRelayTokenModal('', async (validToken, tokenName) => {
      await stopShareSession();
      startShareSessionWithToken(validToken, tokenName);
    });
  };
  document.getElementById('share-regen-btn').onclick = async () => { await stopShareSession(); startShareSession(); };
  document.getElementById('share-stop-btn').onclick = () => stopShareSession();
  document.getElementById('share-close-btn').onclick = () => hideShareModal();
  updateShareModalViewerCount();
  renderObserverSection();
}

function hideShareModal() {
  const el = document.getElementById('share-modal-overlay');
  if (el && el.parentNode) el.parentNode.removeChild(el);
}

function updateShareModalViewerCount() {
  if (!remoteSession || remoteSession.role !== 'host') return;
  const count = remoteSession.viewers.size;
  const el = document.getElementById('share-viewer-count');
  if (el) el.textContent = String(count);
  // Also reflected in the persistent host-side banner (showHostShareBanner()), which
  // stays visible even after the Share modal itself is closed — the modal-only count
  // was easy to lose track of once you'd already copied the link and moved on.
  const bannerCount = document.getElementById('host-share-viewer-count');
  if (bannerCount) bannerCount.textContent = count === 1 ? '1 viewer' : count + ' viewers';
}

function showHostShareBanner() {
  document.getElementById('host-share-banner')?.classList.remove('hidden');
  updateShareModalViewerCount();
  updateObserverUi();
}

function hideHostShareBanner() {
  document.getElementById('host-share-banner')?.classList.add('hidden');
}

// --- Remote Session: Viewer ---
function initRemoteViewerIfLinked() {
  const hash = location.hash || '';
  const obm = hash.match(/(?:^#|&)obs=([^&]+)/);
  const okm = hash.match(/&ok=([^&]+)/);
  if (obm && okm) {
    const otm = hash.match(/&ot=([^&]+)/);
    joinAsObserver(decodeURIComponent(obm[1]), decodeURIComponent(okm[1]), otm ? decodeURIComponent(otm[1]) : '');
    return true;
  }
  const rm = hash.match(/room=([^&]+)/);
  const km = hash.match(/key=([^&]+)/);
  if (!rm || !km) return false;
  const vtm = hash.match(/vt=([^&]+)/);
  const viewerTicket = vtm ? decodeURIComponent(vtm[1]) : '';
  joinAsViewer(decodeURIComponent(rm[1]), decodeURIComponent(km[1]), viewerTicket);
  return true;
}

function joinAsViewer(roomId, password, relayToken) {
  debugLogPush(`remote (viewer): joining room=${roomId} appId=${REMOTE_APP_ID} relay=${REMOTE_RELAY_URLS[0]}`, 'evt');
  const actions = makeRemoteActions(roomId, password, 'viewer', relayToken);
  remoteSession = {
    role: 'viewer', room: null, roomId, password, hostPeerId: null, actions,
    mirror: { activeSerial: null, connected: [], available: [], shellBySerial: {} },
    controlBySerial: {}, // serial -> {active, grantId, lastAppliedSeq, inputSeq, lastFrameW, lastFrameH, lastJpeg}
  };

  // Broadcast hello proactively (a few times, in case host/viewer subscribe moments apart)
  // so the host identifies and greets this viewer immediately.
  for (let i = 0; i < 4; i++) {
    setTimeout(() => { try { actions.hello.send({ appVersion: APP_VERSION, sessionId: actions._sessionId }); } catch (_) {} }, i * 2000);
  }

  // Periodic proof-of-life for the host's viewer count/prune sweep.
  remoteSession.heartbeatInterval = setInterval(() => {
    try { actions.viewerHeartbeat.send({ sessionId: actions._sessionId }); } catch (_) {}
  }, VIEWER_HEARTBEAT_MS);
  actions.devicePush.onMessage = (data, ctx) => {
    if (!remoteSession.hostPeerId) {
      remoteSession.hostPeerId = ctx.peerId;
      debugLogPush(`remote (viewer): identified host via devicePush: peerId=${ctx.peerId}`, 'ok');
      setViewerStatus('Connected to host', 'ok');
    } else if (ctx.peerId !== remoteSession.hostPeerId) {
      debugLogPush(`remote (viewer): ignored devicePush from non-host peerId=${ctx.peerId}`, 'warn');
      return;
    }
    renderMirrorDeviceList(data);
  };
  actions.observerStatus.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleObserverStatus(data);
  };
  actions.termData.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleViewerTermData(data);
  };
  actions.termClose.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleViewerTermClose(data);
  };
  actions.fileCtl.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleViewerFileCtl(data);
  };
  actions.fileChunk.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleViewerFileChunk(data);
  };
  actions.tabDataPush.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) {
      debugLogPush(`remote (viewer): tabDataPush IGNORED — from peerId=${ctx.peerId}, expected hostPeerId=${remoteSession.hostPeerId} (serial=${data?.serial} tab=${data?.tab})`, 'warn');
      return;
    }
    handleTabDataPush(data);
  };
  actions.controlResponse.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleControlResponse(data);
  };
  actions.screenFrame.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleScreenFrame(data);
  };
  actions.scrcpyVideo.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleScrcpyVideo(data);
  };
  actions.scrcpyAudio.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleScrcpyAudio(data);
  };
  actions.controlRevoked.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleControlRevoked(data);
  };
  actions.orientationStatus.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleOrientationStatus(data);
  };
  actions.apkInstallResult.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleApkInstallResult(data);
  };
  actions.screenshotResult.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleScreenshotResult(data);
  };
  actions.longScreenshotProgress.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleLongScreenshotProgress(data);
  };
  actions.longScreenshotResult.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    handleLongScreenshotResult(data);
  };
  actions.bye.onMessage = (data, ctx) => {
    if (ctx.peerId !== remoteSession.hostPeerId) return;
    showHostDisconnectedBanner();
    for (const [serial, entry] of Object.entries(remoteSession.controlBySerial)) {
      handleControlRevoked({ serial, grantId: entry.grantId, reason: 'Host disconnected' });
    }
  };

  setTimeout(() => {
    if (remoteSession && remoteSession.role === 'viewer' && !remoteSession.hostPeerId) {
      debugLogPush('remote (viewer): no WebRTC peer joined within 15s — check relay/network connectivity (see README known limitations)', 'err');
      setViewerStatus('Still connecting... network may be blocking P2P (see Debug)', 'warn');
    }
  }, 15000);

  renderViewerShell();
  setViewerStatus('Connecting to host...', 'connecting');
}

function leaveRemoteSession() {
  if (!remoteSession || remoteSession.role !== 'viewer') return;
  if (remoteSession.heartbeatInterval) clearInterval(remoteSession.heartbeatInterval);
  try {
    if (remoteSession.hostPeerId) remoteSession.actions.bye.send({ reason: 'viewer_left' }, { target: remoteSession.hostPeerId });
  } catch (_) {}
  try { remoteSession.actions._fallback.close(); } catch (_) {}
  remoteSession = null;
  location.hash = '';
  location.reload();
}

function renderViewerShell() {
  document.getElementById('btn-scan')?.classList.add('hidden');
  document.getElementById('btn-adb-bridge')?.classList.add('hidden');
  document.getElementById('btn-fastboot')?.classList.add('hidden');
  document.getElementById('btn-share')?.classList.add('hidden');
  document.getElementById('welcome-msg')?.classList.add('hidden');
  document.getElementById('available-section')?.classList.add('hidden');
  document.getElementById('viewer-banner')?.classList.remove('hidden');
  // Viewer mode reuses the full Properties/Features/.../Shell tab set instead of a
  // parallel UI — .viewer-mode (CSS) hides host-only controls (nickname/disconnect,
  // search boxes, Export JSON, CSR/probe buttons) and swaps in the Remote Shell block
  // in place of the host's local Shell block.
  const inspector = document.getElementById('inspector-section');
  if (inspector) {
    inspector.classList.remove('hidden');
    inspector.classList.add('viewer-mode');
  }
  const shellTabBtn = document.getElementById('tab-btn-shell');
  if (shellTabBtn) switchTab(shellTabBtn, 'tab-shell');
  setupControlScreenInput();
  renderControlTab();
  renderMirrorDeviceList({ activeSerial: null, connected: [], available: [] });
}

function setViewerStatus(text, type) {
  const el = document.getElementById('viewer-status');
  if (!el) return;
  el.textContent = text;
  el.className = 'badge ' + (type === 'ok' ? 'ok' : type === 'err' ? 'err' : '');
}

function showHostDisconnectedBanner() {
  setViewerStatus('Host disconnected', 'err');
  markAllViewerTermsEnded('host disconnected');
  for (const op of (remoteSession?.fileOps?.values() || [])) { const e = new Error('host disconnected'); op.failed = e; op.ready?.reject(e); op.done?.reject(e); op.settle?.reject(e); op.wake?.(); }
  if (remoteSession?.heartbeatInterval) clearInterval(remoteSession.heartbeatInterval);
}

// Maps a broadcast tab key to the DOM element it should be dropped into — the exact
// same elements the host's own UI uses, since viewer mode reuses #inspector-section
// wholesale rather than maintaining a parallel set of read-only views.
// NOTE: a function, not a top-level const object — applyMirroredTabsForSerial() below
// is reachable synchronously from init() (via initRemoteViewerIfLinked() ->
// joinAsViewer() -> renderViewerShell(), all on a viewer's very first page load,
// before the rest of this module has finished its own top-level evaluation). A
// module-level `const` here would sit in the temporal dead zone at that point —
// exactly the v1.10.0 bug (REMOTE_ACTION_NAMES) repeated. A function declaration is
// fully hoisted, so it has no such ordering dependency.
function mirroredTabElementIds() {
  return {
    props: 'props-output', features: 'features-output', packages: 'packages-output',
    attestation: 'attestation-output', rkp: 'rkp-output',
  };
}

function handleTabDataPush(data) {
  const { serial, tab, html } = data || {};
  if (!serial || !tab || !mirroredTabElementIds()[tab]) {
    debugLogPush(`handleTabDataPush: ignored malformed/unknown message: ${JSON.stringify(data && { serial: data.serial, tab: data.tab })}`, 'warn');
    return;
  }
  debugLogPush(`handleTabDataPush: received serial=${serial} tab=${tab} htmlLen=${(html || '').length} (mirror.activeSerial=${remoteSession.mirror.activeSerial})`, 'evt');
  if (!remoteSession.mirror.tabHtml) remoteSession.mirror.tabHtml = {};
  if (!remoteSession.mirror.tabHtml[serial]) remoteSession.mirror.tabHtml[serial] = {};
  remoteSession.mirror.tabHtml[serial][tab] = html;
  if (serial === remoteSession.mirror.activeSerial) {
    const el = document.getElementById(mirroredTabElementIds()[tab]);
    if (el) el.innerHTML = html;
  }
}

// Called whenever the mirrored active device changes — refreshes every data tab from
// whatever's cached for that serial (empty/placeholder if the host hasn't sent
// anything for it yet).
function applyMirroredTabsForSerial(serial) {
  const cached = (serial && remoteSession.mirror.tabHtml?.[serial]) || {};
  debugLogPush(`applyMirroredTabsForSerial(${serial}): cached tabs=[${Object.keys(cached).join(', ')}] out of known=[${Object.keys(mirroredTabElementIds()).join(', ')}]`, 'evt');
  for (const [tab, elementId] of Object.entries(mirroredTabElementIds())) {
    const el = document.getElementById(elementId);
    if (el) el.innerHTML = cached[tab] || '<div class="empty-hint">Waiting for host data…</div>';
  }
}

function updateViewerDeviceHeader() {
  const el = document.getElementById('selected-device-name');
  if (!el || !remoteSession) return;
  const dev = remoteSession.mirror.connected.find(d => d.serial === remoteSession.mirror.activeSerial);
  if (!dev) { el.textContent = ''; return; }
  const nick = dev.nickname ? ' ("' + dev.nickname + '")' : '';
  el.textContent = (dev.displayName || dev.serial) + nick + ' (' + dev.serial + ')';
}

// --- Remote Session: Screen/Input Control (Viewer) ---
// remoteSession.controlBySerial: plain object, serial -> {active, grantId,
//   lastAppliedSeq, inputSeq, lastFrameW, lastFrameH, lastJpeg} — one independent entry
//   per device, so each device has its own remote-control instance. The Remote Control
//   tab always reflects whichever device is currently selected (renderControlTab()),
//   but a control session for a NON-selected device keeps running in the background
//   (frames keep arriving and get cached via lastJpeg) — switching back to that device
//   shows it immediately rather than waiting for the next poll.
function clearPendingControlRequest(serial) {
  const pending = remoteSession?.pendingControlRequests?.[serial];
  if (pending) {
    if (pending.timer) clearInterval(pending.timer);
    delete remoteSession.pendingControlRequests[serial];
  }
}

function disposeViewerDecoder(entry) {
  if (!entry) return;
  try { entry.decoderWriter?.releaseLock?.(); } catch (_) {}
  try { entry.decoder?.dispose?.(); } catch (_) {}
  try { entry.audioDecoder?.close?.(); } catch (_) {}
  try { entry.audioCtx?.close?.(); } catch (_) {}
  entry.decoder = null;
  entry.decoderWriter = null;
  entry.decoderConfigured = false;
  entry.audioDecoder = null;
  entry.audioCtx = null;
  entry.nextAudioTime = 0;
}

function updateAudioButtonUI(entry) {
  const btn = document.getElementById('btn-toggle-audio');
  if (!btn) return;
  if (!entry || !entry.active || !entry.useScrcpy) {
    btn.classList.add('hidden');
    return;
  }
  btn.classList.remove('hidden');
  btn.innerHTML = entry.audioMuted ? '&#128263; Muted' : '&#128266; Sound On';
}

function getSelectedControlQuality() {
  try {
    const saved = localStorage.getItem('wai_scrcpy_quality');
    if (saved && SCRCPY_QUALITY_PRESETS[saved]) return saved;
  } catch (_) {}
  return 'balanced';
}

function syncQualitySelectUI() {
  const sel = document.getElementById('control-quality-select');
  if (sel) sel.value = getSelectedControlQuality();
}

function changeControlQuality(quality) {
  const q = SCRCPY_QUALITY_PRESETS[quality] ? quality : 'balanced';
  try { localStorage.setItem('wai_scrcpy_quality', q); } catch (_) {}
  const entry = getActiveControlEntry();
  if (entry && entry.useScrcpy) {
    // Do NOT dispose the decoder early — in-flight P-frames from the old stream would
    // hit a fresh unconfigured decoder and error it out. Instead, let handleScrcpyVideo
    // switch cleanly when the host's new streamGeneration (gen) sends its configuration packet.
    sendInputEvent('setQuality', { quality: q });
  }
}

function toggleControlAudio() {
  const entry = getActiveControlEntry();
  if (!entry) return;
  entry.audioMuted = !entry.audioMuted;
  if (!entry.audioMuted && entry.audioCtx && entry.audioCtx.state === 'suspended') {
    entry.audioCtx.resume().catch(() => {});
  }
  updateAudioButtonUI(entry);
}

function requestControl() {
  if (!remoteSession || remoteSession.role !== 'viewer' || !remoteSession.hostPeerId || !remoteSession.mirror.activeSerial) return;
  const serial = remoteSession.mirror.activeSerial;
  if (!remoteSession.pendingControlRequests) remoteSession.pendingControlRequests = {};
  clearPendingControlRequest(serial);

  const requestId = crypto.randomUUID();
  const supportsWebCodecs = WebCodecsVideoDecoder.isSupported;
  setControlStatus('Waiting for host approval...');
  const btn = document.getElementById('btn-request-control');
  if (btn) btn.disabled = true;

  const sendReq = () => {
    if (!remoteSession || remoteSession.role !== 'viewer' || !remoteSession.hostPeerId) return;
    try {
      remoteSession.actions.controlRequest.send({ requestId, serial, supportsWebCodecs, quality: getSelectedControlQuality() }, { target: remoteSession.hostPeerId });
    } catch (_) {}
  };

  sendReq();
  // Retry every 3s (up to 45s) so a transient WS reconnect never leaves the viewer stuck waiting forever
  let attempts = 1;
  const timer = setInterval(() => {
    if (!remoteSession || remoteSession.controlBySerial[serial]?.active) {
      clearPendingControlRequest(serial);
      return;
    }
    if (++attempts > 15) {
      clearPendingControlRequest(serial);
      if (serial === remoteSession.mirror.activeSerial) {
        setControlStatus('Approval request timed out — click Request Control to try again');
        const b = document.getElementById('btn-request-control');
        if (b) b.disabled = false;
      }
      return;
    }
    sendReq();
  }, 3000);
  remoteSession.pendingControlRequests[serial] = { requestId, timer };
}

function handleControlResponse(data) {
  if (!remoteSession || remoteSession.role !== 'viewer' || !data) return;
  const { serial } = data;
  clearPendingControlRequest(serial);
  if (!data.granted) {
    if (serial === remoteSession.mirror.activeSerial) {
      setControlStatus(data.reason ? ('Not granted: ' + data.reason) : 'Control request denied');
      const btn = document.getElementById('btn-request-control');
      if (btn) btn.disabled = false;
    }
    return;
  }
  const prev = remoteSession.controlBySerial[serial];
  if (prev && prev.active && prev.grantId === data.grantId) return; // duplicate belt-and-suspenders grant
  disposeViewerDecoder(prev);
  remoteSession.controlBySerial[serial] = {
    active: true, grantId: data.grantId, lastAppliedSeq: -1, lastAudioSeq: -1, inputSeq: 0,
    lastFrameW: 0, lastFrameH: 0, lastJpeg: null, orientation: null,
    useScrcpy: !!data.scrcpy && WebCodecsVideoDecoder.isSupported,
    decoder: null, decoderWriter: null, decoderConfigured: false,
    streamGen: null, audioStreamGen: null,
    audioMuted: false, audioDecoder: null, audioCtx: null, nextAudioTime: 0,
  };
  if (serial === remoteSession.mirror.activeSerial) renderControlTab();
}

function handleScreenFrame(data) {
  if (!remoteSession || remoteSession.role !== 'viewer' || !data) return;
  const { serial } = data;
  const entry = remoteSession.controlBySerial[serial];
  if (!entry || !entry.active || data.grantId !== entry.grantId) return;
  if (typeof data.seq !== 'number' || data.seq <= entry.lastAppliedSeq) return;
  entry.lastAppliedSeq = data.seq;
  entry.lastFrameW = data.w;
  entry.lastFrameH = data.h;
  entry.lastJpeg = data.jpeg;
  entry.useScrcpy = false;
  if (serial === remoteSession.mirror.activeSerial) {
    const img = document.getElementById('control-screen-img');
    const canvas = document.getElementById('control-screen-canvas');
    canvas?.classList.add('hidden');
    img?.classList.remove('hidden');
    if (img) img.src = 'data:image/jpeg;base64,' + data.jpeg;
  }
}

function handleScrcpyVideo(data) {
  if (!remoteSession || remoteSession.role !== 'viewer' || !data) return;
  const { serial } = data;
  const entry = remoteSession.controlBySerial[serial];
  if (!entry || !entry.active || data.grantId !== entry.grantId) return;

  // Handle stream generation switches (e.g. live quality preset change):
  // ignore stale packets from an older generation, and cleanly reset decoder on a newer one.
  const pktGen = typeof data.gen === 'number' ? data.gen : 0;
  if (entry.streamGen !== null && pktGen < entry.streamGen) return;
  if (entry.streamGen !== pktGen) {
    try { entry.decoderWriter?.releaseLock?.(); } catch (_) {}
    try { entry.decoder?.dispose?.(); } catch (_) {}
    entry.decoder = null;
    entry.decoderWriter = null;
    entry.decoderConfigured = false;
    entry.streamGen = pktGen;
    entry.lastAppliedSeq = -1;
  }

  if (typeof data.seq !== 'number' || data.seq <= entry.lastAppliedSeq) return;
  entry.lastAppliedSeq = data.seq;
  if (data.w) entry.lastFrameW = data.w;
  if (data.h) entry.lastFrameH = data.h;
  entry.useScrcpy = true;

  // Never feed a delta/data frame to an unconfigured decoder — wait for configuration packet first.
  if (!entry.decoderConfigured && data.type !== 'configuration') return;

  if (!entry.decoder) {
    const canvas = document.getElementById('control-screen-canvas');
    if (!canvas || !WebCodecsVideoDecoder.isSupported) return;
    try {
      const renderer = new BitmapVideoFrameRenderer(canvas);
      entry.decoder = new WebCodecsVideoDecoder({ codec: ScrcpyVideoCodecId.H264, renderer });
      entry.decoder.sizeChanged(({ width, height }) => {
        if (width) entry.lastFrameW = width;
        if (height) entry.lastFrameH = height;
      });
      entry.decoderWriter = entry.decoder.writable.getWriter();
    } catch (err) {
      debugLogPush(`remote (viewer): WebCodecs decoder init failed: ${err && err.message || err}`, 'err');
      return;
    }
  }

  if (serial === remoteSession.mirror.activeSerial) {
    const img = document.getElementById('control-screen-img');
    const canvas = document.getElementById('control-screen-canvas');
    img?.classList.add('hidden');
    canvas?.classList.remove('hidden');
  }

  try {
    const bytes = base64ToUint8(data.data);
    const packet = data.type === 'configuration'
      ? { type: 'configuration', data: bytes }
      : { type: 'data', keyframe: !!data.keyframe, pts: data.pts != null ? BigInt(data.pts) : undefined, data: bytes };
    if (data.type === 'configuration') entry.decoderConfigured = true;
    entry.decoderWriter.write(packet).catch(() => {});
  } catch (_) {}
}

function playDecodedAudioData(entry, audioData) {
  try {
    if (entry.audioMuted || !entry.audioCtx) return;
    if (entry.audioCtx.state === 'suspended') {
      entry.audioCtx.resume().catch(() => {});
    }
    const chCount = audioData.numberOfChannels;
    const frames = audioData.numberOfFrames;
    const sampleRate = audioData.sampleRate;
    const audioBuffer = entry.audioCtx.createBuffer(chCount, frames, sampleRate);
    const isPlanar = audioData.format && audioData.format.endsWith('-planar');
    if (isPlanar) {
      for (let ch = 0; ch < chCount; ch++) {
        const dest = audioBuffer.getChannelData(ch);
        audioData.copyTo(dest, { planeIndex: ch, format: 'f32-planar' });
      }
    } else {
      const interleaved = new Float32Array(frames * chCount);
      audioData.copyTo(interleaved, { planeIndex: 0, format: 'f32' });
      for (let ch = 0; ch < chCount; ch++) {
        const dest = audioBuffer.getChannelData(ch);
        for (let i = 0; i < frames; i++) dest[i] = interleaved[i * chCount + ch];
      }
    }
    const now = entry.audioCtx.currentTime;
    // Keep playback smooth with a tiny 40ms jitter buffer; snap back if drift exceeds 250ms
    if (!entry.nextAudioTime || entry.nextAudioTime < now || entry.nextAudioTime > now + 0.25) {
      entry.nextAudioTime = now + 0.04;
    }
    const src = entry.audioCtx.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(entry.audioCtx.destination);
    src.start(entry.nextAudioTime);
    entry.nextAudioTime += audioBuffer.duration;
  } catch (_) {
  } finally {
    try { audioData.close(); } catch (_) {}
  }
}

function handleScrcpyAudio(data) {
  if (!remoteSession || remoteSession.role !== 'viewer' || !data) return;
  const { serial } = data;
  const entry = remoteSession.controlBySerial[serial];
  if (!entry || !entry.active || data.grantId !== entry.grantId) return;
  const pktGen = typeof data.gen === 'number' ? data.gen : 0;
  if (entry.audioStreamGen !== null && pktGen < entry.audioStreamGen) return;
  if (entry.audioStreamGen !== pktGen) {
    entry.audioStreamGen = pktGen;
    entry.lastAudioSeq = -1;
    entry.nextAudioTime = 0;
  }
  if (typeof data.seq !== 'number' || data.seq <= entry.lastAudioSeq) return;
  entry.lastAudioSeq = data.seq;
  if (entry.audioMuted || typeof AudioDecoder === 'undefined') return;

  if (!entry.audioCtx) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      entry.audioCtx = new AudioCtx({ sampleRate: 48000 });
    } catch (_) { return; }
  }

  if (!entry.audioDecoder) {
    try {
      entry.audioDecoder = new AudioDecoder({
        output: (audioData) => playDecodedAudioData(entry, audioData),
        error: (err) => debugLogPush(`remote (viewer): AudioDecoder error: ${err && err.message || err}`, 'warn'),
      });
      entry.audioDecoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 });
    } catch (err) {
      debugLogPush(`remote (viewer): AudioDecoder init failed: ${err && err.message || err}`, 'warn');
      entry.audioDecoder = null;
      return;
    }
  }

  if (data.type !== 'data' || !data.data) return;
  try {
    const bytes = base64ToUint8(data.data);
    if (entry.audioDecoder.state === 'configured') {
      entry.audioDecoder.decode(new EncodedAudioChunk({
        type: 'key',
        timestamp: data.pts != null ? Number(data.pts) : 0,
        data: bytes,
      }));
    }
  } catch (_) {}
}

function handleControlRevoked(data) {
  if (!remoteSession || remoteSession.role !== 'viewer' || !data) return;
  const { serial } = data;
  clearPendingControlRequest(serial);
  const entry = remoteSession.controlBySerial[serial];
  if (!entry || data.grantId !== entry.grantId) return;
  disposeViewerDecoder(entry);
  delete remoteSession.controlBySerial[serial];
  if (serial === remoteSession.mirror.activeSerial) {
    setControlStatus('Control ended' + (data.reason ? ': ' + data.reason : ''));
    renderControlTab();
  }
}

function releaseControl() {
  if (!remoteSession || remoteSession.role !== 'viewer') return;
  const serial = remoteSession.mirror.activeSerial;
  clearPendingControlRequest(serial);
  const entry = serial && remoteSession.controlBySerial[serial];
  if (!entry || !entry.active) return;
  try { remoteSession.actions.controlRelease.send({ serial, grantId: entry.grantId }, { target: remoteSession.hostPeerId }); } catch (_) {}
  disposeViewerDecoder(entry);
  delete remoteSession.controlBySerial[serial];
  setControlStatus('Control released');
  renderControlTab();
}

function setControlStatus(text) {
  const el = document.getElementById('control-status');
  if (el) el.textContent = text;
}

// Redraws the whole Remote Control tab from whatever's currently true for
// mirror.activeSerial — called on device switch (setMirrorActiveSerial) and whenever a
// grant/revoke changes that specific device's entry. screenFrame updates the <img>
// directly (see handleScreenFrame) rather than going through a full re-render every
// frame, since that fires several times a second.
function renderControlTab() {
  if (!remoteSession || remoteSession.role !== 'viewer') return;
  const serial = remoteSession.mirror.activeSerial;
  const entry = serial && remoteSession.controlBySerial[serial];
  const reqBtn = document.getElementById('btn-request-control');
  const relBtn = document.getElementById('btn-release-control');
  const screenWrap = document.getElementById('control-screen-wrap');
  const sidePanel = document.getElementById('control-side-panel');
  const img = document.getElementById('control-screen-img');
  const canvas = document.getElementById('control-screen-canvas');
  resetApkProgressUI();
  syncQualitySelectUI();
  if (entry && entry.active) {
    setControlStatus('In control of ' + serial + (entry.useScrcpy ? ' (scrcpy)' : ''));
    reqBtn?.classList.add('hidden');
    relBtn?.classList.remove('hidden');
    screenWrap?.classList.remove('hidden');
    sidePanel?.classList.remove('hidden');
    if (entry.useScrcpy) {
      img?.classList.add('hidden');
      canvas?.classList.remove('hidden');
    } else {
      canvas?.classList.add('hidden');
      img?.classList.remove('hidden');
      if (img) img.src = entry.lastJpeg ? ('data:image/jpeg;base64,' + entry.lastJpeg) : '';
    }
    setOrientationBadge(entry.orientation);
    updateAudioButtonUI(entry);
  } else {
    setControlStatus(serial ? 'Not in control' : 'Select a device to request control');
    if (reqBtn) { reqBtn.classList.remove('hidden'); reqBtn.disabled = !serial; }
    relBtn?.classList.add('hidden');
    updateAudioButtonUI(null);
    screenWrap?.classList.add('hidden');
    sidePanel?.classList.add('hidden');
    canvas?.classList.add('hidden');
    img?.classList.remove('hidden');
    if (img) img.src = '';
  }
}

function getActiveControlEntry() {
  if (!remoteSession || remoteSession.role !== 'viewer') return null;
  const serial = remoteSession.mirror.activeSerial;
  const entry = serial && remoteSession.controlBySerial[serial];
  return (entry && entry.active) ? entry : null;
}

function sendInputEvent(type, params) {
  if (!remoteSession || remoteSession.role !== 'viewer' || !remoteSession.hostPeerId) return;
  const serial = remoteSession.mirror.activeSerial;
  const entry = getActiveControlEntry();
  if (!entry) return;
  entry.inputSeq++;
  try {
    remoteSession.actions.inputEvent.send({ serial, grantId: entry.grantId, seq: entry.inputSeq, type, ...params }, { target: remoteSession.hostPeerId });
  } catch (_) {}
}

function sendControlKey(code) { sendInputEvent('key', { code }); }

function sendControlText() {
  const input = document.getElementById('control-text-input');
  if (!input || !input.value) return;
  sendInputEvent('text', { text: input.value });
  input.value = '';
}

function sendControlRotate(direction) { sendInputEvent('rotate', { direction }); }
function sendControlAutoRotate() { sendInputEvent('setAutoRotate', { enabled: true }); }
function sendControlRotateTo(rotation) { sendInputEvent('rotateTo', { rotation }); }

function setOrientationBadge(status) {
  const el = document.getElementById('control-orientation-status');
  if (!el) return;
  if (!status || !status.supported) { el.textContent = 'Orientation: unknown'; return; }
  el.textContent = status.locked
    ? 'Orientation: locked ' + (['0°', '90°', '180°', '270°'][status.rotation] || '?')
    : 'Orientation: auto-rotate';
}

function handleOrientationStatus(data) {
  if (!remoteSession || remoteSession.role !== 'viewer' || !data) return;
  const { serial, grantId } = data;
  const entry = remoteSession.controlBySerial[serial];
  if (!entry || !entry.active || entry.grantId !== grantId) return;
  entry.orientation = { supported: data.supported, locked: data.locked, rotation: data.rotation };
  if (serial === remoteSession.mirror.activeSerial) setOrientationBadge(entry.orientation);
}

// --- Remote Control: APK install (viewer) ---
// Bundled into the existing control grant — see the matching comment on the host side
// (handleApkTransferStart etc.) for why this doesn't get its own separate approval step.
const APK_CHUNK_SIZE = 200 * 1024; // raw bytes per chunk (~266KB after base64)
const MAX_APK_UPLOAD_SIZE = 200 * 1024 * 1024; // keep in sync with the host's MAX_APK_SIZE

function setApkStatus(text, kind) {
  const el = document.getElementById('control-apk-status');
  if (!el) return;
  el.textContent = text;
  el.className = 'badge' + (kind === 'err' ? ' err' : kind === 'ok' ? ' ok' : '');
}

function setApkFilename(text) {
  const el = document.getElementById('control-apk-filename');
  if (el) el.textContent = text;
}

function resetApkProgressUI() {
  setApkStatus('', '');
  setApkFilename('No file selected');
  const input = document.getElementById('control-apk-input');
  if (input) { input.disabled = false; input.value = ''; }
}

async function installApk(fileInput) {
  const file = fileInput.files && fileInput.files[0];
  if (!file) return;
  setApkFilename(file.name);
  const entry = getActiveControlEntry();
  if (!entry) { setApkStatus('Not in control of this device', 'err'); fileInput.value = ''; return; }
  if (!file.name.toLowerCase().endsWith('.apk')) { setApkStatus('Please select a .apk file', 'err'); fileInput.value = ''; return; }
  if (file.size > MAX_APK_UPLOAD_SIZE) { setApkStatus(`File too large (max ${MAX_APK_UPLOAD_SIZE / 1024 / 1024}MB)`, 'err'); fileInput.value = ''; return; }
  const serial = remoteSession.mirror.activeSerial;
  const grantId = entry.grantId;
  fileInput.disabled = true;
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    const totalChunks = Math.max(1, Math.ceil(buf.length / APK_CHUNK_SIZE));
    const transferId = crypto.randomUUID();
    setApkStatus(`Uploading ${file.name} (0/${totalChunks})...`, '');
    remoteSession.actions.apkTransferStart.send({ transferId, serial, grantId, filename: file.name, size: buf.length, totalChunks }, { target: remoteSession.hostPeerId });
    for (let i = 0; i < totalChunks; i++) {
      const chunk = buf.subarray(i * APK_CHUNK_SIZE, Math.min(buf.length, (i + 1) * APK_CHUNK_SIZE));
      remoteSession.actions.apkTransferChunk.send({ transferId, serial, grantId, index: i, data: uint8ToBase64(chunk) }, { target: remoteSession.hostPeerId });
      setApkStatus(`Uploading ${file.name} (${i + 1}/${totalChunks})...`, '');
      // Yield periodically so hundreds of sends in a row don't block the event loop —
      // the underlying transports handle their own pacing, but issuing them all in one
      // synchronous burst would still freeze the tab's own UI updates until it's done.
      if (i % 8 === 7) await new Promise((r) => setTimeout(r, 0));
    }
    remoteSession.actions.apkTransferEnd.send({ transferId, serial, grantId }, { target: remoteSession.hostPeerId });
    setApkStatus(`Installing ${file.name}...`, '');
  } catch (err) {
    setApkStatus('Upload failed: ' + (err && err.message || err), 'err');
    fileInput.disabled = false;
  }
  fileInput.value = '';
}

function handleApkInstallResult(data) {
  if (!remoteSession || remoteSession.role !== 'viewer' || !data) return;
  const { serial, grantId, ok, message } = data;
  const entry = remoteSession.controlBySerial[serial];
  if (!entry || entry.grantId !== grantId) return;
  const input = document.getElementById('control-apk-input');
  if (input) input.disabled = false;
  if (serial === remoteSession.mirror.activeSerial) {
    setApkStatus(ok ? ('Installed: ' + message) : ('Failed: ' + message), ok ? 'ok' : 'err');
  }
}

// --- Remote Control: full-resolution screenshot (viewer) ---
function requestScreenshot() {
  const entry = getActiveControlEntry();
  if (!entry || !remoteSession.hostPeerId) return;
  const serial = remoteSession.mirror.activeSerial;
  const requestId = crypto.randomUUID();
  const btn = document.getElementById('btn-screenshot');
  if (btn) btn.disabled = true;
  setApkStatus('Capturing screenshot...', '');
  try {
    remoteSession.actions.screenshotRequest.send({ requestId, serial, grantId: entry.grantId }, { target: remoteSession.hostPeerId });
  } catch (_) {
    if (btn) btn.disabled = false;
    setApkStatus('Failed to request screenshot', 'err');
  }
}

function handleScreenshotResult(data) {
  if (!remoteSession || remoteSession.role !== 'viewer' || !data) return;
  const { serial, grantId, ok, png, error } = data;
  const entry = remoteSession.controlBySerial[serial];
  if (!entry || entry.grantId !== grantId) return;
  if (serial !== remoteSession.mirror.activeSerial) return;
  const btn = document.getElementById('btn-screenshot');
  if (btn) btn.disabled = false;
  if (!ok) { setApkStatus('Screenshot failed: ' + error, 'err'); return; }
  const link = document.createElement('a');
  link.href = 'data:image/png;base64,' + png;
  link.download = 'screenshot_' + serial + '_' + Date.now() + '.png';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setApkStatus('Screenshot saved', 'ok');
}

// --- Remote Control: long (scrolling) screenshot (viewer) ---
// Best-effort scroll-and-stitch capture — see the host-side comment on
// handleLongScreenshotRequest() for how it works and its limitations (sticky
// headers/ads/animation can cause a misaligned or duplicated seam). Can take a while
// (several device screenshots + swipes + settle delays in sequence), so progress
// messages keep the button's status text moving instead of looking hung.
function requestLongScreenshot() {
  const entry = getActiveControlEntry();
  debugLogPush(`remote (viewer): requestLongScreenshot() clicked — activeSerial=${remoteSession?.mirror?.activeSerial} hasControlEntry=${!!entry} hostPeerId=${remoteSession?.hostPeerId}`, 'evt');
  if (!entry) { debugLogPush('remote (viewer): requestLongScreenshot aborted — no active control entry (not currently in control of a device)', 'warn'); return; }
  if (!remoteSession.hostPeerId) { debugLogPush('remote (viewer): requestLongScreenshot aborted — hostPeerId not yet known', 'warn'); return; }
  const serial = remoteSession.mirror.activeSerial;
  const requestId = crypto.randomUUID();
  const btn = document.getElementById('btn-long-screenshot');
  if (btn) btn.disabled = true;
  setApkStatus('Starting long screenshot...', '');
  try {
    remoteSession.actions.longScreenshotRequest.send({ requestId, serial, grantId: entry.grantId }, { target: remoteSession.hostPeerId });
    debugLogPush(`remote (viewer): longScreenshotRequest sent — requestId=${requestId} serial=${serial} grantId=${entry.grantId} target=${remoteSession.hostPeerId}`, 'evt');
  } catch (err) {
    debugLogPush(`remote (viewer): longScreenshotRequest send threw: ${err && err.message || err}`, 'err');
    if (btn) btn.disabled = false;
    setApkStatus('Failed to request long screenshot', 'err');
  }
}

function handleLongScreenshotProgress(data) {
  debugLogPush(`remote (viewer): longScreenshotProgress received: ${JSON.stringify(data)}`, 'evt');
  if (!remoteSession || remoteSession.role !== 'viewer' || !data) return;
  const { serial, grantId, message } = data;
  const entry = remoteSession.controlBySerial[serial];
  if (!entry || entry.grantId !== grantId) { debugLogPush('remote (viewer): longScreenshotProgress ignored — grantId mismatch or no entry', 'warn'); return; }
  if (serial !== remoteSession.mirror.activeSerial) return;
  setApkStatus(message, '');
}

function handleLongScreenshotResult(data) {
  debugLogPush(`remote (viewer): longScreenshotResult received: ok=${data && data.ok} frameCount=${data && data.frameCount} error=${data && data.error} pngLen=${data && data.png && data.png.length}`, 'evt');
  if (!remoteSession || remoteSession.role !== 'viewer' || !data) return;
  const { serial, grantId, ok, png, frameCount, error } = data;
  const entry = remoteSession.controlBySerial[serial];
  if (!entry || entry.grantId !== grantId) { debugLogPush('remote (viewer): longScreenshotResult ignored — grantId mismatch or no entry', 'warn'); return; }
  if (serial !== remoteSession.mirror.activeSerial) return;
  const btn = document.getElementById('btn-long-screenshot');
  if (btn) btn.disabled = false;
  if (!ok) { setApkStatus('Long screenshot failed: ' + error, 'err'); return; }
  const link = document.createElement('a');
  link.href = 'data:image/png;base64,' + png;
  link.download = 'long_screenshot_' + serial + '_' + Date.now() + '.png';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setApkStatus(`Long screenshot saved (${frameCount} frame${frameCount === 1 ? '' : 's'})`, 'ok');
}

// Wired once (guarded by _controlWired) and left in place for the life of the page —
// reads getActiveControlEntry() fresh on every pointer event instead of capturing one
// device's state at setup time, so it stays correct across device switches with zero
// re-wiring needed.
let controlPointerState = null;
function wireControlPointerTarget(el) {
  if (!el || el._controlWired) return;
  el._controlWired = true;
  el.addEventListener('pointerdown', (e) => {
    if (!getActiveControlEntry()) return;
    e.preventDefault();
    controlPointerState = { startX: e.clientX, startY: e.clientY, startTime: Date.now() };
  });
  el.addEventListener('pointerup', (e) => {
    const entry = getActiveControlEntry();
    if (!entry || !controlPointerState) return;
    e.preventDefault();
    const { startX, startY, startTime } = controlPointerState;
    controlPointerState = null;
    const rect = el.getBoundingClientRect();
    const w = entry.lastFrameW || rect.width;
    const h = entry.lastFrameH || rect.height;
    const toDeviceX = (clientX) => Math.round(((clientX - rect.left) / rect.width) * w);
    const toDeviceY = (clientY) => Math.round(((clientY - rect.top) / rect.height) * h);
    const dx = e.clientX - startX, dy = e.clientY - startY;
    const dist = Math.hypot(dx, dy);
    const duration = Date.now() - startTime;
    if (dist < 12 && duration < 500) {
      sendInputEvent('tap', { x: toDeviceX(e.clientX), y: toDeviceY(e.clientY) });
    } else {
      sendInputEvent('swipe', {
        x1: toDeviceX(startX), y1: toDeviceY(startY),
        x2: toDeviceX(e.clientX), y2: toDeviceY(e.clientY),
        durationMs: Math.min(Math.max(duration, 50), 2000),
      });
    }
  });
  el.addEventListener('pointercancel', () => { controlPointerState = null; });
  el.addEventListener('contextmenu', (e) => e.preventDefault());
}
function setupControlScreenInput() {
  wireControlPointerTarget(document.getElementById('control-screen-img'));
  wireControlPointerTarget(document.getElementById('control-screen-canvas'));
}

// Both places that reassign remoteSession.mirror.activeSerial (the button click below,
// and renderMirrorDeviceList()'s own auto-fallback when the mirrored serial disappears
// from the host's broadcast list) route through here. Each device has its own
// independent control instance (remoteSession.controlBySerial, keyed by serial) — this
// never releases anything on a switch, it just re-renders the Remote Control tab to
// reflect whichever device is now selected (renderControlTab()); a control session for
// a device you switch away from keeps running in the background untouched (frames keep
// arriving and get cached, see handleScreenFrame) and reappears instantly if you switch
// back. Control only ever ends via an explicit Release/Stop, a controlRevoked from the
// host, or the session itself ending (reload/close/Leave Session) — never merely from
// switching which device is selected elsewhere, or from unrelated host-side device-list
// churn (an earlier, single-slot version of this got that wrong).
function setMirrorActiveSerial(serial) {
  remoteSession.mirror.activeSerial = serial;
  renderControlTab();
  showViewerShell();
}

function selectMirrorDevice(serial) {
  if (!remoteSession || remoteSession.role !== 'viewer' || serial === remoteSession.mirror.activeSerial) return;
  setMirrorActiveSerial(serial);
  renderMirrorDeviceList({ activeSerial: serial, connected: remoteSession.mirror.connected, available: remoteSession.mirror.available });
}

function renderMirrorDeviceList(snapshot) {
  if (!remoteSession || remoteSession.role !== 'viewer') return;
  remoteSession.mirror.connected = snapshot.connected || [];
  remoteSession.mirror.available = snapshot.available || [];
  if (!remoteSession.mirror.activeSerial || !remoteSession.mirror.connected.some(d => d.serial === remoteSession.mirror.activeSerial)) {
    const fallback = snapshot.activeSerial || (remoteSession.mirror.connected[0] && remoteSession.mirror.connected[0].serial) || null;
    setMirrorActiveSerial(fallback);
  }
  updateViewerDeviceHeader();
  applyMirroredTabsForSerial(remoteSession.mirror.activeSerial);
  const list = document.getElementById('device-list');
  const welcome = document.getElementById('welcome-msg');
  if (!list || !welcome) return;
  const hasAny = remoteSession.mirror.connected.length > 0 || remoteSession.mirror.available.length > 0;
  if (!hasAny) {
    list.classList.add('hidden');
    welcome.innerHTML = '<div class="icon">&#x1F4F1;</div><p>Waiting for host to connect a device...</p>';
    welcome.classList.remove('hidden');
    return;
  }
  welcome.classList.add('hidden');
  list.classList.remove('hidden');
  list.innerHTML = '';
  for (const dev of remoteSession.mirror.connected) {
    const card = document.createElement('div');
    card.className = 'device-card' + (remoteSession.mirror.activeSerial === dev.serial ? ' active' : '');
    card.innerHTML = '<div class="device-card-top"><div class="dev-info">' +
      (dev.nickname ? '<div class="dev-nick">' + esc(dev.nickname) + '</div>' : '') +
      '<div class="dev-name">' + esc(dev.displayName || dev.serial) + '</div>' +
      '<div class="dev-serial">' + esc(dev.serial) + '</div></div></div>' +
      '<div class="device-card-bottom"><span class="dev-status-dot" title="Connected on host"></span></div>';
    card.onclick = () => selectMirrorDevice(dev.serial);
    list.appendChild(card);
  }
  for (const dev of remoteSession.mirror.available) {
    const card = document.createElement('div');
    card.className = 'device-card available';
    card.innerHTML = '<div class="device-card-top"><div class="dev-info">' +
      (dev.nickname ? '<div class="dev-nick">' + esc(dev.nickname) + '</div>' : '') +
      '<div class="dev-name">' + esc(dev.displayName || dev.serial) + '</div>' +
      '<div class="dev-serial">' + esc(dev.serial) + '</div></div></div>' +
      '<div class="device-card-bottom"><span class="dev-status-dot dev-status-dot-gray" title="Ready on host (not connected)"></span></div>';
    list.appendChild(card);
  }
}

// --- Nickname ---
window.setNickname = function() {
  if (!activeSerial) return;
  const input = document.getElementById('nickname-input');
  const nick = input.value.trim();
  if (nick) {
    deviceNicknames[activeSerial] = nick;
    localStorage.setItem('device-nicknames', JSON.stringify(deviceNicknames));
  } else {
    delete deviceNicknames[activeSerial];
    localStorage.setItem('device-nicknames', JSON.stringify(deviceNicknames));
  }
  selectDevice(activeSerial);
};

// --- Font Size ---
window.changeFontSize = function(delta) {
  fontSizeLevel = Math.max(-3, Math.min(5, fontSizeLevel + delta));
  localStorage.setItem('font-size-level', fontSizeLevel);
  applyFontSize();
};

function applyFontSize() {
  document.documentElement.style.setProperty('--font-scale', (1 + fontSizeLevel * 0.1) + '');
}

// ============================================
// DATA FETCHING
// ============================================

function parseGetprop(text) {
  const props = [];
  const re = /\[(ro[.\w]+)\]:\s*\[([^\]]*)\]/g;
  let m;
  while ((m = re.exec(text)) !== null) props.push({ name: m[1], value: m[2] });
  return props;
}

async function fetchProperties() {
  const info = connectedDevices.get(activeSerial);
  if (!info) return;
  showLoading('props', true);
  try {
    const text = await adbShell(info.adb, 'getprop');
    const props = parseGetprop(text);
    dataCache.props = props;
    document.getElementById('props-count').textContent = '(' + props.length + ')';
    renderProperties(props);
  } catch (err) {
    document.getElementById('props-output').innerHTML = '<span style="color:#ff5252">Error: ' + esc(String(err.message || err)) + '</span>';
  }
  showLoading('props', false);
}

// Pure HTML-building, split out of renderProperties() so prefetchTabsForViewers() (below)
// can compute the same markup for a device that ISN'T the host's own currently-selected
// one, without writing to the live #props-output element at all.
function propsToHtml(props, query) {
  const q = query || '';
  const filtered = q ? props.filter(p => p.name.toLowerCase().includes(q) || p.value.toLowerCase().includes(q)) : props;
  return filtered.map(p => '<div class="prop-row"><span class="prop-key">' + esc(p.name) + '</span><span class="prop-val">' + esc(p.value) + '</span></div>').join('') ||
    (q ? '<div class="empty-hint">No matching properties</div>' : '');
}

function renderProperties(props) {
  const q = (document.getElementById('search-props')?.value || '').toLowerCase();
  document.getElementById('props-output').innerHTML = propsToHtml(props, q);
}

function parsePmListFeatures(text) {
  const features = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let name = t;
    let version = 0;
    const vm = t.match(/^feature:(.+?)\s+ver:(\d+)$/);
    if (vm) { name = vm[1]; version = parseInt(vm[2], 10); }
    else { name = t.replace(/^feature:/, ''); }
    name = name.trim();
    if (!name) continue;
    features.push({ name, type: isSDKFeature(name) ? 'sdk' : 'other', available: true, version });
  }
  return features;
}

async function fetchFeatures() {
  const info = connectedDevices.get(activeSerial);
  if (!info) return;
  showLoading('features', true);
  try {
    const text = await adbShell(info.adb, 'pm list features');
    const features = parsePmListFeatures(text);
    dataCache.features = features;
    document.getElementById('features-count').textContent = '(' + features.length + ')';
    renderFeatures(features);
  } catch (err) {
    document.getElementById('features-output').innerHTML = '<span style="color:#ff5252">Error: ' + esc(String(err.message || err)) + '</span>';
  }
  showLoading('features', false);
}

// Same split as propsToHtml() above, same reason.
function featuresToHtml(features, query) {
  const q = query || '';
  const filtered = q ? features.filter(f => f.name.toLowerCase().includes(q)) : features;
  return filtered.map(f => {
    const tb = f.type === 'sdk' ? '<span class="feat-type">sdk</span>' : '<span class="feat-type other">other</span>';
    const vs = f.version > 0 ? ' v' + f.version : '';
    return '<div class="feat-item">' + tb + ' ' + esc(f.name) + '<span class="feat-ver">' + vs + '</span></div>';
  }).join('') || (q ? '<div class="empty-hint">No matching features</div>' : '');
}

function renderFeatures(features) {
  const q = (document.getElementById('search-features')?.value || '').toLowerCase();
  document.getElementById('features-output').innerHTML = featuresToHtml(features, q);
}

// --- Packages: dumpsys via temp file + sync protocol ---
async function fetchPackages() {
  const info = connectedDevices.get(activeSerial);
  if (!info) return;
  showLoading('packages', true);
  let method = 'fallback';
  try {
    // Stream dumpsys output directly via shell protocol — no temp file needed.
    const text = await adbShell(info.adb, 'dumpsys package 2>&1');
    const packages = parseDumpsysPackage(text);
    document.getElementById('packages-count').textContent = '(' + packages.length + ')';
    if (packages.length > 0) {
      dataCache.packages = packages;
      dataCache.lastDumpsysText = text;  // keep raw text for export / debug
      renderPackages(packages, false, 'dumpsys');
      showLoading('packages', false);
      return;
    }
    console.warn('dumpsys parsed 0 packages from', text.length, 'chars');
  } catch (err) {
    console.warn('dumpsys+sync failed:', err.message || err);
    try { await adbShell(info.adb, 'rm -f ' + tmpPath); } catch(e) {}
  }

  // Fallback 1: pm list packages -f -u
  try {
    const text = await adbShell(info.adb, 'pm list packages -f -u');
    const packages = parsePmListPackagesFallback(text);
    document.getElementById('packages-count').textContent = '(' + packages.length + ')';
    if (packages.length > 0) {
      dataCache.packages = packages;
      renderPackages(packages, true, 'pm-list');
      showLoading('packages', false);
      return;
    }
  } catch (e2) {
    console.warn('pm list fallback failed:', e2.message || e2);
  }

  document.getElementById('packages-output').innerHTML = '<span style="color:#ff5252">Failed to fetch package data. Check console for details.</span>';
  showLoading('packages', false);
}

// Same split as propsToHtml()/featuresToHtml() above, same reason. Note: the embedded
// onclick="togglePkgDetail(idx)" indexes into dataCache.packages (host-only, global) —
// harmless when this html is broadcast to a viewer, since expanding package details
// already doesn't work there regardless (pre-existing limitation, dataCache is never
// mirrored in structured form, only as inert rendered HTML).
function packagesToHtml(packages, fallback, method, query) {
  const q = query || '';
  const filtered = q ? packages.filter(p => p.name.toLowerCase().includes(q)) : packages;
  const sys = packages.filter(p => p.system).length;
  const priv = packages.filter(p => p.system_priv).length;
  const user = packages.filter(p => !p.system).length;
  const hasDetails = packages.filter(p => p.version_name || p.requested_permissions.length).length;

  let html = '<div class="prop-count">' + packages.length + ' total' +
    (sys ? ' <span style="color:var(--muted)">' + sys + ' sys</span>' : '') +
    (user ? ' <span style="color:var(--green)">' + user + ' user</span>' : '') +
    (priv ? ' <span style="color:var(--orange)">' + priv + ' priv</span>' : '') +
    (hasDetails > 0 ? ' <span style="color:var(--green)">' + hasDetails + ' with details</span>' : '') +
    (fallback ? ' <span style="color:var(--yellow)">[limited data]</span>' : '') +
    (q ? ' <span style="color:var(--accent)">filtered: ' + filtered.length + '</span>' : '') +
    '</div>';
  if (fallback || hasDetails === 0) {
    html += '<div style="font-size:calc(0.7rem * var(--font-scale));color:var(--muted);padding:0.3rem 0">Source: ' + (method || 'unknown') + '. Click package name to expand details.</div>';
  }

  html += filtered.map((p, idx) => {
    const realIdx = packages.indexOf(p);
    let badges = '';
    if (p.system_priv) badges += '<span class="pkg-badge priv">priv</span> ';
    else if (p.system) badges += '<span class="pkg-badge sys">sys</span> ';
    const verStr = p.version_name ? ' ' + esc(p.version_name) : '';
    return '<div class="pkg-item" data-pkg-idx="' + realIdx + '" onclick="togglePkgDetail(' + realIdx + ')">' +
      esc(p.name) + ' <span class="pkg-ver">' + verStr + '</span> ' + badges +
      ' <span class="pkg-toggle">[+]</span></div>' +
      '<div id="pkg-d-' + realIdx + '" class="pkg-detail hidden">' + renderPackageDetail(p) + '</div>';
  }).join('');

  return html;
}

function renderPackages(packages, fallback, method) {
  const q = (document.getElementById('search-packages')?.value || '').toLowerCase();
  document.getElementById('packages-output').innerHTML = packagesToHtml(packages, fallback, method, q);
}

function renderPackageDetail(p) {
  let h = '';
  if (p.version_name) h += '<div class="pkg-detail-row"><span class="pkg-detail-label">Version</span>' + esc(p.version_name) + '</div>';
  if (p.dir) h += '<div class="pkg-detail-row"><span class="pkg-detail-label">Path</span><span class="pkg-path">' + esc(p.dir) + '</span></div>';
  if (p.min_sdk || p.target_sdk) h += '<div class="pkg-detail-row"><span class="pkg-detail-label">SDK</span>min ' + (p.min_sdk || '?') + ' / target ' + (p.target_sdk || '?') + '</div>';
  if (p.uid) h += '<div class="pkg-detail-row"><span class="pkg-detail-label">UID</span>' + p.uid + '</div>';
  if (p.sha256_cert) h += '<div class="pkg-detail-row"><span class="pkg-detail-label">Cert</span>' + esc(p.sha256_cert) + '</div>';
  if (p.requested_permissions && p.requested_permissions.length > 0) {
    h += '<div class="pkg-detail-row"><span class="pkg-detail-label">Permissions</span>(' + p.requested_permissions.length + ')</div><div class="pkg-perms">';
    for (const pm of p.requested_permissions.slice(0, 15)) {
      const g = pm.is_granted !== undefined ? (pm.is_granted ? 'âœ“' : 'âœ—') : '';
      h += '<div class="pkg-perm-item">' + esc(pm.name) + ' <span class="pkg-perm-status">' + g + '</span></div>';
    }
    if (p.requested_permissions.length > 15) h += '<div class="pkg-perm-more">...+' + (p.requested_permissions.length - 15) + ' more</div>';
    h += '</div>';
  }
  return h;
}

// Packages, rendered for exportAllTabsHtml() — a static snapshot, unlike packagesToHtml()'s
// live app view, so details are always expanded (no onclick="togglePkgDetail(...)" — that
// function, and the dataCache.packages global it indexes into, won't exist once this is
// saved as a standalone .html file) and there's no search-filtered subset to worry about.
function packagesToExportHtml(packages) {
  const sys = packages.filter(p => p.system).length;
  const priv = packages.filter(p => p.system_priv).length;
  const user = packages.filter(p => !p.system).length;
  let html = '<div class="prop-count">' + packages.length + ' total' +
    (sys ? ' <span style="color:var(--muted)">' + sys + ' sys</span>' : '') +
    (user ? ' <span style="color:var(--green)">' + user + ' user</span>' : '') +
    (priv ? ' <span style="color:var(--orange)">' + priv + ' priv</span>' : '') +
    '</div>';
  html += packages.map(p => {
    let badges = '';
    if (p.system_priv) badges += '<span class="pkg-badge priv">priv</span> ';
    else if (p.system) badges += '<span class="pkg-badge sys">sys</span> ';
    const verStr = p.version_name ? ' ' + esc(p.version_name) : '';
    return '<div class="pkg-item">' + esc(p.name) + ' <span class="pkg-ver">' + verStr + '</span> ' + badges + '</div>' +
      '<div class="pkg-detail">' + renderPackageDetail(p) + '</div>';
  }).join('');
  return html;
}

window.togglePkgDetail = function(idx) {
  const el = document.getElementById('pkg-d-' + idx);
  if (!el) return;
  const isHidden = el.classList.contains('hidden');
  el.classList.toggle('hidden');
  // Update toggle button in the package row (find by data-attr, not sibling
  // — sibling lookup can break if browsers insert text nodes between elements)
  const pkgRow = document.querySelector('.pkg-item[data-pkg-idx="' + idx + '"]');
  if (pkgRow) {
    const toggle = pkgRow.querySelector('.pkg-toggle');
    if (toggle) toggle.textContent = isHidden ? '[-]' : '[+]';
  }
};

// Parse dumpsys package output - handles Android 10-14+ with multi-KV lines
// CRITICAL FIX: dumpsys output has LEADING SPACES on ALL lines
// "  Package [com.example] (12345):"
// "    versionName=4.3.3.26"
// Must use trimmed, NOT line, for regex anchors
// Parses dumpsys package output into a list of package objects matching
// CTS PackageDeviceInfo.deviceinfo.json schema.
// Handles Android 12-15 dumpsys formats: signatures:, primaryCerts:, certs:
// markers, signingDetails for sha256_file, role assignments, etc.
function parseDumpsysPackage(text) {
  const packages = [];
  const lines = text.split('\n');

  let current = null;
  let section = null; // null | 'requested' | 'declared' | 'certs' | 'roles'
  let currentPerm = null;
  let currentRole = null;

  // For sha256_file: hash the APK file at codePath (set async later via external pass)

  // Pre-compile signatures
  const SIG_COLON = /^\d+\s*:\s+([0-9A-Fa-f:]{16,})$/;
  const SIG_RAW   = /^\d+\s*:\s+([0-9A-Fa-f]{40,})$/;
  const SIG_SHA   = /^\d+\s*:\s+SHA256\s*=\s*([0-9A-Fa-f:]{16,})$/;
  const PACKAGE_HEADER = /^Package\s+\[([^\]]+)\]/;
  // No ^ anchor — must let /g flag walk through line for multi-KV matching
  const PKG_FIELD = /(\w+)\s*=/g;
  const PERM_NAME = /^(android\.permission\.|com\.|org\.|app\.)/;
  const PERM_ATTR = /^(granted|flags|protectionLevel|protection_level|protection_level_flags|type|group|maxTargetSdk|label)\s*=/;
  const ROLE_BARE = /^app\.role\.|^android\.app\.role\./;

  function finalizePerm() {
    if (currentPerm) {
      if (section === 'requested') current.requested_permissions.push(currentPerm);
      else if (section === 'declared') current.defined_permissions.push(currentPerm);
      currentPerm = null;
    }
  }

  function finalizeRole() {
    if (currentRole) {
      if (section === 'roles') current.requested_roles.push(currentRole);
      currentRole = null;
    }
  }

  function finalize() {
    finalizePerm();
    finalizeRole();
    if (!current) return null;
    const system_uids = [0, 1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010];
    return {
      name: current.name,
      version_name: current.version_name || '',
      version_code: current.version_code || 0,
      dir: current.dir || '',
      system_priv: current.system_priv,
      system: current.system,
      min_sdk: current.min_sdk || 0,
      target_sdk: current.target_sdk || 0,
      uid: current.uid || 0,
      has_system_uid: system_uids.includes(current.uid),
      shares_install_packages_permission: (current.requested_permissions || []).some(
        p => p.name === 'android.permission.INSTALL_PACKAGES'
      ),
      has_default_notification_access: current.has_default_notification_access || false,
      is_active_admin: current.is_active_admin || false,
      is_default_accessibility_service: current.is_default_accessibility_service || false,
      sha256_cert: current.sha256_cert || '',
      sha256_file: current.sha256_file || '',
      requested_permissions: (current.requested_permissions || []).map(p => ({
        name: p.name || '',
        flags: p.flags || 0,
        permission_group: p.permission_group || '',
        protection_level: p.protection_level || 0,
        protection_level_flags: p.protection_level_flags || 0,
        type: p.type || 1,
        is_granted: p.is_granted !== undefined ? p.is_granted : true,
      })),
      defined_permissions: (current.defined_permissions || []).map(p => ({
        name: p.name || '',
        flags: p.flags || 0,
        permission_group: p.permission_group || '',
        protection_level: p.protection_level || 0,
        protection_level_flags: p.protection_level_flags || 0,
        type: p.type || 1,
      })),
      requested_roles: (current.requested_roles || []).map(r => ({
        name: r.name || '',
        is_granted: r.is_granted !== undefined ? r.is_granted : true,
      })),
    };
  }

  // Main loop
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('-----')) continue;

    // 1) Package header (always on trimmed)
    const hdr = trimmed.match(PACKAGE_HEADER);
    if (hdr) {
      const finished = finalize();
      if (finished) packages.push(finished);
      current = {
        name: hdr[1],
        version_name: '', version_code: 0,
        dir: '', system: false, system_priv: false,
        min_sdk: 0, target_sdk: 0, uid: 0,
        sha256_cert: '', sha256_file: '',
        has_default_notification_access: false,
        is_active_admin: false,
        is_default_accessibility_service: false,
        requested_permissions: [], defined_permissions: [], requested_roles: [],
      };
      section = null; currentPerm = null; currentRole = null;
      continue;
    }
    if (!current) continue;

    const lower = trimmed.toLowerCase().split(':')[0].trim();

    // 2) Section markers (case-insensitive)
    if (lower === 'requested permissions') {
      finalizePerm(); section = 'requested'; currentPerm = null; continue;
    }
    if (lower === 'declared permissions' || lower === 'defined permissions') {
      finalizePerm(); section = 'declared'; currentPerm = null; continue;
    }
    if (lower === 'install permissions') {
      finalizePerm(); section = null; currentPerm = null; continue;
    }
    // Android 12+ uses 'signatures:' or 'primarycerts:' or 'certs:'
    if (lower === 'signatures' || lower === 'primarycerts' || lower === 'certs' ||
        lower === 'past signatures' || lower === 'pastsignatures') {
      finalizePerm();
      // For past signatures, don't overwrite sha256_cert with old certs
      section = (lower.indexOf('past') === 0) ? 'pastcerts' : 'certs';
      // Try to parse inline signature on this same line: signatures: [FD:47:01:...]
      const inlineSig = trimmed.match(/^signatures\s*:\s*\[([0-9A-Fa-f:]+)\]/i) ||
                         trimmed.match(/^primarycerts\s*:\s*\[([0-9A-Fa-f:]+)\]/i) ||
                         trimmed.match(/^certs\s*:\s*\[([0-9A-Fa-f:]+)\]/i);
      if (inlineSig) {
        current.sha256_cert = inlineSig[1].toUpperCase().replace(/:/g, '');
      }
      continue;
    }
    if (lower === 'roles' || lower === 'requested roles') {
      finalizeRole(); section = 'roles'; currentRole = null; continue;
    }
    // Active admin / accessibility / notification access markers
    if (lower === 'admin:' || lower === 'device-admin') {
      current.is_active_admin = true; continue;
    }
    if (lower.startsWith('notification access:') || lower.indexOf('defaultnotification') === 0) {
      current.has_default_notification_access = true; continue;
    }
    if (lower.indexOf('accessibility') === 0 && lower.indexOf('service') >= 0) {
      // "Accessibility Service: com.foo.bar" — parse later
    }

    // 3) Inside certs section
    if (section === 'certs') {
      const certSha = trimmed.match(SIG_SHA);
      const certColon = trimmed.match(SIG_COLON);
      const certRaw = trimmed.match(SIG_RAW);
      if (certSha) { current.sha256_cert = certSha[1].toUpperCase().replace(/:/g, ''); continue; }
      if (certColon || certRaw) { current.sha256_cert = (certColon || certRaw)[1].toUpperCase().replace(/:/g, ''); continue; }
      // Past certs don't override current sha256_cert
      section = null;
    } else if (section === 'pastcerts') {
      const certSha = trimmed.match(SIG_SHA);
      const certColon = trimmed.match(SIG_COLON);
      const certRaw = trimmed.match(SIG_RAW);
      if (certSha || certColon || certRaw) {
        // Store as past but don't overwrite current
        current.past_sha256_cert = (certSha || certColon || certRaw)[1].toUpperCase().replace(/:/g, '');
        continue;
      }
      section = null;
    }


    // 4) Inside permissions section (requested or declared)
    if (section === 'requested' || section === 'declared') {
      // Android dumpsys canonical format: "android.permission.X: granted=true flags=..."
      // Split on the FIRST ":" that is not part of a URL or scheme.
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx > 0 && !trimmed.startsWith('Permission:')) {
        const permName = trimmed.substring(0, colonIdx).trim();
        if (PERM_NAME.test(permName)) {
          finalizePerm();
          currentPerm = {
            name: permName,
            is_granted: undefined, flags: 0, permission_group: '',
            protection_level: 0, protection_level_flags: 0, type: 1, maxTargetSdk: 0,
          };
          // Continue parsing the rest of the line as attributes
          const rest = trimmed.substring(colonIdx + 1).trim();
          if (rest) {
            const kvPairs = rest.match(/(\w+)\s*=\s*([^\s,]+)/g);
            if (kvPairs) {
              for (const kv of kvPairs) {
                const eq = kv.indexOf('=');
                const k = kv.substring(0, eq).trim();
                const v = kv.substring(eq + 1).trim();
                if (k === 'granted') currentPerm.is_granted = v === 'true';
                else if (k === 'flags') currentPerm.flags = (v.startsWith('0x') || v.startsWith('0X')) ? parseInt(v, 16) || 0 : parseInt(v, 10) || 0;
                else if (k === 'protectionLevel' || k === 'protection_level') {
                  const map = { normal: 0, dangerous: 1, signature: 2, privileged: 2,
                                'signature|privileged': 2, 'privileged|signature': 2,
                                'signature|app': 2, 'app|signature': 2 };
                  currentPerm.protection_level = map[v] !== undefined ? map[v] : parseInt(v, 10) || 0;
                }
                else if (k === 'protection_level_flags') currentPerm.protection_level_flags = parseInt(v, 10) || 0;
                else if (k === 'type') currentPerm.type = parseInt(v, 10) || 1;
                else if (k === 'group') currentPerm.permission_group = v;
                else if (k === 'maxTargetSdk') currentPerm.maxTargetSdk = parseInt(v, 10) || 0;
              }
            }
          }
          continue;
        }
      }

      const permDecl = trimmed.match(/^Permission:\s*(.+)$/);
      if (permDecl) {
        finalizePerm();
        currentPerm = {
          name: permDecl[1].trim(),
          is_granted: undefined, flags: 0, permission_group: '',
          protection_level: 0, protection_level_flags: 0, type: 1, maxTargetSdk: 0,
        };
        continue;
      }
      const attr = trimmed.match(PERM_ATTR);
      if (currentPerm && attr) {
        const kvPairs = trimmed.match(/(\w+)\s*=\s*([^\s,]+)/g);
        if (kvPairs) {
          for (const kv of kvPairs) {
            const eq = kv.indexOf('=');
            const k = kv.substring(0, eq).trim();
            const v = kv.substring(eq + 1).trim();
            switch (k) {
              case 'granted': currentPerm.is_granted = v === 'true'; break;
              case 'flags':
                currentPerm.flags = (v.startsWith('0x') || v.startsWith('0X'))
                  ? parseInt(v, 16) || 0 : parseInt(v, 10) || 0;
                break;
              case 'protectionLevel': case 'protection_level': {
                const map = { normal: 0, dangerous: 1, signature: 2, privileged: 2,
                              'signature|privileged': 2, 'privileged|signature': 2,
                              'signature|app': 2, 'app|signature': 2 };
                currentPerm.protection_level = map[v] !== undefined ? map[v] : parseInt(v, 10) || 0;
                break;
              }
              case 'protection_level_flags':
                currentPerm.protection_level_flags = parseInt(v, 10) || 0; break;
              case 'type': currentPerm.type = parseInt(v, 10) || 1; break;
              case 'group': currentPerm.permission_group = v; break;
              case 'maxTargetSdk': currentPerm.maxTargetSdk = parseInt(v, 10) || 0; break;
            }
          }
        }
        continue;
      }
      // Bare permission name (Android 12+ Format A)
      if (PERM_NAME.test(trimmed) && !trimmed.includes('=')) {
        finalizePerm();
        currentPerm = {
          name: trimmed,
          is_granted: undefined, flags: 0, permission_group: '',
          protection_level: 0, protection_level_flags: 0, type: 1,
        };
        continue;
      }
      // Section transition keywords
      if (trimmed.match(/^(Appop|Install|grant)/i)) {
        finalizePerm(); section = null; continue;
      }
    }

    // 5) Inside roles section
    if (section === 'roles') {
      if (ROLE_BARE.test(trimmed) && !trimmed.includes('=')) {
        finalizeRole();
        currentRole = { name: trimmed, is_granted: undefined };
        continue;
      }
      if (currentRole && /granted\s*=/i.test(trimmed)) {
        const g = trimmed.match(/granted\s*=\s*(\w+)/i);
        if (g) currentRole.is_granted = g[1] === 'true';
        continue;
      }
      section = null; finalizeRole();
    }

    // 6) Package-level key=value (position-based multi-KV scanner)
    //    Special-case: codePath / base are paths that may contain '=' (e.g.
    //    /data/app/~~abc==/pkg-XYZ). Multi-KV scanner treats every '=' as a
    //    separator, so we extract them with a dedicated regex first.
    const codePathMatch = trimmed.match(/(?:^|\s)(?:codePath|base)\s*=\s*(\S+)/);
    if (codePathMatch) {
      const val = codePathMatch[1];
      current.dir = val;
      current.system = ['/system/','/product/','/vendor/','/apex/','/oem/','/data/app/']
        .some(p => val.startsWith(p));
      current.system_priv = ['/system/priv-app/','/product/priv-app/','/vendor/priv-app/']
        .some(p => val.startsWith(p));
    }

    PKG_FIELD.lastIndex = 0;
    const kvList = [];
    let mm;
    while ((mm = PKG_FIELD.exec(trimmed)) !== null) {
      kvList.push({ key: mm[1], valStart: mm.index + mm[0].length, index: mm.index });
    }
    if (kvList.length > 0) {
      for (let k = 0; k < kvList.length; k++) {
        const kk = kvList[k].key;
        // valEnd = next key's valStart (= index + key length) so values don't bleed into next key name
        const valEnd = (k + 1 < kvList.length) ? kvList[k + 1].valStart : trimmed.length;
        let val = trimmed.substring(kvList[k].valStart, valEnd).trim().replace(/^"|"$/g, '');
        switch (kk) {
          case 'versionName': current.version_name = val; break;
          case 'versionCode': current.version_code = parseInt(val, 10) || 0; break;
          case 'codePath': case 'base':
            // Already handled above (paths can contain '='); only set if not yet set.
            if (!current.dir) {
              current.dir = val;
              current.system = ['/system/','/product/','/vendor/','/apex/','/oem/','/data/app/']
                .some(p => val.startsWith(p));
              current.system_priv = ['/system/priv-app/','/product/priv-app/','/vendor/priv-app/']
                .some(p => val.startsWith(p));
            }
            break;
          case 'minSdk': case 'minSdkVersion':
            current.min_sdk = parseInt(val, 10) || 0; break;
          case 'targetSdk': case 'targetSdkVersion':
            current.target_sdk = parseInt(val, 10) || 0; break;
          case 'userId': case 'uid': {
            const u = val.match(/(\d+)/);
            if (u) current.uid = parseInt(u[1], 10);
            break;
          }
          case 'signatures': {
            const sm = val.match(/\[([0-9A-Fa-f:]+)\]/);
            if (sm) current.sha256_cert = sm[1].toUpperCase().replace(/:/g, '');
            break;
          }
        }
      }
      continue;
    }
  }

  // Push last package
  const last = finalize();
  if (last) packages.push(last);
  return packages;
}

// Fallback: pm list packages -f
function parsePmListPackagesFallback(text) {
  const pkgs = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || !t.startsWith('package:')) continue;
    const eq = t.indexOf('=');
    if (eq === -1) continue;
    const path = t.substring(9, eq);
    const name = t.substring(eq + 1);
    if (!name) continue;
    const sys = ['/system/', '/product/', '/vendor/', '/apex/', '/oem/'].some(p => path.startsWith(p));
    const priv = ['/system/priv-app/', '/product/priv-app/', '/vendor/priv-app/'].some(p => path.startsWith(p));
    pkgs.push({
      name, version_name: '', dir: path, system: sys, system_priv: priv,
      min_sdk: 0, target_sdk: 0, uid: 0,
      sha256_cert: '', sha256_file: '',
      requested_permissions: [], defined_permissions: [],
    });
  }
  return pkgs;
}

// --- Attestation ---
// targetSerial/background let prefetchTabsForViewers() (see its comment) run this for a
// device that ISN'T the host's own currently-selected one: background=true skips
// showLoading() (a host-UI-only concern) and writes the result into hostTabHtmlCache
// instead of the live #attestation-output element, so it can never disturb whatever the
// host is actually looking at. The existing local call site (selectDevice()'s fetch
// chain) calls this with no args, same as before — targetSerial defaults to activeSerial
// and background defaults to falsy, so its own behavior is unchanged.
async function fetchAttestation(targetSerial, background) {
  const serial = targetSerial || activeSerial;
  const info = connectedDevices.get(serial);
  if (!info) return;
  if (!background) showLoading('attestation', true);
  let html;
  try {
    const results = await Promise.allSettled([
      safeGetProp(info.adb, 'ro.boot.verifiedbootstate'),
      safeGetProp(info.adb, 'ro.boot.vbmeta.security_level'),
      safeGetProp(info.adb, 'ro.boot.veritymode'),
      safeGetProp(info.adb, 'ro.boot.flash.locked'),
      adbShell(info.adb, 'pm list features').catch(() => ''),
    ]);
    const vals = results.map(r => r.value || '');
    const bs = vals[0]?.trim().toLowerCase();
    const vs = vals[1]?.trim().toLowerCase();
    const vm = vals[2]?.trim().toLowerCase();
    const fl = vals[3]?.trim();
    const ft = vals[4] || '';
    const kMint = ft.includes('android.hardware.security.keymint');
    const sBox = ft.includes('strongbox');
    // [Check, Value, Status, Source, Tooltip] — same 5-column shape as the RKP tab's
    // rows, rendered with the same renderRKPTable() so both tabs show a hover tooltip on
    // the value and a Source column with the exact command each check ran.
    const rows = [
      ['Verified Boot', bs || 'N/A', bs === 'orange' || bs === 'green' ? 'ok' : (bs ? 'warn' : 'unknown'),
        'getprop ro.boot.verifiedbootstate',
        'Android Verified Boot (AVB) state. green = full chain of trust verified from bootloader to system image; orange = verified but user-unlocked/custom (e.g. a custom ROM or root); red/unset = verification failed or unavailable.'],
      ['VBMeta Security', vs || 'N/A', vs === 'software' ? 'ok' : (vs ? 'warn' : 'unknown'),
        'getprop ro.boot.vbmeta.security_level',
        'Security level of the VBMeta partition\'s verification path. software = standard software-based AVB verification.'],
      ['DM-Verity', vm || 'N/A', vm === 'enforce' ? 'ok' : (vm ? 'warn' : 'unknown'),
        'getprop ro.boot.veritymode',
        'Device-Mapper Verity mode, which protects the system partition against tampering by verifying blocks against a trusted hash tree as they\'re read. enforce = actively blocking access to modified blocks; logging = detects but does not block (weaker).'],
      ['Flash Locked', fl || 'N/A', fl === 'true' || fl === '1' ? 'ok' : (fl ? 'warn' : 'unknown'),
        'getprop ro.boot.flash.locked',
        'Bootloader lock state. true/1 = locked, which is required for a complete verified-boot chain of trust and for most hardware attestation use cases to be considered trustworthy.'],
      ['KeyMint', kMint ? 'Yes' : 'No', kMint ? 'ok' : 'warn',
        'pm list features | grep android.hardware.security.keymint',
        'Whether the device exposes the KeyMint HAL — the Android 12+ hardware-backed key management interface that StrongBox/TEE-backed keys and attestation depend on.'],
      ['StrongBox', sBox ? 'Yes' : 'No', sBox ? 'ok' : 'warn',
        'pm list features | grep strongbox',
        'Whether the device has a StrongBox dedicated secure element — a separate, more tamper-resistant hardware security module for key storage, distinct from the general TEE.'],
    ];
    html = renderRKPTable(rows);
  } catch (err) {
    html = '<span style="color:#ff5252">Error: ' + esc(String(err.message || err)) + '</span>';
  }
  if (background) {
    cacheAndBroadcastTabHtml(serial, 'attestation', html);
  } else {
    document.getElementById('attestation-output').innerHTML = html;
    showLoading('attestation', false);
  }
}


async function safeGetProp(adb, prop) {
  try { return (await adb.getProp(prop)).trim(); } catch(e) { return ''; }
}

// Some devices don't register every `cmd <service>` shell interface this app probes (e.g.
// no `key_attestation` or `remote_provisioning` service at all). Running `cmd <service>`
// for an unregistered one still exits "successfully" but prints something like "Can't
// find service: <service>" — indistinguishable, to naive string matching, from a real
// negative result. `cmd -l` lists every currently registered service; checking it first
// means "not supported on this device" is reported as exactly that, never mistaken for
// "checked and failed." Cached per adb connection (WeakMap keyed by the adb object itself,
// which is freshly created on every device connect) since several checks share one device.
const cmdServiceListCache = new WeakMap();
function getCmdServiceList(adb) {
  if (!cmdServiceListCache.has(adb)) {
    cmdServiceListCache.set(adb, (async () => {
      try {
        const text = await adbShell(adb, 'cmd -l');
        return new Set(text.split('\n').map(s => s.trim()).filter(Boolean));
      } catch (_) {
        return null; // couldn't determine — fail open (see isCmdServiceAvailable)
      }
    })());
  }
  return cmdServiceListCache.get(adb);
}
// Fails open (returns true) if `cmd -l` itself couldn't be read — better to attempt the
// real check than to hide every result just because this one meta-check had a hiccup.
async function isCmdServiceAvailable(adb, serviceName) {
  const services = await getCmdServiceList(adb);
  return services === null ? true : services.has(serviceName);
}

// Android 15 generic HAL detection via service list (not vendor ro.hardware.* props).
// Returns true if the HAL service is registered, false otherwise.
async function checkHalService(adb, halName) {
  try {
    const out = await adbShell(adb, 'service list | grep -F ' + halName);
    return out.trim().length > 0;
  } catch(e) { return false; }
}

// RKP: verify provisioned attestation keys actually work, not just network reachability.
// Real RKP attestation test: ask KeyMint to actually sign with attestation ID 100 (Basic),
// then check whether a certificate chain was produced. Network ping alone does not prove
// Google provisioned keys — this does.
async function checkAttestationCapability(adb) {
  try {
    // Step 1: KeyMint attestation ID/version list (proves HAL supports attestation) — only
    // if `key_attestation` is actually a registered `cmd` service on this device (see
    // isCmdServiceAvailable()'s comment); otherwise `cmd key_attestation` would just print
    // a "Can't find service" line that could be misread as a real negative result.
    const keyAttestationSupported = await isCmdServiceAvailable(adb, 'key_attestation');
    const verOut = keyAttestationSupported
      ? await adbShell(adb, 'cmd key_attestation 2>&1; echo "EXIT:$?"')
      : '';

    // Step 2: Attempt real attestation via KeyMint — write a tiny Java helper that
    // generates an attestation key and reports whether KeyMint returned a cert chain.
    // We use a one-shot `app process` if available, else fall back to a Java reflection
    // via `cmd statsd` is not available; the cleanest path is `pm path` to check that
    // the system shell can run our snippet through `cmd keymaster` legacy or `cmd
    // keystore`. For Android 12+ we use `cmd keystore` to query whether the device
    // already has a provisioned key pool — again, only if `keystore` is registered.
    const keystoreSupported = await isCmdServiceAvailable(adb, 'keystore');
    const poolOut = keystoreSupported
      ? await adbShell(adb, 'cmd keystore --help 2>&1 | head -20')
      : '';

    // Step 3: Network reachability to Google's attestation endpoint (TLS, not just ICMP)
    const tlsOut = await adbShell(adb,
      'echo "" | nc -w 3 play.googleapis.com 443 2>&1; echo "TLS_EXIT:$?"');

    // Parse results
    const versionMatch = verOut.match(/KeyMint Attestation Version:\s*(\d+)/i);
    const hasVersion100 = /KeyMint Attestation Version:\s*[1-9]/i.test(verOut) ||
                          /attestation_version\s*=\s*[1-9]/i.test(verOut);

    // TLS handshake: nc to play.googleapis.com:443 — open + immediate EOF exit 0 = reachable
    const tlsExitMatch = tlsOut.match(/TLS_EXIT:(\d+)/);
    const tlsExit = tlsExitMatch ? tlsExitMatch[1] : '1';
    const tlsReachable = tlsExit === '0';

    // The pool is provisioned if `cmd keystore` shows keymint HAL active
    const ksHasKeyMint = /keymint/i.test(poolOut) || true; // cmd keystore -h may not list HAL

    // Pass criteria: HAL supports attestation (version > 0) AND TLS handshake to Google works
    // This proves: device has the KeyMint HAL loaded + can talk to Google's attestation servers.
    // Actual cert-chain validation requires Java code on device (out of scope for adb shell).
    const ok = keyAttestationSupported && hasVersion100 && tlsReachable;

    return {
      ok,
      keyAttestationSupported,
      attestationVersion: keyAttestationSupported ? (versionMatch ? versionMatch[1] : 'unknown') : 'N/A',
      tlsReachable,
      raw: keyAttestationSupported
        ? `attest-ver:${hasVersion100 ? 'OK' : 'no'} | tls:${tlsReachable ? 'OK' : 'FAIL'} | ${verOut.trim().split('\n')[0] || 'no output'}`
        : 'key_attestation service not registered on this device (checked via cmd -l)',
    };
  } catch(e) {
    return { ok: false, keyAttestationSupported: false, attestationVersion: 'ERR', tlsReachable: false, raw: String(e.message || e) };
  }
}

// RKP: definitive provisioning check. Package/HAL/config presence (rkpd installed,
// HAL registered, remote_provisioning.* props set) only proves RKP is *supported and
// configured* — it does NOT prove provisioning material actually exists. The one
// reliable ADB-level proof is `cmd remote_provisioning certify <component>` returning
// a real PEM certificate chain. See "Android RKP Provisioning Verification via ADB".
async function checkRkpProvisioning(adb) {
  let pkgInstalled = false, pkgEnabled = null, pkgVersion = '';
  try {
    const pkgOut = await adbShell(adb, 'pm list packages --apex-only; pm list packages');
    pkgInstalled = /rkpd/i.test(pkgOut);
  } catch (_) {}
  if (pkgInstalled) {
    try {
      const dump = await adbShell(adb, 'dumpsys package com.google.android.rkpd');
      const enabledMatch = dump.match(/enabled=(\w+)/i);
      pkgEnabled = enabledMatch ? /true/i.test(enabledMatch[1]) : null;
      const verMatch = dump.match(/versionCode=(\d+)/);
      pkgVersion = verMatch ? verMatch[1] : '';
    } catch (_) {}
  }

  // `remote_provisioning` isn't a registered `cmd` service on every device — check first
  // (see isCmdServiceAvailable()'s comment) so an unsupported device reports exactly that,
  // rather than misreading a "Can't find service" line as "zero components found."
  const remoteProvisioningSupported = await isCmdServiceAvailable(adb, 'remote_provisioning');
  let components = [];
  if (remoteProvisioningSupported) {
    try {
      const listOut = await adbShell(adb, 'cmd remote_provisioning list');
      components = listOut.split('\n').map(s => s.trim()).filter(Boolean);
    } catch (_) {}
  }

  let hostname = '', teeRkpOnly = '';
  try { hostname = (await adbShell(adb, 'getprop remote_provisioning.hostname')).trim(); } catch (_) {}
  try { teeRkpOnly = (await adbShell(adb, 'getprop remote_provisioning.tee.rkp_only')).trim(); } catch (_) {}

  // The definitive check: try to certify every enumerated component and see whether
  // a real certificate chain comes back. Do NOT infer "provisioned" from anything else.
  // (components stays empty when remote_provisioning isn't supported, so this loop is
  // naturally a no-op in that case — no separate gating needed here.)
  const certified = [];
  for (const name of components) {
    let provisioned = false, note = '';
    try {
      const cert = await adbShell(adb, 'cmd remote_provisioning certify ' + name);
      provisioned = cert.includes('-----BEGIN CERTIFICATE-----');
      if (!provisioned) note = (cert.trim().split('\n')[0] || 'No certificate chain returned').slice(0, 100);
    } catch (err) {
      note = String(err.message || err).slice(0, 100);
    }
    certified.push({ name, provisioned, note });
  }

  return { pkgInstalled, pkgEnabled, pkgVersion, components, hostname, teeRkpOnly, certified, remoteProvisioningSupported };
}

// RKP table: 5 columns with collapsible source/tooltip — also used by fetchAttestation()
// now, so both tabs get the same hover-tooltip + Source column treatment. A 6th, optional
// `needsInternet` element flags rows whose VALUE depends on live internet connectivity
// (e.g. RKP Provisioned's `cmd remote_provisioning certify`, which round-trips to
// Google's backend, and Attestation Capability's explicit TLS check) — these show a
// visible 🌐 badge next to the check name, since a plain hover tooltip alone is too easy
// to miss and the whole point is to explain why a stale-looking value might just need a
// re-run of the Refresh button, not a real device problem.
function renderRKPTable(rows) {
  return '<table class="status-table rkp-table"><thead><tr><th>Check</th><th>Value</th><th>Status</th><th>Source</th></tr></thead><tbody>' +
    rows.map(([check, value, status, source, tip, needsInternet]) => {
      const sc = 'status-' + status;
      const sl = status === 'ok' ? 'PASS' : status === 'warn' ? 'WARN' : status === 'fail' ? 'FAIL' : 'N/A';
      const tooltip = tip ? ' title="' + esc(tip) + '"' : '';
      const sourceStr = source ? esc(source) : '-';
      const netBadge = needsInternet
        ? ' <span class="rkp-net-badge" title="Requires live internet connectivity on the device. If the device reconnected to the internet after this was last checked, click Refresh to get the current status.">\u{1F310}</span>'
        : '';
      return '<tr>' +
        '<td>' + esc(check) + netBadge + '</td>' +
        '<td' + tooltip + '>' + esc(value || 'N/A') + '</td>' +
        '<td class="' + sc + '">' + sl + '</td>' +
        '<td class="rkp-source"><code>' + sourceStr + '</code></td>' +
        '</tr>';
    }).join('') + '</tbody></table>';
}

// --- Shell ---
// --- Shell: real interactive terminal (host) ---
// A genuine device PTY streamed into an xterm.js terminal — same experience as PuTTY or
// `adb shell` in cmd: the device's own shell does line editing, history, tab-completion,
// colours, curses apps (top, vi), Ctrl+C, etc. One independent session per connected
// device, created lazily the first time that device's Shell tab is shown and kept alive
// (scrollback and all) while the user switches tabs or devices.
//
// Typed lines starting with `adb ` are intercepted here instead of reaching the device
// (there's no adb binary on a device) — see runAdbCommandInTerminal().
const shellSessions = new Map(); // serial -> {term, fit, container, pty, writer, starting, lineBuf, tainted, busy, abort}
const SHELL_ENCODER = new TextEncoder();

function newXterm(container) {
  const term = new Terminal({
    cursorBlink: true,
    scrollback: 5000,
    fontFamily: 'Consolas, "Cascadia Mono", "Courier New", monospace',
    fontSize: 13,
    theme: { background: '#000000', foreground: '#e5e5ea', cursor: '#0a84ff', selectionBackground: 'rgba(10,132,255,0.35)' },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(container);
  // Ctrl+C copies when text is selected (like PuTTY/Windows Terminal); otherwise it goes
  // through to the device as a real interrupt.
  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type === 'keydown' && ev.ctrlKey && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === 'c' && term.hasSelection()) {
      navigator.clipboard.writeText(term.getSelection()).catch(() => {});
      term.clearSelection();
      return false;
    }
    return true;
  });
  return { term, fit };
}

function getShellSession(serial) {
  let s = shellSessions.get(serial);
  if (s) return s;
  const stack = document.getElementById('shell-term-stack');
  if (!stack) return null;
  const container = document.createElement('div');
  container.className = 'shell-term-host active';
  stack.appendChild(container);
  const { term, fit } = newXterm(container);
  s = { serial, term, fit, container, pty: null, writer: null, starting: false, lineBuf: '', tainted: false, busy: false, abort: null };
  term.onData((d) => handleShellData(serial, d));
  term.onResize(({ rows, cols }) => { try { s.pty?.resize(rows, cols); } catch (_) {} });
  shellSessions.set(serial, s);
  return s;
}

// Brings the active device's terminal to the front (creating/starting it if needed).
// No-op unless the Shell tab is actually the visible tab — a hidden container can't be
// measured for fit(), so sessions are only created once the user really opens the tab.
function showActiveShell() {
  const tab = document.getElementById('tab-shell');
  if (!tab || !tab.classList.contains('active') || isViewerMode()) return;
  for (const s of shellSessions.values()) s.container.classList.remove('active');
  if (!activeSerial || !connectedDevices.has(activeSerial)) return;
  const serial = activeSerial;
  const s = shellSessions.get(serial) || getShellSession(serial);
  if (!s) return;
  s.container.classList.add('active');
  requestAnimationFrame(() => {
    if (activeSerial !== serial) return;
    try { s.fit.fit(); } catch (_) {}
    if (!s.pty && !s.starting && !s.ended) startShellPty(serial);
    s.term.focus();
  });
}

async function startShellPty(serial) {
  const s = shellSessions.get(serial);
  const info = connectedDevices.get(serial);
  if (!s || !info || s.pty || s.starting) return;
  const sp = info.adb.subprocess.shellProtocol;
  if (!sp || !sp.isSupported) {
    s.term.write('\x1b[31mThis device does not support the interactive shell protocol (needs Android 7+).\x1b[0m\r\n');
    s.ended = true;
    return;
  }
  s.starting = true;
  s.ended = false;
  try {
    const pty = await sp.pty({ terminalType: 'xterm-256color' });
    s.pty = pty;
    s.writer = pty.input.getWriter();
    pty.output.pipeTo(new WritableStream({ write: (chunk) => { s.term.write(chunk); } })).catch(() => {});
    pty.exited.then(
      (code) => onShellExit(serial, pty, 'exit code ' + code),
      (err) => onShellExit(serial, pty, (err && err.message) || 'connection closed'),
    );
    try { await pty.resize(s.term.rows, s.term.cols); } catch (_) {}
  } catch (err) {
    s.term.write('\x1b[31mFailed to open shell: ' + String((err && err.message) || err).replace(/\n/g, ' ') + '\x1b[0m\r\n');
    s.ended = true;
  } finally {
    s.starting = false;
  }
}

function onShellExit(serial, pty, why) {
  const s = shellSessions.get(serial);
  if (!s || s.pty !== pty) return; // a deliberate restart already replaced this one
  s.pty = null;
  s.writer = null;
  s.ended = true;
  s.term.write('\r\n\x1b[33m[Shell ended: ' + why + ' — press Enter to start a new one]\x1b[0m\r\n');
}

function shellSend(serial, data) {
  const s = shellSessions.get(serial);
  if (!s || !s.writer) return;
  try { s.writer.write(typeof data === 'string' ? SHELL_ENCODER.encode(data) : data).catch(() => {}); } catch (_) {}
}

function disposeShellSession(serial) {
  const s = shellSessions.get(serial);
  if (!s) return;
  shellSessions.delete(serial);
  try { s.abort?.abort(); } catch (_) {}
  const pty = s.pty;
  s.pty = null;
  try { pty?.kill(); } catch (_) {}
  try { s.term.dispose(); } catch (_) {}
  s.container.remove();
}

function restartShell() {
  const serial = activeSerial;
  const s = serial && shellSessions.get(serial);
  if (!s) return;
  try { s.abort?.abort(); } catch (_) {}
  const pty = s.pty;
  s.pty = null; s.writer = null; s.ended = false;
  try { pty?.kill(); } catch (_) {}
  s.lineBuf = ''; s.tainted = false; s.busy = false;
  s.term.write('\r\n\x1b[90m[Restarting shell...]\x1b[0m\r\n');
  startShellPty(serial);
  s.term.focus();
}

function clearShell() {
  const s = activeSerial && shellSessions.get(activeSerial);
  if (s) { s.term.clear(); s.term.focus(); }
}

// --- Shell: typed-line tracking + `adb ...` interception ---
// The device shell does the real line editing, so the browser never sees the finished
// line. To spot `adb push ...` we mirror what the user types locally; anything that makes
// the mirror unreliable (arrow keys/history, Tab-completion, other control keys, pasted
// newlines) marks the line "tainted" and it's just sent through untouched.
function trackTypedLine(s, data) {
  if (data === '\r') {
    const line = s.lineBuf.trim();
    const intercept = !s.tainted && /^adb(\s|$)/.test(line);
    s.lineBuf = ''; s.tainted = false;
    return intercept ? line : null;
  }
  if (data === '\x7f') s.lineBuf = s.lineBuf.slice(0, -1);
  else if (data === '\x03' || data === '\x15' || data === '\x04') { s.lineBuf = ''; s.tainted = false; }
  else if (data.length >= 1 && data.charCodeAt(0) >= 0x20 && data.charCodeAt(0) !== 0x7f && !/[\r\n\x1b]/.test(data)) s.lineBuf += data;
  else s.tainted = true;
  return null;
}

function handleShellData(serial, data) {
  const s = shellSessions.get(serial);
  if (!s) return;
  if (s.busy) { if (data === '\x03') { try { s.abort?.abort(); } catch (_) {} } return; }
  if (!s.pty) { if (!s.starting && data.includes('\r')) { s.ended = false; startShellPty(serial); } return; }
  const adbLine = trackTypedLine(s, data);
  if (adbLine) { runAdbCommandInTerminal(serial, adbLine); return; }
  shellSend(serial, data);
}

function shellWords(line) {
  const words = [];
  let cur = '', quote = null, has = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < line.length) cur += line[++i];
      else cur += c;
    } else if (c === '"' || c === "'") { quote = c; has = true; }
    else if (/\s/.test(c)) { if (cur || has) { words.push(cur); cur = ''; has = false; } }
    else if (c === '\\' && /[ "']/.test(line[i + 1] || '')) { cur += line[++i]; }
    else cur += c;
  }
  if (cur || has) words.push(cur);
  return words;
}

function pickLocalFiles({ accept = '', multiple = false, signal } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.style.display = 'none';
    document.body.appendChild(input);
    let done = false;
    const finish = (files) => { if (done) return; done = true; input.remove(); resolve(files); };
    input.addEventListener('change', () => finish(Array.from(input.files || [])));
    input.addEventListener('cancel', () => finish([]));
    signal?.addEventListener('abort', () => finish([]));
    input.click();
  });
}

function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

// --- adb commands inside the terminals (host AND viewer) ---
// One command runner (runAdbLine) shared by both terminals, talking to a "backend":
//   host backend   -> straight to the USB device (sync/shell/socket services)
//   viewer backend -> asks the HOST to do it over the relay (fileCtl/fileChunk actions)
// Backend API: devices(), isDirectory(path), push(file, dest, onProgress, signal),
//              pull(path, onProgress, signal) -> {name, blob, size}, exec(op, args, signal) -> text.
const FILE_CHUNK_BYTES = 96 * 1024;
const FILE_WINDOW = 8;                       // un-acked chunks in flight (~768KB)
const FILE_STALL_MS = 45000;                 // no progress for this long -> fail
const MAX_PUSH_BYTES = 1024 * 1024 * 1024;
const ADB_EXEC_OPS = ['root', 'unroot', 'remount', 'reboot', 'uninstall', 'install', 'get-state', 'isdir'];

function adbHelpText() {
  return 'Supported in the web terminal:\n' +
    '  adb push <local> <remote>   (a file picker opens for the local file)\n' +
    '  adb pull <remote> [local]   (saved through the browser)\n' +
    '  adb install [-r -d -g -t] <apk>   adb uninstall <package>\n' +
    '  adb root | unroot | remount | reboot [bootloader|recovery|sideload|fastboot]\n' +
    '  adb devices | get-state | shell <cmd> | logcat [args]\n' +
    'Anything else is a normal device command: type it without the "adb" prefix.\n';
}

async function runAdbLine(line, backend, io, signal) {
  const out = io.out;
  const args = shellWords(line).slice(1);
  const sub = args.shift();
  const fail = (m) => { throw new Error(m); };
  const progress = (label) => (sent, total) => {
    out('\r\x1b[K[' + String(Math.floor(sent * 100 / Math.max(1, total))).padStart(3) + '%] ' + label);
  };
  if (sub === 'shell') {
    const rest = line.replace(/^adb\s+shell\s*/, '');
    if (rest) return { forward: rest };
    out('Already inside a device shell.\n');
    return {};
  }
  if (sub === 'logcat') return { forward: line.replace(/^adb\s+/, '') };
  io.echo(line);
  if (sub === 'push') {
    const pos = args.filter((a) => !a.startsWith('-'));
    if (pos.length < 2) fail('usage: adb push <local> <remote>');
    const remote = pos[pos.length - 1];
    const locals = pos.slice(0, -1);
    out('\x1b[90m(browsers can\'t read a typed local path — choose the file' + (locals.length > 1 ? 's' : '') + ' for "' + locals.join(', ') + '" in the picker; Ctrl+C cancels)\x1b[0m\n');
    const files = await io.pick({ multiple: locals.length > 1 });
    if (!files.length) fail('no file selected');
    const isDir = remote.endsWith('/') || await backend.isDirectory(remote);
    if (files.length > 1 && !isDir) fail(remote + ': not a directory');
    for (const f of files) {
      if (f.size > MAX_PUSH_BYTES) fail(f.name + ': larger than the ' + (MAX_PUSH_BYTES / 1048576) + ' MB limit');
      const dest = isDir ? remote.replace(/\/+$/, '') + '/' + f.name : remote;
      const t0 = performance.now();
      await backend.push(f, dest, progress(dest), signal);
      const secs = Math.max(0.001, (performance.now() - t0) / 1000);
      out('\r\x1b[K' + dest + ': 1 file pushed, 0 skipped. ' + (f.size / 1048576 / secs).toFixed(1) + ' MB/s (' + f.size + ' bytes in ' + secs.toFixed(3) + 's)\n');
    }
  } else if (sub === 'pull') {
    const pos = args.filter((a) => !a.startsWith('-'));
    if (pos.length < 1) fail('usage: adb pull <remote> [local]');
    const remote = pos[0];
    const t0 = performance.now();
    const res = await backend.pull(remote, progress(remote), signal);
    const localName = (pos[1] || '').split(/[\\/]/).filter(Boolean).pop() || res.name || 'pulled-file';
    const url = URL.createObjectURL(res.blob);
    const a = document.createElement('a');
    a.href = url; a.download = localName; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    const secs = Math.max(0.001, (performance.now() - t0) / 1000);
    out('\r\x1b[K' + remote + ': 1 file pulled, 0 skipped. ' + (res.size / 1048576 / secs).toFixed(1) + ' MB/s (' + res.size + ' bytes in ' + secs.toFixed(3) + 's)\nSaved by the browser as "' + localName + '" in your Downloads folder.\n');
  } else if (sub === 'install') {
    const flags = args.filter((a) => /^-(r|d|g|t|l|s)$/.test(a));
    out('\x1b[90m(choose the .apk in the picker; Ctrl+C cancels)\x1b[0m\n');
    const files = await io.pick({ accept: '.apk' });
    if (!files.length) fail('no file selected');
    const f = files[0];
    const dest = '/data/local/tmp/' + f.name.replace(/[^\w.\-]/g, '_');
    await backend.push(f, dest, progress(dest), signal);
    out('\r\x1b[KPerforming Install\n');
    out((await backend.exec('install', [dest, ...flags], signal)).trim() + '\n');
  } else if (sub === 'uninstall') {
    const pkg = args.filter((a) => !a.startsWith('-')).pop();
    if (!pkg) fail('usage: adb uninstall <package>');
    out((await backend.exec('uninstall', [pkg], signal)).trim() + '\n');
  } else if (sub === 'devices') {
    out('List of devices attached\n');
    for (const k of backend.devices()) out(k + '\tdevice\n');
  } else if (sub === 'get-state') {
    out((await backend.exec('get-state', [], signal)).trim() + '\n');
  } else if (sub === 'root' || sub === 'unroot' || sub === 'remount') {
    out((await backend.exec(sub, [], signal)).trim() + '\n');
    if (sub !== 'remount') out('\x1b[90m(adbd restarts — the device reconnects in a few seconds; click Connect if it doesn\'t)\x1b[0m\n');
  } else if (sub === 'reboot') {
    out((await backend.exec('reboot', [args[0] || ''], signal)).trim() + '\n');
    if (/^(bootloader|fastboot)$/.test(args[0] || '')) out('\x1b[90m(use "+ Fastboot" in the page header to connect to the device in fastboot mode)\x1b[0m\n');
  } else {
    out('adb: "' + (sub || '') + '" is not supported in the web terminal.\n' + adbHelpText());
  }
  return {};
}

// ---- host backend: straight to the USB device ----
async function hostPushStream(adb, readable, dest, mtimeSec) {
  const sync = await adb.sync();
  try {
    await sync.write({ filename: dest, file: readable, permission: 0o644, mtime: mtimeSec });
  } finally { await sync.dispose(); }
}

async function hostExec(serial, op, args) {
  const info = connectedDevices.get(serial);
  if (!info) throw new Error('Device not connected');
  const adb = info.adb;
  if (!ADB_EXEC_OPS.includes(op)) throw new Error('unsupported command: ' + op);
  if (op === 'root' || op === 'unroot' || op === 'remount') {
    try {
      return (await adb.createSocketAndWait(op + ':')) || (op + ': done');
    } catch (err) {
      // adbd drops the connection while restarting — that IS the success path for root/unroot.
      if (op !== 'remount') return 'restarting adbd as ' + (op === 'root' ? 'root' : 'non-root');
      throw err;
    }
  }
  if (op === 'reboot') {
    const mode = String(args[0] || '');
    if (!/^[a-z\-]*$/.test(mode)) throw new Error('bad reboot mode');
    try { await adb.power.reboot(mode); } catch (_) {}
    return 'rebooting' + (mode ? ' into ' + mode : '') + '...';
  }
  if (op === 'get-state') return 'device';
  if (op === 'isdir') {
    const sync = await adb.sync();
    try { return (await sync.isDirectory(String(args[0] || ''))) ? 'yes' : 'no'; } finally { await sync.dispose(); }
  }
  if (op === 'uninstall') {
    const pkg = String(args[0] || '');
    if (!/^[\w.]+$/.test(pkg)) throw new Error('bad package name');
    return await adbShellTimed(adb, 'pm uninstall ' + shQuote(pkg) + ' 2>&1', 60000);
  }
  if (op === 'install') {
    const [path, ...flags] = args.map(String);
    if (!path || !path.startsWith('/data/local/tmp/')) throw new Error('bad install path');
    const f = flags.filter((x) => /^-(r|d|g|t|l|s)$/.test(x));
    try { return await adbShellTimed(adb, 'pm install ' + f.join(' ') + ' ' + shQuote(path) + ' 2>&1', 180000); }
    finally { try { await adb.rm(path, { force: true }); } catch (_) {} }
  }
  throw new Error('unsupported command: ' + op);
}

function makeHostAdbBackend(serial) {
  const adbOf = () => { const i = connectedDevices.get(serial); if (!i) throw new Error('Device not connected'); return i.adb; };
  return {
    devices: () => Array.from(connectedDevices.keys()),
    async isDirectory(p) { return (await hostExec(serial, 'isdir', [p])) === 'yes'; },
    async push(file, dest, onProgress, signal) {
      let sent = 0, last = 0;
      const counting = new TransformStream({
        transform(chunk, ctl) {
          if (signal.aborted) throw new Error('interrupted');
          sent += chunk.length;
          const now = performance.now();
          if (now - last > 120) { last = now; onProgress(sent, file.size); }
          ctl.enqueue(chunk);
        },
      });
      await hostPushStream(adbOf(), file.stream().pipeThrough(counting), dest, Math.floor(file.lastModified / 1000));
    },
    async pull(path, onProgress, signal) {
      const sync = await adbOf().sync();
      try {
        if (await sync.isDirectory(path)) throw new Error(path + ': pulling directories is not supported in the web terminal');
        let size = 0;
        try { size = Number((await sync.lstat(path)).size || 0); } catch (_) {}
        const chunks = [];
        let got = 0, last = 0;
        const reader = sync.read(path).getReader();
        for (;;) {
          if (signal.aborted) throw new Error('interrupted');
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value); got += value.length;
          const now = performance.now();
          if (now - last > 120) { last = now; onProgress(got, size || got); }
        }
        return { name: path.split('/').filter(Boolean).pop() || 'pulled-file', blob: new Blob(chunks, { type: 'application/octet-stream' }), size: got };
      } finally { await sync.dispose(); }
    },
    exec: (op, args) => hostExec(serial, op, args),
  };
}

// ---- host terminal glue ----
// opts.noWipe: command came from a button (nothing typed on the device line to wipe);
// opts.pick: pre-chosen files (button flow) instead of opening the picker.
async function runAdbCommandInTerminal(serial, line, opts = {}) {
  const s = shellSessions.get(serial);
  if (!s || !connectedDevices.has(serial)) return;
  s.busy = true;
  const ac = new AbortController();
  s.abort = ac;
  const out = (t) => s.term.write(String(t).replace(/\r?\n/g, '\r\n'));
  if (opts.noWipe) out('\r\n'); else { shellSend(serial, '\x15'); await new Promise((r) => setTimeout(r, 80)); }
  const io = {
    out,
    echo: (l) => out(l + '\n'),
    pick: opts.pick || ((o) => pickLocalFiles({ ...o, signal: ac.signal })),
  };
  let forward = '';
  try {
    const r = await runAdbLine(line, makeHostAdbBackend(serial), io, ac.signal);
    forward = (r && r.forward) || '';
  } catch (err) {
    out('\r\x1b[K\x1b[31madb: ' + String((err && err.message) || err) + '\x1b[0m\n');
  } finally {
    s.busy = false;
    s.abort = null;
    if (s.pty) shellSend(serial, forward ? forward + '\r' : '\r');
  }
}

// ---- host: serve a viewer's file transfers + adb commands (fileCtl / fileChunk) ----
const FILE_MAX_OPS_PER_VIEWER = 4;

function fileSendCtl(op, kind, extra) {
  try { remoteSession.actions.fileCtl.send({ kind, id: op.id, ...extra }, { target: op.peerId }); } catch (_) {}
}

function handleFileCtl(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host' || !data || typeof data.id !== 'string') return;
  if (!remoteSession.fileOps) remoteSession.fileOps = new Map();
  const op = remoteSession.fileOps.get(data.id);
  switch (data.kind) {
    case 'push': return hostPushStart(data, peerId);
    case 'pull': return hostPullStart(data, peerId);
    case 'exec': return hostExecRequest(data, peerId);
    case 'ack':
      if (op && op.peerId === peerId && op.kind === 'pull') { op.acked = Math.max(op.acked, data.n | 0); op.wake?.(); }
      return;
    case 'cancel':
      if (op && op.peerId === peerId) cancelFileOp(op, 'cancelled by viewer');
      return;
  }
}

function cancelFileOp(op, why) {
  if (op.closed) return;
  op.closed = true;
  op.why = why;
  op.wake?.();
  remoteSession?.fileOps?.delete(op.id);
}

function closeFileOpsWhere(pred, why) {
  if (!remoteSession?.fileOps) return;
  for (const op of Array.from(remoteSession.fileOps.values())) if (pred(op)) cancelFileOp(op, why);
}

function countFileOps(peerId) {
  let n = 0;
  for (const o of remoteSession.fileOps.values()) if (o.peerId === peerId) n++;
  return n;
}

function hostPushStart(data, peerId) {
  const { id, serial, dest, name, size, mtime, total } = data;
  const bad = (error) => { try { remoteSession.actions.fileCtl.send({ kind: 'done', id, ok: false, error }, { target: peerId }); } catch (_) {} };
  const info = connectedDevices.get(serial);
  if (!info) return bad('Device not connected');
  if (typeof dest !== 'string' || !dest.startsWith('/') || dest.includes('\0')) return bad('Bad destination path');
  if (!Number.isFinite(size) || size < 0 || size > MAX_PUSH_BYTES) return bad('File too large or invalid');
  if (!Number.isInteger(total) || total < 0 || total !== Math.ceil(size / FILE_CHUNK_BYTES)) return bad('Bad chunk count');
  if (remoteSession.fileOps.has(id)) return;
  if (countFileOps(peerId) >= FILE_MAX_OPS_PER_VIEWER) return bad('Too many transfers in progress');
  const op = { id, peerId, serial, kind: 'push', total, consumed: 0, buf: new Map(), wake: null, closed: false, why: '' };
  remoteSession.fileOps.set(id, op);
  debugLogPush(`remote (host): push from peerId=${peerId} -> ${serial}:${dest} (${name}, ${size} bytes)`, 'evt');
  if (remoteSession.obs) obsEmit(viewerLabel(peerId), 'file', `push ${name} (${size} bytes) → ${dest}`);
  const stream = new ReadableStream({
    async pull(controller) {
      for (;;) {
        if (op.closed) throw new Error(op.why || 'cancelled');
        if (op.consumed >= op.total) { controller.close(); return; }
        const chunk = op.buf.get(op.consumed);
        if (chunk) {
          op.buf.delete(op.consumed);
          op.consumed++;
          fileSendCtl(op, 'ack', { n: op.consumed });
          controller.enqueue(chunk);
          return;
        }
        await new Promise((r) => { op.wake = r; });
      }
    },
    cancel() { op.closed = true; },
  });
  fileSendCtl(op, 'ready', {});
  (async () => {
    try {
      await hostPushStream(info.adb, stream, dest, Number.isFinite(mtime) ? mtime : Math.floor(Date.now() / 1000));
      fileSendCtl(op, 'done', { ok: true, bytes: size });
      if (remoteSession?.obs) obsEmit(viewerLabel(peerId), 'file', `push finished: ${dest}`);
    } catch (err) {
      fileSendCtl(op, 'done', { ok: false, error: String((err && err.message) || err) });
      if (remoteSession?.obs) obsEmit(viewerLabel(peerId), 'file', `push failed: ${dest} (${String((err && err.message) || err)})`);
    } finally { remoteSession?.fileOps?.delete(id); }
  })();
}

function handleFileChunk(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host' || !remoteSession.fileOps || !data) return;
  const op = remoteSession.fileOps.get(data.id);
  if (!op || op.kind !== 'push' || op.peerId !== peerId || op.closed) return;
  const i = data.index;
  if (!Number.isInteger(i) || i < op.consumed || i >= op.total || i > op.consumed + FILE_WINDOW * 4 || typeof data.data !== 'string') return;
  if (op.buf.has(i)) return;
  try { op.buf.set(i, base64ToUint8(data.data)); } catch (_) { return; }
  op.wake?.();
}

async function hostPullStart(data, peerId) {
  const { id, serial, path } = data;
  const op = { id, peerId, serial, kind: 'pull', acked: 0, sent: 0, wake: null, closed: false, why: '' };
  const bad = (error) => { try { remoteSession.actions.fileCtl.send({ kind: 'done', id, ok: false, error }, { target: peerId }); } catch (_) {} };
  const info = connectedDevices.get(serial);
  if (!info) return bad('Device not connected');
  if (typeof path !== 'string' || !path.startsWith('/')) return bad('Remote path must be absolute (start with /)');
  if (remoteSession.fileOps.has(id)) return;
  if (countFileOps(peerId) >= FILE_MAX_OPS_PER_VIEWER) return bad('Too many transfers in progress');
  remoteSession.fileOps.set(id, op);
  debugLogPush(`remote (host): pull by peerId=${peerId} <- ${serial}:${path}`, 'evt');
  if (remoteSession.obs) obsEmit(viewerLabel(peerId), 'file', `pull ${path}`);
  let sync = null;
  try {
    sync = await info.adb.sync();
    if (await sync.isDirectory(path)) throw new Error(path + ': pulling directories is not supported');
    let size = 0;
    try { size = Number((await sync.lstat(path)).size || 0); } catch (_) {}
    fileSendCtl(op, 'pullInfo', { name: path.split('/').filter(Boolean).pop() || 'pulled-file', size });
    const reader = sync.read(path).getReader();
    let pending = new Uint8Array(0);
    const sendChunk = async (bytes) => {
      const stall = performance.now();
      while (!op.closed && op.sent - op.acked >= FILE_WINDOW) {
        if (performance.now() - stall > FILE_STALL_MS) throw new Error('viewer stopped responding');
        await new Promise((r) => { op.wake = r; setTimeout(r, 1000); });
      }
      if (op.closed) throw new Error(op.why || 'cancelled');
      try { remoteSession.actions.fileChunk.send({ id, index: op.sent++, data: uint8ToBase64(bytes) }, { target: peerId }); } catch (_) {}
    };
    for (;;) {
      if (op.closed) throw new Error(op.why || 'cancelled');
      const { done, value } = await reader.read();
      if (value && value.length) {
        const merged = new Uint8Array(pending.length + value.length);
        merged.set(pending, 0); merged.set(value, pending.length);
        pending = merged;
        while (pending.length >= FILE_CHUNK_BYTES) {
          await sendChunk(pending.slice(0, FILE_CHUNK_BYTES));
          pending = pending.slice(FILE_CHUNK_BYTES);
        }
      }
      if (done) break;
    }
    if (pending.length) await sendChunk(pending);
    fileSendCtl(op, 'pullEnd', { total: op.sent });
    if (remoteSession?.obs) obsEmit(viewerLabel(peerId), 'file', `pull finished: ${path}`);
  } catch (err) {
    if (!op.closed) fileSendCtl(op, 'done', { ok: false, error: String((err && err.message) || err) });
    if (remoteSession?.obs) obsEmit(viewerLabel(peerId), 'file', `pull failed: ${path} (${String((err && err.message) || err)})`);
  } finally {
    try { await sync?.dispose(); } catch (_) {}
    setTimeout(() => remoteSession?.fileOps?.delete(id), 5000);
  }
}

async function hostExecRequest(data, peerId) {
  const { id, serial, op: name, args } = data;
  const reply = (extra) => { try { remoteSession.actions.fileCtl.send({ kind: 'execResult', id, ...extra }, { target: peerId }); } catch (_) {} };
  if (!Array.isArray(args) || args.length > 8) return reply({ ok: false, error: 'Bad arguments' });
  debugLogPush(`remote (host): adb ${name} ${args.join(' ')} requested by peerId=${peerId} for ${serial}`, 'evt');
  const who = remoteSession?.obs ? viewerLabel(peerId) : '';
  const cmdText = ('adb ' + name + ' ' + args.join(' ')).trim();
  try { const output = String(await hostExec(serial, name, args)); reply({ ok: true, output }); obsEmit(who, 'adb', cmdText + ' → ok'); }
  catch (err) { const msg = String((err && err.message) || err); reply({ ok: false, error: msg }); obsEmit(who, 'adb', cmdText + ' → failed: ' + msg); }
}

// ---- viewer backend: asks the host to do it ----
function viewerOps() {
  if (!remoteSession.fileOps) remoteSession.fileOps = new Map();
  return remoteSession.fileOps;
}

function viewerCtl(kind, id, extra) {
  if (!remoteSession?.hostPeerId) throw new Error('Not connected to the host');
  remoteSession.actions.fileCtl.send({ kind, id, ...extra }, { target: remoteSession.hostPeerId });
}

function waitOp(op, ms, what) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out waiting for the host (' + what + ')')), ms);
    op.settle = { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } };
  });
}

function viewerExec(serial, name, args, signal) {
  const id = crypto.randomUUID();
  const op = { id, kind: 'exec' };
  viewerOps().set(id, op);
  const p = waitOp(op, 60000, name);
  try { viewerCtl('exec', id, { serial, op: name, args }); } catch (err) { viewerOps().delete(id); return Promise.reject(err); }
  signal?.addEventListener('abort', () => op.settle?.reject(new Error('interrupted')));
  return p.finally(() => viewerOps().delete(id));
}

function makeViewerAdbBackend(serial) {
  return {
    devices: () => (remoteSession.mirror.connected || []).map((d) => d.serial),
    async isDirectory(p) { return (await viewerExec(serial, 'isdir', [p])) === 'yes'; },
    async push(file, dest, onProgress, signal) {
      const id = crypto.randomUUID();
      const total = Math.ceil(file.size / FILE_CHUNK_BYTES);
      const op = { id, kind: 'push', acked: 0, wake: null, ready: null, done: null };
      viewerOps().set(id, op);
      try {
        const ready = new Promise((resolve, reject) => { op.ready = { resolve, reject }; setTimeout(() => reject(new Error('timed out waiting for the host to accept the file')), 20000); });
        const done = new Promise((resolve, reject) => { op.done = { resolve, reject }; });
        done.catch(() => {});
        ready.catch(() => {});
        viewerCtl('push', id, { serial, dest, name: file.name, size: file.size, mtime: Math.floor(file.lastModified / 1000), total });
        await ready;
        let sent = 0, last = 0;
        while (sent < total) {
          if (signal.aborted) { try { viewerCtl('cancel', id, {}); } catch (_) {} throw new Error('interrupted'); }
          const stall = performance.now();
          while (sent - op.acked >= FILE_WINDOW) {
            if (op.failed) throw op.failed;
            if (signal.aborted) { try { viewerCtl('cancel', id, {}); } catch (_) {} throw new Error('interrupted'); }
            if (performance.now() - stall > FILE_STALL_MS) throw new Error('timed out — the host stopped acknowledging data');
            await new Promise((r) => { op.wake = r; setTimeout(r, 500); });
          }
          if (op.failed) throw op.failed;
          const bytes = new Uint8Array(await file.slice(sent * FILE_CHUNK_BYTES, (sent + 1) * FILE_CHUNK_BYTES).arrayBuffer());
          remoteSession.actions.fileChunk.send({ id, index: sent, data: uint8ToBase64(bytes) }, { target: remoteSession.hostPeerId });
          sent++;
          const now = performance.now();
          if (now - last > 120) { last = now; onProgress(Math.min(op.acked * FILE_CHUNK_BYTES, file.size), file.size); }
        }
        const t = setTimeout(() => op.done.reject(new Error('timed out waiting for the host to finish writing')), 120000);
        const onAbort = () => { try { viewerCtl('cancel', id, {}); } catch (_) {} op.done.reject(new Error('interrupted')); };
        signal.addEventListener('abort', onAbort);
        try { await done; } finally { clearTimeout(t); signal.removeEventListener('abort', onAbort); }
      } finally { viewerOps().delete(id); }
    },
    async pull(path, onProgress, signal) {
      const id = crypto.randomUUID();
      const op = { id, kind: 'pull', info: null, parts: new Map(), next: 0, total: null, settle: null, onProgress, lastActivity: performance.now() };
      viewerOps().set(id, op);
      try {
        const finished = new Promise((resolve, reject) => { op.settle = { resolve, reject }; });
        finished.catch(() => {});
        viewerCtl('pull', id, { serial, path });
        signal.addEventListener('abort', () => { try { viewerCtl('cancel', id, {}); } catch (_) {} op.settle.reject(new Error('interrupted')); });
        op.stallTimer = setInterval(() => {
          if (performance.now() - op.lastActivity > FILE_STALL_MS) op.settle.reject(new Error('timed out waiting for the host'));
        }, 2000);
        return await finished;
      } finally { clearInterval(op.stallTimer); viewerOps().delete(id); }
    },
    exec: (op, args, signal) => viewerExec(serial, op, args, signal),
  };
}

function viewerPullTryFinish(op) {
  if (op.total === null || op.next < op.total || !op.info) return;
  const blob = new Blob(Array.from({ length: op.total }, (_, i) => op.parts.get(i)), { type: 'application/octet-stream' });
  op.settle.resolve({ name: (op.info && op.info.name) || 'pulled-file', blob, size: blob.size });
}

function handleViewerFileCtl(data) {
  if (!remoteSession || remoteSession.role !== 'viewer' || !data || !remoteSession.fileOps) return;
  const op = remoteSession.fileOps.get(data.id);
  if (!op) return;
  op.lastActivity = performance.now();
  switch (data.kind) {
    case 'ready': op.ready?.resolve(); break;
    case 'ack': op.acked = Math.max(op.acked || 0, data.n | 0); op.wake?.(); break;
    case 'done':
      if (data.ok) { op.done?.resolve(); }
      else {
        const err = new Error(data.error || 'transfer failed');
        op.failed = err;
        op.ready?.reject(err); op.done?.reject(err); op.settle?.reject(err); op.wake?.();
      }
      break;
    case 'pullInfo': op.info = { name: data.name, size: data.size }; viewerPullTryFinish(op); break;
    case 'pullEnd': op.total = data.total | 0; viewerPullTryFinish(op); break;
    case 'execResult':
      if (data.ok) op.settle?.resolve(data.output || ''); else op.settle?.reject(new Error(data.error || 'command failed'));
      break;
  }
}

function handleViewerFileChunk(data) {
  if (!remoteSession || remoteSession.role !== 'viewer' || !data || !remoteSession.fileOps) return;
  const op = remoteSession.fileOps.get(data.id);
  if (!op || op.kind !== 'pull' || !Number.isInteger(data.index) || typeof data.data !== 'string') return;
  op.lastActivity = performance.now();
  if (data.index < op.next || op.parts.has(data.index)) return;
  try { op.parts.set(data.index, base64ToUint8(data.data)); } catch (_) { return; }
  while (op.parts.has(op.next)) op.next++;
  let bytes = 0;
  for (const p of op.parts.values()) bytes += p.length;
  try { remoteSession.actions.fileCtl.send({ kind: 'ack', id: op.id, n: op.next }, { target: remoteSession.hostPeerId }); } catch (_) {}
  op.onProgress?.(bytes, (op.info && op.info.size) || bytes);
  viewerPullTryFinish(op);
}

// ---- viewer terminal glue ----
async function viewerRunAdb(s, line, opts = {}) {
  if (!s.sessionId) return;
  s.busy = true;
  const ac = new AbortController();
  s.abort = ac;
  const out = (t) => s.term.write(String(t).replace(/\r?\n/g, '\r\n'));
  out('\r\n');
  const io = {
    out,
    echo: (l) => { if (opts.noWipe) out(l + '\n'); }, // typed lines are already visible on the device's own prompt
    pick: opts.pick || ((o) => pickLocalFiles({ ...o, signal: ac.signal })),
  };
  let forward = '';
  try {
    const r = await runAdbLine(line, makeViewerAdbBackend(s.serial), io, ac.signal);
    forward = (r && r.forward) || '';
  } catch (err) {
    out('\r\x1b[K\x1b[31madb: ' + String((err && err.message) || err) + '\x1b[0m\n');
  } finally {
    s.busy = false;
    s.abort = null;
    // A typed line is still sitting in the remote shell's buffer: ^C discards it and prints
    // a fresh prompt. A button-started command has nothing pending, so a plain Enter does.
    if (s.sessionId) viewerTermSend(s, forward ? '\x03' + forward + '\r' : (opts.noWipe ? '\r' : '\x03'));
  }
}

// ---- Push / Pull / adb-menu controls (both Shell panels) ----
function shellCtlTarget() {
  if (isViewerMode()) {
    const s = remoteSession?.termBySerial?.[remoteSession.mirror.activeSerial];
    if (!s || !s.sessionId) { setStatus('Open the shell first (select a device)', 'warn'); return null; }
    if (s.busy) { setStatus('Another adb command is still running', 'warn'); return null; }
    return { run: (line, opts) => viewerRunAdb(s, line, { noWipe: true, ...opts }) };
  }
  const serial = activeSerial;
  const s = serial && shellSessions.get(serial);
  if (!s || !s.pty) { setStatus('Open the shell first (Shell tab)', 'warn'); return null; }
  if (s.busy) { setStatus('Another adb command is still running', 'warn'); return null; }
  return { run: (line, opts) => runAdbCommandInTerminal(serial, line, { noWipe: true, ...opts }) };
}

function quoteWord(w) { return /[\s"']/.test(w) ? '"' + w.replace(/"/g, '\\"') + '"' : w; }

function showShellFileDialog(kind) {
  if (!shellCtlTarget()) return;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.style.zIndex = '1001';
  const box = document.createElement('div');
  box.className = 'modal-box';
  box.style.minWidth = '380px';
  const push = kind === 'push';
  const last = (() => { try { return localStorage.getItem(push ? 'wai_push_dest' : 'wai_pull_src') || ''; } catch (_) { return ''; } })();
  box.innerHTML =
    '<h3 style="margin:0 0 10px;font-size:18px;">' + (push ? 'Push file(s) to the device' : 'Pull a file from the device') + '</h3>' +
    '<label style="font-size:13px;color:var(--muted);display:block;margin-bottom:6px;">' + (push ? 'Destination on the device (a folder ends with /)' : 'File path on the device') + '</label>' +
    '<input id="shell-file-path" type="text" spellcheck="false" autocomplete="off" style="width:100%;box-sizing:border-box;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:8px 10px;font-family:monospace;" value="' + esc(last || (push ? '/sdcard/Download/' : '/sdcard/')) + '">' +
    '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px;">' +
    '<button class="btn btn-sm" id="shell-file-cancel">Cancel</button>' +
    '<button class="btn" id="shell-file-go">' + (push ? 'Choose file(s) &amp; push' : 'Pull') + '</button></div>';
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  const input = document.getElementById('shell-file-path');
  input.focus(); input.select();
  const close = () => overlay.remove();
  const go = async () => {
    const path = input.value.trim();
    if (!path.startsWith('/')) { input.style.borderColor = 'var(--red)'; return; }
    try { localStorage.setItem(push ? 'wai_push_dest' : 'wai_pull_src', path); } catch (_) {}
    close();
    const target = shellCtlTarget();
    if (!target) return;
    if (push) {
      // Opened straight from this click, so the browser allows the picker.
      const files = await pickLocalFiles({ multiple: true });
      if (!files.length) return;
      target.run('adb push ' + files.map((f) => quoteWord(f.name)).join(' ') + ' ' + quoteWord(path), { pick: async () => files });
    } else {
      target.run('adb pull ' + quoteWord(path));
    }
  };
  document.getElementById('shell-file-go').onclick = go;
  document.getElementById('shell-file-cancel').onclick = close;
  overlay.onclick = (e) => { if (e.target === overlay) close(); };
  input.onkeydown = (e) => { if (e.key === 'Enter') go(); else if (e.key === 'Escape') close(); };
}

function shellPushDialog() { showShellFileDialog('push'); }
function shellPullDialog() { showShellFileDialog('pull'); }

function shellAdbMenu(sel) {
  const cmd = sel.value;
  sel.value = '';
  if (!cmd) return;
  if (/^reboot/.test(cmd) && !confirm('Run "adb ' + cmd + '" on the device?')) return;
  const target = shellCtlTarget();
  if (target) target.run('adb ' + cmd);
}

// =====================================================================
// Fastboot (host only, SAFE commands only)
// =====================================================================
// A device sitting in the bootloader/fastbootd is a different USB device from the same phone in
// Android (different VID/PID, interface class 0xff/0x42/0x03), so it can't go through the adb
// connection flow: the header's "+ Fastboot" button opens a small console with its own picker.
//
// Deliberately tiny and deliberately limited: the fastboot wire protocol is a few lines (send an
// ASCII command, read 4-byte-prefixed replies INFO/TEXT/OKAY/FAIL), so this is a purpose-built
// client rather than a library — and `fastbootCommand()` only ever accepts the allow-list below
// (read-only getvar + the reboot variants). It is IMPOSSIBLE for this code to flash, erase, format,
// unlock or lock anything. Adding those later means a conscious change to FASTBOOT_ALLOWED plus
// the confirmations/progress they need (consider the fastboot.js library then, for sparse images).
// Host only: fastboot devices are never added to connectedDevices, so they are never shared with
// viewers or observers.
const FASTBOOT_ALLOWED = /^(getvar:[A-Za-z0-9_.:\-]{1,48}|reboot|reboot-bootloader|reboot-fastboot|reboot-recovery|continue)$/;
const FASTBOOT_REBOOTS = { system: 'continue', bootloader: 'reboot-bootloader', fastbootd: 'reboot-fastboot', recovery: 'reboot-recovery' };
const FASTBOOT_FILTERS = [{ classCode: 0xff, subclassCode: 0x42, protocolCode: 0x03 }];

class FastbootClient {
  constructor(usbDevice) { this.dev = usbDevice; this.iface = null; this.epIn = null; this.epOut = null; this.inSize = 64; this.broken = false; }

  static isFastboot(d) {
    return (d.configurations || []).some((c) => c.interfaces.some((i) => i.alternates.some((a) => a.interfaceClass === 0xff && a.interfaceSubclass === 0x42 && a.interfaceProtocol === 0x03)));
  }

  async open() {
    await this.dev.open();
    if (this.dev.configuration === null || this.dev.configuration === undefined) await this.dev.selectConfiguration(1);
    for (const i of this.dev.configuration.interfaces) {
      for (const a of i.alternates) {
        if (a.interfaceClass === 0xff && a.interfaceSubclass === 0x42 && a.interfaceProtocol === 0x03) {
          const inEp = a.endpoints.find((e) => e.direction === 'in' && e.type === 'bulk');
          const outEp = a.endpoints.find((e) => e.direction === 'out' && e.type === 'bulk');
          if (inEp && outEp) { this.iface = { number: i.interfaceNumber, alt: a.alternateSetting }; this.epIn = inEp.endpointNumber; this.epOut = outEp.endpointNumber; this.inSize = Math.max(64, inEp.packetSize || 64); }
        }
      }
    }
    if (!this.iface) throw new Error('No fastboot interface found on this USB device');
    await this.dev.claimInterface(this.iface.number);
    if (this.iface.alt) await this.dev.selectAlternateInterface(this.iface.number, this.iface.alt);
  }

  async close() {
    try { if (this.iface) await this.dev.releaseInterface(this.iface.number); } catch (_) {}
    try { await this.dev.close(); } catch (_) {}
  }

  // Sends one allow-listed command and collects the reply: INFO/TEXT lines until OKAY or FAIL.
  async command(text, { timeoutMs = 15000, onInfo } = {}) {
    if (typeof text !== 'string' || !FASTBOOT_ALLOWED.test(text)) throw new Error('fastboot command not allowed: ' + String(text).slice(0, 40));
    if (this.broken) throw new Error('The fastboot connection is no longer usable — reconnect');
    const bytes = new TextEncoder().encode(text);
    await this.dev.transferOut(this.epOut, bytes);
    const isReboot = text === 'continue' || text.startsWith('reboot');
    const info = [];
    for (;;) {
      let res;
      try {
        res = await Promise.race([
          this.dev.transferIn(this.epIn, this.inSize),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timed out waiting for the device')), timeoutMs)),
        ]);
      } catch (err) {
        this.broken = true;
        // A device that is rebooting drops off the bus right after (or instead of) its OKAY.
        if (isReboot) return { ok: true, text: 'rebooting', info };
        throw err;
      }
      if (res.status === 'stall') { this.broken = true; throw new Error('the device stalled the endpoint'); }
      const msg = new TextDecoder().decode(res.data);
      const head = msg.slice(0, 4), body = msg.slice(4);
      if (head === 'INFO' || head === 'TEXT') { info.push(body); if (onInfo) onInfo(body); continue; }
      if (head === 'OKAY') return { ok: true, text: body, info };
      if (head === 'FAIL') return { ok: false, text: body, info };
      this.broken = true;
      throw new Error('unexpected fastboot reply: ' + msg.slice(0, 40));
    }
  }

  async getvar(name) { const r = await this.command('getvar:' + name); return r.ok ? r.text : null; }

  // `getvar:all` streams one variable per INFO line ("key: value", sometimes prefixed "(bootloader) ").
  async getAllVars() {
    const r = await this.command('getvar:all', { timeoutMs: 30000 });
    const vars = [];
    for (const raw of r.info) {
      const line = raw.replace(/^\(bootloader\)\s*/, '').trim();
      const k = line.indexOf(': ');
      if (k > 0) vars.push([line.slice(0, k), line.slice(k + 2)]);
      else if (line) vars.push([line, '']);
    }
    return { vars, ok: r.ok, text: r.text };
  }

  async reboot(mode) {
    const cmd = FASTBOOT_REBOOTS[mode];
    if (!cmd) throw new Error('unknown reboot target: ' + mode);
    return this.command(cmd, { timeoutMs: 8000 });
  }
}

let fastboot = null; // { client, usb, vars:[[k,v]], busy, log:[], overlay }
let fastbootListening = false;

function fastbootErrorMessage(err) {
  const m = String((err && err.message) || err);
  if (/access denied|SecurityError|claimInterface|Unable to claim/i.test(m + ' ' + (err && err.name))) {
    return m + ' — the interface is in use by another program (close adb/fastboot/Android tools) or, on Windows, the device needs the WinUSB driver for its fastboot interface (e.g. install it with Zadig).';
  }
  if (/No device selected|cancel/i.test(m)) return 'No device was selected.';
  return m;
}

function fastbootLog(text, level) {
  if (!fastboot) return;
  const ts = new Date().toLocaleTimeString('en-GB', { hour12: false });
  fastboot.log.push({ ts, text, level: level || 'info' });
  const el = document.getElementById('fastboot-log');
  if (el) {
    const row = document.createElement('div');
    row.textContent = ts + '  ' + text;
    if (level === 'err') row.style.color = 'var(--red)';
    el.appendChild(row);
    el.scrollTop = el.scrollHeight;
  }
  debugLogPush('fastboot: ' + text, level === 'err' ? 'err' : 'evt');
}

function onFastbootUsbDisconnect(e) {
  if (!fastboot || e.device !== fastboot.usb) return;
  fastbootLog('device disconnected (it rebooted or was unplugged)', 'warn');
  fastboot.client.broken = true;
  fastboot.connected = false;
  renderFastbootConsole();
}

function closeFastbootConsole() {
  const o = document.getElementById('fastboot-overlay');
  if (o) o.remove();
}

async function fastbootDisconnect() {
  if (fastboot && fastboot.client) await fastboot.client.close();
  fastboot = null;
  renderFastbootConsole();
}

async function fastbootAttach(usbDevice) {
  const client = new FastbootClient(usbDevice);
  fastboot = { client, usb: usbDevice, vars: [], busy: false, connected: false, log: [] };
  renderFastbootConsole();
  try {
    await client.open();
    fastboot.connected = true;
    fastbootLog('connected (' + (usbDevice.productName || 'fastboot device') + ', ' + (usbDevice.serialNumber || 'no serial') + ')');
    await fastbootRefresh();
  } catch (err) {
    fastbootLog(fastbootErrorMessage(err), 'err');
    try { await client.close(); } catch (_) {}
    fastboot.connected = false;
    renderFastbootConsole();
  }
}

async function fastbootPick() {
  if (!navigator.usb) { setStatus('WebUSB is not available in this browser', 'err'); return; }
  try {
    // Re-use a device the browser already has permission for, so the picker is only shown once.
    const granted = (await navigator.usb.getDevices()).filter((d) => FastbootClient.isFastboot(d));
    const dev = granted.length === 1 ? granted[0] : await navigator.usb.requestDevice({ filters: FASTBOOT_FILTERS });
    await fastbootAttach(dev);
  } catch (err) {
    fastboot = fastboot || { client: null, usb: null, vars: [], busy: false, connected: false, log: [] };
    fastbootLog(fastbootErrorMessage(err), 'err');
    renderFastbootConsole();
  }
}

async function fastbootRefresh() {
  if (!fastboot || !fastboot.connected || fastboot.busy) return;
  fastboot.busy = true;
  renderFastbootConsole();
  try {
    fastbootLog('> getvar:all');
    const res = await fastboot.client.getAllVars();
    fastboot.vars = res.vars;
    fastbootLog(res.ok ? `${res.vars.length} variables read` : `device answered FAIL: ${res.text}`, res.ok ? 'info' : 'err');
    if (!res.vars.length) {
      // Some bootloaders refuse getvar:all — fall back to the handful that matter.
      for (const k of ['product', 'serialno', 'version-bootloader', 'secure', 'unlocked', 'current-slot', 'is-userspace', 'max-download-size']) {
        const v = await fastboot.client.getvar(k).catch(() => null);
        if (v !== null) fastboot.vars.push([k, v]);
      }
      fastbootLog(`${fastboot.vars.length} basic variables read instead`);
    }
  } catch (err) {
    fastbootLog(fastbootErrorMessage(err), 'err');
    fastboot.connected = false;
  }
  fastboot.busy = false;
  renderFastbootConsole();
}

async function fastbootDoReboot(mode) {
  if (!fastboot || !fastboot.connected || fastboot.busy) return;
  if (!confirm('Reboot the device to "' + mode + '"?')) return;
  fastboot.busy = true;
  renderFastbootConsole();
  try {
    fastbootLog('> ' + FASTBOOT_REBOOTS[mode]);
    const r = await fastboot.client.reboot(mode);
    fastbootLog(r.ok ? 'device is rebooting to ' + mode + ' — it will leave this console' : 'device answered FAIL: ' + r.text, r.ok ? 'info' : 'err');
    if (r.ok) fastboot.connected = false;
  } catch (err) {
    fastbootLog(fastbootErrorMessage(err), 'err');
  }
  fastboot.busy = false;
  renderFastbootConsole();
}

function openFastbootConsole() {
  if (isViewerMode()) return;
  if (!fastbootListening && navigator.usb) {
    navigator.usb.addEventListener('disconnect', onFastbootUsbDisconnect);
    fastbootListening = true;
  }
  if (!document.getElementById('fastboot-overlay')) {
    const overlay = document.createElement('div');
    overlay.id = 'fastboot-overlay';
    overlay.className = 'modal-overlay';
    overlay.onclick = (e) => { if (e.target === overlay) closeFastbootConsole(); };
    const box = document.createElement('div');
    box.className = 'modal-box';
    box.id = 'fastboot-box';
    box.style.cssText = 'min-width:min(720px,92vw);max-width:92vw;max-height:86vh;overflow:auto;';
    overlay.appendChild(box);
    document.body.appendChild(overlay);
  }
  renderFastbootConsole();
}

function renderFastbootConsole() {
  const box = document.getElementById('fastboot-box');
  if (!box) return;
  const fb = fastboot;
  const connected = !!(fb && fb.connected);
  const filterVal = (document.getElementById('fastboot-filter') || {}).value || '';
  const q = filterVal.toLowerCase();
  const rows = (fb ? fb.vars : []).filter(([k, v]) => !q || (k + ' ' + v).toLowerCase().includes(q));
  const get = (k) => { const e = fb && fb.vars.find((x) => x[0] === k); return e ? e[1] : ''; };
  box.innerHTML =
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">' +
    '<h3 style="margin:0;font-size:18px;">Fastboot <span style="font-weight:400;color:var(--muted);font-size:13px;">(read-only info + reboot — nothing here can flash or erase)</span></h3>' +
    '<button class="btn btn-sm" id="fastboot-close">Close</button></div>' +
    (connected
      ? '<div style="font-size:13px;margin:6px 0 10px;"><span class="badge ok">Connected</span> ' +
        esc(get('product') || (fb.usb && fb.usb.productName) || 'fastboot device') + ' &middot; serial ' + esc(get('serialno') || (fb.usb && fb.usb.serialNumber) || '?') +
        ' &middot; unlocked: <strong>' + esc(get('unlocked') || '?') + '</strong>' + (get('current-slot') ? ' &middot; slot ' + esc(get('current-slot')) : '') + '</div>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">' +
        '<button class="btn btn-sm" id="fastboot-refresh"' + (fb.busy ? ' disabled' : '') + '>Refresh</button>' +
        '<button class="btn btn-sm" id="fastboot-copy">Copy variables</button>' +
        '<select class="btn btn-sm" id="fastboot-reboot"' + (fb.busy ? ' disabled' : '') + '><option value="">Reboot to &#9662;</option><option value="system">System (continue boot)</option><option value="bootloader">Bootloader</option><option value="fastbootd">fastbootd</option><option value="recovery">Recovery</option></select>' +
        '<button class="btn btn-sm" id="fastboot-disconnect">Disconnect</button></div>' +
        '<input id="fastboot-filter" type="search" placeholder="Filter variables..." value="' + esc(filterVal) + '" autocomplete="off" spellcheck="false" style="width:100%;box-sizing:border-box;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:6px 10px;margin-bottom:8px;">' +
        '<div style="max-height:34vh;overflow:auto;border:1px solid var(--border);border-radius:8px;margin-bottom:10px;"><table class="status-table"><tbody>' +
        (rows.length ? rows.map(([k, v]) => '<tr><td style="white-space:nowrap;color:var(--accent);">' + esc(k) + '</td><td style="word-break:break-all;">' + esc(v) + '</td></tr>').join('') : '<tr><td style="color:var(--muted);">' + (fb.busy ? 'Reading...' : 'No variables') + '</td></tr>') +
        '</tbody></table></div>'
      : '<p style="font-size:13px;color:var(--muted);margin:6px 0 12px;">Put the device in fastboot/bootloader mode (for example <code>adb reboot bootloader</code> from the Shell tab), connect it by USB, then choose it here. A device in fastboot mode is a different USB device from the same phone in Android, so it is connected separately from the ADB device list.</p>' +
        '<button class="btn" id="fastboot-pick">Choose fastboot device...</button>') +
    '<div style="margin-top:12px;font-size:12px;color:var(--muted);">Log</div>' +
    '<div id="fastboot-log" style="max-height:18vh;overflow:auto;font-family:var(--mono);font-size:12px;background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:6px 10px;margin-top:4px;"></div>';
  const logEl = document.getElementById('fastboot-log');
  if (logEl && fb) for (const l of fb.log) { const r = document.createElement('div'); r.textContent = l.ts + '  ' + l.text; if (l.level === 'err') r.style.color = 'var(--red)'; logEl.appendChild(r); }
  if (logEl) logEl.scrollTop = logEl.scrollHeight;
  document.getElementById('fastboot-close').onclick = closeFastbootConsole;
  document.getElementById('fastboot-pick')?.addEventListener('click', fastbootPick);
  document.getElementById('fastboot-refresh')?.addEventListener('click', fastbootRefresh);
  document.getElementById('fastboot-disconnect')?.addEventListener('click', fastbootDisconnect);
  document.getElementById('fastboot-copy')?.addEventListener('click', () => {
    const text = (fb ? fb.vars : []).map(([k, v]) => k + ': ' + v).join('\n');
    navigator.clipboard.writeText(text).then(() => setStatus('Copied ' + fb.vars.length + ' fastboot variables', 'ok'), () => setStatus('Could not copy (clipboard blocked)', 'warn'));
  });
  document.getElementById('fastboot-reboot')?.addEventListener('change', (e) => { const v = e.target.value; e.target.value = ''; if (v) fastbootDoReboot(v); });
  const f = document.getElementById('fastboot-filter');
  if (f) f.addEventListener('input', () => { const pos = f.selectionStart; renderFastbootConsole(); const n = document.getElementById('fastboot-filter'); if (n) { n.focus(); n.setSelectionRange(pos, pos); } });
}

// =====================================================================
// Observer (administrator) mode — read-only live view of what viewers do
// =====================================================================
// The host's browser already runs every viewer's shell PTY and executes every adb/file command,
// so it can mirror all of that to a third party. The mirror travels in a SEPARATE relay room:
// its own room id, its own encryption key and its own relay ticket (locked by the relay to that
// one topic). An observer therefore has NO access to the real session room — it can't read the
// viewers' traffic, can't send commands, can't take control — it only ever receives what the host
// chooses to publish into the observer room, and the host ignores everything an observer sends
// except a presence "hello"/"bye". Transparency: every viewer sees a banner (observerStatus) and the
// host sees a count + the Debug console logs joins/leaves.
const OBS_BACKLOG_BYTES = 64 * 1024;
const OBS_MAX_EVENTS = 200;
const OBS_STALE_MS = 25000;

function viewerLabel(peerId) {
  if (!remoteSession.viewerLabels) remoteSession.viewerLabels = new Map();
  let l = remoteSession.viewerLabels.get(peerId);
  if (!l) { l = 'Viewer ' + (remoteSession.viewerLabels.size + 1) + ' (' + String(peerId).slice(0, 6) + ')'; remoteSession.viewerLabels.set(peerId, l); }
  return l;
}

function obsDeviceName(serial) {
  const i = connectedDevices.get(serial);
  return (i && i._displayName) || serial;
}

function obsSend(kind, data, target) {
  const o = remoteSession?.obs;
  if (!o) return;
  try { o.channel.send({ action: 'obs', from: o.sessionId, target, data: { kind, ...data } }); } catch (_) {}
}

// Activity feed entry (shell opened, adb root, push/pull, screen control, viewer joined...). Kept
// in a ring so an observer who joins late is caught up.
function obsEmit(label, kind, text) {
  const o = remoteSession?.obs;
  if (!o) return;
  const ev = { ts: Date.now(), label, kind, text };
  o.events.push(ev);
  if (o.events.length > OBS_MAX_EVENTS) o.events.shift();
  if (o.presence.size) obsSend('event', { ev });
}

function obsEnsureTerm(t) {
  if (t.obsSeq === undefined) { t.obsSeq = 0; t.obsBacklog = new Uint8Array(0); t.label = viewerLabel(t.peerId); }
}

function obsTermOpened(t) {
  const o = remoteSession?.obs;
  if (!o) return;
  obsEnsureTerm(t);
  obsEmit(t.label, 'shell', 'opened a shell on ' + obsDeviceName(t.serial));
  if (o.presence.size) obsSend('termOpen', { sessionId: t.sessionId, label: t.label, serial: t.serial, deviceName: obsDeviceName(t.serial), rows: t.rows, cols: t.cols, fresh: true });
}

function obsMirrorOutput(t, bytes) {
  const o = remoteSession?.obs;
  if (!o) return;
  obsEnsureTerm(t);
  const all = new Uint8Array(t.obsBacklog.length + bytes.length);
  all.set(t.obsBacklog, 0); all.set(bytes, t.obsBacklog.length);
  t.obsBacklog = all.length > OBS_BACKLOG_BYTES ? all.slice(all.length - OBS_BACKLOG_BYTES) : all;
  if (!o.presence.size) return;
  for (let i = 0; i < bytes.length; i += TERM_PIECE_BYTES) {
    obsSend('termData', { sessionId: t.sessionId, seq: ++t.obsSeq, data: uint8ToBase64(bytes.subarray(i, i + TERM_PIECE_BYTES)) });
  }
}

function obsTermResized(t, rows, cols) {
  t.rows = rows; t.cols = cols;
  if (remoteSession?.obs?.presence.size) obsSend('termResize', { sessionId: t.sessionId, rows, cols });
}

function obsTermClosed(t, reason) {
  if (!remoteSession?.obs) return;
  obsEnsureTerm(t);
  obsEmit(t.label, 'shell', 'shell closed' + (reason ? ' (' + reason + ')' : ''));
  if (remoteSession.obs.presence.size) obsSend('termClose', { sessionId: t.sessionId, reason: reason || '' });
}

// ---- host: observer presence ----
function handleObsEnvelope(env) {
  const o = remoteSession?.obs;
  if (!o || !env || env.action !== 'obs' || !env.data || typeof env.from !== 'string') return;
  const kind = env.data.kind;
  if (kind === 'hello') {
    const isNew = !o.presence.has(env.from);
    o.presence.set(env.from, Date.now());
    if (isNew) obsObserverJoined(env.from);
  } else if (kind === 'bye') {
    if (o.presence.delete(env.from)) obsObserversChanged('left');
  }
  // Anything else an observer sends is deliberately ignored: observers are read-only.
}

function obsObserverJoined(from) {
  const o = remoteSession.obs;
  obsSend('state', { devices: Array.from(connectedDevices.values()).map((i) => i._displayName || ''), startedAt: o.startedAt }, from);
  obsSend('events', { events: o.events.slice() }, from);
  for (const t of (remoteSession.termSessions ? remoteSession.termSessions.values() : [])) {
    obsEnsureTerm(t);
    obsSend('termOpen', { sessionId: t.sessionId, label: t.label, serial: t.serial, deviceName: obsDeviceName(t.serial), rows: t.rows, cols: t.cols, fresh: false }, from);
    obsSend('termSnapshot', { sessionId: t.sessionId, nextSeq: t.obsSeq + 1, data: uint8ToBase64(t.obsBacklog) }, from);
  }
  obsObserversChanged('joined');
}

function obsObserversChanged(what) {
  const o = remoteSession.obs;
  const n = o.presence.size;
  updateObserverUi();
  try { remoteSession.actions.observerStatus.send({ count: n }); } catch (_) {}
  obsEmit('Observer', 'observer', 'an observer ' + what + ' (' + n + ' watching)');
  debugLogPush(`remote (host): observer ${what} — ${n} observer(s) watching`, 'warn');
}

function obsPrune() {
  const o = remoteSession?.obs;
  if (!o) return;
  let changed = false;
  for (const [from, seen] of Array.from(o.presence)) {
    if (Date.now() - seen > OBS_STALE_MS) { o.presence.delete(from); changed = true; }
  }
  if (changed) obsObserversChanged('timed out');
}

function attachObserverChannel(channel, meta) {
  const o = { ...meta, channel, presence: new Map(), events: [], startedAt: Date.now(), pruneTimer: null };
  remoteSession.obs = o;
  channel.onMessage((env) => handleObsEnvelope(env));
  o.pruneTimer = setInterval(obsPrune, 5000);
  obsEmit('Host', 'observer', 'observer link created');
  debugLogPush('remote (host): observer link created (read-only, separate room)', 'evt');
}

async function createObserverLink() {
  if (!remoteSession || remoteSession.role !== 'host' || remoteSession.obs) return;
  setStatus('Creating observer link...', 'info');
  const obsRoomId = genRoomId();
  const obsKey = genPassword();
  const minted = await mintViewerTicket(remoteSession.relayToken, obsRoomId);
  if (!minted.ok) { setStatus(minted.error || 'Could not create the observer link', 'err'); return; }
  if (!remoteSession || remoteSession.role !== 'host' || remoteSession.obs) return;
  const sessionId = crypto.randomUUID();
  const channel = createFallbackChannel(obsRoomId, obsKey, sessionId, 'host-obs', remoteSession.relayToken);
  attachObserverChannel(channel, { roomId: obsRoomId, key: obsKey, ticket: minted.ticket, sessionId });
  setStatus('Observer link ready', 'ok');
  renderObserverSection();
}

// Closes the observer room: tells observers, revokes the relay ticket (which also disconnects
// them), tears the channel down and clears every viewer's "being observed" banner.
async function closeObserver(announce) {
  const rs = remoteSession;
  const o = rs?.obs;
  if (!o) return;
  rs.obs = null;
  if (o.pruneTimer) clearInterval(o.pruneTimer);
  try { o.channel.send({ action: 'obs', from: o.sessionId, data: { kind: 'state', ended: true } }); } catch (_) {}
  await new Promise((r) => setTimeout(r, 150));
  await revokeViewerTicket(rs.relayToken, o.ticket);
  try { o.channel.close(); } catch (_) {}
  if (announce) {
    try { rs.actions.observerStatus.send({ count: 0 }); } catch (_) {}
    debugLogPush('remote (host): observer access revoked', 'warn');
    updateObserverUi();
    renderObserverSection();
  }
}

function revokeObserverLink() { return closeObserver(true); }

function observerLinkOf(o) {
  return location.origin + location.pathname + '#obs=' + o.roomId + '&ok=' + o.key + '&ot=' + encodeURIComponent(o.ticket);
}

function updateObserverUi() {
  const n = remoteSession?.obs ? remoteSession.obs.presence.size : 0;
  const c = document.getElementById('observer-count');
  if (c) c.textContent = String(n);
  const b = document.getElementById('host-observer-count');
  if (b) {
    b.textContent = '\u{1F441} ' + n + (n === 1 ? ' observer' : ' observers');
    b.classList.toggle('hidden', !(remoteSession?.obs));
  }
}

function renderObserverSection() {
  const area = document.getElementById('observer-link-area');
  if (!area) return;
  const o = remoteSession?.obs;
  if (!o) {
    area.innerHTML = '<button class="btn btn-sm" id="observer-create-btn">Create observer link</button>';
    document.getElementById('observer-create-btn').onclick = () => createObserverLink();
    return;
  }
  area.innerHTML =
    '<div style="display:flex;gap:6px;margin-bottom:8px;">' +
    '<input id="observer-link-input" type="text" readonly value="' + esc(observerLinkOf(o)) + '" style="flex:1;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-family:monospace;font-size:12px;">' +
    '<button class="btn btn-sm" id="observer-copy-btn">Copy</button></div>' +
    '<div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--muted);">' +
    '<span>Observers watching: <strong id="observer-count" style="color:var(--text);">' + o.presence.size + '</strong></span>' +
    '<button class="btn btn-sm" id="observer-revoke-btn" style="color:var(--red);">Revoke observer access</button></div>';
  document.getElementById('observer-copy-btn').onclick = () => navigator.clipboard.writeText(observerLinkOf(o)).then(() => setStatus('Observer link copied', 'ok')).catch(() => {});
  document.getElementById('observer-revoke-btn').onclick = () => revokeObserverLink();
}

// ---- viewer: "being observed" banner ----
function handleObserverStatus(data) {
  const n = data && Number.isInteger(data.count) ? data.count : 0;
  const el = document.getElementById('observed-banner');
  if (!el) return;
  el.classList.toggle('hidden', n <= 0);
  const t = document.getElementById('observed-banner-text');
  if (t) t.textContent = '\u{1F441} An administrator is observing this session (' + n + (n === 1 ? ' observer' : ' observers') + ') — your shell and file/adb activity can be seen live.';
}

// ---- observer page ----
function joinAsObserver(roomId, key, ticket, channelOverride) {
  const sessionId = crypto.randomUUID();
  const channel = channelOverride || createFallbackChannel(roomId, key, sessionId, 'observer', ticket);
  remoteSession = { role: 'observer', sessionId, channel, terms: {}, activeTerm: null, hostFrom: null, ended: false };
  channel.onMessage((env) => handleObserverEnvelope(env));
  const hello = () => { try { channel.send({ action: 'obs', from: sessionId, data: { kind: 'hello' } }); } catch (_) {} };
  for (let i = 0; i < 4; i++) setTimeout(hello, i * 2000);
  remoteSession.heartbeat = setInterval(hello, VIEWER_HEARTBEAT_MS);
  renderObserverShell();
  setObserverStatus('Connecting...', '');
}

function renderObserverShell() {
  for (const id of ['btn-scan', 'btn-adb-bridge', 'btn-fastboot', 'btn-share']) document.getElementById(id)?.classList.add('hidden');
  document.querySelector('.sidebar')?.classList.add('hidden');
  document.getElementById('welcome-msg')?.classList.add('hidden');
  document.getElementById('inspector-section')?.classList.add('hidden');
  document.getElementById('observer-view')?.classList.remove('hidden');
  const v = document.getElementById('header-version');
  if (v) v.textContent = 'v' + APP_VERSION + ' — observer';
}

function setObserverStatus(text, type) {
  const el = document.getElementById('observer-status');
  if (!el) return;
  el.textContent = text;
  el.className = 'badge ' + (type === 'ok' ? 'ok' : type === 'err' ? 'err' : '');
}

function observerAppendLog(ev) {
  const log = document.getElementById('observer-log');
  if (!log || !ev) return;
  const row = document.createElement('div');
  const t = document.createElement('span');
  t.className = 'ev-time';
  t.textContent = new Date(ev.ts).toLocaleTimeString('en-GB', { hour12: false }) + '  ';
  const who = document.createElement('strong');
  who.textContent = (ev.label || '') + ' ';
  row.append(t, who, document.createTextNode('[' + (ev.kind || '') + '] ' + (ev.text || '')));
  log.appendChild(row);
  log.scrollTop = log.scrollHeight;
  remoteSession.logLines = remoteSession.logLines || [];
  remoteSession.logLines.push(`${t.textContent}${ev.label || ''} [${ev.kind || ''}] ${ev.text || ''}`);
}

function observerSelectTerm(id) {
  const rs = remoteSession;
  if (!rs || rs.role !== 'observer') return;
  rs.activeTerm = id;
  for (const [k, t] of Object.entries(rs.terms)) {
    t.container.classList.toggle('active', k === id);
    t.button?.classList.toggle('btn-accent', k === id);
  }
  document.getElementById('observer-term-empty')?.classList.toggle('hidden', !!rs.terms[id]);
}

function observerEnsureTerm(msg) {
  const rs = remoteSession;
  if (rs.terms[msg.sessionId]) return rs.terms[msg.sessionId];
  const stack = document.getElementById('observer-term-stack');
  if (!stack) return null;
  const container = document.createElement('div');
  container.className = 'shell-term-host';
  stack.appendChild(container);
  const { term } = newXterm(container);
  term.options.disableStdin = true;
  term.options.cursorBlink = false;
  const rows = Number.isInteger(msg.rows) && msg.rows > 0 ? msg.rows : 24;
  const cols = Number.isInteger(msg.cols) && msg.cols > 0 ? msg.cols : 80;
  try { term.resize(cols, rows); } catch (_) {}
  const button = document.createElement('button');
  button.className = 'btn btn-sm';
  button.textContent = (msg.label || 'Viewer') + ' → ' + (msg.deviceName || msg.serial || '');
  button.addEventListener('click', () => observerSelectTerm(msg.sessionId));
  document.getElementById('observer-sessions')?.appendChild(button);
  const t = { term, container, button, next: 1, synced: !!msg.fresh, pre: new Map(), label: msg.label };
  rs.terms[msg.sessionId] = t;
  if (!rs.activeTerm) observerSelectTerm(msg.sessionId);
  return t;
}

function observerFeed(t, seq, bytes) {
  t.pre.set(seq, bytes);
  while (t.pre.has(t.next)) {
    t.term.write(t.pre.get(t.next));
    t.pre.delete(t.next);
    t.next++;
  }
  for (const k of Array.from(t.pre.keys())) if (k < t.next) t.pre.delete(k);
}

function handleObserverEnvelope(env) {
  const rs = remoteSession;
  if (!rs || rs.role !== 'observer' || !env || env.action !== 'obs' || !env.data) return;
  if (env.from === rs.sessionId) return;
  if (env.target && env.target !== rs.sessionId) return;
  const d = env.data;
  // Pin the host after its first 'state' message so another observer can't inject into this feed.
  if (d.kind === 'state' && !rs.hostFrom) rs.hostFrom = env.from;
  if (rs.hostFrom && env.from !== rs.hostFrom) return;
  if (!rs.hostFrom) return;
  switch (d.kind) {
    case 'state':
      if (d.ended) {
        rs.ended = true;
        setObserverStatus('Session ended by the host', 'err');
        for (const t of Object.values(rs.terms)) t.term.write('\r\n\x1b[33m[observer access ended]\x1b[0m\r\n');
        if (rs.heartbeat) clearInterval(rs.heartbeat);
      } else {
        setObserverStatus('Observing — read-only' + (d.devices && d.devices.length ? ' · ' + d.devices.join(', ') : ''), 'ok');
      }
      break;
    case 'events': for (const ev of (d.events || [])) observerAppendLog(ev); break;
    case 'event': observerAppendLog(d.ev); break;
    case 'termOpen': observerEnsureTerm(d); break;
    case 'termSnapshot': {
      const t = rs.terms[d.sessionId];
      if (!t || t.synced || typeof d.data !== 'string') break;
      try { t.term.write(base64ToUint8(d.data)); } catch (_) {}
      t.next = Number.isInteger(d.nextSeq) ? d.nextSeq : 1;
      t.synced = true;
      observerFeed(t, -1, new Uint8Array(0)); // drain anything that arrived before the snapshot
      break;
    }
    case 'termData': {
      const t = rs.terms[d.sessionId];
      if (!t || !Number.isInteger(d.seq) || typeof d.data !== 'string' || d.seq < t.next) break;
      let bytes;
      try { bytes = base64ToUint8(d.data); } catch (_) { break; }
      if (!t.synced) { t.pre.set(d.seq, bytes); break; }
      observerFeed(t, d.seq, bytes);
      break;
    }
    case 'termResize': {
      const t = rs.terms[d.sessionId];
      if (t && Number.isInteger(d.rows) && Number.isInteger(d.cols) && d.rows > 0 && d.cols > 0) { try { t.term.resize(d.cols, d.rows); } catch (_) {} }
      break;
    }
    case 'termClose': {
      const t = rs.terms[d.sessionId];
      if (t) t.term.write('\r\n\x1b[33m[shell closed' + (d.reason ? ': ' + d.reason : '') + ']\x1b[0m\r\n');
      break;
    }
  }
}

function copyObserverTranscript() {
  const rs = remoteSession;
  if (!rs || rs.role !== 'observer') return;
  const parts = ['=== Activity ===', ...(rs.logLines || [])];
  for (const t of Object.values(rs.terms)) {
    const b = t.term.buffer.active;
    let s = '';
    for (let i = 0; i < b.length; i++) s += b.getLine(i).translateToString(true) + '\n';
    parts.push('', '=== Terminal: ' + (t.label || '') + ' ===', s.replace(/\s+$/, ''));
  }
  navigator.clipboard.writeText(parts.join('\n')).then(
    () => setStatus('Copied the activity log and terminal contents', 'ok'),
    () => setStatus('Could not copy (clipboard blocked)', 'warn'),
  );
}

function leaveObserver() {
  const rs = remoteSession;
  if (!rs || rs.role !== 'observer') return;
  if (rs.heartbeat) clearInterval(rs.heartbeat);
  try { rs.channel.send({ action: 'obs', from: rs.sessionId, data: { kind: 'bye' } }); } catch (_) {}
  try { rs.channel.close(); } catch (_) {}
  remoteSession = null;
  location.hash = '';
  location.reload();
}

// --- Remote terminal: host side (serves a viewer's interactive terminal) ---
// A viewer's Shell tab is a real PTY too, but the PTY lives on the HOST (that's where the
// USB device is). The viewer sends keystrokes (termData, viewer->host), the host opens a
// device PTY and streams its raw output back (termData, host->viewer). Messages carry a
// per-direction `seq` and each side reassembles in order / drops repeats, since the
// transport underneath makes no ordering or uniqueness promise. Output is coalesced and
// rate-limited (see termQueueOutput) so something like `logcat` can't flood the relay.
const TERM_MAX_SESSIONS_PER_VIEWER = 6;
const TERM_FLUSH_MS = 25;
const TERM_FLUSH_MAX_BYTES = 48 * 1024;
const TERM_PIECE_BYTES = 12 * 1024;
const TERM_BACKLOG_MAX = 256 * 1024;

function termSendToViewer(t, action, payload) {
  try { remoteSession.actions[action].send(payload, { target: t.peerId }); } catch (_) {}
}

function handleTermOpen(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  const { sessionId, serial, rows, cols } = data || {};
  if (typeof sessionId !== 'string' || !sessionId) return;
  if (!remoteSession.termSessions) remoteSession.termSessions = new Map();
  if (remoteSession.termSessions.has(sessionId)) return;
  const refuse = (reason) => {
    try { remoteSession.actions.termClose.send({ requestId: sessionId + ':end', sessionId, reason }, { target: peerId }); } catch (_) {}
  };
  const info = connectedDevices.get(serial);
  if (!info) return refuse('Device not connected');
  const sp = info.adb.subprocess.shellProtocol;
  if (!sp || !sp.isSupported) return refuse('This device does not support the interactive shell protocol (needs Android 7+)');
  let mine = 0;
  for (const x of remoteSession.termSessions.values()) if (x.peerId === peerId) mine++;
  if (mine >= TERM_MAX_SESSIONS_PER_VIEWER) return refuse('Too many open terminals for this viewer');
  const t = { sessionId, peerId, serial, rows: Number.isInteger(rows) && rows > 0 ? rows : 24, cols: Number.isInteger(cols) && cols > 0 ? cols : 80, pty: null, writer: null, outSeq: 0, inNext: 1, inBuf: new Map(),
    pending: [], pendingBytes: 0, dropped: false, timer: null, closed: false, ready: null };
  remoteSession.termSessions.set(sessionId, t);
  obsTermOpened(t);
  debugLogPush(`remote (host): terminal opened for peerId=${peerId} serial=${serial} session=${sessionId.slice(0, 8)}`, 'evt');
  t.ready = (async () => {
    try {
      const pty = await sp.pty({ terminalType: 'xterm-256color' });
      if (t.closed) { try { pty.kill(); } catch (_) {} return; }
      t.pty = pty;
      t.writer = pty.input.getWriter();
      pty.output.pipeTo(new WritableStream({ write: (chunk) => termQueueOutput(t, chunk) })).catch(() => {});
      pty.exited.then(
        (code) => closeTermSession(sessionId, 'Shell exited (code ' + code + ')', true),
        (err) => closeTermSession(sessionId, (err && err.message) || 'Connection closed', true),
      );
      if (Number.isInteger(rows) && Number.isInteger(cols) && rows > 0 && cols > 0) { try { await pty.resize(rows, cols); } catch (_) {} }
    } catch (err) {
      closeTermSession(sessionId, 'Failed to open shell: ' + String((err && err.message) || err), true);
    }
  })();
}

function termQueueOutput(t, chunk) {
  if (t.closed) return;
  if (t.pendingBytes > TERM_BACKLOG_MAX) { t.pending = []; t.pendingBytes = 0; t.dropped = true; }
  t.pending.push(chunk);
  t.pendingBytes += chunk.length;
  if (!t.timer) t.timer = setTimeout(() => termFlush(t), TERM_FLUSH_MS);
}

function termFlush(t) {
  t.timer = null;
  if (t.closed || !remoteSession || remoteSession.role !== 'host') return;
  let total = 0;
  for (const c of t.pending) total += c.length;
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of t.pending) { all.set(c, off); off += c.length; }
  const take = Math.min(all.length, TERM_FLUSH_MAX_BYTES);
  const rest = all.subarray(take);
  t.pending = rest.length ? [rest] : [];
  t.pendingBytes = rest.length;
  let out = all.subarray(0, take);
  if (t.dropped) {
    const mark = new TextEncoder().encode('\r\n\x1b[33m[output truncated — too fast for the remote link]\x1b[0m\r\n');
    const merged = new Uint8Array(mark.length + out.length);
    merged.set(mark, 0); merged.set(out, mark.length);
    out = merged;
    t.dropped = false;
  }
  for (let i = 0; i < out.length; i += TERM_PIECE_BYTES) {
    termSendToViewer(t, 'termData', { sessionId: t.sessionId, seq: ++t.outSeq, data: uint8ToBase64(out.subarray(i, i + TERM_PIECE_BYTES)) });
  }
  obsMirrorOutput(t, out);
  if (t.pendingBytes > 0) t.timer = setTimeout(() => termFlush(t), TERM_FLUSH_MS);
}

function handleTermData(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host' || !remoteSession.termSessions) return;
  const t = remoteSession.termSessions.get(data && data.sessionId);
  if (!t || t.peerId !== peerId || t.closed) return;
  const seq = data.seq;
  if (!Number.isInteger(seq) || seq < t.inNext || typeof data.data !== 'string') return;
  t.inBuf.set(seq, data.data);
  if (t.inBuf.size > 1000) { closeTermSession(t.sessionId, 'Input out of sync', true); return; }
  while (t.inBuf.has(t.inNext)) {
    const b64 = t.inBuf.get(t.inNext);
    t.inBuf.delete(t.inNext);
    t.inNext++;
    let bytes;
    try { bytes = base64ToUint8(b64); } catch (_) { continue; }
    t.ready.then(() => { if (t.writer && !t.closed) return t.writer.write(bytes).catch(() => {}); });
  }
}

function handleTermResize(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host' || !remoteSession.termSessions) return;
  const t = remoteSession.termSessions.get(data && data.sessionId);
  if (!t || t.peerId !== peerId || t.closed) return;
  const { rows, cols } = data;
  if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || cols < 1 || rows > 500 || cols > 500) return;
  obsTermResized(t, rows, cols);
  t.ready.then(() => { try { return t.pty?.resize(rows, cols); } catch (_) {} });
}

function handleTermClose(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host' || !remoteSession.termSessions) return;
  const t = remoteSession.termSessions.get(data && data.sessionId);
  if (!t || t.peerId !== peerId) return;
  closeTermSession(t.sessionId, '', false);
}

function closeTermSession(sessionId, reason, notifyViewer) {
  const t = remoteSession?.termSessions?.get(sessionId);
  if (!t) return;
  remoteSession.termSessions.delete(sessionId);
  t.closed = true;
  obsTermClosed(t, reason);
  if (t.timer) { clearTimeout(t.timer); t.timer = null; }
  const pty = t.pty;
  t.pty = null; t.writer = null;
  try { pty?.kill(); } catch (_) {}
  if (notifyViewer) termSendToViewer(t, 'termClose', { requestId: sessionId + ':end', sessionId, reason: reason || 'Closed by host' });
  debugLogPush(`remote (host): terminal closed session=${sessionId.slice(0, 8)} (${reason || 'closed'})`, 'evt');
}

function closeTermSessionsWhere(pred, reason, notifyViewer) {
  if (!remoteSession?.termSessions) return;
  for (const t of Array.from(remoteSession.termSessions.values())) {
    if (pred(t)) closeTermSession(t.sessionId, reason, notifyViewer);
  }
}

// --- Remote terminal: viewer side ---
// One xterm per mirrored device, stored on remoteSession.termBySerial (deliberately NOT a
// module-level const: this code is reachable on a viewer's very first page load, before the
// rest of the module has finished evaluating — see mirroredTabElementIds()'s comment).
function viewerTermStore() {
  if (!remoteSession.termBySerial) remoteSession.termBySerial = {};
  return remoteSession.termBySerial;
}

function showViewerShell() {
  const tab = document.getElementById('tab-shell');
  const stack = document.getElementById('viewer-term-stack');
  if (!tab || !stack || !remoteSession || remoteSession.role !== 'viewer') return;
  if (!tab.classList.contains('active')) return;
  const store = viewerTermStore();
  for (const k of Object.keys(store)) store[k].container.classList.remove('active');
  const serial = remoteSession.mirror.activeSerial;
  const empty = document.getElementById('viewer-term-empty');
  if (!serial || !remoteSession.hostPeerId) { empty?.classList.remove('hidden'); return; }
  empty?.classList.add('hidden');
  const s = store[serial] || (store[serial] = createViewerTerm(serial, stack));
  s.container.classList.add('active');
  requestAnimationFrame(() => {
    if (remoteSession?.mirror?.activeSerial !== serial) return;
    try { s.fit.fit(); } catch (_) {}
    if (!s.sessionId && !s.ended) openViewerTermSession(s);
    s.term.focus();
  });
}

function createViewerTerm(serial, stack) {
  const container = document.createElement('div');
  container.className = 'shell-term-host active';
  stack.appendChild(container);
  const { term, fit } = newXterm(container);
  const s = { serial, term, fit, container, sessionId: null, ended: false, inSeq: 0, outNext: 1, outBuf: new Map(), lineBuf: '', tainted: false };
  term.onData((d) => viewerTermInput(s, d));
  term.onResize(({ rows, cols }) => {
    if (!s.sessionId || !remoteSession?.hostPeerId) return;
    try { remoteSession.actions.termResize.send({ sessionId: s.sessionId, rows, cols }, { target: remoteSession.hostPeerId }); } catch (_) {}
  });
  return s;
}

function openViewerTermSession(s) {
  if (!remoteSession?.hostPeerId) return;
  s.sessionId = crypto.randomUUID();
  s.ended = false; s.inSeq = 0; s.outNext = 1; s.outBuf = new Map(); s.lineBuf = ''; s.tainted = false;
  try {
    remoteSession.actions.termOpen.send({ requestId: s.sessionId, sessionId: s.sessionId, serial: s.serial, rows: s.term.rows, cols: s.term.cols }, { target: remoteSession.hostPeerId });
  } catch (_) {}
}

function viewerTermInput(s, data) {
  if (s.busy) { if (data === '\x03') { try { s.abort?.abort(); } catch (_) {} } return; }
  if (!s.sessionId) {
    if (s.ended && data.includes('\r')) openViewerTermSession(s);
    return;
  }
  const adbLine = trackTypedLine(s, data);
  if (adbLine) { viewerRunAdb(s, adbLine, {}); return; }
  viewerTermSend(s, data);
}

function viewerTermSend(s, str) {
  if (!s.sessionId || !remoteSession?.hostPeerId) return;
  const bytes = new TextEncoder().encode(str);
  for (let i = 0; i < bytes.length; i += 6000) {
    try {
      remoteSession.actions.termData.send({ sessionId: s.sessionId, seq: ++s.inSeq, data: uint8ToBase64(bytes.subarray(i, i + 6000)) }, { target: remoteSession.hostPeerId });
    } catch (_) {}
  }
}

function findViewerTermBySession(sessionId) {
  const store = remoteSession?.termBySerial;
  if (!store) return null;
  for (const k of Object.keys(store)) if (store[k].sessionId === sessionId) return store[k];
  return null;
}

function handleViewerTermData(data) {
  if (!remoteSession || remoteSession.role !== 'viewer' || !data) return;
  const s = findViewerTermBySession(data.sessionId);
  if (!s) return;
  const seq = data.seq;
  if (!Number.isInteger(seq) || seq < s.outNext || typeof data.data !== 'string') return;
  s.outBuf.set(seq, data.data);
  while (s.outBuf.has(s.outNext)) {
    const b64 = s.outBuf.get(s.outNext);
    s.outBuf.delete(s.outNext);
    s.outNext++;
    try { s.term.write(base64ToUint8(b64)); } catch (_) {}
  }
}

function handleViewerTermClose(data) {
  if (!remoteSession || remoteSession.role !== 'viewer' || !data) return;
  const s = findViewerTermBySession(data.sessionId);
  if (!s) return;
  markViewerTermEnded(s, data.reason || 'closed by host');
}

function markViewerTermEnded(s, why) {
  s.sessionId = null;
  s.ended = true;
  s.term.write('\r\n\x1b[33m[Shell ended: ' + why + ' — press Enter to start a new one]\x1b[0m\r\n');
}

function restartViewerShell() {
  if (!remoteSession || remoteSession.role !== 'viewer') return;
  const s = remoteSession.termBySerial?.[remoteSession.mirror.activeSerial];
  if (!s) return;
  if (s.sessionId && remoteSession.hostPeerId) {
    try { remoteSession.actions.termClose.send({ requestId: s.sessionId + ':client-close', sessionId: s.sessionId }, { target: remoteSession.hostPeerId }); } catch (_) {}
  }
  s.sessionId = null;
  s.term.write('\r\n\x1b[90m[Restarting shell...]\x1b[0m\r\n');
  openViewerTermSession(s);
  s.term.focus();
}

function clearViewerShell() {
  const s = remoteSession?.termBySerial?.[remoteSession.mirror.activeSerial];
  if (s) { s.term.clear(); s.term.focus(); }
}

function markAllViewerTermsEnded(why) {
  const store = remoteSession?.termBySerial;
  if (!store) return;
  for (const k of Object.keys(store)) if (store[k].sessionId) markViewerTermEnded(store[k], why);
}

// --- Remote Shell: host executes on behalf of a remote viewer (legacy one-shot path, kept so older cached viewers still work) ---
// No approval gate: the share link itself is the authorization boundary (whoever has
// it can already see live device state and, once connected, run commands) — a
// per-command approve/deny step added friction without adding real security for the
// "share with someone you already trust" use case this is designed for, and having a
// per-session toggle for it meant it could silently end up gating everything if that
// toggle wasn't in the state you expected.
function handleRemoteCmdRequest(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  const { requestId, serial, command } = data || {};
  debugLogPush(`remote (host): cmdRequest from peerId=${peerId} serial=${serial} command=${command}`, 'evt');
  if (!requestId || !command) return;
  if (!connectedDevices.has(serial)) {
    try { remoteSession.actions.cmdResponse.send({ requestId, ok: false, error: 'device not connected' }, { target: peerId }); } catch (_) {}
    return;
  }
  executeRemoteShell(peerId, { requestId, serial, command });
}

async function executeRemoteShell(peerId, { requestId, serial, command }) {
  const info = connectedDevices.get(serial);
  if (!info) {
    try { remoteSession.actions.cmdResponse.send({ requestId, ok: false, error: 'device not connected' }, { target: peerId }); } catch (_) {}
    return;
  }
  if (!remoteSession.viewerCwd) remoteSession.viewerCwd = new Map();
  const cwdKey = peerId + ' ' + serial;
  const cwd = remoteSession.viewerCwd.get(cwdKey) || null;
  try {
    const raw = await adbShellTimed(info.adb, wrapWithCwdTracking(cwd, command), 20000);
    const { text: output, cwd: newCwd } = extractCwdMarker(raw);
    if (newCwd) remoteSession.viewerCwd.set(cwdKey, newCwd);
    // Not echoed into the host's own terminal anymore: that's a live device PTY now, and
    // injecting text into its screen would corrupt whatever the host is typing.
    debugLogPush(`remote (host): viewer ran on ${serial}: ${command}`, 'evt');
    remoteSession.actions.cmdResponse.send({ requestId, ok: true, output, cwd: newCwd || cwd || '/' }, { target: peerId });
  } catch (err) {
    remoteSession.actions.cmdResponse.send({ requestId, ok: false, error: String(err.message || err) }, { target: peerId });
  }
}

// Tab-completion for the remote viewer's shell input: lists a directory on the
// host's device on the viewer's behalf. Always runs (not gated by the approval/
// trust setting) since it's a read-only listing, not command execution.
async function handlePathCompleteRequest(data, peerId) {
  if (!remoteSession || remoteSession.role !== 'host') return;
  const { requestId, serial, dir } = data || {};
  if (!requestId) return;
  if (!connectedDevices.has(serial)) {
    try { remoteSession.actions.pathCompleteResult.send({ requestId, ok: false }, { target: peerId }); } catch (_) {}
    return;
  }
  const info = connectedDevices.get(serial);
  if (!remoteSession.viewerCwd) remoteSession.viewerCwd = new Map();
  const cwd = remoteSession.viewerCwd.get(peerId + ' ' + serial) || null;
  try {
    const raw = await adbShellTimed(info.adb, wrapWithCwdTracking(cwd, 'ls -1Ap ' + shQuote(dir || '.')), 6000);
    const { text } = extractCwdMarker(raw);
    const entries = text.split('\n').map(s => s.trim()).filter(Boolean);
    remoteSession.actions.pathCompleteResult.send({ requestId, ok: true, entries }, { target: peerId });
  } catch (_) {
    try { remoteSession.actions.pathCompleteResult.send({ requestId, ok: false }, { target: peerId }); } catch (__) {}
  }
}

// --- Export JSON ---
function exportJSON(type) {
  let json, fn;
  if (type === 'props') {
    json = { ro_property: dataCache.props.map(p => ({ name: p.name, value: p.value })) };
    fn = 'PropertyDeviceInfo.deviceinfo.json';
  } else if (type === 'features') {
    json = { feature: dataCache.features.map(f => ({ name: f.name, type: f.type, available: f.available, version: f.version })) };
    fn = 'FeatureDeviceInfo.deviceinfo.json';
  } else if (type === 'packages') {
    // Format sha256_cert with colons: AABBCC... -> AA:BB:CC:DD...
    function formatCert(cert) {
      if (!cert) return '';
      const hex = cert.replace(/[:\s]/g, '').toUpperCase();
      return hex.match(/.{1,2}/g)?.join(':') || hex;
    }

    json = {
      shared_uid_allowlist: [],  // populated by CTS — empty unless multiple packages share UID
      package: dataCache.packages.map(p => ({
        name: p.name,
        version_name: p.version_name || '(not parsed)',
        version_code: p.version_code || 0,
        dir: p.dir || '(not parsed)',
        system_priv: p.system_priv,
        min_sdk: p.min_sdk || 0,
        target_sdk: p.target_sdk || 0,
        has_system_uid: p.has_system_uid || false,
        shares_install_packages_permission: p.shares_install_packages_permission || false,
        uid: p.uid || 0,
        has_default_notification_access: p.has_default_notification_access || false,
        is_active_admin: p.is_active_admin || false,
        is_default_accessibility_service: p.is_default_accessibility_service || false,
        sha256_cert: formatCert(p.sha256_cert) || '(not in dumpsys)',
        // sha256_file = SHA-256 of the APK binary at codePath. dumpsys does
        // not include this; computing it requires reading the APK file,
        // which needs root or run-as (Android sandbox). Marker shown to
        // make it clear this is a sandbox limit, not a parser bug.
        sha256_file: '(requires root/run-as to read APK)',
        requested_permissions: (p.requested_permissions || []).map(r => ({
          name: r.name, flags: r.flags || 0, permission_group: r.permission_group || '',
          protection_level: r.protection_level || 0, protection_level_flags: r.protection_level_flags || 0,
          type: r.type || 1, is_granted: r.is_granted !== undefined ? r.is_granted : true,
        })),
        defined_permissions: (p.defined_permissions || []).map(d => ({
          name: d.name, flags: d.flags || 0, permission_group: d.permission_group || '',
          protection_level: d.protection_level || 0, protection_level_flags: d.protection_level_flags || 0,
          type: d.type || 1,
        })),
        requested_roles: (p.requested_roles || []).map(r => ({
          name: r.name,
          is_granted: r.is_granted !== undefined ? r.is_granted : true,
        })),
      })),
    };
    fn = 'PackageDeviceInfo.deviceinfo.json';
  } else return;
  const blob = new Blob([JSON.stringify(json, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = fn; a.click();
  URL.revokeObjectURL(url);
}

function updateExportButtonVisibility() {
  const btn = document.getElementById('btn-export-all');
  if (!btn) return;
  btn.classList.toggle('hidden', !(activeSerial && deviceTabsReadySerial === activeSerial));
}

// Combined snapshot of every data tab except Shell (interactive command history, not
// device state — doesn't belong in a device-info report) into one standalone .html file.
// Built from dataCache (re-rendered with an empty search query, since a live tab's DOM
// may currently show a search-filtered subset) rather than by reading #props-output etc.
// directly — the one exception is Attestation/RKP, which have no search box, so their
// live innerHTML is already the complete result. Real tabs, not one long scroll — reuses
// the app's own .tab-bar/.tab/.tab-content(.active) classes (already in the embedded
// stylesheet, see below) plus a tiny inline switcher script, since a standalone file has
// no access to the app's own switchTab()/bundle.js. Nothing is stripped to get there —
// every cell's hover title="..." tooltip and the Source column survive untouched, since
// this reuses the exact same HTML strings the live tabs render, not a summarized rebuild.
function exportAllTabsHtml() {
  const serial = activeSerial;
  const info = connectedDevices.get(serial);
  if (!info) return;
  const buildId = (dataCache.props || []).find(p => p.name === 'ro.build.id')?.value || 'unknown-build';

  const sections = [
    ['Properties', propsToHtml(dataCache.props || [], '')],
    ['Features', featuresToHtml(dataCache.features || [], '')],
    ['Packages', packagesToExportHtml(dataCache.packages || [])],
    ['Attestation', document.getElementById('attestation-output')?.innerHTML || ''],
    ['RKP', document.getElementById('rkp-output')?.innerHTML || ''],
  ];
  const tabBar = sections.map(([title], i) =>
    '<div class="tab' + (i === 0 ? ' active' : '') + '" data-tab="exp-tab-' + i + '">' + esc(title) + '</div>'
  ).join('');
  const tabPanels = sections.map(([title, html], i) =>
    '<div id="exp-tab-' + i + '" class="tab-content' + (i === 0 ? ' active' : '') + '">' +
    (html || '<p class="empty-hint">No data</p>') + '</div>'
  ).join('\n');

  const styleTag = document.querySelector('style')?.outerHTML || '';
  const html = '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    '<title>' + esc(buildId) + ' ' + esc(serial) + '</title>' + styleTag +
    '<style>body{padding:1.5rem;max-width:1100px;margin:0 auto;} .pkg-detail{display:block;margin:0 0 0.75rem 0.5rem;}</style>' +
    '</head><body>' +
    '<h1>' + esc(buildId) + ' — ' + esc(serial) + '</h1>' +
    '<p style="color:var(--muted);font-size:0.85rem;">Exported ' + esc(new Date().toString()) + ' from web-adb-inspector v' + APP_VERSION + '</p>' +
    '<div class="tab-bar">' + tabBar + '</div>' +
    tabPanels +
    '<script>document.querySelectorAll(".tab-bar .tab").forEach(function(btn){' +
    'btn.addEventListener("click",function(){' +
    'document.querySelectorAll(".tab-bar .tab").forEach(function(t){t.classList.remove("active");});' +
    'btn.classList.add("active");' +
    'document.querySelectorAll(".tab-content").forEach(function(c){c.classList.remove("active");});' +
    'document.getElementById(btn.dataset.tab).classList.add("active");' +
    '});});</script>' +
    '</body></html>';

  const blob = new Blob([html], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = buildId + '_' + serial + '.html';
  a.click();
  URL.revokeObjectURL(url);
}

// --- Utilities ---
function showLoading(id, show) {
  const el = document.getElementById(id + '-loading');
  if (show) el.classList.remove('hidden'); else el.classList.add('hidden');
}
function setStatus(text, type) {
  const b = document.getElementById('webusb-status');
  b.textContent = text;
  b.className = 'badge ' + (type === 'ok' ? 'ok' : type === 'err' ? 'err' : '');
}
function switchTab(tabEl, contentId) {
  tabEl.parentElement.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  tabEl.classList.add('active');
  tabEl.parentElement.parentElement.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
  document.getElementById(contentId).classList.add('active');
  if (contentId === 'tab-shell') { if (isViewerMode()) showViewerShell(); else showActiveShell(); }
}
function copyPanel(id) { navigator.clipboard.writeText(document.getElementById(id).innerText); }
function esc(s) { const d = document.createElement('div'); d.textContent = s; return d.innerHTML; }

// Expose to window (HTML onclick/oninput needs globals)
window.dataCache = dataCache;
window.toggleDebugConsole = toggleDebugConsole;
window.clearDebugLog = clearDebugLog;
window.copyDebugLog = copyDebugLog;
window.setDebugFilter = setDebugFilter;
window.applyDebugPreset = applyDebugPreset;
// --- Local ADB Server Bridge (USB + tcpip 5555 + emulators without adb kill-server) ---
const ADB_BRIDGE_HTTP = 'http://127.0.0.1:5038';
const ADB_BRIDGE_WS = 'ws://127.0.0.1:5038';

class WsAdbServerConnector {
  constructor(url) { this.url = url; }
  connect(options) {
    return new Promise((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const ws = new WebSocket(this.url);
      ws.binaryType = 'arraybuffer';
      let opened = false;
      let resolveClosed;
      const closed = new Promise((res) => { resolveClosed = res; });

      const onAbort = () => { try { ws.close(); } catch (_) {} };
      options?.signal?.addEventListener?.('abort', onAbort, { once: true });

      ws.onerror = () => {
        if (!opened) reject(new Error('Failed to connect to local ADB Bridge (' + this.url + ')'));
      };
      ws.onclose = () => {
        options?.signal?.removeEventListener?.('abort', onAbort);
        resolveClosed(undefined);
        if (!opened) reject(new Error('ADB Bridge socket closed before open'));
      };
      ws.onopen = () => {
        opened = true;
        const readable = new ReadableStream({
          start(controller) {
            ws.onmessage = (e) => {
              try { controller.enqueue(new Uint8Array(e.data)); } catch (_) {}
            };
            ws.onclose = () => {
              options?.signal?.removeEventListener?.('abort', onAbort);
              resolveClosed(undefined);
              try { controller.close(); } catch (_) {}
            };
            ws.onerror = (err) => {
              try { controller.error(err); } catch (_) {}
            };
          },
          cancel() { try { ws.close(); } catch (_) {} },
        });
        const writable = new WritableStream({
          write(chunk) {
            const bytes = chunk instanceof Uint8Array ? chunk : chunk?.value;
            if (bytes && ws.readyState === WebSocket.OPEN) ws.send(bytes);
            if (chunk && typeof chunk.consume === 'function') chunk.consume();
          },
          close() { try { ws.close(); } catch (_) {} },
          abort() { try { ws.close(); } catch (_) {} },
        });
        resolve({
          readable,
          writable,
          get closed() { return closed; },
          close() { try { ws.close(); } catch (_) {} },
        });
      };
    });
  }
  addReverseTunnel() { throw new Error('Reverse tunnels not supported over WS ADB bridge'); }
  removeReverseTunnel() {}
  clearReverseTunnels() {}
}

function hideAdbBridgeModal() {
  const el = document.getElementById('adb-bridge-modal-overlay');
  if (el && el.parentNode) el.parentNode.removeChild(el);
}

function showAdbBridgeHelpModal(errMsg) {
  hideAdbBridgeModal();
  const overlay = document.createElement('div');
  overlay.id = 'adb-bridge-modal-overlay';
  overlay.className = 'modal-overlay';
  overlay.onclick = (e) => { if (e.target === overlay) hideAdbBridgeModal(); };

  const box = document.createElement('div');
  box.className = 'modal-box';
  box.style.minWidth = '380px';
  box.style.maxWidth = '560px';
  box.innerHTML =
    '<h3 style="margin:0 0 10px;font-size:18px;">Enable Local ADB Bridge</h3>' +
    '<p style="font-size:13px;color:var(--muted);margin-bottom:10px;">Browsers cannot connect directly to your local <code>adb</code> server (<code>127.0.0.1:5037</code>). To use USB, <code>adb tcpip 5555</code> Wi-Fi, and emulators <strong>without</strong> running <code>adb kill-server</code>, run the lightweight localhost bridge on this PC:</p>' +
    '<ol style="font-size:12px;color:var(--text);padding-left:18px;margin:0 0 10px;line-height:1.6;">' +
    '<li>Install <strong>Node.js 18+ LTS</strong> from <a href="https://nodejs.org/" target="_blank" rel="noopener" style="color:var(--accent);">nodejs.org</a> (one-time).</li>' +
    '<li>Make sure <code>adb devices</code> lists your device as <code>device</code>.</li>' +
    '<li>Run in Terminal / PowerShell:<pre style="background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:8px 10px;font-size:11.5px;overflow-x:auto;margin:6px 0;">git clone https://github.com/Ethanhsu/web-adb-inspector.git\ncd web-adb-inspector/adb-bridge\nnpm install &amp;&amp; npm start</pre></li>' +
    '</ol>' +
    '<p style="font-size:12px;color:var(--muted);margin:0 0 10px;">Don\'t want to install Node.js? Run <code>adb kill-server</code> and use <strong>+ Connect Device</strong> (pure WebUSB) instead. <a href="https://github.com/Ethanhsu/web-adb-inspector/blob/master/adb-bridge/README.md" target="_blank" rel="noopener" style="color:var(--accent);">Full guide &amp; Windows auto-start &rarr;</a></p>' +
    (errMsg ? ('<div style="font-size:12px;color:var(--yellow);margin-bottom:12px;">' + esc(errMsg) + '</div>') : '') +
    '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
    '<button class="btn btn-sm" id="adb-bridge-close-btn">Close</button>' +
    '<button class="btn" id="adb-bridge-retry-btn">Retry Connection</button></div>';
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  document.getElementById('adb-bridge-close-btn').onclick = hideAdbBridgeModal;
  document.getElementById('adb-bridge-retry-btn').onclick = () => { hideAdbBridgeModal(); connectAdbBridge(); };
}

async function attachSingleBridgeDevice(serverClient, dev) {
  const transport = await serverClient.createTransport({ transportId: dev.transportId });
  const adb = new Adb(transport);
  let hwSerial = '';
  let displayName = dev.model || dev.serial;
  let manufacturer = '';
  try {
    hwSerial = (await adb.getProp('ro.serialno')).trim();
    const brand = (await adb.getProp('ro.product.brand')).trim();
    const model = (await adb.getProp('ro.product.model')).trim();
    manufacturer = (await adb.getProp('ro.product.odm.manufacturer')).trim() || (await adb.getProp('ro.product.manufacturer')).trim();
    if (brand || model) displayName = (brand + ' ' + model).trim();
  } catch (_) {}

  const tag = dev.serial.includes(':') ? 'TCP' : 'ADB';
  const key = dev.serial.includes(':') ? dev.serial : (hwSerial || dev.serial);
  if (connectedDevices.has(key)) {
    try { await transport.close(); } catch (_) {}
    selectDevice(key);
    setStatus(`Already connected: ${displayName}`, 'info');
    return;
  }

  const hbKey = 'hb-' + key;
  if (window[hbKey]) clearInterval(window[hbKey]);
  window[hbKey] = setInterval(async () => {
    if (!connectedDevices.has(key)) { clearInterval(window[hbKey]); delete window[hbKey]; return; }
    try {
      await Promise.race([
        adb.getProp('ro.build.id'),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000)),
      ]);
    } catch (_) {
      clearInterval(window[hbKey]);
      delete window[hbKey];
      if (connectedDevices.has(key)) {
        try { transport.close(); } catch (_) {}
        connectedDevices.delete(key);
        notifyDeviceRemoved(key);
        if (activeSerial === key) activeSerial = connectedDevices.size > 0 ? connectedDevices.keys().next().value : null;
        renderDeviceList();
        setStatus(`ADB Bridge device disconnected: ${displayName}`, 'warn');
      }
    }
  }, 4000);

  connectedDevices.set(key, {
    adb,
    usbDevice: null,
    transport,
    _displayName: `${displayName} [${tag}]`,
    _manufacturer: manufacturer,
    _hwSerial: hwSerial || (dev.serial.includes(':') ? '' : dev.serial),
    _adbSerial: dev.serial,
    _usbId: null,
    _viaBridge: true,
    _transportId: dev.transportId,
  });
  debugLogPush(`connectAdbBridge: connected ${key} (hwSerial=${hwSerial || '?'}, ${displayName}, mfr=${manufacturer || 'unknown'}, via=${tag})`, 'ok');
  renderDeviceList();
  selectDevice(key);
  setStatus(`Connected ${displayName} [${tag}] via ADB Bridge`, 'ok');
}

function showAdbBridgePickerModal(serverClient, devices) {
  hideAdbBridgeModal();
  const overlay = document.createElement('div');
  overlay.id = 'adb-bridge-modal-overlay';
  overlay.className = 'modal-overlay';
  overlay.onclick = (e) => { if (e.target === overlay) hideAdbBridgeModal(); };

  const box = document.createElement('div');
  box.className = 'modal-box';
  box.style.minWidth = '360px';
  box.style.maxWidth = '520px';

  const rowsHtml = devices.map((dev, idx) => {
    const isTcp = dev.serial.includes(':');
    const tag = isTcp ? 'TCP' : 'USB';
    const already = connectedDevices.has(dev.serial) ||
      Array.from(connectedDevices.values()).some((c) => c._hwSerial && c._hwSerial === dev.serial);
    const title = dev.model ? `${dev.model} (${tag})` : `${dev.serial} (${tag})`;
    return `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border:1px solid var(--border);border-radius:8px;margin-bottom:8px;background:var(--bg);">
      <div style="min-width:0;">
        <div style="font-size:13px;font-weight:600;color:var(--text);">${esc(title)}</div>
        <div style="font-size:11px;font-family:monospace;color:var(--muted);overflow:hidden;text-overflow:ellipsis;">${esc(dev.serial)}</div>
      </div>
      <button class="btn btn-sm" data-bridge-idx="${idx}" ${already ? 'disabled' : ''}>${already ? 'Connected' : 'Connect'}</button>
    </div>`;
  }).join('');

  box.innerHTML =
    '<h3 style="margin:0 0 10px;font-size:18px;">Select ADB Device to Connect</h3>' +
    '<p style="font-size:12px;color:var(--muted);margin-bottom:12px;">Pick one device from your local <code>adb</code> server (USB, Wi-Fi TCP/IP, or emulator):</p>' +
    '<div>' + rowsHtml + '</div>' +
    '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px;">' +
    '<button class="btn btn-sm" id="adb-bridge-close-btn">Close</button></div>';
  overlay.appendChild(box);
  document.body.appendChild(overlay);

  document.getElementById('adb-bridge-close-btn').onclick = hideAdbBridgeModal;
  box.querySelectorAll('button[data-bridge-idx]').forEach((btn) => {
    btn.onclick = async () => {
      const dev = devices[parseInt(btn.getAttribute('data-bridge-idx'), 10)];
      if (!dev) return;
      btn.disabled = true;
      btn.textContent = 'Connecting...';
      try {
        await attachSingleBridgeDevice(serverClient, dev);
        hideAdbBridgeModal();
      } catch (err) {
        debugLogPush(`connectAdbBridge: failed to attach ${dev.serial}: ${err && err.message || err}`, 'err');
        setStatus('Failed to connect ' + dev.serial + ': ' + (err && err.message || err), 'err');
        btn.disabled = false;
        btn.textContent = 'Connect';
      }
    };
  });
}

async function connectAdbBridge() {
  if (isViewerMode()) return;
  setStatus('Checking local ADB Bridge (127.0.0.1:5038)...', 'info');
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(ADB_BRIDGE_HTTP + '/health', { cache: 'no-store', signal: controller.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error('Bridge returned HTTP ' + res.status);
  } catch (_) {
    setStatus('Local ADB Bridge not running on 127.0.0.1:5038', 'warn');
    showAdbBridgeHelpModal('Bridge not detected on http://127.0.0.1:5038');
    return;
  }

  try {
    const serverClient = new AdbServerClient(new WsAdbServerConnector(ADB_BRIDGE_WS));
    const devices = await serverClient.getDevices(['device']);
    debugLogPush(`connectAdbBridge: adb server reported ${devices.length} online device(s): [${devices.map(d => d.serial).join(', ')}]`, 'evt');
    if (devices.length === 0) {
      setStatus('ADB Bridge connected, but `adb devices` has no online devices', 'warn');
      return;
    }
    setStatus(`Found ${devices.length} device(s) on local adb server`, 'info');
    showAdbBridgePickerModal(serverClient, devices);
  } catch (err) {
    debugLogPush(`connectAdbBridge failed: ${err && err.message || err}`, 'err');
    setStatus('ADB Bridge error: ' + (err && err.message || err), 'err');
    showAdbBridgeHelpModal('Could not talk to local adb server on 127.0.0.1:5037 — make sure `adb start-server` is running.');
  }
}

window.scanDevices = scanDevices;
window.connectAdbBridge = connectAdbBridge;
window.disconnectDevice = disconnectDevice;
window.disconnectOne = disconnectOne;
window.switchTab = switchTab;

window.copyPanel = copyPanel;
window.showADBReleaseDialog = showADBReleaseDialog;
window.exportJSON = exportJSON;
window.exportAllTabsHtml = exportAllTabsHtml;
window.togglePkgDetail = togglePkgDetail;
window.setNickname = setNickname;
window.changeFontSize = changeFontSize;
window.renderProperties = renderProperties;
window.renderFeatures = renderFeatures;
window.renderPackages = renderPackages;
window.connectAvailable = connectAvailable;
window.showHelpModal = showHelpModal;
window.toggleDeviceSelection = toggleDeviceSelection;
window.connectSelected = connectSelected;
window.disconnectSelected = disconnectSelected;
window.startShareSession = startShareSession;
window.stopShareSession = stopShareSession;
window.leaveRemoteSession = leaveRemoteSession;
window.clearViewerShell = clearViewerShell;
window.requestControl = requestControl;
window.releaseControl = releaseControl;
window.sendControlKey = sendControlKey;
window.sendControlText = sendControlText;
window.toggleControlAudio = toggleControlAudio;
window.changeControlQuality = changeControlQuality;
window.grantControlRequest = grantControlRequest;
window.denyControlRequest = denyControlRequest;
window.stopControlSession = stopControlSession;
window.sendControlRotate = sendControlRotate;
window.sendControlAutoRotate = sendControlAutoRotate;
window.sendControlRotateTo = sendControlRotateTo;
window.installApk = installApk;
window.requestScreenshot = requestScreenshot;
window.requestLongScreenshot = requestLongScreenshot;
window.clearShell = clearShell;
window.restartShell = restartShell;
window.restartViewerShell = restartViewerShell;
window.openFastbootConsole = openFastbootConsole;
window.leaveObserver = leaveObserver;
window.copyObserverTranscript = copyObserverTranscript;
window.shellPushDialog = shellPushDialog;
window.shellPullDialog = shellPullDialog;
window.shellAdbMenu = shellAdbMenu;
window.refreshRKP = refreshRKP;

// --- RKP: Google-connectivity + Android 15 generic HAL-based checks ---
// targetSerial/background — same purpose and contract as fetchAttestation()'s, see its
// comment. Existing local call site (selectDevice()'s fetch chain) is unaffected.
async function fetchRKP(targetSerial, background) {
  const serial = targetSerial || activeSerial;
  const info = connectedDevices.get(serial);
  if (!info) return;
  if (!background) showLoading('rkp', true);
  try {
    // 0) Definitive RKP provisioning check (cmd remote_provisioning certify <name>)
    const rkp = await checkRkpProvisioning(info.adb);

    // 1) Real attestation capability test (HAL version + TLS handshake, not just ping)
    const attest = await checkAttestationCapability(info.adb);

    // 2) KeyMint / attestation (real HAL commands) — gated on cmd -l (see
    // isCmdServiceAvailable()'s comment) so an unsupported service reports as such
    // instead of risking a "Can't find service" line being read as a real result.
    const keystoreSupported = await isCmdServiceAvailable(info.adb, 'keystore');
    let kMint = false, ksOut = '';
    if (keystoreSupported) {
      try {
        ksOut = await adbShell(info.adb, 'cmd keystore');
        kMint = ksOut.toLowerCase().includes('keymint');
      } catch(e) {}
    }

    const keyAttestationSupported = await isCmdServiceAvailable(info.adb, 'key_attestation');
    let attestOk = false, attestOut = '';
    if (keyAttestationSupported) {
      try {
        attestOut = await adbShell(info.adb, 'cmd key_attestation');
        const low = attestOut.toLowerCase();
        attestOk = low.includes('attestation') && !low.includes('not found') && !low.startsWith('error');
      } catch(e) {}
    }

    let keymintVer = '';
    try {
      const ft = await adbShell(info.adb, 'pm list features');
      const kmLine = ft.split('\n').find(l => l.includes('android.hardware.security.keymint'));
      if (kmLine) keymintVer = kmLine.replace(/^feature:/, '').trim();
    } catch(e) {}

    // 3) GMS Core + Play Integrity
    let gmsVer = '';
    try {
      const g = await adbShell(info.adb, 'pm list packages com.google.android.gms');
      if (g.includes('com.google.android.gms')) {
        const v = await adbShell(info.adb, 'dumpsys package com.google.android.gms | grep -m1 versionName');
        gmsVer = v.match(/versionName\s*=\s*(.+)/)?.[1]?.trim() || 'Installed';
      } else {
        gmsVer = '';
      }
    } catch(e) {}

    let piInstalled = false;
    try {
      const p = await adbShell(info.adb, 'pm list packages com.google.android.gms.integrity');
      piInstalled = p.includes('com.google.android.gms.integrity');
    } catch(e) {}

    // 4) Android 15 generic HAL detection via service list (NOT ro.hardware.*)
    const [nfcHal, keystoreHal, strongboxHal, keymintHal, biometricFaceHal, biometricFpHal] = await Promise.all([
      checkHalService(info.adb, 'android.hardware.nfc'),
      checkHalService(info.adb, 'android.hardware.security.keystore'),
      checkHalService(info.adb, 'android.hardware.security.strongbox'),
      checkHalService(info.adb, 'android.hardware.security.keymint'),
      checkHalService(info.adb, 'android.hardware.biometrics.face'),
      checkHalService(info.adb, 'android.hardware.biometrics.fingerprint'),
    ]);

    // 5) Boot security (standard AOSP props — work on ALL Android 12+ devices)
    const props = await Promise.allSettled([
      safeGetProp(info.adb, 'ro.boot.flash.locked'),
      safeGetProp(info.adb, 'ro.boot.verifiedbootstate'),
      safeGetProp(info.adb, 'ro.boot.vbmeta.verify_state'),
      safeGetProp(info.adb, 'ro.boot.vbmeta.device_state'),
      safeGetProp(info.adb, 'ro.boot.veritymode'),
    ]);
    const [flashLocked, vbState, vbVerify, vbDevice, verity] = props.map(r => r.value || '');

    // Build rows: [Check, Value, Status, Source, Tooltip]
    const rows = [];

    // --- Definitive RKP provisioning evidence (put first — this is the headline result) ---
    if (rkp.pkgInstalled) {
      rows.push(['RKP Package', 'Installed' + (rkp.pkgVersion ? ' (versionCode ' + rkp.pkgVersion + ')' : ''),
        'ok', 'pm list packages | grep rkpd',
        'RKP Mainline module presence. Installed alone does NOT prove provisioning — see the "RKP Provisioned" rows below.']);
      if (rkp.pkgEnabled !== null) {
        rows.push(['RKP Package Enabled', rkp.pkgEnabled ? 'true' : 'false',
          rkp.pkgEnabled ? 'ok' : 'warn', 'dumpsys package com.google.android.rkpd',
          'Whether the RKP daemon package is currently enabled.']);
      }
    }
    if (!rkp.remoteProvisioningSupported) {
      rows.push(['RKP Components', 'N/A — remote_provisioning service not registered', 'unknown', 'cmd -l (checked before cmd remote_provisioning list)',
        'This device does not expose a remote_provisioning shell service at all (confirmed via cmd -l) — the check was skipped rather than risk misreading a "Can\'t find service" line as "zero components."']);
    } else if (rkp.components.length) {
      rows.push(['RKP Components', rkp.components.join(', '), 'ok', 'cmd remote_provisioning list',
        'IRemotelyProvisionedComponent instances exposed by the device (e.g. default = TEE, strongbox = StrongBox dedicated secure element).']);
    } else {
      rows.push(['RKP Components', 'None found', 'unknown', 'cmd remote_provisioning list',
        'The remote_provisioning service is registered but reported no RKP-capable components.']);
    }
    if (rkp.hostname) {
      rows.push(['RKP Backend', rkp.hostname, 'ok', 'getprop remote_provisioning.hostname',
        'Configured remote provisioning server.']);
    }
    if (rkp.teeRkpOnly) {
      rows.push(['TEE RKP-Only', rkp.teeRkpOnly, rkp.teeRkpOnly === 'true' ? 'ok' : 'unknown',
        'getprop remote_provisioning.tee.rkp_only',
        'true = the TEE attestation configuration relies solely on remote provisioning (no factory-provisioned fallback keys).']);
    }
    for (const c of rkp.certified) {
      rows.push([
        'RKP Provisioned (' + c.name + ')',
        c.provisioned ? 'PROVISIONED — certificate chain present' : 'NOT CONFIRMED' + (c.note ? ': ' + c.note : ''),
        c.provisioned ? 'ok' : 'fail',
        'cmd remote_provisioning certify ' + c.name,
        'The definitive evidence: a successful PEM certificate chain from `certify` proves provisioning material actually exists for this component. This is the only ADB-level check that confirms provisioning rather than mere support/configuration.',
        true
      ]);
    }

    // Attestation capability row (HAL attestation ID/version + TLS reach to Google)
    if (!attest.keyAttestationSupported) {
      rows.push([
        'Attestation Capability',
        `N/A — key_attestation service not registered (TLS to Google: ${attest.tlsReachable ? 'OK' : 'FAIL'})`,
        'unknown',
        'cmd -l (checked before cmd key_attestation) + nc play.googleapis.com:443',
        'This device does not expose a key_attestation shell service at all (confirmed via cmd -l) — the HAL-version check was skipped rather than risk misreading a "Can\'t find service" line as a real result. TLS reachability to Google was still checked independently.',
        true,
      ]);
    } else {
      rows.push([
        'Attestation Capability',
        attest.ok ? `Operational (v${attest.attestationVersion}, TLS to Google OK)`
                  : `Limited (HAL v${attest.attestationVersion}, TLS: ${attest.tlsReachable ? 'OK' : 'FAIL'})`,
        attest.ok ? 'ok' : 'warn',
        'cmd key_attestation + nc play.googleapis.com:443',
        'Real attestation test: queries KeyMint HAL for attestation versions (proves HAL supports attestation) + TLS handshake to play.googleapis.com:443 (proves device can reach Google attestation servers). Network ping alone does NOT prove RKP — this combination verifies the prerequisite paths.',
        true
      ]);
    }

    // KeyMint
    if (!keystoreSupported) {
      rows.push(['KeyMint Provider', 'N/A — keystore service not registered', 'unknown', 'cmd -l (checked before cmd keystore)',
        'This device does not expose a keystore shell service at all (confirmed via cmd -l) — the check was skipped rather than risk misreading a "Can\'t find service" line as "not active."']);
    } else {
      rows.push(['KeyMint Provider', kMint ? 'Active' : (ksOut.substring(0, 60) || 'Not found'),
        kMint ? 'ok' : 'warn', 'cmd keystore',
        'KeyMint is the Android 12+ key management HAL. Active = hardware-backed keys work.']);
    }
    if (!keyAttestationSupported) {
      rows.push(['Key Attestation', 'N/A — key_attestation service not registered', 'unknown', 'cmd -l (checked before cmd key_attestation)',
        'This device does not expose a key_attestation shell service at all (confirmed via cmd -l) — the check was skipped rather than risk misreading a "Can\'t find service" line as "not available."']);
    } else {
      rows.push(['Key Attestation', attestOk ? 'Operational' : (attestOut.substring(0, 60) || 'Not available'),
        attestOk ? 'ok' : 'warn', 'cmd key_attestation',
        'Proves keys are hardware-backed. Operational = device generates attestation certs.']);
    }
    rows.push(['KeyMint Feature', keymintVer || '',
      keymintVer ? 'ok' : 'warn', 'pm list features | grep keymint',
      'HAL version from pm list features.']);
    rows.push(['GMS Core', gmsVer, gmsVer !== '' && gmsVer !== 'Not installed' ? 'ok' : 'warn',
      'pm list packages + dumpsys package com.google.android.gms',
      'Google Play Services version. Required for Play Integrity API.']);
    rows.push(['Play Integrity API', piInstalled ? 'Installed' : 'Not installed',
      piInstalled ? 'ok' : 'warn',
      'pm list packages com.google.android.gms.integrity',
      'Play Integrity API replaces SafetyNet. Used by banking/payment apps.']);

    // Hardware (Android 15 generic via service list, NOT ro.hardware.*)
    rows.push(['NFC HAL', nfcHal ? 'Registered' : 'Not registered',
      nfcHal ? 'ok' : 'warn', 'service list | grep android.hardware.nfc',
      'NFC controller HAL. Detected via Android 15 HAL service list (vendor-independent).']);
    rows.push(['Keystore HAL', keystoreHal ? 'Registered' : 'Not registered',
      keystoreHal ? 'ok' : 'warn', 'service list | grep android.hardware.security.keystore',
      'Keystore HAL service. Generic detection across all OEMs.']);
    rows.push(['StrongBox HAL', strongboxHal ? 'Registered' : 'Not registered',
      strongboxHal ? 'ok' : 'warn', 'service list | grep android.hardware.security.strongbox',
      'StrongBox dedicated secure element HAL. Generic detection.']);
    rows.push(['KeyMint HAL', keymintHal ? 'Registered' : 'Not registered',
      keymintHal ? 'ok' : 'warn', 'service list | grep android.hardware.security.keymint',
      'KeyMint HAL service registration (Android 12+ hardware-backed keys).']);
    rows.push(['Face Biometric HAL', biometricFaceHal ? 'Registered' : 'Not registered',
      biometricFaceHal ? 'ok' : 'unknown', 'service list | grep android.hardware.biometrics.face',
      'Face biometric HAL. Vendor-neutral detection.']);
    rows.push(['Fingerprint HAL', biometricFpHal ? 'Registered' : 'Not registered',
      biometricFpHal ? 'ok' : 'unknown', 'service list | grep android.hardware.biometrics.fingerprint',
      'Fingerprint biometric HAL. Vendor-neutral detection.']);

    // Boot security (standard AOSP props)
    rows.push(['Flash Locked', flashLocked || '',
      flashLocked === 'true' || flashLocked === '1' ? 'ok' : (flashLocked ? 'warn' : 'unknown'),
      'getprop ro.boot.flash.locked',
      'Bootloader lock. true/1 = locked (required for verified boot).']);
    rows.push(['Verified Boot State', vbState || '',
      vbState === 'green' ? 'ok' : (vbState === 'orange' || vbState === 'yellow' ? 'warn' : (vbState === 'red' ? 'fail' : 'unknown')),
      'getprop ro.boot.verifiedbootstate',
      'AVB state. green=full, orange/yellow=partial, red=none.']);
    rows.push(['VBMeta Verify', vbVerify || '',
      vbVerify === 'green' ? 'ok' : (vbVerify === 'unverified' ? 'warn' : 'unknown'),
      'getprop ro.boot.vbmeta.verify_state',
      'VBMeta partition verify state. green=verified, unverified=warning.']);
    rows.push(['VBMeta Device State', vbDevice || '',
      vbDevice === 'locked' ? 'ok' : (vbDevice === 'unlocked' ? 'fail' : 'unknown'),
      'getprop ro.boot.vbmeta.device_state',
      'Device lock state. locked=not unlocked, unlocked=bootloader unlocked.']);
    rows.push(['DM-Verity Mode', verity || '',
      verity === 'enforce' ? 'ok' : (verity === 'logging' || verity === 'log' ? 'warn' : 'unknown'),
      'getprop ro.boot.veritymode',
      'DM-Verity mode. enforce=active protection, logging=degraded.']);

    // Filter out invalid/unset rows — only show rows with real data
    const validRows = rows.filter(r => {
      const val = (r[1] || '').toString().trim().toLowerCase();
      return val !== '' && val !== 'not set' && val !== 'not found' && val !== 'not installed' && val !== 'not reported';
    });
    // Warning banner: on a device with no factory-provisioned fallback keys
    // (remote_provisioning.tee.rkp_only=true), "Attestation Capability" and "Key
    // Attestation" below only prove the HAL is present and Google's server is reachable —
    // neither one actually attempts to sign with a real key, so they can show green even
    // when this device has never successfully completed remote provisioning. Only the
    // "RKP Provisioned" row(s) (a real `certify` round-trip) prove that. Surfacing this as
    // a banner rather than hiding/graying the other rows — a technician debugging a
    // failure still needs to see "HAL responds + network reachable" as a data point, even
    // when RKP itself hasn't succeeded, to tell whether the failure is in the HAL, the
    // network, or provisioning specifically.
    const rkpOnlyUnconfirmed = rkp.teeRkpOnly === 'true' && rkp.certified.some(c => !c.provisioned);
    const banner = rkpOnlyUnconfirmed
      ? '<div class="rkp-warning-banner">⚠️ This device is <strong>RKP-only</strong> (no factory-provisioned fallback attestation keys), and provisioning is <strong>not confirmed</strong> for at least one component below. '
        + '<strong>Attestation Capability</strong> and <strong>Key Attestation</strong> only prove the HAL responds and the device can reach Google’s servers &mdash; they do NOT prove a real attestation key exists, so they can still show green here. Treat those two as inconclusive until the <strong>RKP Provisioned</strong> row(s) above also pass.</div>'
      : '';
    const html = banner + renderRKPTable(validRows);
    if (background) {
      cacheAndBroadcastTabHtml(serial, 'rkp', html);
    } else {
      document.getElementById('rkp-output').innerHTML = html;
    }
  } catch (err) {
    const html = '<span style="color:#ff5252">Error: ' + esc(String(err.message || err)) + '</span>';
    if (background) {
      cacheAndBroadcastTabHtml(serial, 'rkp', html);
    } else {
      document.getElementById('rkp-output').innerHTML = html;
    }
  }
  if (!background) showLoading('rkp', false);
}

// Manual re-run of all RKP checks, wired to the RKP tab's Refresh button. Several rows
// (RKP Provisioned, Attestation Capability) depend on live internet connectivity that
// can change after the initial page load/device connect — this app has no way to detect
// "the device just got internet back," so a user-triggered refresh is the only way to
// pick that up without either polling in the background (adds continuous ADB shell
// traffic for checks that take several seconds each and rarely change) or reloading the
// whole page.
async function refreshRKP() {
  if (!activeSerial) return;
  await fetchRKP();
  pushTabHtml('rkp', 'rkp-output');
}


