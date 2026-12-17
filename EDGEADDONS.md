# Microsoft Edge Add-ons Listing — BrowserPaw

> - Last Updated: 2026-12-08
> - Target Version: `5.2.0` (Manifest V3)
> - Store Status: Published (`kicdjjpdheljnbcoepjpaaecjlinobfo`)
> - Edge Add-ons URL: https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo
> - Store Package: `.artifacts/edge-addons/browserpaw-edge-addons-5.2.0.zip`
> - Build Command: `pnpm pack:edge` (or `node scripts/pack-edge.mjs`)

## Store Listing

**Extension Name** [REQUIRED]

```text
BrowserPaw
```

**Short Description / Manifest Summary** [REQUIRED — 129 / 132 chars]

```text
Local AI agent bridge for Microsoft Edge: automate tabs, inspect pages, run read-only workflows, and control site access locally.
```

**Detailed Description** [REQUIRED — Plain text, no Markdown, user-benefit focused]

```text
BrowserPaw connects your everyday Microsoft Edge browser to your local AI coding agent or command-line workflows so it can read pages, navigate tabs, capture screenshots, and run structured tasks using your real browser session — with full local control and zero cloud relay.

KEY FEATURES
• Local-first browser bridge — connects Microsoft Edge directly to the BrowserPaw companion tool running on your own computer.
• Real-time Agent Control — pause or resume agent actions instantly from the toolbar popup or lock pause across browser restarts.
• Granular Site Policy — restrict automation with an allowlist or blocklist of up to 64 hostnames while regular browsing stays untouched.
• Dedicated Tab & Window Modes — keep agent-created pages neatly organized in a color-coded tab group or a separate browser window.
• Visual Agent Cursor — optionally watch a subtle on-page pointer follow clicks and actions in Auto, Always, or Off mode.
• Overview & Activity Insights — track local companion days, streaks, an interactive 14-day activity chart that switches between line, area, bar, step, and trend views, an 8-week heatmap, capability breakdown, and achievement badges.
• Self-Learning Workbench — opt in to local click and CLI learning, exclude sites, schedule nightly or custom scans, and choose a retention window from one day to forever.
• Built-in Workflow Marketplace — browse and install curated read-only site workflows with optional mirror acceleration.
• Local Backup & Diagnostics — export or restore your BrowserPaw configuration, inspect connection health, and clear temporary local outputs in one click.

HOW TO USE
1. Install the BrowserPaw extension from Microsoft Edge Add-ons and pin it to your Edge toolbar.
2. Install the open-source local companion CLI on your computer (Node.js 22.6+):
   npm install -g browserpaw@latest
   browserpaw setup
3. Open the BrowserPaw Welcome Setup Assistant to confirm the local bridge is connected and choose your starter workflow mode.
4. Use the toolbar popup anytime to pause automation, switch Agent Cursor mode, or choose Tab vs. Window isolation.

PRIVACY & SECURITY
BrowserPaw runs strictly locally on your device. Page content, screenshots, and browser actions are delivered only to your local companion host over Native Messaging and are never sent to BrowserPaw developer servers, analytics providers, or third parties. Sensitive query parameters and URL credentials are redacted by default in diagnostic logs. Edge internal pages and extension store pages are always protected.

PERMISSIONS EXPLAINED
• Read and change all your data on websites you visit — required so your local agent can inspect and interact with the specific websites or localhost apps you direct it to open, bounded by your Site Policy and Agent Control switch.
• Communicate with cooperating native applications — connects Edge to the local BrowserPaw CLI companion installed on your computer.
• Tabs, tab groups, and navigation — opens, switches, isolates, and tracks loading states of task pages.
• Downloads, history, bookmarks, and cookies — accessed only when you explicitly run the corresponding local BrowserPaw command.
• Debugger — provides high-precision clicks, console/network diagnostics, device emulation, and PDF export on pages you target.

SUPPORT & SOURCE CODE
BrowserPaw is open source under AGPL-3.0-or-later.
Documentation & source: https://github.com/GoldenLoaf24h/browserpaw
Bug reports & support: https://github.com/GoldenLoaf24h/browserpaw/issues

Version 5.2.0 — Security hardening across CDP execution (`DOM.setFileInputFiles`, `Network.getCookies`, `Fetch.*`, `Runtime.evaluate`), Native Host agent-control fail-closed enforcement, unified SSRF/Fake-IP protection, stricter CDP/DOM TypeScript typing, and modular Options Center architecture alongside Overview Insights, interactive activity charts, Self-Learning, Persistent Pause, Site Policy, Marketplace, Backup, and Diagnostics.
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
Provides a local-only bridge between Microsoft Edge and the user's locally installed BrowserPaw CLI so local AI agents can inspect and automate user-permitted web pages under instant pause and site-policy controls.
```

## Graphics & Assets

All store submission assets are generated into `.artifacts/edge-addons/assets/` by
`node scripts/generate-store-assets.mjs`. The screenshots reuse the same visual system as the Chrome
Web Store set; Edge adds a Self-Learning screenshot and a 300x300 logo, and treats the 440x280 small
promotional tile as required for search discoverability.

| Asset                                                   | Dimensions  | Format                    | Status                        | Filename                          |
| ------------------------------------------------------- | ----------- | ------------------------- | ----------------------------- | --------------------------------- |
| Store Logo [REQUIRED]                                   | 300x300 px  | PNG (alpha allowed)       | Ready                         | `store-icon-300x300.png`          |
| Screenshot 1 [REQUIRED]                                 | 1280x800 px | 24-bit RGB PNG (no alpha) | Ready — Overview              | `screenshot-1-overview.png`       |
| Screenshot 2 [RECOMMENDED]                              | 1280x800 px | 24-bit RGB PNG (no alpha) | Ready — Control & Site Policy | `screenshot-2-control-policy.png` |
| Screenshot 3 [RECOMMENDED]                              | 1280x800 px | 24-bit RGB PNG (no alpha) | Ready — Self-Learning         | `screenshot-3-learning.png`       |
| Screenshot 4 [RECOMMENDED]                              | 1280x800 px | 24-bit RGB PNG (no alpha) | Ready — Marketplace           | `screenshot-4-marketplace.png`    |
| Screenshot 5 [RECOMMENDED]                              | 1280x800 px | 24-bit RGB PNG (no alpha) | Ready — Dark Backup           | `screenshot-5-dark-backup.png`    |
| Screenshot 6 [RECOMMENDED]                              | 1280x800 px | 24-bit RGB PNG (no alpha) | Ready — Welcome Setup         | `screenshot-6-welcome.png`        |
| Small Promotional Tile [REQUIRED for search visibility] | 440x280 px  | 24-bit RGB PNG (no alpha) | Ready                         | `promo-small-440x280.png`         |
| Large Promotional Tile [OPTIONAL]                       | 1400x560 px | 24-bit RGB PNG (no alpha) | Ready                         | `promo-large-1400x560.png`        |

Edge Add-ons accepts up to six screenshots. Keep the first screenshot focused on Overview because
it is the card image most visitors see first.

## Permissions Justification

Every permission declared in `manifest.json` is actively used by production code and maps directly
to a user-invoked BrowserPaw capability. Copy the Justification column into the corresponding
Partner Center privacy-practices field.

| Permission        | Type             | Justification                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nativeMessaging` | permissions      | Required to communicate exclusively with the user's locally installed `com.browserpaw.nativehost` CLI companion over Native Messaging stdio so local AI agents can send explicit automation commands and receive structured results without any cloud server.                                                                                                                                                                                     |
| `tabs`            | permissions      | Required to list, focus, open, reload, close, and inspect tabs when the user runs local tab management, observation, navigation, or screenshot commands, and to keep agent tasks scoped to the intended tab.                                                                                                                                                                                                                                      |
| `scripting`       | permissions      | Required to inject BrowserPaw's bundled, self-contained page inspection and interaction helpers (`inpage-engine.js`, `inject-scripts/*.js`) into user-targeted pages to build accessibility snapshots, extract structured text, click controls, and fill form inputs.                                                                                                                                                                             |
| `downloads`       | permissions      | Required to observe, wait for, list, and report browser file downloads initiated during user-directed local automation tasks (`browserpaw download` and download completion watchdogs).                                                                                                                                                                                                                                                           |
| `webRequest`      | permissions      | Required to passively observe HTTP request status, URLs, and timing on user-targeted tabs during local network diagnostic commands (`browserpaw network`) and post-action network settling checks. Query values and URL credentials are redacted by default.                                                                                                                                                                                      |
| `webNavigation`   | permissions      | Required to detect page load completion, subframe navigation, and iframe hierarchies so actions wait reliably for navigation transitions and enforce the user's Site Policy and Task Domain Policy before acting on any frame.                                                                                                                                                                                                                    |
| `debugger`        | permissions      | Required to attach the DevTools Protocol on demand to a user-targeted tab for high-precision pointer/keyboard dispatch, accessibility tree capture, console/network diagnostics, device emulation, PDF export, performance traces, and CSP-safe page evaluation.                                                                                                                                                                                  |
| `storage`         | permissions      | Required to persist user preferences locally on-device in local and session storage (Agent Control pause state, Persistent Pause, Agent Cursor mode, Window isolation mode, Site Policy allowlist/blocklist, Self-Learning settings, UI language/theme, and onboarding state). Cloud sync storage is never used.                                                                                                                                  |
| `tabGroups`       | permissions      | Required to group tabs opened during a BrowserPaw task into a dedicated, color-coded tab group (`Window Mode: Tab`) so automated tabs remain visually separated from the user's personal browsing tabs.                                                                                                                                                                                                                                           |
| `history`         | permissions      | Required exclusively when the user explicitly runs local CLI `history` commands (`search`, `top`, `visits`, `rm`) to inspect or clean browsing history on their own machine. Never read or transmitted automatically in the background.                                                                                                                                                                                                           |
| `bookmarks`       | permissions      | Required exclusively when the user explicitly runs local CLI `bookmarks` commands to search, list, create, or delete bookmarks on their own machine. Never accessed automatically in the background.                                                                                                                                                                                                                                              |
| `cookies`         | permissions      | Required exclusively when the user explicitly runs local CLI `cookies` commands for local debugging or authenticated workflow automation on permitted sites. Never collected in the background or transmitted off-device.                                                                                                                                                                                                                         |
| `alarms`          | permissions      | Required for Manifest V3 service worker keepalive scheduling, idle debugger session cleanup, and bounded network capture timeouts without holding persistent background pages.                                                                                                                                                                                                                                                                    |
| `favicon`         | permissions      | Show cached website icons in the local plugin catalog without a third-party favicon service.                                                                                                                                                                                                                                                                                                                                                      |
| `<all_urls>`      | host_permissions | Required because BrowserPaw is a general-purpose local browser automation bridge that operates on whichever websites or localhost development servers the user instructs their local AI agent to visit. Access is gated by the user's instant Agent Control pause toggle, Persistent Pause, Site Policy allowlist/blocklist (up to 64 hosts), and built-in blocks on internal browser pages, extension store pages, and cloud metadata endpoints. |

## Privacy & Data Use

### Remote Code Declaration

- **Are you using remote code?** Select **No, I am not using Remote code**. All extension
  JavaScript, CSS, and WASM assets are bundled locally inside the extension package. The Edge build
  compiled via `node scripts/pack-edge.mjs` removes every `eval` / `new Function` construct and the
  off-store GitHub update fetcher (0 static-scan hits), and Microsoft Edge Add-ons manages updates.

### Data Collection Disclosure

BrowserPaw handles user data strictly locally on-device through Native Messaging and never transmits
it to developer servers or third parties.

| Data Type                    | Handled / Disclosed?                                                                          | Transmitted Off-Device? | Purpose                                                                                                                                 | Shared with Third Parties? |
| ---------------------------- | --------------------------------------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| Personally identifiable info | No                                                                                            | No                      | Not collected                                                                                                                           | No                         |
| Health info                  | No                                                                                            | No                      | Not collected                                                                                                                           | No                         |
| Financial and payment info   | No                                                                                            | No                      | Not collected                                                                                                                           | No                         |
| Authentication info          | Yes (site cookies only on explicit CLI command)                                               | No (local device only)  | Local debugging and user-directed cookie inspection via `browserpaw cookies`                                                            | No                         |
| Personal communications      | No                                                                                            | No                      | Not collected                                                                                                                           | No                         |
| Location                     | No                                                                                            | No                      | Not collected                                                                                                                           | No                         |
| Web history                  | Yes (active URLs, navigation events, explicit CLI history/bookmarks)                          | No (local device only)  | Navigation tracking, Site Policy enforcement, and explicit `browserpaw history` / `bookmarks` commands                                  | No                         |
| User activity                | Yes (local aggregate command counts, opt-in click learning, and explicit network diagnostics) | No (local device only)  | Overview Insights, the Self-Learning workbench, and explicit `browserpaw network` diagnostics (credentials/queries redacted by default) | No                         |
| Website content              | Yes (targeted page text, accessibility tree, screenshots)                                     | No (local device only)  | Returning structured page state and screenshots to the user's local BrowserPaw CLI                                                      | No                         |

### Data Use Certification

- [x] I do not sell or transfer user data to third parties, outside of the approved use cases.
- [x] I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- [x] I do not use or transfer user data to determine creditworthiness or for lending purposes.

## Privacy Policy

**Privacy Policy URL** [REQUIRED — must return HTTP 200 publicly before submitting]

```text
https://github.com/GoldenLoaf24h/browserpaw/blob/main/PRIVACY.md
```

## Distribution

- **Visibility:** Public (or Hidden first if you want a smoke-test install from the store before public discovery)
- **Pricing:** Free (no in-app purchases)
- **Markets:** All available markets

## Developer Info

- **Publisher Name:** GoldenLoaf24h (or your verified Partner Center publisher display name)
- **Contact Email:** Use your verified email address configured in Partner Center
- **Homepage URL:** `https://github.com/GoldenLoaf24h/browserpaw`
- **Support URL:** `https://github.com/GoldenLoaf24h/browserpaw/issues`
- **License:** AGPL-3.0-or-later

## Reviewer Test Instructions

Paste into the Partner Center reviewer notes field:

```text
BrowserPaw is an open-source, local-first bridge connecting Microsoft Edge to a locally installed Node.js CLI (https://github.com/GoldenLoaf24h/browserpaw). No account, login, or external server is required.

1. Standalone UI Verification (no CLI installation needed):
   - Click the BrowserPaw toolbar icon to open the quick-control popup. Verify the Agent Control switch, Agent Cursor mode selector (Off / Auto / Always), Window Mode selector (Tab / Window), and Settings button.
   - Click the Settings button (or open the extension Options page) to inspect the Welcome Setup Assistant, Overview dashboard with interactive activity charts, Control tab (live-synced Agent Control toggle, Persistent Pause toggle, Site Policy allowlist/blocklist editor), Self-Learning tab, Marketplace, Backup, and Diagnostics tabs.
   - Verify that toggling Agent Control, Agent Cursor, or Window Mode in either Popup or Options synchronizes immediately across both views.
   - When the local companion CLI is not installed, the extension degrades gracefully and displays a clear Disconnected status with local setup instructions (`browserpaw setup`).

2. Optional End-to-End Local Native Host Verification (Node.js 22.6+):
   - Run: `npm install -g browserpaw && browserpaw setup --browser edge`
   - For a Microsoft Edge Add-ons install, run `browserpaw setup --browser edge --extension-id <EDGE_EXTENSION_ID>`. This persists the Partner Center extension ID in the Native Messaging manifest `allowed_origins`; later `browserpaw setup` and `browserpaw doctor --fix` runs preserve it.
   - Run `browserpaw status --json` to verify the local loopback connection, `browserpaw open https://example.com` and `browserpaw observe` to verify page inspection, and toggle Agent Control off in the popup to confirm automation is immediately blocked.
```

## Version History

| Version | Date       | Changes                                                                                                                                                                                                                                                                                                                     | Status    |
| ------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `5.2.0` | 2026-12-08 | Security hardening (`DOM.setFileInputFiles`, `Network.getCookies`, `Fetch.*`, `Runtime.evaluate`, fail-closed policy/agent-control), modular Options Center components, and stronger CDP/DOM protocol typing.                                                                                                               | Staged    |
| `5.1.0` | 2026-12-08 | Initial Microsoft Edge Add-ons release (`kicdjjpdheljnbcoepjpaaecjlinobfo`): redesigned Settings Center, interactive Overview charts, Self-Learning workbench, Guided Welcome Assistant, Persistent Pause, Site Policy allowlist/blocklist, curated read-only Marketplace, Backup/Diagnostics, and live Popup/Options sync. | Published |

## Review Notes & Pre-Submission Audit

### Edge Certification Checklist

1. **No `update_url` in `manifest.json`:** Microsoft Edge Add-ons manages updates through Partner
   Center. The Edge build never declares `update_url`. `auditEdgeBuild` fails the package if the
   field appears.
2. **Edge-branded metadata:** Neither `manifest.name` nor `manifest.description` may mention Chrome.
   The Edge description names `Microsoft Edge` explicitly. The audit rejects leftover Chrome
   branding.
3. **No `key` in `manifest.json`:** `pnpm pack:edge` omits the unpacked-development key, the internal
   `browserpaw-build.json`, source maps, and Markdown files.
4. **MV3 hardening:** The Edge build reuses the Chrome Web Store store-build defines, so dead-code
   elimination removes `new Function` and the GitHub Releases update checker. `eval`,
   `document.write`, `importScripts`, and `storage.sync` scans must all report zero hits.
5. **Edge Native Messaging registration:** `browserpaw setup --browser edge` writes
   `%APPDATA%\Microsoft\Edge\NativeMessagingHosts\com.browserpaw.nativehost.json` and registers the
   matching `HKCU\Software\Microsoft\Edge\NativeMessagingHosts` key on Windows. macOS and Linux use
   the official Microsoft Edge directories.
6. **Store-assigned extension ID:** After uploading the draft package, copy the extension ID that
   Partner Center assigns and run
   `browserpaw setup --browser edge --extension-id <EDGE_EXTENSION_ID>`. The ID is persisted in
   `installation.json` and included in every Native Messaging manifest registered for Edge, and
   later `browserpaw setup` and `browserpaw doctor --fix` runs preserve it. The store ZIP has no
   `key`, so the unpacked Edge build's ID is derived from its load path; use the ID shown in
   `edge://extensions` for local testing. Changing the local Native Messaging manifest does not
   change the store ZIP and does not require re-uploading it.
7. **Account prerequisites:** Confirm the Partner Center contact email is verified and complete the
   publisher verification and tax/payout profile if Partner Center requests it.
8. **Expected review timeline:** Because the extension requests `debugger`, `nativeMessaging`,
   `cookies`, `history`, `bookmarks`, `webRequest`, and `<all_urls>`, expect a manual in-depth
   review taking several business days.

### Local Sideload Verification

1. Run `pnpm pack:edge` and confirm
   `.artifacts/edge-addons/EDGE-AUDIT-REPORT.json` reports `passed: true`.
2. Open `edge://extensions`, enable **Developer mode**, click **Load unpacked**, and select
   `app/chrome-extension/.wxt/edge-output/chrome-mv3`. For a fixed-ID development fallback, use the
   staged `~/.browserpaw/extension` directory refreshed by `browserpaw setup --browser edge`; that
   fallback uses the unpacked development key and is not the Edge Add-ons ZIP.
3. Confirm the popup, Options Overview, Control, Self-Learning, Marketplace, Backup, and Diagnostics
   pages render, and that `browserpaw status --strict-build` reports a connected Edge host.
