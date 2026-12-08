# Setup Guide: Agent-Led Installation

Use this guide for a first-time install where the AI Agent performs every terminal step and the human installs BrowserPaw from the Chrome Web Store in one click. The goal is a live, verified bridge without asking the user to run terminal commands or enable Developer mode.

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

Add `--no-skill` when the host plugin already ships the base skill. Use `--browser edge` for Microsoft Edge, `--browser chromium` for Chromium, or `--browser auto` to detect supported browsers. Wait for exit code 0 and keep the output.

Setup registers `com.browserpaw.nativehost` for the official Chrome Web Store (`kdghgnagnmhiajodpddfjelnfcdmdkac`) and Microsoft Edge Add-ons (`kicdjjpdheljnbcoepjpaaecjlinobfo`) extension IDs alongside the staged local fallback in `~/.browserpaw/extension` (`%USERPROFILE%\.browserpaw\extension` on Windows). No manual Native Messaging manifest edits are needed.

### 4. Give the human one line (Chrome Web Store or Edge Add-ons)

Send exactly one short instruction, then wait for confirmation:

> Open the [BrowserPaw Chrome Web Store page](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac) (or [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo)), install BrowserPaw, and pin it to the toolbar.

Do not ask Chrome or Edge users to enable Developer mode, copy folders, or run terminal commands. Do not claim success until the bridge reports a connected extension.

### 5. Poll until connected and verified

```sh
browserpaw status --json
```

The response is healthy when `data.connected` is `true`. For store installs, `data.extension.extensionId` equals `kdghgnagnmhiajodpddfjelnfcdmdkac` (Chrome) or `kicdjjpdheljnbcoepjpaaecjlinobfo` (Edge) and `data.buildComparison` reports `"store"`.

```powershell
# Windows: poll for up to three minutes
$deadline = (Get-Date).AddMinutes(3)
do {
  $status = browserpaw status --json | ConvertFrom-Json
  if ($status.data.connected -eq $true) {
    Write-Output "connected version=$($status.data.extension.manifestVersion) id=$($status.data.extension.extensionId)"
    break
  }
  Start-Sleep -Seconds 5
} while ((Get-Date) -lt $deadline)
```

On macOS or Linux, repeat the same check with `jq` or a short Node script. Run `browserpaw doctor` once connected and confirm `issues` is empty. If registration is missing or Chrome blocked access to the Native Host, run `browserpaw doctor --fix` and ask the user to reload the BrowserPaw extension in `chrome://extensions`.

### 6. Finish the first-run experience

After installation, BrowserPaw opens the **Welcome Setup Assistant**, which checks the live bridge, verifies toolbar pinning, and lets the user choose starter workflow options (including the optional domestic mirror plugin marketplace). The assistant is the only place to opt into that mirror; the Agent should not pre-select it.

## Unpacked / Chromium / Offline Fallback

Use the staged local extension only when the user is on Chromium without Chrome Web Store access, is offline, or is testing a local source build:

1. Put the staged extension path (`~/.browserpaw/extension`, or `%USERPROFILE%\.browserpaw\extension` on Windows) on the clipboard:

   ```powershell
   # Windows PowerShell
   Set-Clipboard -Value (Join-Path $env:USERPROFILE '.browserpaw\extension')
   ```

   ```sh
   # macOS / Linux
   printf '%s' "$HOME/.browserpaw/extension" | pbcopy   # macOS
   printf '%s' "$HOME/.browserpaw/extension" | xclip -selection clipboard  # Linux X11
   ```

2. Ask the user to open `chrome://extensions` (or `chromium://extensions`), enable **Developer mode**, click **Load unpacked**, and select the staged folder.
3. Verify the exact loaded build against `browserpaw-build.json`:

```sh
browserpaw status --extension-dir ~/.browserpaw/extension --strict-build
```

## Success Criteria

- `browserpaw setup` exits 0 and registers `com.browserpaw.nativehost`.
- `browserpaw status --json` reports `data.connected: true`.
- `browserpaw doctor` reports no blocking `issues`.
- For unpacked fallback installs, `data.extension.buildId` equals the staged `browserpaw-build.json` build ID.
- The user has pinned the extension and completed the Welcome Setup Assistant.

## Recovery

- **Node too old:** ask the user to upgrade Node, then rerun the checklist.
- **Host registration missing or blocked:** run `browserpaw doctor --fix`, then ask the user to reload BrowserPaw in `chrome://extensions`.
- **Duplicate unpacked + Store extension:** disable or remove any older unpacked BrowserPaw copy in `chrome://extensions` so only one copy runs in the profile.
- **Build mismatch (unpacked only):** confirm Chrome loaded `~/.browserpaw/extension`, or pass the actual loaded folder to `--extension-dir`.
- **Clipboard unavailable (unpacked only):** print the absolute path and let the user paste it into the folder picker.

See [Troubleshooting](TROUBLESHOOTING.md) for upgrade, npx, and connection details.
