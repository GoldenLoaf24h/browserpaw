# BrowserPaw Ultimate Edition Verification Record

Recorded on `2026-12-21` on Windows (`win32-x64`, Node `v22.22.1`) for the local
`5.2.0` candidate (no version bump, no push, no tag, no Native Host registry
modification, no Windows network changes).

## 1. Active Host Slot & Deployed Build Parity (`LV-01`)

- **Active Native Host slot**: `5.2.0-7c457f2522294272`
  - Committed via `host activate --slot 5.2.0-7c457f2522294272 --json`
  - Verified running PID `17240` on `127.0.0.1:12307` (`instanceId`: `d43116da-61e7-45ce-ae4b-d1f9956d85c1`)
  - `host status --json`: `reachable: true`, `idle: true`, `launcherVersion: 1`, `supportsStagedUpdate: true`, `capabilitiesProbeOk: true`, `readOnlyTabsProbeOk: true`, `nativeProtocolOk: true`
  - Includes the one-shot `EACCES` fallback to `127.0.0.1:0` (when `BROWSERPAW_PORT` is unset) and `requestedPort` reuse on `START`
- **Native package digest** (`latest.json`): `648055f44919c447c0290aae018cc20ce0684ccb23cec61888bc092e2e99a027`
- **Deployed extension folder**: `D:\workspace\browserpaw-dev` (`acgijhnbfiojlegncoakpnllhbepgjnf`)
  - Latest verified & deployed `buildId`: **`paw-6dfacbb3449d`** (`2026-12-21T06:06:51.161Z`)
  - `sourceHash`: `2594c2a18233b3331f7fab2739f90c7f6f95bec4c6494b7ee1c0fe610e777708`
  - `pnpm build:deploy` and `pnpm verify:delivery` both exited `0`
- **Daily Chrome reload note**:
  - Prior build `paw-bd8cfcb84f68` was reloaded and matched the Host handshake (`buildComparison: match`) during the initial LV pass.
  - After applying the `input[type='password']` styling fix, `chrome.tabs.create` `/manage` navigation fix, Option A `/manage` entry convergence, Marketplace uniform card sizing, and zero category-switch page transitions, `paw-6dfacbb3449d` was deployed to `D:\workspace\browserpaw-dev`; daily Chrome needs one reload click in `chrome://extensions` to load `paw-6dfacbb3449d`.

## 2. Loopback `/manage` & API Security Probes (`LV-02`)

Probed live against `http://127.0.0.1:12307` (PID `17240`, slot `5.2.0-7c457f2522294272`) without printing secrets or tokens:

| Probe                                                     | Expected                                        | Actual                                                                                                                                                                                          |
| --------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /ping`                                               | `200`, `protocol: 1`                            | `200`, `hostSlotId: 5.2.0-7c457f2522294272`, `launcherVersion: 1`                                                                                                                               |
| `GET /manage` (loopback Host, no cross-site header)       | `200`, strict CSP, no token/SearXNG             | `200`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, nonce CSP with `frame-ancestors 'none'`, `safeHttpHref` present, token leak `false`, SearXNG `false`                         |
| `GET /manage` with `Host: evil.example:12307`             | `403`                                           | `403`                                                                                                                                                                                           |
| `POST /v1/management` with `Host: evil.example:12307`     | `403`                                           | `403`                                                                                                                                                                                           |
| `GET /manage` with `Origin: https://evil.example`         | `403`                                           | `403`                                                                                                                                                                                           |
| `POST /v1/management` with `Origin: https://evil.example` | `403`                                           | `403`                                                                                                                                                                                           |
| `POST /v1/management` without `X-BrowserPaw-Token`        | `401`                                           | `401`                                                                                                                                                                                           |
| `local_management_status` (authenticated)                 | Loopback only, remote disabled                  | `200`, `listenHost: 127.0.0.1`, `remoteTransportEnabled: false`, `remoteTransportInterface: reserved_v1`, `tokenRequired: true`, no token leak                                                  |
| `search_config_get` (authenticated)                       | `autoAddResearchPlugins: false`, no raw secrets | `200`, `autoAddResearchPlugins: false`, no SearXNG, `exa` reports `storage: env_fallback` for `EXA_API_KEY` only (env secret value absent), disk `search-core.json` contains `0` raw key fields |
| `profiles_list` (authenticated)                           | Metadata only                                   | `200`, `1` profile with keys `directory`, `displayName`, `emailHint`, `exists`, `id`, `isDefault`                                                                                               |

Note: unauthenticated `/favicon.ico` returns `401` while `/manage` is locked; that is expected and does not leak state.

## 3. UI & Follow-Up Bug Fixes (`LV-03` – `LV-05`)

- **Overview (`LV-03`)**: Isolated Playwright Chromium (`151.0.7922.34`) verified wide (`1440x900`) and narrow (`680x900`) viewports have zero horizontal overflow, Search Core disclosure expands/collapses cleanly, and `0` ResizeObserver/page errors occur. See [ULTIMATE-PERFORMANCE.md](./ULTIMATE-PERFORMANCE.md) for timing data.
- **Marketplace (`LV-04`)**: Daily Chrome verified website blocks (`13` catalog plugins across `All/Social/Code/Video/Community/Research`), five distinct source labels (`official`, `learned`, `custom`, `reviewed-third-party`, `imported-third-party`), and non-flickering count transitions. Isolated CDP burst testing (18 rapid clicks) confirmed `.animated-number` stayed mounted (`countNodeRemoved: false`, `sameNodeAfterBurst: true`, `0` dual Install+Uninstall rows). Note: `Installed` entries show action toggles (`Disable`/`Enable`) alongside `Uninstall`, never `Install` + `Uninstall` together.
- **Xiaohongshu (`LV-05`)**: Daily Chrome inspected the plugin detail modal showing Chrome Profile selector (`Unset` and `Default`), disabled Save when unchanged, local handoff link, and no cookie/token copy UI.
- **Fixes applied after live daily Chrome feedback**:
  1. `app/chrome-extension/entrypoints/options/styles/base.css`: added `input[type='password']` to both the base input rule and `:focus` rule so API Key inputs share the rounded (`13px`) border, fill, padding, and focus ring of `input[type='text']` (verified `matches: true` in isolated Chromium against `paw-69c080128aa7`).
  2. `app/chrome-extension/entrypoints/options/components/SearchCorePanel.vue` and `app/chrome-extension/entrypoints/options/components/XiaohongshuProfilePanel.vue`: validated `/manage` links with `safeHttpUrl` and routed plain left-clicks through `chrome.tabs.create({ url })` so Chrome sends `Sec-Fetch-Site: none` instead of `cross-site` (eliminating the `403 Local management page is restricted to loopback navigation.` error without weakening the server's cross-site guard).
  3. Unit coverage added in `app/chrome-extension/tests/options-search-marketplace.test.ts` (5/5 passed).
  4. Option A `/manage` convergence (`SearchCorePanel.vue`, `i18n.ts`): removed the prominent Overview header `/manage` button and placed the `Open` link (`safeHttpUrl` + `chrome.tabs.create`) beside the copy button inside the expanded Search Core settings drawer (`local-manage-bar`). Verified in isolated Chromium (`paw-6dfacbb3449d`): `headLinks: 0`, `manageBarVisible: true`, `manageHref: http://127.0.0.1:12307/manage`, `hasCopyBtn: true`, `errors: []`.
  5. Marketplace uniform cards & zero category-switch page transitions (`MarketplaceTab.vue`): fixed `.site-card` at `148px` (`grid-auto-rows: 1fr`) and `.featured-card` at `72px` with single-line/two-line ellipsis truncation and `:title` tooltips; removed `<ViewStack>`, the keyed grid remount, and `.featured-fold` / `.featured-strip` animations so switches snap directly. Verified in isolated Chromium (`paw-6dfacbb3449d`): 7/7 site cards at `148px`, 3/3 featured cards at `72px`, `overflowX/overflowY: false`, `0` dual Install+Uninstall rows, and `anims: []`, `sameGridNode: true`, `foldDisplay: none`/`grid` across Social, Code, Video, and All category switches.

## 4. Release Gate Checks (`LV-06`)

- `pnpm verify` (`VITEST_MAX_FORKS=6`, `VITEST_MIN_FORKS=2`): **15/15 PASSED** (`367,263` ms)
- `pnpm build:deploy`: **PASS** (`paw-6dfacbb3449d`)
- `pnpm verify:delivery`: **PASS** (`paw-6dfacbb3449d`)
- `node scripts/sync-skills.mjs --check`: **PASS**
- `pnpm release:check`: **PASS** (all package manifests aligned at `5.2.0`)
- Final doc validation (`node scripts/validate-docs.mjs` + `node scripts/check-invariants.mjs`) recorded after writing this report.

## 5. Unverified Boundaries & Open Items

- Daily Chrome still needs one manual reload click in `chrome://extensions` to pick up `paw-6dfacbb3449d` (including the rounded API Key input, `chrome.tabs.create` `/manage` fix, converged Search Core settings `/manage` entry, uniform Marketplace cards, and direct category switching) and re-confirm the live click path.
- Real end-to-end Xiaohongshu QR scan login was not performed during verification (only Profile metadata, privacy contract, unit tests, and UI surface were checked).
- `XiaohongshuProfilePanel.vue` currently references `--radius-md`, `--border-subtle`, `--surface-subtle`, and `--radius-sm`, which are not declared in `options/styles/`; left unchanged to keep this pass minimal.
- `preflightSiteCapability` scans bundled recipe JSON files on NTFS uncached (~`68.46` ms p50); left as a future optimization candidate.
- Option A resolved: `/manage` and `/v1/*` remain available on loopback as the future remote/no-extension fallback, while the Overview UI exposes the entry only inside the Search Core settings drawer.
- Phase 6 changes are committed locally only (`5.2.0` unchanged); nothing has been pushed or tagged.
