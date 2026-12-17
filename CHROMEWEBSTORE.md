# Chrome Web Store Listing — BrowserPaw

> - Last Updated: 2026-12-08
> - Target Upload Version: `5.2.0` (Manifest V3)
> - Display Version: `5.2.0`
> - Store Status: Published (`kdghgnagnmhiajodpddfjelnfcdmdkac`)
> - Chrome Web Store URL: https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac

## Store Listing

**Extension Name** [REQUIRED]

```text
BrowserPaw
```

**Short Description / Manifest Summary** [REQUIRED — 121 / 132 chars]

```text
Local AI agent bridge for Chrome: automate tabs, inspect pages, run read-only workflows, and control site access locally.
```

**Detailed Description** [REQUIRED — Plain text, no Markdown, user-benefit focused]

```text
BrowserPaw connects your everyday Chrome browser to your local AI coding agent or command-line workflows so it can read pages, navigate tabs, capture screenshots, and run structured tasks using your real browser session — with full local control and zero cloud relay.

KEY FEATURES
• Local-first browser bridge — connects Chrome directly to the BrowserPaw companion tool running on your own computer.
• Real-time Agent Control — pause or resume agent actions instantly from the toolbar popup or lock pause across browser restarts.
• Granular Site Policy — restrict automation with an allowlist or blocklist of up to 64 hostnames while regular browsing stays untouched.
• Dedicated Tab & Window Modes — keep agent-created pages neatly organized in a color-coded tab group or a separate browser window.
• Visual Agent Cursor — optionally watch a subtle on-page pointer follow clicks and actions in Auto, Always, or Off mode.
• Overview & Activity Insights — track local companion days, streaks, interactive 14-day activity charts with metric comparison, an 8-week heatmap, capability breakdown, and achievement badges.
• Local Self-Learning — separate opt-ins for CLI steps and clicks, with site exclusions, configurable nightly scheduling and data retention.
• Built-in Workflow Marketplace — browse and install curated read-only site workflows with optional mirror acceleration.
• Local Backup & Diagnostics — export or restore your BrowserPaw configuration, inspect connection health, and clear temporary local outputs in one click.

HOW TO USE
1. Install the BrowserPaw extension from the Chrome Web Store and pin it to your Chrome toolbar.
2. Install the open-source local companion CLI on your computer (Node.js 22.6+):
   npm install -g browserpaw@latest
   browserpaw setup
3. Open the BrowserPaw Welcome Setup Assistant to confirm the local bridge is connected and choose your starter workflow mode.
4. Use the toolbar popup anytime to pause automation, switch Agent Cursor mode, or choose Tab vs. Window isolation.

PRIVACY & SECURITY
BrowserPaw runs strictly locally on your device. Page content, screenshots, and browser actions are delivered only to your local companion host over Chrome Native Messaging and are never sent to BrowserPaw developer servers, analytics providers, or third parties. Sensitive query parameters and URL credentials are redacted by default in diagnostic logs. Chrome internal pages and store pages are always protected.

PERMISSIONS EXPLAINED
• Read and change all your data on websites you visit — required so your local agent can inspect and interact with the specific websites or localhost apps you direct it to open, bounded by your Site Policy and Agent Control switch.
• Communicate with cooperating native applications — connects Chrome to the local BrowserPaw CLI companion installed on your computer.
• Tabs, tab groups, and navigation — opens, switches, isolates, and tracks loading states of task pages.
• Downloads, history, bookmarks, and cookies — accessed only when you explicitly run the corresponding local BrowserPaw command.
• Debugger — provides high-precision clicks, console/network diagnostics, device emulation, and PDF export on pages you target.

SUPPORT & SOURCE CODE
BrowserPaw is open source under AGPL-3.0-or-later.
Documentation & source: https://github.com/GoldenLoaf24h/browserpaw
Bug reports & support: https://github.com/GoldenLoaf24h/browserpaw/issues

Version 5.2.0 — Security hardening across CDP execution (`DOM.setFileInputFiles`, `Network.getCookies`, `Fetch.*`, `Runtime.evaluate`), Native Host agent-control fail-closed enforcement, unified SSRF/Fake-IP protection, stricter CDP/DOM TypeScript typing, and modular Options Center architecture alongside Overview Insights, interactive activity charts, Local Self-Learning, Persistent Pause, Site Policy, Marketplace, Backup, and Diagnostics.
```

**Primary Category** [REQUIRED]

```text
Developer Tools
```

**Primary Language** [REQUIRED]

```text
English
```

**Single Purpose** [REQUIRED — 1 narrow sentence]

```text
Provides a local-only bridge between Chrome and the user's locally installed BrowserPaw CLI so local AI agents can inspect and automate user-permitted web pages under instant pause and site-policy controls.
```

## Graphics & Assets

All store submission assets are generated and verified under `.artifacts/chrome-web-store/assets/` via `node scripts/generate-store-assets.mjs` (manifest report: `.artifacts/chrome-web-store/ASSETS-REPORT.json`).

| Asset                          | Dimensions                                       | Format                    | Status | Filename                                                             |
| ------------------------------ | ------------------------------------------------ | ------------------------- | ------ | -------------------------------------------------------------------- |
| Store Icon [REQUIRED]          | 128x128 px (96x96 art + 16px transparent margin) | 32-bit RGBA PNG           | Ready  | `.artifacts/chrome-web-store/assets/store-icon-128x128.png`          |
| Screenshot 1 [REQUIRED]        | 1280x800 px                                      | 24-bit RGB PNG (no alpha) | Ready  | `.artifacts/chrome-web-store/assets/screenshot-1-overview.png`       |
| Screenshot 2 [RECOMMENDED]     | 1280x800 px                                      | 24-bit RGB PNG (no alpha) | Ready  | `.artifacts/chrome-web-store/assets/screenshot-2-control-policy.png` |
| Screenshot 3 [RECOMMENDED]     | 1280x800 px                                      | 24-bit RGB PNG (no alpha) | Ready  | `.artifacts/chrome-web-store/assets/screenshot-3-learning.png`       |
| Screenshot 4 [RECOMMENDED]     | 1280x800 px                                      | 24-bit RGB PNG (no alpha) | Ready  | `.artifacts/chrome-web-store/assets/screenshot-4-marketplace.png`    |
| Screenshot 5 [RECOMMENDED]     | 1280x800 px                                      | 24-bit RGB PNG (no alpha) | Ready  | `.artifacts/chrome-web-store/assets/screenshot-5-dark-backup.png`    |
| Small Promo Tile [RECOMMENDED] | 440x280 px                                       | 24-bit RGB PNG (no alpha) | Ready  | `.artifacts/chrome-web-store/assets/promo-small-440x280.png`         |
| Marquee Promo Tile [OPTIONAL]  | 1400x560 px                                      | 24-bit RGB PNG (no alpha) | Ready  | `.artifacts/chrome-web-store/assets/promo-marquee-1400x560.png`      |

## Permissions Justification

Every permission declared in `manifest.json` is actively used by production code and maps directly to a user-invoked BrowserPaw capability. Copy the Justification column directly into the corresponding Chrome Web Store **Privacy practices** field.

| Permission        | Type             | Justification                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nativeMessaging` | permissions      | Required to communicate exclusively with the user's locally installed `com.browserpaw.nativehost` CLI companion over Chrome Native Messaging stdio so local AI agents can send explicit automation commands and receive structured results without any cloud server.                                                                                                                                                              |
| `tabs`            | permissions      | Required to list, focus, open, reload, close, and inspect tabs when the user runs local tab management, observation, navigation, or screenshot commands, and to keep agent tasks scoped to the intended tab.                                                                                                                                                                                                                      |
| `scripting`       | permissions      | Required to inject BrowserPaw's bundled, self-contained page inspection and interaction helpers (`inpage-engine.js`, `inject-scripts/*.js`) into user-targeted pages to build accessibility snapshots, extract structured text, click controls, and fill form inputs.                                                                                                                                                             |
| `downloads`       | permissions      | Required to observe, wait for, list, and report browser file downloads initiated during user-directed local automation tasks (`browserpaw download` and download completion watchdogs).                                                                                                                                                                                                                                           |
| `webRequest`      | permissions      | Required to passively observe HTTP request status, URLs, and timing on user-targeted tabs during local network diagnostic commands (`browserpaw network`) and post-action network settling checks. Query values and URL credentials are redacted by default.                                                                                                                                                                      |
| `webNavigation`   | permissions      | Required to detect page load completion, subframe navigation, and iframe hierarchies so actions wait reliably for navigation transitions and enforce the user's Site Policy and Task Domain Policy before acting on any frame.                                                                                                                                                                                                    |
| `debugger`        | permissions      | Required to attach Chrome DevTools Protocol (`chrome.debugger`) on demand to a user-targeted tab for high-precision pointer/keyboard dispatch, accessibility tree capture, console/network diagnostics, device emulation, PDF export, performance traces, and CSP-safe page evaluation.                                                                                                                                           |
| `storage`         | permissions      | Required to persist user preferences locally on-device in `chrome.storage.local` and `chrome.storage.session` (Agent Control pause state, Persistent Pause, Agent Cursor mode, Window isolation mode, Site Policy allowlist/blocklist, UI language/theme, onboarding state, and release-check cache). `chrome.storage.sync` is never used.                                                                                        |
| `tabGroups`       | permissions      | Required to group tabs opened during a BrowserPaw task into a dedicated, color-coded Chrome Tab Group (`Window Mode: Tab`) so automated tabs remain visually separated from the user's personal browsing tabs.                                                                                                                                                                                                                    |
| `history`         | permissions      | Required exclusively when the user explicitly runs local CLI `history` commands (`search`, `top`, `visits`, `rm`) to inspect or clean browsing history on their own machine. Never read or transmitted automatically in the background.                                                                                                                                                                                           |
| `bookmarks`       | permissions      | Required exclusively when the user explicitly runs local CLI `bookmarks` commands to search, list, create, or delete bookmarks on their own machine. Never accessed automatically in the background.                                                                                                                                                                                                                              |
| `cookies`         | permissions      | Required exclusively when the user explicitly runs local CLI `cookies` commands for local debugging or authenticated workflow automation on permitted sites. Never collected in the background or transmitted off-device.                                                                                                                                                                                                         |
| `alarms`          | permissions      | Required for Manifest V3 service worker keepalive scheduling, idle CDP debugger session cleanup, and bounded network capture timeouts without holding persistent background pages.                                                                                                                                                                                                                                                |
| `favicon`         | permissions      | Show cached website icons in the local plugin catalog without a third-party favicon service.                                                                                                                                                                                                                                                                                                                                      |
| `<all_urls>`      | host_permissions | Required because BrowserPaw is a general-purpose local browser automation bridge that operates on whichever websites or localhost development servers the user instructs their local AI agent to visit. Access is gated by the user's instant Agent Control pause toggle, Persistent Pause, Site Policy allowlist/blocklist (up to 64 hosts), and built-in blocks on `chrome://`, Chrome Web Store, and cloud metadata endpoints. |

## Privacy & Data Use

### Remote Code Declaration

- **Are you using remote code?** Select **No, I am not using Remote code** (all extension JS/CSS/WASM assets are bundled locally inside the extension package; no remote scripts are fetched or executed; the Chrome Web Store build compiled via `node scripts/pack-cws.mjs` eliminates all `eval` / `new Function` constructs and all off-store update requests with 0 static-scan hits).

### Data Collection Disclosure

Per Chrome Web Store's [User Data FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq), extensions must disclose user data they handle **even when data is processed and stored strictly locally on the user's device**.

**Does the extension handle user data?** Yes (strictly local on-device processing via Chrome Native Messaging; never transmitted to developer servers or third parties).

| Data Type                    | Handled / Disclosed?                                                 | Transmitted Off-Device? | Purpose                                                                                                             | Shared with Third Parties? |
| ---------------------------- | -------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| Personally identifiable info | No                                                                   | No                      | Not collected                                                                                                       | No                         |
| Health info                  | No                                                                   | No                      | Not collected                                                                                                       | No                         |
| Financial and payment info   | No                                                                   | No                      | Not collected                                                                                                       | No                         |
| Authentication info          | Yes (site cookies only on explicit CLI command)                      | No (local device only)  | Local debugging and user-directed cookie inspection via `browserpaw cookies`                                        | No                         |
| Personal communications      | No                                                                   | No                      | Not collected                                                                                                       | No                         |
| Location                     | No                                                                   | No                      | Not collected                                                                                                       | No                         |
| Web history                  | Yes (active URLs, navigation events, explicit CLI history/bookmarks) | No (local device only)  | Navigation tracking, Site Policy enforcement, and explicit `browserpaw history` / `bookmarks` commands              | No                         |
| User activity                | Yes (local aggregate command counts & explicit network diagnostics)  | No (local device only)  | Overview Insights dashboard and explicit `browserpaw network` diagnostics (credentials/queries redacted by default) | No                         |
| Website content              | Yes (targeted page text, accessibility tree, screenshots)            | No (local device only)  | Returning structured page state and screenshots to the user's local BrowserPaw CLI                                  | No                         |

### Data Use Certification (Limited Use)

- [x] I do not sell or transfer user data to third parties, outside of the approved use cases.
- [x] I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- [x] I do not use or transfer user data to determine creditworthiness or for lending purposes.

## Privacy Policy

**Privacy Policy URL** [REQUIRED — must return HTTP 200 publicly before submitting]

```text
https://github.com/GoldenLoaf24h/browserpaw/blob/main/PRIVACY.md
```

_(Published on the `main` branch of `GoldenLoaf24h/browserpaw` and verified publicly over HTTP 200.)_

## Distribution

- **Visibility:** `Public` (or `Unlisted` first if you want a smoke-test install from the store before public discovery)
- **Pricing:** Free (no in-app purchases)
- **Regions:** All regions (confirm EU DSA Non-Trader declaration on the Account tab first)

## Developer Info

- **Publisher Name:** GoldenLoaf24h (or your verified Chrome Web Store Developer Display Name)
- **Contact Email:** Use your verified email address configured on the Chrome Web Store **Account** tab
- **Homepage URL:** `https://github.com/GoldenLoaf24h/browserpaw`
- **Support URL:** `https://github.com/GoldenLoaf24h/browserpaw/issues`
- **License:** AGPL-3.0-or-later

## Reviewer Test Instructions

Paste into the Chrome Web Store reviewer instructions / testing notes field if prompted (or retain for review response):

```text
BrowserPaw is an open-source, local-first bridge connecting Chrome to a locally installed Node.js CLI (https://github.com/GoldenLoaf24h/browserpaw). No account, login, or external server is required.

1. Standalone UI Verification (no CLI installation needed):
   - Click the BrowserPaw toolbar icon to open the quick-control popup. Verify the Agent Control switch, Agent Cursor mode selector (Off / Auto / Always), Window Mode selector (Tab / Window), and Settings button.
   - Click the Settings button (or open the extension Options page) to inspect the Welcome Setup Assistant, Overview dashboard, Control tab (live-synced Agent Control toggle, Persistent Pause toggle, Site Policy allowlist/blocklist editor), Learning tab (opt-in local activity learning controls and schedule), Marketplace, Backup, and Diagnostics tabs.
   - Verify that toggling Agent Control, Agent Cursor, or Window Mode in either Popup or Options synchronizes immediately across both views.
   - When the local companion CLI is not installed, the extension degrades gracefully and displays a clear Disconnected status with local setup instructions (`browserpaw setup`).

2. Optional End-to-End Local Native Host Verification (Node.js 22.6+):
   - Run: `npm install -g browserpaw@latest && browserpaw setup`
   - Note: `browserpaw@5.1.0+` automatically registers the Chrome Web Store extension ID (`kdghgnagnmhiajodpddfjelnfcdmdkac`) in the local Native Messaging manifest `allowed_origins` during `browserpaw setup`.
   - Run `browserpaw status --json` to verify local loopback connection, `browserpaw open https://example.com` and `browserpaw observe` to verify page inspection, and toggle Agent Control off in the popup to confirm automation is immediately blocked.
```

## Version History

| Version | Date       | Changes                                                                                                                                                                                                                                      | Status    |
| ------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `5.2.0` | 2026-12-08 | Security hardening (`DOM.setFileInputFiles`, `Network.getCookies`, `Fetch.*`, `Runtime.evaluate`, fail-closed policy/agent-control), modular Options Center components, and stronger CDP/DOM protocol typing.                                | Staged    |
| `5.1.0` | 2026-12-03 | Initial Chrome Web Store release (Apple-styled Settings Center, Overview Insights, Guided Welcome Assistant, Persistent Pause, Site Policy allowlist/blocklist, Curated Read-Only Marketplace, Backup/Diagnostics, live Popup/Options sync). | Published |

## Review Notes & Pre-Submission Audit

### Critical Items Confirmed Before Submission

1. **Manifest `key` removal & Extension ID alignment (BLOCKING if skipped):**
   - Unpacked builds include `"key"` in `manifest.json` so local developer installs share fixed ID `acgijhnbfiojlegncoakpnllhbepgjnf`.
   - Chrome Web Store rejects new items whose uploaded ZIP contains a `"key"` field in `manifest.json`.
   - `pnpm pack:cws` builds `.artifacts/chrome-web-store/browserpaw-chrome-web-store-5.2.0.zip` with manifest `version` set to `5.2.0`. It omits the unpacked `key` and internal `browserpaw-build.json`. See `.artifacts/chrome-web-store/CWS-AUDIT-REPORT.json` for the archive checksum.
   - **Extension ID registered (`COMPLETED`):** Store-assigned 32-character Extension ID `kdghgnagnmhiajodpddfjelnfcdmdkac` (derived from the Chrome Web Store public key) has been added alongside the local unpacked ID in `app/native-server/src/cli-setup.ts` (`allowed_origins`).
2. **MV3 Remote Code (`Blue Argon`) & Off-Store Update Hardening (CLEARED):**
   - Built via `BROWSERPAW_CWS_BUILD=1` (`node scripts/pack-cws.mjs`): dead-code elimination removes `executeViaScripting` (`new Function` / `Function` = **0 hits**) and removes the popup's GitHub Releases update fetcher (**0 off-store update requests**, relying exclusively on Chrome Web Store automatic updates).
   - Verified by `.artifacts/chrome-web-store/CWS-AUDIT-REPORT.json`: `eval/new Function=0`, `document.write=0`, `importScripts=0`, `storage.sync=0`, `off-store updater=0`.
3. **Public Privacy Policy URL:**
   - `PRIVACY.md` is live on `main` and returns HTTP 200 publicly.
4. **Account prerequisites:**
   - Confirm **Contact Email** is verified and **EU DSA Trader / Non-Trader** status is declared on the Developer Console **Account** tab (free open-source personal projects typically declare **Non-Trader**; verify based on your own legal status).
5. **Expected review timeline:**
   - Because the extension requests `debugger`, `nativeMessaging`, `cookies`, `history`, `bookmarks`, `webRequest`, and `<all_urls>`, expect a manual in-depth review taking approximately 3 to 7+ business days.
