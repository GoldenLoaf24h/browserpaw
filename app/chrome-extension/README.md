# BrowserPaw Chrome Extension (MV3) 🧩

This package contains the Google Chrome Manifest V3 extension connector for **BrowserPaw** (workspace package `chrome-mcp-server`), built with [WXT](https://wxt.dev/) and Vue 3. It connects the user's desktop Chrome/Chromium profile to the local `com.browserpaw.nativehost` Native Messaging host and executes browser actions via the Chrome DevTools Protocol (CDP) and isolated-world content scripts.

---

## 🏗️ Architecture & Core Components

```
app/chrome-extension/
├── entrypoints/
│   ├── background/             # MV3 Service Worker & Browser Tool Executors
│   │   ├── native-host.ts      # Native Messaging pipe listener & sender authentication guard
│   │   ├── index.ts            # Extension initialization, keepalive, and error reporting
│   │   └── tools/browser/      # Internal browser executors dispatched by the v5 Native host
│   ├── agent-cursor.content.ts # Closed Shadow DOM virtual mouse overlay with spring physics
│   ├── inpage-engine.ts        # Isolated-world DOM indexing, 1-based indexing, WeakRef mapping
│   └── popup/                  # Extension popup UI (bridge status, Agent Control, cursor & window mode, update badge)
├── utils/
│   ├── cdp-session-manager.ts  # CDP session pooling, domain ref-counting & anti-hang detachment
│   ├── session-tab-affinity.ts # Multi-turn tab binding backed by chrome.storage.session
│   ├── tab-group-manager.ts    # Agent tab grouping and orphan cleanup backed by storage.session
│   ├── tab-favicon.ts          # Agent glowing favicon state backed by storage.session
│   └── action-watchdog.ts      # MutationObserver & network in-flight settle detectors
└── tests/                      # Vitest regression tests (counts recorded by pnpm verify)
```

---

## 🛡️ Security & Lifecycle Hardening Guarantees

1. **Strict Sender Authentication**:
   `chrome.runtime.onMessage` in `native-host.ts` verifies `_sender.id === chrome.runtime.id` and immediately rejects any message with `_sender.tab`. Content scripts in untrusted web pages cannot invoke background tools or read security tokens.

2. **DOM XSS Defense**:
   All dynamic UI overlays (`agent-cursor.content.ts`, human intervention banner) use safe DOM creation APIs (`document.createElement`, `document.createTextNode`, `textContent`) within a closed Shadow DOM, completely eliminating `innerHTML` injection vulnerabilities.

3. **Document Index Namespace & Cross-Frame Isolation**:
   In-page indexing scripts execute in isolated worlds. Replaced frame index remapping with persistent document namespaces (`reserveIndexNamespaces` keyed by Chrome `documentId`), allocating globally distinct, non-overlapping index ranges across main frames and subframes. Disconnected nodes immediately invalidate on query, and namespace counters persist to storage to prevent reference collisions across service worker restarts.

4. **CDP Domain-Level Reference Counting**:
   `CDPSessionManager` tracks domain enablement references (`enableDomain` / `disableDomain`). Core domains (`Page`, `Network`) remain permanently enabled while the session is active, preventing background dialog and settle monitors from breaking.

5. **Anti-Hang Force Detachment**:
   `detach(tabId, 'timeout-guard')` and `detachDebugger(tabId)` forcefully detach the physical debugger (`chrome.debugger.detach`) and clean up sessions and domain reference counts, preventing debugger deadlocks on hung pages.

6. **MV3 Session Storage Persistence**:
   `SessionTabAffinityManager`, `TabGroupManager`, and `TabFaviconManager` synchronize their state with `chrome.storage.session`. When Chrome terminates the background service worker after 30 seconds of inactivity, states are rehydrated on wakeup.

7. **Zero-Leak Offscreen Background Capture**:
   Screenshots of inactive tabs (`active: false`) strictly use CDP `Page.captureScreenshot(fromSurface: true)`. Chrome's `captureVisibleTab` is never used for background tabs, preventing visual leaks of the user's active window and eliminating `requestAnimationFrame` freezes.

8. **Active Tab Close Protection**:
   `chrome_close_tabs` requires explicit `confirm: true` or session tab affinity (`sessionId`) when closing tabs without explicit `tabIds` or `url`, preventing accidental closure of the user's active window.

---

## 🚀 Building & Loading

### Development

```bash
# Start development watcher
pnpm --filter chrome-mcp-server dev
```

### Production Build

```bash
# Build production bundle
pnpm --filter chrome-mcp-server build
```

The output bundle is generated at:

```
app/chrome-extension/.output/chrome-mv3
```

### Loading in Chrome

For everyday use, install **[BrowserPaw from the Chrome Web Store](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac)** and run `browserpaw setup`. To load a local development or unpacked build:

1. Register the v5 Native Messaging host (`browserpaw setup`) or deploy locally via `pnpm build:deploy`.
2. Open Chrome and navigate to `chrome://extensions/` (or `chromium://extensions/`).
3. Enable **Developer mode** in the top right corner.
4. Click **Load unpacked** and select the unpacked extension directory (e.g. `~/.browserpaw/extension` or your configured local sync directory).

---

## 🧪 Testing

The extension test suite runs via Vitest with mocked Chrome MV3 and CDP environments:

```bash
pnpm --filter chrome-mcp-server test
```

Run `pnpm verify` at the repository root to record complete Vitest, Jest, script, and documentation gate counts.
