# BrowserPaw Installation Guide

Complete setup, client plugin, upgrade, and troubleshooting reference for BrowserPaw v5.

- **Jump to:** [Prerequisites](#prerequisites) · [Choose Your Path](#choose-your-installation-path) · [Standard Setup](#standard-setup-recommended) · [Client Plugins](#official-client-plugins) · [Advanced Builds](#advanced-unpacked-chromium-offline--source-builds) · [Upgrade & Uninstall](#upgrade-an-existing-v5-installation) · [Troubleshooting](#troubleshooting--policies)

> **Upgrading from v4.x?** Read [docs/MIGRATION.md](docs/MIGRATION.md) ([Simplified Chinese](docs/MIGRATION.zh-CN.md)) first to remove retired MCP (`127.0.0.1:12306`) and REPL configurations before installing v5.

## Prerequisites

- **Node.js `>= 22.6.0`** (`node -v`) and `npm`
- **Supported Desktop Browsers:**
  - **Google Chrome** — install from the [Chrome Web Store](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac) (Extension ID `kdghgnagnmhiajodpddfjelnfcdmdkac`).
  - **Microsoft Edge** — install from [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo) (Extension ID `kicdjjpdheljnbcoepjpaaecjlinobfo`, automatically registered by `browserpaw setup --browser edge` or `--browser all`).
  - **Chromium** — use `browserpaw setup --browser chromium` with the staged unpacked extension below.
- **Optional:** `pnpm` (`12.6.0`) only if building from source or installing `dsh-browserpaw` via the `dsh` CLI (DeepSeek Harness Desktop manages plugin installs independently).

### Platform Path Reference

| Purpose                            | macOS / Linux                 | Windows (PowerShell)                         |
| :--------------------------------- | :---------------------------- | :------------------------------------------- |
| Runtime data & learned workflows   | `~/.browserpaw`               | `$env:USERPROFILE\.browserpaw`               |
| Default global Agent Skill         | `~/.agents/skills/browserpaw` | `$env:USERPROFILE\.agents\skills\browserpaw` |
| Staged unpacked extension fallback | `~/.browserpaw/extension`     | `$env:USERPROFILE\.browserpaw\extension`     |

## Choose Your Installation Path

Pick the single path that matches your setup:

| Scenario                                     | Recommended Route                                                | Entry Point                                                                       |
| :------------------------------------------- | :--------------------------------------------------------------- | :-------------------------------------------------------------------------------- |
| **Everyday Chrome / Edge (Agent-led)**       | Copy the self-contained prompt to your AI Agent                  | [Track A: AI Agent Prompt](#track-a-copy-the-prompt-to-your-ai-agent-recommended) |
| **Everyday Chrome / Edge (Manual)**          | Official Store + global `browserpaw` CLI                         | [Track B: Manual Terminal](#track-b-manual-terminal)                              |
| **No global install / Project-scoped Skill** | Run via `npx` or keep Skill inside `./.agents/skills/browserpaw` | `npx browserpaw@latest setup --skill-scope project`                               |
| **Official Client Plugin**                   | Native plugin manager for DSH, Hermes, Claude Code, or Codex     | [Official Client Plugins](#official-client-plugins)                               |
| **Chromium / Offline / Source**              | Load unpacked fallback, offline `.tgz`, or contributor build     | [Advanced Builds](#advanced-unpacked-chromium-offline--source-builds)             |

## Standard Setup (Recommended)

This single setup works out of the box across Codex, Claude Code, Cursor, Windsurf, DeepSeek Harness, and any Agent that reads `~/.agents/skills/`. For **Hermes Agent**, either add `~/.agents/skills` under `skills.external_dirs` in `~/.hermes/config.yaml` or install the native [Hermes plugin](#hermes-agent) below.

### 1. Install the Browser Extension

- **Google Chrome:** Open **[BrowserPaw on the Chrome Web Store](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac)**, click **Add to Chrome**, and pin BrowserPaw to the toolbar.
- **Microsoft Edge:** Open **[BrowserPaw on Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo)**, click **Get**, and pin BrowserPaw to the toolbar.
- **Chromium:** Run Step 2 first with `--browser chromium`, then load the staged unpacked folder in [Unpacked Extension & Chromium](#unpacked-extension--chromium).

### 2. Connect the Local Bridge

#### Track A: Copy the Prompt to Your AI Agent (Recommended)

Paste this self-contained prompt into your AI Agent. It includes the repository URL so the Agent knows what BrowserPaw is even in an empty workspace, and verifies the live bridge without asking you to run terminal commands:

```text
Install and verify BrowserPaw (https://github.com/GoldenLoaf24h/browserpaw) on this computer without asking me to run terminal commands. Reference guide if needed: https://github.com/GoldenLoaf24h/browserpaw/blob/main/skills/browserpaw/references/SETUP-GUIDE.md

Steps:
1. Confirm Node.js is >= 22.6.0 (`node -v`). Stop and tell me if an upgrade is needed.
2. Install `browserpaw@latest` globally via npm, or use the CLI bundled with my host plugin.
3. Run `browserpaw setup` to register `com.browserpaw.nativehost` (add `--browser edge` for Microsoft Edge, `--browser chromium` for Chromium, or `--browser all` for multiple browsers). Both Chrome Web Store and Microsoft Edge Add-ons extension IDs are registered automatically.
4. If I have not installed the browser extension yet, give me the matching store link — Chrome Web Store (https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac) or Microsoft Edge Add-ons (https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo) — and wait for me to confirm.
5. Poll `browserpaw status --json` until `data.connected` is `true`, then run `browserpaw doctor` to confirm zero issues.
6. Remind me to pin BrowserPaw in the browser toolbar and complete the Welcome Setup Assistant.
```

#### Track B: Manual Terminal

```sh
node -v   # must be 22.6.0 or newer
npm install -g browserpaw@latest
browserpaw setup            # Edge: --browser edge | Chromium: --browser chromium | All: --browser all
```

Alternative without a global install (prefix later commands with `npx --yes browserpaw@latest`):

```sh
npx browserpaw@latest setup
```

`browserpaw setup` stages the Native Host outside npm's cache, automatically registers `com.browserpaw.nativehost` for the Chrome Web Store ID (`kdghgnagnmhiajodpddfjelnfcdmdkac`), the Microsoft Edge Add-ons ID (`kicdjjpdheljnbcoepjpaaecjlinobfo`), and the staged unpacked fallback (`~/.browserpaw/extension`), and installs the base Agent Skill.

#### Common `browserpaw setup` Flags

| Flag                    | Behavior                                                                                                   | Default / When to Use                                                                 |
| :---------------------- | :--------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------ |
| `--browser <target>`    | Registers Native Messaging for `chrome`, `edge`, `chromium`, `auto`, or `all`                              | Default `chrome`; use `edge` for Edge, `all` for multi-browser                        |
| `--extension-id <id>`   | Adds a custom 32-character store extension ID (persisted across `setup` and `doctor --fix`)                | Only needed for private/enterprise store IDs; official Chrome & Edge IDs are built in |
| `--skill-scope <scope>` | Installs base Skill to `~/.agents/skills/browserpaw` (`user`) or `./.agents/skills/browserpaw` (`project`) | Default `user`                                                                        |
| `--skill-dir <dir>`     | Installs base Skill to `<dir>/browserpaw`                                                                  | Custom Agent skill paths                                                              |
| `--no-skill`            | Skips installing the base Skill                                                                            | Required when using an official client plugin                                         |
| `--replace-skill`       | Backs up and replaces an existing unmanaged Skill copy                                                     | Migrating a manual Skill copy                                                         |
| `--system`              | Registers Native Messaging machine-wide from an admin-controlled install                                   | Shared or managed machines                                                            |

### 3. Verify the Live Bridge & First-Run Setup

```sh
browserpaw status --json
browserpaw doctor
```

A healthy store connection reports `"connected": true` and `"buildComparison": "store"`, and `browserpaw doctor` reports zero blocking issues. Click the BrowserPaw toolbar icon to confirm **Connected** and complete the **Welcome Setup Assistant**.

## Official Client Plugins

Install the browser extension once (from Chrome Web Store or Microsoft Edge Add-ons), then follow your host section below. All four plugins ship the exact same canonical `skills/browserpaw/` base skill while leaving `~/.browserpaw` free for self-learned workflows.

> **CLI bundling note:** Only **DeepSeek Harness (`dsh-browserpaw`)** bundles the `browserpaw` npm package automatically. **Hermes Agent**, **Claude Code**, and **ChatGPT / Codex** require installing `browserpaw@latest` globally via npm and running `browserpaw setup --no-skill` first (see [PLUGIN_COMPATIBILITY.md](docs/development/PLUGIN_COMPATIBILITY.md)).

### DeepSeek Harness

```sh
# Installs dsh-browserpaw with bundled browserpaw CLI (requires pnpm on PATH)
dsh plugin --profile web add dsh-browserpaw

# Register the Native Host using the profile's bundled CLI
dsh plugin --profile web exec browserpaw setup --no-skill

# Restart the DSH profile, then verify
dsh plugin --profile web exec browserpaw status
```

### Hermes Agent

```sh
npm install -g browserpaw@latest
browserpaw setup --no-skill
hermes plugins install GoldenLoaf24h/browserpaw#plugins/browserpaw-hermes
hermes plugins enable browserpaw
browserpaw status
```

If upgrading over an existing `browserpaw` v4 plugin install, pass `--force --no-enable` first (`hermes plugins install --force --no-enable GoldenLoaf24h/browserpaw#plugins/browserpaw-hermes && hermes plugins enable browserpaw`). No `mcp_servers` or `mcp_allowlist` configuration is required in v5.

### Claude Code

```sh
npm install -g browserpaw@latest
browserpaw setup --no-skill
claude plugin marketplace add GoldenLoaf24h/browserpaw
claude plugin install browserpaw@browserpaw
```

Start a new Claude Code session (or run `/reload-plugins`), then verify with `browserpaw status`.

### ChatGPT / Codex (Portable Agent Plugins v1)

```sh
npm install -g browserpaw@latest
browserpaw setup --no-skill
codex plugin marketplace add GoldenLoaf24h/browserpaw
codex plugin add browserpaw@browserpaw
browserpaw status
```

To refresh an existing marketplace checkout later, run `codex plugin marketplace upgrade browserpaw`.

## Advanced: Unpacked, Chromium, Offline & Source Builds

Use this section for **Chromium** without store access, offline tarballs, or contributor source builds.

### Unpacked Extension & Chromium

`browserpaw setup` always stages the bundled unpacked MV3 extension at `~/.browserpaw/extension` (`$env:USERPROFILE\.browserpaw\extension` on Windows).

1. Register Native Messaging for your target browser:

```sh
browserpaw setup --browser chromium   # Chromium
browserpaw setup --browser all        # Chrome + Edge + Chromium
```

2. Optional — copy the staged folder path to your clipboard:

```powershell
# Windows PowerShell
Set-Clipboard -Value (Join-Path $env:USERPROFILE '.browserpaw\extension')
```

```sh
# macOS / Linux (X11)
printf '%s' "$HOME/.browserpaw/extension" | pbcopy
printf '%s' "$HOME/.browserpaw/extension" | xclip -selection clipboard
```

3. Open `chromium://extensions` (or `chrome://extensions` / `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and select the staged folder.
4. Verify exact build identity against `browserpaw-build.json`:

```sh
browserpaw status --extension-dir ~/.browserpaw/extension --strict-build
```

### Offline Release Tarball

```sh
npx --yes --package /path/to/browserpaw-5.2.0.tgz browserpaw setup
```

### Build from Source (Contributors)

From the repository root, run the verification gate and pack the verified build into a local directory:

```sh
pnpm install --frozen-lockfile
pnpm verify
pnpm pack:native --pack-destination ./.artifacts/install-test
npx --yes --package=./.artifacts/install-test/browserpaw-5.2.0.tgz browserpaw setup
```

Use the tarball path printed by `pnpm pack:native` if you choose a different pack destination. See [docs/development/DEVELOPMENT.md](docs/development/DEVELOPMENT.md) and [docs/QUALITY.md](docs/QUALITY.md) for local verification gates.

## Upgrade an Existing v5 Installation

When invoked on demand (with no background daemon), the CLI checks npm's stable `latest` tag at most once every 24 hours per BrowserPaw home (with a 10-minute retry backoff on transient errors), downloads and SHA-512-verifies newer stable releases into `~/.browserpaw/cli-versions/<version>`, delegates execution automatically, and refreshes the staged Native Host, bundled recipes, and managed base Skills.

| Environment Variable           | Effect                                                                      |
| :----------------------------- | :-------------------------------------------------------------------------- |
| `BROWSERPAW_NO_AUTO_UPDATE=1`  | Prints update notices to `stderr` without auto-installing                   |
| `BROWSERPAW_NO_UPDATE_CHECK=1` | Disables all npm update checks (recommended for offline or CI environments) |

1. **Manual CLI upgrade:** Finish active browser tasks and run `npm install -g browserpaw@latest && browserpaw setup` (or `npx browserpaw@latest setup`). For client plugin installs, run `browserpaw setup --no-skill` and update the plugin through its host manager.
2. **Migrating from an unpacked v5 build to Chrome Web Store or Microsoft Edge Add-ons:**
   - Upgrade to `browserpaw@latest` and run `browserpaw setup` (add `--browser edge` for Edge) so the official store extension ID is registered in `allowed_origins`.
   - Open `chrome://extensions` or `edge://extensions` and **remove or disable** the older unpacked BrowserPaw entry so two copies do not compete for the Native Host.
   - Install BrowserPaw from the **[Chrome Web Store](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac)** or **[Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo)** — future extension updates arrive automatically.
3. **Staying on an unpacked build:** Finish active browser tasks and click **Reload** on the unpacked extension card in `chrome://extensions` (or `edge://extensions`). For a separately managed directory, extract `browserpaw-extension.zip` from the matching [GitHub release](https://github.com/GoldenLoaf24h/browserpaw/releases) and verify with `browserpaw status --extension-dir DIR --strict-build`.

## Uninstall

```sh
browserpaw uninstall
```

By default, `browserpaw uninstall` removes the managed Native Host registration, managed base Skill, and staged unpacked copy while preserving learned workflows under `~/.browserpaw`. Pass `--purge` to delete BrowserPaw data inside `~/.browserpaw` as well. Remove the store extension directly in `chrome://extensions` (or `edge://extensions`).

## Troubleshooting & Policies

| Symptom                                           | Likely Cause                                                                      | Fix                                                                                                                                |
| :------------------------------------------------ | :-------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------- |
| `connected: false` or Native Host blocked         | Missing/stale `com.browserpaw.nativehost` manifest or browser blocked host access | Run `browserpaw doctor --fix`, then reload BrowserPaw once in `chrome://extensions` or `edge://extensions`                         |
| Intermittent disconnects after switching to Store | Both unpacked and Store copies of BrowserPaw are enabled in the same profile      | Disable or remove the older unpacked copy in `chrome://extensions` or `edge://extensions`                                          |
| Connected to wrong host / port `12306`            | Stale BrowserPaw v4 extension (`com.chromemcp.nativehost`) is still active        | Remove the v4 extension and follow [Migration Guide](docs/MIGRATION.md) (v5 uses `com.browserpaw.nativehost` on `127.0.0.1:12307`) |
| Commands rejected on specific domains             | Extension paused (persistent pause) or blocked by Site Policy / task domain rules | Check the BrowserPaw toolbar Popup and Options **Control** tab; commands must satisfy both extension and task policies             |
| Unpacked build mismatch                           | Browser loaded an older extension directory                                       | Reload `~/.browserpaw/extension` and verify with `browserpaw status --extension-dir ~/.browserpaw/extension --strict-build`        |

- **Further help & policies:** [Troubleshooting Guide](docs/TROUBLESHOOTING.md) · [Migration Guide](docs/MIGRATION.md) · [Security Policy](SECURITY.md) · [Privacy Policy](PRIVACY.md)

<details>
<summary><strong>Architecture Overview & Protocol for AI Agents</strong></summary>

```text
[AI Agent + Base Skill] ──► [browserpaw CLI] ──► [Native Host: com.browserpaw.nativehost (127.0.0.1:12307)]
                                                        │  Browser Native Messaging
                                                        ▼
                              [Chrome / Edge MV3 Extension (Store / unpacked fallback)]
```

- **Base Skill:** Instructs the Agent on CLI syntax, task lifecycle, and verification (`~/.agents/skills/browserpaw`, `./.agents/skills/browserpaw`, or read-only inside a client plugin).
- **Self-Learned Workflows (`~/.browserpaw`):** Saved recipes (`recipes/`), verified site skills (`skills/`), and the routing index (`learned-index.json`) always stay in `~/.browserpaw` and never conflict with read-only base skills.
- **Agent Execution Protocol:** When assisting a user, follow [skills/browserpaw/references/SETUP-GUIDE.md](skills/browserpaw/references/SETUP-GUIDE.md): complete Node check, CLI install, and `browserpaw setup` first; hand only the browser UI install step to the human; poll `browserpaw status --json` until `data.connected` is `true`; confirm `browserpaw doctor` reports zero issues; and remind the user to pin BrowserPaw and finish the Welcome Setup Assistant.

</details>
