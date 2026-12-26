# BrowserPaw Ultimate Edition Verification Record

Recorded on `2026-12-21` on Windows (`win32-x64`, Node `v22.22.1`) for the local
`5.2.0` candidate (no version bump, no push, no tag, no Native Host registry
modification, no Windows network changes).

## 1. Active Host Slot & Deployed Build Parity (`LV-01`)

- **Active Native Host slot**: `5.2.0-afab0ee0629a7756` (previous slot `5.2.0-7c457f2522294272` kept for rollback)
  - Committed via `host activate --slot 5.2.0-afab0ee0629a7756 --json`
  - Verified running PID `36244` on `127.0.0.1:12307` (`instanceId`: `b380c3b5-62d7-4d65-a9a2-9c69a4b00506`, `host.cjs` sha256 `afab0ee0629a77565728367699116a1f1ba3e995d5bf29bca683a21e300a2206`)
  - `host status --json`: `reachable: true`, `idle: true`, `launcherVersion: 1`, `supportsStagedUpdate: true`, `cliHost`/`native` protocol negotiated cleanly
  - Includes the one-shot `EACCES` fallback to `127.0.0.1:0` (when `BROWSERPAW_PORT` is unset) and `requestedPort` reuse on `START`
- **Native package digest** (`latest.json`): `4d90c303219f2e1602c14c977f7ae310f1c3fe1a7c3869e7eebc453edfee3191`
- **Deployed extension folder**: `D:\workspace\browserpaw-dev` (`acgijhnbfiojlegncoakpnllhbepgjnf`)
  - Latest verified & deployed `buildId`: **`paw-d6ceb47136ba`** (`2026-12-21T07:34:23.652Z`)
  - `sourceHash`: `e2d02bbd4453cf4b0a6d5b04f0a4f46f125bba821281a0076854748b776af137`
  - `pnpm build:deploy` and `pnpm verify:delivery` both exited `0`
- **Daily Chrome reload note**:
  - Prior build `paw-bd8cfcb84f68` was reloaded and matched the Host handshake (`buildComparison: match`) during the initial LV pass.
  - Daily Chrome currently reports `actualBuildId: paw-6dfacbb3449d` (`buildComparison: mismatch` against `paw-d6ceb47136ba`). One manual reload click in `chrome://extensions` is needed to load `paw-d6ceb47136ba` (which adds the stale-cache catalog fix, `xiaohongshu-dots-search`, `106px`/`56px` compact Marketplace cards, single-row featured strip, Xiaohongshu modal spacing/button contrast fixes, and empty media-footer hiding).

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
  6. Follow-up after daily Chrome reload (`paw-6dfacbb3449d` -> `paw-d6ceb47136ba`): confirmed `marketplace-cache/catalog.json` (23 entries, no `appVersion`) was shadowing the bundled catalog (26 entries, hiding 3 Xiaohongshu capabilities), updated `readCatalog` in `app/native-server/src/management-service.ts` to prefer the local catalog over a stale remote subset (while preserving `appVersion` in cache writes and letting newer remote `appVersion` or disjoint/expanded catalogs win), added the 5th Xiaohongshu capability `xiaohongshu-dots-search` (`dots_search`, bringing bundled recipes to 27) with conversation API parsing, inline quote marker resolution, sensitive query parameter stripping, DOM fallback, and login/captcha detection, compacted Marketplace cards to `106px` site cards / `56px` featured cards with single-line summary truncation, and aligned `XiaohongshuProfilePanel.vue` CSS tokens.
  7. Visual polish verified in isolated Chromium (`paw-d6ceb47136ba` against live read-only Host `marketplace_list`, 28 entries = 27 official + 1 community): added `class="shared-tools"` on `XiaohongshuProfilePanel` (`12px` top gap, aligned modal margins), elevated `.xhs-profile-panel .secondary-button` to `--surface-raised` with `--line` border (matching dropdown trigger contrast), matched `--r-control` (`13px`) radius, hid empty `.media-footer` (`128px` -> `92px`), and narrowed `.featured-grid` minimum from `220px` to `196px` so all 4 featured cards sit in one row at `1280px`. Measured: `13/13` site cards at `106px`, `4/4` featured cards at `56px`, zero overflow, `0` category-switch animations (`sameGridNode: true`), Xiaohongshu modal showing all `5` capabilities (including `xiaohongshu-dots-search`) with `0` dual Install+Uninstall rows.
  8. Follow-up UI refinement verified in isolated Chromium (`app/chrome-extension/.output/chrome-mv3`, `CONSOLE_ERRORS=[]`, light/dark and `zh-CN`/`en`, wide `1440x900` and narrow `680x900`):
     - **Sidebar footer (`App.vue`, `styles/shell.css`, `i18n.ts`)**: unified language/theme triggers (`min-height: 36px`, `--r-control`) and grouped `Star on GitHub` and `Setup guide` into a single bordered rounded container with two `36px` single-line rows (`w: 208px` at `1440px`, two equal `303px` columns at `680px`, `overflow: false`, `lines: 1` in both `zh-CN` and `en`). Fixed `.sidebar-link-icon.star-icon :is(path, polygon)` so the Lucide star path renders solid amber (`rgb(245, 158, 11)`) instead of `fill="none"`.
     - **Marketplace transitions (`MarketplaceTab.vue`)**: kept `<ViewStack motion="soft" :backward="marketplaceView === 'discover'">` keyed only by `marketplaceView` (`Discover <-> Installed` runs `120ms` leave / `220ms` enter blur+slide WAAPI animations), kept category/source switches instant on the same grid node (`sameGridNode: true`, `gridAnims: []`), and restored permanent `.featured-fold` / `.featured-strip` transitions (`grid-template-rows 320ms`, `opacity 170ms`, `transform 260ms`) across both category changes (closing `midRows: 70.8906px`, `midOpacity: 0.439163` -> `0px`/`0`; reopening `midOpacity: 0.248371`) and view switches. Uniform card heights remained `56px` (featured) and `106px` (site).
     - **Inline Overview search settings (`SearchCorePanel.vue`, `XiaohongshuProfilePanel.vue`, `i18n.ts`)**: removed `.local-manage-bar`, `openLocalManageUrl`, and all `/manage` links from Options Overview and the Xiaohongshu panel (`manageLinks: []`, `hasLocalManageBar: false`), keeping Search Core controls inside Overview's expandable secondary drawer with only a compact loopback-boundary status note.
     - **Learning layout check (`LearningPanel.vue`)**: verified wide left column (`733px`) hosts learned capabilities with delete controls while the right aside (`320px`) holds the schedule card.

## 4. Release Gate Checks (`LV-06`)

- `pnpm verify` (`VITEST_MAX_FORKS=6`, `VITEST_MIN_FORKS=2`): **15/15 PASSED** (`372,468` ms; scripts `18`, hermes `18/18`, native `926/926`, extension `2426/2426`)
- `pnpm build:deploy`: **PASS** (`paw-d6ceb47136ba`)
- `pnpm verify:delivery`: **PASS** (`paw-d6ceb47136ba`)
- `node scripts/sync-skills.mjs --check`: **PASS**
- `pnpm release:check`: **PASS** (all package manifests aligned at `5.2.0`)
- Final doc validation (`node scripts/validate-docs.mjs` + `node scripts/check-invariants.mjs`) recorded after writing this report.

## 5. Unverified Boundaries & Open Items

- Daily Chrome still reports `actualBuildId: paw-6dfacbb3449d` (`buildComparison: mismatch`) and needs one manual reload click in `chrome://extensions` to load `paw-d6ceb47136ba`. Automated CUA clicking was paused when active user input was detected in the Chrome window.
- Real end-to-end Xiaohongshu QR scan login and live Dots AI queries were not performed during verification (only Profile metadata, privacy contract, unit/fixture tests, live Host catalog payload, and isolated Chromium UI rendering were checked).
- `preflightSiteCapability` scans bundled recipe JSON files on NTFS uncached (~`68.46` ms p50); left as a future optimization candidate.
- Local web UI entry removed from Options: Search Core settings live inline inside Overview's expandable secondary drawer, with no `/manage` links in `SearchCorePanel.vue` or `XiaohongshuProfilePanel.vue` (only the loopback boundary note remains). The Native Host backend loopback routes (`/v1/*` and `/manage`) are unchanged on disk.
- Latest UI refinement (`shell.css`, `App.vue`, `MarketplaceTab.vue`, `SearchCorePanel.vue`, `XiaohongshuProfilePanel.vue`) is built and verified in isolated Chromium (`app/chrome-extension/.output/chrome-mv3`), not yet deployed to `D:\workspace\browserpaw-dev` or committed locally.
- Follow-up changes are local only (`5.2.0` unchanged); nothing has been pushed or tagged.

## 6. Final Search, Crawl, and X Acceptance (2026-12-23)

This section supersedes the earlier intermediate reload notes above for the search/crawl workstream.

- Final candidate build: `paw-e4c6927f8f8d` (`sourceHash=aa31dea8d8e0ece54c664ab2972e59505c13fe9f0c5aed4ac00410e8c68a4608`), delivered to `D:\workspace\browserpaw-dev` and verified with `pnpm verify:delivery`.
- Final gate: `pnpm verify` passed `15/15` (`extension 2427/2427`, `native 971/971`, `hermes 18/18`, approx. `145` s); the current gate record is in `.artifacts/verification/latest.json` (`status=passed`; its `sourceFingerprint` matches that run's source and documentation snapshot).
- Runtime: global CLI fingerprint `0f5721a8d8487fb1`; active and running Host slot `5.2.0-8fd0d2387304edc7`; daily Chrome reports `connected=true`, `actualBuildId=expectedBuildId=paw-e4c6927f8f8d`, `buildComparison=match`, `degradedReasons=[]`.
- CLI acceptance: 20 recorded rows on the final build, with 19 search/read/crawl/X cases succeeding and the explicit unconfigured-provider case returning `MISSING_API_KEY` as designed. Keyless scoped and mixed queries returned in-scope results with fetched bodies; cache hit was `0` ms; Python tutorial crawl returned 3 pages with `PAGE_LIMIT` and 0 failures; all five X plugin routes returned posts or media.
- Daily Chrome acceptance: Overview auto-route search returned 6 results with source chips and per-source diagnostics; scoped research on `openai.com` cleared prior results and returned 6/6 in-scope results; direct URL 3-page crawl rendered three expandable page bodies with `PAGE_LIMIT`; UI cancel aborted an 8-page crawl and displayed the cancelled state; temporary acceptance tab was closed, leaving only the user's `chrome://extensions/` tab.
- Boundaries: Exa single-source remains `ECONNRESET` on the current network (automatic fallback works); Brave/Tavily/Serper keys are not configured; Xiaohongshu real QR login was not performed; crawler respects public same-origin limits, `robots.txt`, and does not bypass login walls or captcha challenges.
- Full evidence table and source analysis are recorded in `docs/development/SEARCH_AND_X_AUDIT_2026-12-23.zh-CN.md` (sections 11.2, 11.5, and 11.6).
