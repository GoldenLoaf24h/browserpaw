# Troubleshooting

Start with `browserpaw doctor` and the [Installation Guide](../INSTALL.md). Consult the [portable troubleshooting reference](../skills/browserpaw/references/TROUBLESHOOTING.md) for connection and browser-action issues.

## Extension Reload Still Shows Old UI or Does Not Take Effect

1. **Ensure only one BrowserPaw copy is enabled**: Open `chrome://extensions` and confirm you do not have both the Chrome Web Store extension (`kdghgnagnmhiajodpddfjelnfcdmdkac`) and an older unpacked BrowserPaw directory enabled simultaneously. For unpacked builds, click **Details** and confirm the loaded path matches `~/.browserpaw/extension` (or `extensionSyncDir` in `browserpaw.local.json`).
2. **Verify v5 Native Host registration (and Store ID allowlist)**: Run `browserpaw doctor --fix` with `browserpaw@5.1.0` or newer so `com.browserpaw.nativehost` includes the Chrome Web Store extension ID alongside the local fallback ID. v4's `com.chromemcp.nativehost` (port `12306`) will not connect to the v5 extension.
3. **Deliver local source changes in order (contributors)**: run `pnpm verify` → `pnpm build` → `pnpm build:deploy` → `pnpm verify:delivery`, then continue with the manual reload in step 4. `pnpm verify`, `pnpm build`, and `pnpm build:extension` do not read `browserpaw.local.json` and only update `app/chrome-extension/.output/chrome-mv3`. `pnpm build:deploy` deploys the existing build to the configured Chrome load directory and checks its receipt; it does not build. `pnpm verify:delivery` prunes stale files and verifies SHA-256 parity.
4. Close the popup and its DevTools, then click **Reload** in `chrome://extensions`. Refresh any open tabs you use to test content scripts. For unpacked builds, compare the build ID from `browserpaw status` with `browserpaw-build.json` in the loaded directory. See the [development rules](development/DEVELOPMENT.md#extension-build-deploy-and-reload-rules).
