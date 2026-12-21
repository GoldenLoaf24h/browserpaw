# BrowserPaw Ultimate Edition Performance Report

All measurements below were collected directly on the local Windows checkout
(`win32-x64`, Node `v22.22.1`) without modifying test timeouts or removing
correctness gates.

## 1. Search Core, Webfetch, and Preflight (Native Server)

Measured on `2026-12-21T05:39:31.640Z` with deterministic in-memory upstream
fixtures and a public IP `lookupImpl` stub (so DNS and remote network variance
are excluded).

| Scenario                                                                                             | Samples |      Min |      p50 |      p95 |       Max |      Avg | Evidence Notes                                        |
| ---------------------------------------------------------------------------------------------------- | ------: | -------: | -------: | -------: | --------: | -------: | ----------------------------------------------------- |
| Cold Search Core (2 keyless sources, 24 raw hits -> 10 merged, 8 deduped)                            |      20 |  0.91 ms |  1.03 ms |  2.02 ms |  22.49 ms |  2.23 ms | `ok: true`, cache disabled                            |
| Warm runtime cache (same query after seed)                                                           |      50 |  0.11 ms |  0.13 ms |  0.17 ms |   0.22 ms |  0.14 ms | 2 seed fetches, 0 extra fetches after seed            |
| Multi-source tail latency (4 sources: 12 / 28 / 45 / 60 ms simulated, 145 ms sum)                    |      10 | 64.95 ms | 73.01 ms | 80.61 ms |  80.61 ms | 72.44 ms | All 4 providers used concurrently                     |
| Provider failure recovery (`exa` key 1 returns HTTP `429`, `Retry-After: 60` -> key 2 returns `200`) |      15 |  8.18 ms | 10.00 ms | 10.42 ms |  10.42 ms |  9.55 ms | `ok: true`, 2 fetch calls per run                     |
| Webfetch extraction (`9,918` B HTML -> `8,566` chars Markdown)                                       |      20 |  3.40 ms |  4.12 ms |  8.55 ms | 161.17 ms | 12.65 ms | Readability + Turndown extraction                     |
| Plugin preflight (uninstalled X URL, NTFS scan of bundled recipe JSON)                               |      50 | 59.60 ms | 68.46 ms | 85.59 ms |  85.73 ms | 69.58 ms | Uncached directory scan; candidate for future caching |

## 2. Bounded Route Hint Payload Sizes

Budget: `1024` bytes per JSON route hint.

| Target Input                                                   | Matched Capability            | JSON Size | Within Budget |
| -------------------------------------------------------------- | ----------------------------- | --------: | ------------- |
| `https://x.com/openai/status/123`                              | `x-post-detail`               |     259 B | Yes           |
| `https://www.xiaohongshu.com/explore/65a1b2c3d4e5f60718293a4b` | `xiaohongshu-media-discovery` |     341 B | Yes           |
| Xiaohongshu search query fixture                               | `xiaohongshu-visible-search`  |     339 B | Yes           |

## 3. Options UI Render and Transition Stability (Isolated Chromium)

Measured on `2026-12-21` in Playwright Chromium `151.0.7922.34` loading the
deployed unpacked extension (`acgijhnbfiojlegncoakpnllhbepgjnf`,
`D:\workspace\browserpaw-dev`, build `paw-bd8cfcb84f68`) via
`--remote-debugging-pipe --enable-unsafe-extension-debugging`.

| Measurement                                  | Result                                                                             | Notes                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview wide (`1440x900`)                   | `domInteractive` `88.1` ms, `DCL` `143.6` ms, `load` `314.8` ms                    | `scrollWidth` `1425`, no horizontal overflow, Search Core drawer toggled `true` -> `false`, `0` ResizeObserver errors, `0` page errors                                                                                                                                                                                  |
| Overview narrow (`680x900`)                  | `domInteractive` `14.7` ms, `DCL` `46.7` ms, `load` `65.5` ms                      | `scrollWidth` `665`, no horizontal overflow, Search Core drawer toggled `true` -> `false`, `0` ResizeObserver errors, `0` page errors                                                                                                                                                                                   |
| Overview cold renders (`1440x900`, n=5)      | `domInteractive` min `9.1` / p50 `11.2` / p95 `13.3` / max `13.3` / avg `11.04` ms | `DCL` avg `44.8` ms, `load` avg `66.02` ms                                                                                                                                                                                                                                                                              |
| Marketplace rapid category burst (18 clicks) | Total `856` ms, avg `47.56` ms/tick, max `49.4` ms/tick                            | `.animated-number` stayed mounted (`countNodeRemoved: false`, `sameNodeAfterBurst: true`), `0` dual Install+Uninstall rows, `0` ResizeObserver errors, `0` page errors. Isolated profile had no Native Host connected, so category counts were `0`; populated 13-plugin catalog was checked separately in daily Chrome. |

## 4. Full Verification Gate Wall Time

Command: `pnpm verify` with `VITEST_MAX_FORKS=6` and `VITEST_MIN_FORKS=2` on
`2026-12-21T06:01:17.321Z` (extension `paw-6dfacbb3449d`,
`nativePackageDigest`
`648055f44919c447c0290aae018cc20ce0684ccb23cec61888bc092e2e99a027`).

- Overall status: **15/15 PASSED**
- Total wall time: **367,263 ms**
- Slowest parallel stage: `extension-vitest` (`220,597` ms), alongside
  `native-jest` (`150,913` ms) and `hermes-pytest` (`10,450` ms)

| Step                        |   Duration |
| --------------------------- | ---------: |
| `node-version-check`        |       1 ms |
| `scripts-syntax-check`      |   5,622 ms |
| `prepare-shared-and-types`  |  18,881 ms |
| `typecheck-root`            |  23,997 ms |
| `typecheck-extension`       |  26,793 ms |
| `lint`                      |  48,858 ms |
| `invariants-check`          |   4,060 ms |
| `root-script-tests`         |   9,209 ms |
| `extension-vitest`          | 220,597 ms |
| `native-jest`               | 150,913 ms |
| `hermes-pytest`             |  10,450 ms |
| `build`                     |  29,185 ms |
| `package-smoke`             |  25,549 ms |
| `validate-docs`             |   5,186 ms |
| `extension-artifacts-check` |     617 ms |
