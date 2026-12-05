# Troubleshooting

- Run `browserpaw doctor` to inspect the installed path, registration, and host connection. Run `browserpaw doctor --fix` to repair a missing registration.
- On first setup, install BrowserPaw from the Chrome Web Store (`https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac`) and run `browserpaw setup`. Chrome Web Store installs update automatically. If you use an unpacked or Chromium fallback build, load or reload the path printed by `setup` in `chrome://extensions` and verify with `browserpaw status --extension-dir ~/.browserpaw/extension --strict-build`.
- Keep only one BrowserPaw extension enabled per Chrome profile. If upgrading from an older unpacked copy to the Chrome Web Store build, remove or disable the unpacked entry in `chrome://extensions`.
- Use the same `BROWSERPAW_HOME` for setup and CLI calls. A second Chrome profile using the same installation can conflict with the listener.
- Use the ref and capture ID from fresh observations. Exit 4 means an action may have reached Chrome. Inspect the page before deciding the next action.
- `browserpaw help COMMAND` lists the supported flags from the current build.

## CLI Updates

- For an npx-only installation, use `npx --yes browserpaw@latest` in place of `browserpaw`.
- On demand, the CLI checks npm every 24 hours, installs verified updates under `~/.browserpaw/cli-versions/`, and refreshes the host, bundled recipes, and managed Skills. Set `BROWSERPAW_NO_AUTO_UPDATE=1` to disable automatic installation or `BROWSERPAW_NO_UPDATE_CHECK=1` to disable checks.
- If auto-update is disabled and stderr reports an update, mention it once after finishing the task. Use `browserpaw status` to check the connected extension version; Chrome Web Store updates arrive automatically, while unpacked builds require a manual reload in `chrome://extensions`.
- Update plugin-bundled Skills through the Agent client's plugin manager.
