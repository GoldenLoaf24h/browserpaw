# Setup Guide: Agent-Led Installation

Use this guide for a first-time install where the AI Agent performs every terminal step and the human performs one browser step. The goal is a connected extension with a verified build, without asking the user to type paths or diagnose the CLI.

## Preconditions

- Node.js 22.6.0 or newer, npm, and desktop Chrome or Chromium.
- Permission to install a global npm package, or a host plugin that bundles its own CLI.
- One `BROWSERPAW_HOME` for both setup and later commands. The default is `~/.browserpaw` (`%USERPROFILE%\.browserpaw` on Windows).

## Agent Checklist

### 1. Check the runtime

```sh
node -v
npm -v
```

If Node is older than 22.6.0, stop and ask the user to upgrade. Do not install or switch Node versions silently.

### 2. Install the CLI or the host plugin

```sh
npm install -g browserpaw@latest
```

If the host plugin bundles its own `browserpaw` binary, install or update that plugin through the host's plugin manager and invoke the bundled binary for the remaining steps. Do not install a second global copy when the host already provides one.

### 3. Run setup

```sh
browserpaw setup
```

Add `--no-skill` when the host plugin already ships the base skill. Use `--browser chromium` for Chromium, or `--browser auto` to detect supported browsers. Wait for exit code 0 and keep the output.

Setup registers `com.browserpaw.nativehost` and stages the unpacked MV3 extension in `~/.browserpaw/extension` (`%USERPROFILE%\.browserpaw\extension` on Windows). If setup preserves an existing directory instead of replacing it, use that reported path.

### 4. Put the staged extension path on the clipboard

Resolve the real path first. The default is usually correct:

```powershell
# Windows PowerShell
$extension = Join-Path $env:USERPROFILE '.browserpaw\extension'
Set-Clipboard -Value $extension
```

```sh
# macOS
printf '%s' "$HOME/.browserpaw/extension" | pbcopy

# Linux, X11
printf '%s' "$HOME/.browserpaw/extension" | xclip -selection clipboard

# Linux, Wayland
printf '%s' "$HOME/.browserpaw/extension" | wl-copy
```

If the clipboard tool is missing, print the absolute path and ask the user to paste it into the folder picker.

### 5. Give the human one line

Send exactly one short instruction, then wait for confirmation:

> Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, then paste the copied path and select it.

Do not make the user choose install paths or run terminal commands. Do not claim success until the bridge reports a connected extension.

### 6. Poll until connected and build-verified

```sh
browserpaw status --json
```

The response is connected when `data.connected` is `true`. Confirm the loaded build by comparing `data.extension.buildId` with `buildId` in `~/.browserpaw/extension/browserpaw-build.json`:

```powershell
# Windows: poll for up to three minutes
$extension = Join-Path $env:USERPROFILE '.browserpaw\extension'
$expected = (Get-Content -LiteralPath (Join-Path $extension 'browserpaw-build.json') -Raw | ConvertFrom-Json).buildId
$deadline = (Get-Date).AddMinutes(3)
do {
  $status = browserpaw status --json | ConvertFrom-Json
  if ($status.data.connected -eq $true -and $status.data.extension.buildId -eq $expected) {
    Write-Output "connected build=$expected"
    break
  }
  Start-Sleep -Seconds 5
} while ((Get-Date) -lt $deadline)
```

On macOS or Linux, repeat the same check with `jq` or a short Node script. If the poll times out, run `browserpaw doctor`, then `browserpaw doctor --fix` if registration is missing. A connected extension with a different build ID usually means Chrome loaded another directory or needs **Reload** in `chrome://extensions`.

For a stricter check against a specific folder:

```sh
browserpaw status --extension-dir ~/.browserpaw/extension --strict-build
```

### 7. Finish the first-run experience

Ask the user to pin BrowserPaw in the Chrome toolbar. Then have them open the popup and complete the **Welcome Setup Assistant**, which detects whether pinning succeeded and offers the optional domestic mirror plugin marketplace. The assistant is the only place to opt into that mirror; the Agent should not pre-select it.

## Success Criteria

- `browserpaw setup` exits 0 and reports the staged extension directory.
- The extension card in `chrome://extensions` shows no load errors.
- `browserpaw status --json` reports `data.connected: true`.
- `data.extension.buildId` equals the staged `browserpaw-build.json` build ID.
- The user has pinned the extension and completed the Welcome Setup Assistant.

## Recovery

- **Node too old:** ask the user to upgrade Node, then rerun the checklist.
- **Host registration missing:** `browserpaw doctor --fix`.
- **Extension not connected:** confirm the loaded directory, click **Reload** on the extension card, then poll again.
- **Build mismatch:** confirm Chrome loaded `~/.browserpaw/extension`, or pass the actual loaded folder to `--extension-dir`.
- **Clipboard unavailable:** print the absolute path and let the user paste it into the picker.

See [Troubleshooting](TROUBLESHOOTING.md) for upgrade, npx, and connection details.
