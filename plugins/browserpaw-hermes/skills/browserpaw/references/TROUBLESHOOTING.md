# Troubleshooting

- Run `browserpaw doctor` to inspect the installed path, registration, and host connection. Run `browserpaw doctor --fix` to repair a missing registration.
- On first setup, load the path printed by setup in `chrome://extensions`. For upgrades, start with `browserpaw setup` and follow its extension instructions. If Chrome loads a separate directory, use the release's matching `browserpaw-extension.zip` or switch to the setup-managed folder. Confirm the connection and version with `browserpaw status`.
- Use the same `BROWSERPAW_HOME` for setup and CLI calls. A second Chrome profile using the same installation can conflict with the listener.
- Use the ref and capture ID from fresh observations. Exit 4 means an action may have reached Chrome. Inspect the page before deciding the next action.
- `browserpaw help COMMAND` lists the supported flags from the current build.

## CLI Updates

- For an npx-only installation, use `npx --yes browserpaw@latest` in place of `browserpaw`.
- On demand, the CLI checks npm every 24 hours, installs verified updates under `~/.browserpaw/cli-versions/`, and refreshes the host, bundled recipes, and managed Skills. Set `BROWSERPAW_NO_AUTO_UPDATE=1` to disable automatic installation or `BROWSERPAW_NO_UPDATE_CHECK=1` to disable checks.
- If auto-update is disabled and stderr reports an update, mention it once after finishing the task. Use `browserpaw status` to check the loaded extension and its available updates, and follow the setup instructions if a reload is needed.
- Update plugin-bundled Skills through the Agent client's plugin manager.
