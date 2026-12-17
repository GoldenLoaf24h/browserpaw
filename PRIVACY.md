# Privacy Policy for BrowserPaw

**Last Updated**: December 8, 2026 (`v5.2.0`)

BrowserPaw is an open-source browser automation bridge connecting local AI Agents to Chrome via the `browserpaw` CLI, a local Native Messaging host (`com.browserpaw.nativehost`), and a Chrome Manifest V3 extension. BrowserPaw executes locally and does not collect remote telemetry, operate user accounts, or run cloud inference services.

---

## 1. Local-First Baseline & Network Boundaries

- **Loopback-Only Control Plane**: The Native host binds exclusively to loopback `127.0.0.1` (default port `12307`), validates the `Host` header, rejects browser `Origin` headers, and authenticates CLI requests using the 256-bit secret stored in `$BROWSERPAW_HOME/token` (default `~/.browserpaw/token`, or `%USERPROFILE%\.browserpaw\token` on Windows).
- **No Tracking Telemetry**: BrowserPaw includes no advertising trackers, analytics SDKs, crash-reporting uploads, or silent background telemetry. Built-in Jev/remote model inference from v4 is removed in v5.
- **Version Update Checks**:
  - **Chrome Web Store Extension Edition**: The Chrome Web Store build relies exclusively on Chrome Web Store automatic updates and makes **zero** outbound network requests to external developer or third-party servers.
  - **Unpacked Developer Extension Builds**: Unpacked developer builds installed manually outside the Chrome Web Store may check the paginated GitHub Releases API with sliding TTL caching (`chrome.storage.local`) solely to show an optional version badge when a newer published release includes `browserpaw-extension.zip`.
  - **CLI Update Check & On-Demand Auto-Update**: At most once every 24 hours per BrowserPaw home (with a 10-minute retry backoff on transient failure), the local CLI queries `https://registry.npmjs.org/browserpaw/latest` (2.5-second timeout, redirects disabled) for a newer stable release, and—unless `BROWSERPAW_NO_AUTO_UPDATE=1` is set—downloads and SHA-512-verifies the matching npm `.tgz` tarball into `~/.browserpaw/cli-versions/`. Set `BROWSERPAW_NO_UPDATE_CHECK=1` to disable all CLI update checks and downloads in offline or CI environments.
- **User- and Agent-Directed Requests**: Outside explicit browser commands, optional user-initiated Marketplace recipe downloads verified by SHA-256 hashes, and the documented CLI update checks above, BrowserPaw makes no outbound network requests. Browser commands (`open`, `nav`, `fetch`, `downloads`, etc.) only contact destinations instructed by the user or calling Agent, and remote file downloads enforce TCP-time SSRF checks (`safeLookup`) against private, loopback, link-local, and cloud metadata IP ranges.
- **Caller & AI Host Boundary**: Command receipts, DOM extracts, screenshots, network captures, and inspected browser data are returned to the local CLI caller (`stdout` or local files under `~/.browserpaw`). If your AI Agent or host transmits its conversation context or tool outputs to an external LLM provider, that outbound transfer is governed by your Agent host's configuration and privacy policy.

---

## 2. Chrome Web Store User Data Disclosure & Limited Use

Per the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq), extensions must disclose the categories of user data they handle **even when data is processed and stored strictly locally on the user's device**.

BrowserPaw handles the following categories **strictly on your local device** when explicitly triggered by you or your local CLI agent—never transmitted to BrowserPaw developer servers or third parties:

- **Website content**: Page text, accessibility snapshots, DOM metadata, screenshots, media details, and PDF exports from tabs you target.
- **Web history**: Active tab URLs, navigation lifecycle events, and (only on explicit `browserpaw history` or `browserpaw bookmarks` commands) local history and bookmark records.
- **Authentication information**: Site cookies accessed **only** when explicitly invoked via `browserpaw cookies` for debugging or authenticated workflows on permitted sites (`cookies list` returns metadata only unless `--values` plus `--url`/`--domain` scope is supplied). BrowserPaw never collects passwords or cookies in the background.
- **User activity**: Passive network metadata during user-triggered diagnostics or post-action settling (with query values and URL credentials redacted by default), plus local aggregate counts (companion days, streaks, top workflows, and top domains) saved on-device by the Native Host for the Overview Insights dashboard.
- **Optional activity learning**: Off by default. When enabled, each source learns on eligible sites except excluded domains and their subdomains. Previously granted exact-host scopes remain restricted until you switch. Excluding a domain removes matching activity and suggestions. The extension can record eligible clicks as a hostname, time, coarse control role, and structural fingerprint. The CLI can separately record successful task command templates with operands replaced by parameters. Learning does not collect page text, URL paths or queries, raw selectors, coordinates, form values, or keystrokes. It does not record activity in incognito tabs or send learning data to any remote service.
- **Site icons and export tools**: The marketplace uses packaged icons and Chrome's local favicon service. It does not send a list of sites to a third-party icon service. Only the explicit install button invokes pip to obtain the optional yt-dlp package from the Python package index. Selecting a reader does not install external tools or send video URLs to pip.

BrowserPaw does **not** handle personally identifiable information, health information, financial or payment information, personal communications, or physical location data.

- BrowserPaw does **not** sell or transfer user data to third parties.
- BrowserPaw does **not** use or transfer user data for purposes unrelated to its single core purpose.
- BrowserPaw does **not** use or transfer user data to determine creditworthiness or for lending purposes.

---

## 3. Local Data Storage, User Controls & Redaction Boundaries

- **On-Device Extension Storage Only**: Extension settings (`agentCursorMode`, `agentWindowMode`, `agentPausePersistent`, `agentSitePolicy`, `uiLanguage`, `themePreference`, onboarding state, and session-scoped `agentControlEnabled`) live exclusively in `chrome.storage.local` and `chrome.storage.session`. BrowserPaw never uses `chrome.storage.sync`.
- **Instant Pause & Site Policy Guardrails**: Toggle **Agent Control** off in the Popup or Options page for an immediate session pause, enable **Persistent Pause** across browser restarts, or configure a **Site Policy** allowlist/blocklist (up to 64 bare hostnames or IPs) in **Options -> Control**. Chrome internal pages (`chrome://`, `edge://`, Chrome Web Store) and cloud metadata endpoints are always blocked.
- **Bridge & Runtime State (`$BROWSERPAW_HOME`)**: Operational state lives locally under `~/.browserpaw` (Windows `%USERPROFILE%\.browserpaw`): `token` (mode `0o600`), `host.json`, `tasks.json`, `telemetry-summary.json`, `preferences.json`, `cli-update.json`, `cli-versions/`, `extension/`, and `out/`.
- **Learned Workflows & Secret-Free Backups**: Local site skills and recipes stay on disk under `skills/`, `recipes/`, and `learned-index.json`. Configuration backup exports (`Options -> Backup`) automatically strip secrets and tokens.
- **Local Learning Controls**: Use the extension's **Local Learning** settings or `browserpaw context learn status` to check consent and counts. Activity and generated suggestions are kept under `$BROWSERPAW_HOME`, excluded from BrowserPaw backups, and subject to the selected age limit and a storage cap. **Delete learning data** removes them without deleting explicitly saved recipes or altering the separate site-memory and diagnostics stores.
- **Secret Redaction & Scoped Data Access**:
  - DOM indexing masks password and payment-card values.
  - Output sanitization redacts authorization headers, cookies, Bearer/JWT tokens, query-string values, URL credentials, and common secret key-value fields in CLI receipts and diagnostic logs.
  - `storage` commands bind to a verified `documentId` and verify `location.origin` inside the active page.
  - File upload/download verification blocks access to sensitive paths (such as `.ssh`, `.aws`, `.gnupg`, `.config`, `.browserpaw`, `.chrome-mcp`, `.env`).

---

## 4. Chrome Permissions Justification

Declared in [wxt.config.ts](app/chrome-extension/wxt.config.ts):

| Permission                  | Justification                                                                                                                                                                                                |
| :-------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`debugger`**              | Dispatches native trusted CDP input events (`Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`), captures accessibility/console/network diagnostics, and exports PDF.                                      |
| **`nativeMessaging`**       | Establishes the local Chrome Native Messaging pipe to `com.browserpaw.nativehost`.                                                                                                                           |
| **`tabs`**                  | Discovers, opens, switches, reloads, closes, and manages browser tabs targeted by agent actions.                                                                                                             |
| **`scripting`**             | Injects bundled, self-contained in-page DOM perception and coordinate helpers into targeted pages.                                                                                                           |
| **`storage`**               | Persists local preferences (`agentCursorMode`, `agentWindowMode`, `agentPausePersistent`, `agentSitePolicy`, UI language/theme) and MV3 session state (`agentControlEnabled`) without `chrome.storage.sync`. |
| **`downloads`**             | Monitors and manages file downloads initiated by agent automation.                                                                                                                                           |
| **`webRequest`**            | Passively inspects network status and metadata during user-triggered diagnostics and action settling (redacting query values and URL credentials by default).                                                |
| **`webNavigation`**         | Coordinates subframe hierarchies, iframe navigation transitions, and Site Policy enforcement before acting.                                                                                                  |
| **`tabGroups`**             | Isolates agent-created tabs into dedicated, color-coded tab groups (`Window Mode: Tab`).                                                                                                                     |
| **`cookies`**               | Inspects or edits scoped cookies only when explicitly invoked via `browserpaw cookies`.                                                                                                                      |
| **`bookmarks` & `history`** | Searches or organizes local bookmarks and history only upon explicit `browserpaw bookmark` or `browserpaw history` invocation.                                                                               |
| **`alarms`**                | Schedules periodic MV3 service-worker keepalive, idle debugger cleanup, and capture timeout checks.                                                                                                          |
| **`<all_urls>`**            | Enables local browser automation across arbitrary websites or localhost apps requested by the user, strictly bounded by Agent Control pause and Site Policy rules.                                           |

---

## 5. Data Retention, Source Transparency & Contact

- **Transient State**: In-memory DOM trees, coordinate caches, and agent cursor overlays are volatile and released on tab closure.
- **Retention & Uninstall**: Retained artifacts under `~/.browserpaw/out` are pruned automatically for completed tasks and can be cleared anytime from **Options -> Diagnostics**. `browserpaw uninstall` removes the host registration and extension copy while keeping learned recipes; `browserpaw uninstall --purge` removes BrowserPaw data inside `~/.browserpaw`.
- **Security & Auditability**: BrowserPaw is open-source under AGPL-3.0-or-later. See [SECURITY.md](SECURITY.md) for enforced security boundaries and vulnerability reporting, or inspect the source at [https://github.com/GoldenLoaf24h/browserpaw](https://github.com/GoldenLoaf24h/browserpaw).
- **Contact & Support**: Open an issue at [https://github.com/GoldenLoaf24h/browserpaw/issues](https://github.com/GoldenLoaf24h/browserpaw/issues) or reach the publisher via the verified contact email displayed on the Chrome Web Store listing page.
