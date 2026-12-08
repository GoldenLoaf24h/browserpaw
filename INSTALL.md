# BrowserPaw Installation Guide

A complete setup guide for installing BrowserPaw `5.2.0` from the **Chrome Web Store**, **Microsoft Edge Add-ons**, and **npm**, plus client plugins, upgrades, and unpacked/source workflows.

> **Upgrading from v4.x?** Read [docs/MIGRATION.md](docs/MIGRATION.md) ([Simplified Chinese](docs/MIGRATION.zh-CN.md)) first to remove retired MCP and REPL configurations before installing v5.

## Dual-Track Quick Start (Chrome Web Store + Local Bridge)

Every standard desktop Chrome or Microsoft Edge installation starts with **[BrowserPaw on the Chrome Web Store](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac)** (Extension ID `kdghgnagnmhiajodpddfjelnfcdmdkac`) or **[BrowserPaw on Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo)** (Extension ID `kicdjjpdheljnbcoepjpaaecjlinobfo`), then connects the local CLI and Native Messaging host (`browserpaw@5.2.0` registers both official store extension IDs automatically via `browserpaw setup` / `browserpaw setup --browser edge` — no Developer mode or manual manifest editing needed).

| Track                                                   | Who runs the terminal                                                                                                                     | Human effort                                                             |
| :------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------- |
| **A. Copy the prompt to your AI Agent** _(Recommended)_ | The Agent checks Node.js, installs `browserpaw@latest` (or the host plugin), runs `browserpaw setup`, and verifies `status` and `doctor`. | Click **Add to Chrome**, pin the icon, and finish the Welcome Assistant. |
| **B. Manual terminal**                                  | You run three terminal commands (`npm install`, `setup`, `status`).                                                                       | Same Chrome Web Store install plus the commands below.                   |

### Track A: Copy the Prompt to Your AI Agent (Recommended)

Copy this prompt into your AI Agent. The Agent follows the [Agent-led setup guide](skills/browserpaw/references/SETUP-GUIDE.md) end to end without asking you to run shell commands or enable Developer mode.

```text
Install BrowserPaw on this computer. Follow the Agent-led setup guide at skills/browserpaw/references/SETUP-GUIDE.md end to end:
1. Confirm Node.js is >= 22.6.0.
2. Install browserpaw@latest globally, or use the CLI bundled with my host plugin.
3. Run browserpaw setup so com.browserpaw.nativehost is registered for the Chrome Web Store extension ID.
4. Give me the Chrome Web Store install link if I have not added BrowserPaw yet, and wait for me to confirm.
5. Poll browserpaw status --json until data.connected is true and run browserpaw doctor to confirm zero issues.
6. Remind me to pin BrowserPaw in the Chrome toolbar and complete the Welcome Setup Assistant.
Do not ask me to run terminal commands.
```

### Track B: Manual Terminal

Requires **Node.js 22.6.0+** and desktop Google Chrome (for Chromium or offline builds, see [Advanced: Unpacked, Chromium, Offline & Source Builds](#advanced-unpacked-chromium-offline--source-builds)).

1. Install **[BrowserPaw from the Chrome Web Store](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac)** and pin it to your toolbar.
2. Install the CLI and register the local Native Messaging host:

```sh
node -v   # must be 22.6.0 or newer
npm install -g browserpaw@latest
browserpaw setup
browserpaw status
browserpaw doctor
```

3. Complete the **Welcome Setup Assistant** inside the extension to confirm live connectivity, toolbar pinning, and starter marketplace preferences.

## Architecture Overview

BrowserPaw connects any shell-capable AI Agent to your existing Chrome or Chromium profile through three local parts:

```text
[AI Agent + Base Skill] ──► [browserpaw CLI] ──► [Native Host: com.browserpaw.nativehost (127.0.0.1:12307)]
                                                        │  Chrome Native Messaging
                                                        ▼
                              [Chrome MV3 Extension (Chrome Web Store / unpacked fallback)]
```

- **Base Skill**: Instructs the Agent on CLI syntax, task lifecycle, and verification. Lives globally in `~/.agents/skills/browserpaw` (recommended default), in a project at `./.agents/skills/browserpaw`, or read-only inside an optional client plugin directory.
- **Self-Learned Workflows (`~/.browserpaw`)**: Saved recipes (`recipes/`), verified site skills (`skills/`), and the routing index (`learned-index.json`) always stay in `~/.browserpaw` and never conflict with read-only base skills bundled by client plugins.
- **Windows path equivalents**: Replace `~/.browserpaw` with `%USERPROFILE%\.browserpaw` and `~/.agents/skills/browserpaw` with `%USERPROFILE%\.agents\skills\browserpaw`.

## Choose Your Installation Path

Every setup is different. Pick the path in each row that fits your environment:

| Dimension               | Option A: Recommended Quick Start                                                                              | Option B: Temporary / Project Scope                                                               | Option C: Native Client Plugin                                                          |
| :---------------------- | :------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------- |
| **1. CLI & Host**       | `npm install -g browserpaw@latest` + `browserpaw setup`                                                        | `npx browserpaw@latest setup` (or `npx --yes --package ./browserpaw-5.2.0.tgz browserpaw setup`)  | Same npm CLI (bundled automatically by `dsh-browserpaw` in DeepSeek Harness)            |
| **2. Base Skill**       | Global Agent Skill at `~/.agents/skills/browserpaw` (`--skill-scope user`, auto-synced with learned workflows) | Project-local `./.agents/skills/browserpaw` (`--skill-scope project`) or custom `--skill-dir DIR` | Read-only base skill inside the host's plugin directory (`browserpaw setup --no-skill`) |
| **3. Chrome Extension** | Install from Chrome Web Store (auto-updated; no Developer mode)                                                | Chrome Web Store, or unpacked fallback (`~/.browserpaw/extension`)                                | Chrome Web Store (recommended) or unpacked fallback                                     |
| **4. Browser Target**   | Google Chrome (default)                                                                                        | Chrome or Chromium (`--browser chromium`)                                                         | Chrome or Chromium (`--browser chromium`)                                               |

### Protocol for AI Agents Assisting a User

When an AI Agent executes this guide for a user:

1. **Default to Track A**: Follow the [Agent-led setup guide](skills/browserpaw/references/SETUP-GUIDE.md) unless the user explicitly wants a project-scoped Skill or a specific client plugin.
2. **Reserve browser UI steps for the human**: Complete CLI installation and `browserpaw setup` first, then give the human the Chrome Web Store install link (`https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac`) and wait for confirmation. Use unpacked folder loading only for Chromium, offline, or local source builds.
3. **Verify live connectivity**: Poll `browserpaw status --json` until `data.connected` is `true`, then run `browserpaw doctor` and confirm `issues` is empty. (For unpacked fallback builds, also compare `data.extension.buildId` against `browserpaw-build.json`.)
4. **Finish onboarding**: Remind the user to pin BrowserPaw in the toolbar and complete the Welcome Setup Assistant, including its optional mirror marketplace choice.

## Prerequisites

- **Node.js `>= 22.6.0`** (`node -v`)
- **Google Chrome** or **Chromium** on desktop
- Optional: `pnpm` (`12.6.0`) if building from source (note: CLI installation via `dsh plugin --profile ...` requires `pnpm` on `PATH`; DeepSeek Harness Desktop's built-in plugin manager manages installs separately)

## Path 1: Quick Start — Chrome Web Store + Global Skill + npm CLI (Recommended)

This single setup works out of the box across Codex, Claude Code, Cursor, Windsurf, DeepSeek Harness, and any Agent that reads standard `~/.agents/skills/`. For **Hermes Agent**, either add `~/.agents/skills` under `skills.external_dirs` in `~/.hermes/config.yaml` or install the native Hermes plugin below (`browserpaw:browserpaw`).

### 1. Install the Chrome extension

1. Open **[BrowserPaw on the Chrome Web Store](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac)** and click **Add to Chrome**.
2. Pin BrowserPaw to the Chrome toolbar so you can monitor status and pause Agent Control anytime.

### 2. Install the CLI and register the Native Host

```sh
npm install -g browserpaw@latest
browserpaw setup
```

Alternative without global install:

```sh
# npx without global install (prefix later commands with `npx --yes browserpaw@latest`)
npx browserpaw@latest setup
```

`browserpaw setup` installs the Native Host outside npm's cache, registers `com.browserpaw.nativehost` for both the Chrome Web Store extension ID (`kdghgnagnmhiajodpddfjelnfcdmdkac`) and the staged unpacked fallback (`~/.browserpaw/extension`), and installs the base Agent Skill.

Useful `setup` flags:

- `--skill-scope user` (default): installs the base Skill to `~/.agents/skills/browserpaw`.
- `--skill-scope project`: installs to `./.agents/skills/browserpaw` in the current workspace.
- `--skill-dir DIR`: installs to `DIR/browserpaw`.
- `--no-skill`: skips copying the Skill (use this when a client plugin already provides the base Skill).
- `--browser chromium`: registers Native Messaging for Chromium instead of Google Chrome.
- `--browser auto`: detects installed supported browsers.
- `--system`: registers Native Messaging machine-wide from an administrator-controlled BrowserPaw and Node installation.

Managed base Skill copies are refreshed automatically. Use `--replace-skill` to back up and replace an unmanaged Skill, or use `--no-skill` to keep it in place.

### 3. Verify the live bridge

```sh
browserpaw status
browserpaw doctor
```

`browserpaw status` should report `"connected": true` (and `buildComparison: "store"` for Chrome Web Store installs). Click the BrowserPaw toolbar icon to confirm **Connected** and complete the **Welcome Setup Assistant**. If Chrome reports that the Native Host is blocked or missing, run `browserpaw doctor --fix` and reload BrowserPaw once in `chrome://extensions`.

### Upgrade an existing v5 installation

When invoked on demand (with no background daemon), the CLI checks npm's stable `latest` tag at most once every 24 hours per BrowserPaw home (with a 10-minute retry backoff on transient errors), downloads and SHA-512-verifies newer stable releases into `~/.browserpaw/cli-versions/<version>`, delegates execution automatically, and refreshes the staged Native Host, bundled recipes, and managed base Skills. Set `BROWSERPAW_NO_AUTO_UPDATE=1` to keep update notices on `stderr` without auto-installing, or `BROWSERPAW_NO_UPDATE_CHECK=1` to disable update checks completely in offline or CI environments.

1. **Automatic or manual CLI upgrade**: With default settings, on-demand CLI auto-update stages newer stable CLI versions under `~/.browserpaw/cli-versions/` automatically. To upgrade the base global or `npx` installation manually (or when `BROWSERPAW_NO_AUTO_UPDATE=1` is set), finish any active browser work and run `npm install -g browserpaw@latest` followed by `browserpaw setup` (or `npx browserpaw@latest setup`).
2. **Skill and host refresh**: Auto-update and `browserpaw setup` both refresh the Native Host, bundled read-only recipes, and any managed base Skills in their existing locations, then regenerate learned routing from `~/.browserpaw`. For a Skill shipped inside a client plugin, run `browserpaw setup --no-skill` and update the client plugin through its manager.
3. **Migrating from an older unpacked v5 build to the Chrome Web Store**:
   - Upgrade to `browserpaw@5.2.0` (or newer) and run `browserpaw setup` (or `--browser edge` for Microsoft Edge) so the official store extension ID is added to `allowed_origins`.
   - Open `chrome://extensions` and **remove or disable** the older unpacked BrowserPaw entry so two copies do not compete for the Native Host.
   - Install **[BrowserPaw from the Chrome Web Store](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac)** — future extension updates arrive automatically via Chrome.
4. **Staying on an unpacked build**: Finish active browser work and click **Reload** on the unpacked extension card in `chrome://extensions`. For a separately managed directory, extract `browserpaw-extension.zip` from the matching [GitHub release](https://github.com/GoldenLoaf24h/browserpaw/releases) and verify with `browserpaw status --extension-dir DIR --strict-build`.

## Path 2: Official Client Plugins (Unified v5 Integration)

If you prefer native plugin-manager installation inside a specific Agent host, install **[BrowserPaw from the Chrome Web Store](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac)** once, then follow your client section below. All four plugins ship the exact same canonical `skills/browserpaw/` base skill while leaving `~/.browserpaw` free for self-learned workflows.

| Client Host                  | Plugin Directory                                                 | What the Plugin Delivers                                                                                           | npm CLI Handling                                                                                                  |
| :--------------------------- | :--------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| **DeepSeek Harness (`dsh`)** | [plugins/browserpaw-dsh](plugins/browserpaw-dsh/README.md)       | Cordis bundle (`dsh-browserpaw`): read-only `browserpaw` skill + `~/.browserpaw` learned-workflow table            | **Bundled** via `dependencies.browserpaw` on `dsh plugin --profile <name> add`                                    |
| **Hermes Agent**             | [plugins/browserpaw-hermes](plugins/browserpaw-hermes/README.md) | Native plugin: read-only `browserpaw:browserpaw` skill + single `browserpaw` CLI tool + `MEDIA:` screenshot output | Install `browserpaw` separately via npm (this plugin declares no bundled Node dependencies)                       |
| **Claude Code**              | [plugins/browserpaw-claude](plugins/browserpaw-claude/README.md) | Marketplace plugin: read-only `browserpaw` skill + `SessionStart` hook for CLI check & `~/.browserpaw` routing     | Install `browserpaw` separately via npm (see [PLUGIN_COMPATIBILITY.md](docs/development/PLUGIN_COMPATIBILITY.md)) |
| **ChatGPT / Codex**          | [plugins/browserpaw](plugins/browserpaw/README.md)               | Portable Agent Plugins v1.0.0 package: read-only `browserpaw` skill + icons (no hooks)                             | Install `browserpaw` separately via npm (OpenAI plugins do not run npm install scripts)                           |

### DeepSeek Harness

```sh
# From npm or a local checkout path (requires pnpm on PATH)
dsh plugin --profile web add dsh-browserpaw

# Register the Native Host using the profile's bundled CLI
dsh plugin --profile web exec browserpaw setup --no-skill
```

Ensure BrowserPaw is installed from the Chrome Web Store (or load `~/.browserpaw/extension` for Chromium/unpacked setups), restart the DSH profile, and run `dsh plugin --profile web exec browserpaw status`.

### Hermes Agent

```sh
npm install -g browserpaw@latest
browserpaw setup --no-skill
hermes plugins install GoldenLoaf24h/browserpaw#plugins/browserpaw-hermes
hermes plugins enable browserpaw
```

If upgrading over an existing `browserpaw` v4 plugin install, pass `--force --no-enable` before enabling (`hermes plugins install --force --no-enable GoldenLoaf24h/browserpaw#plugins/browserpaw-hermes && hermes plugins enable browserpaw`). Install BrowserPaw from the Chrome Web Store (or load `~/.browserpaw/extension` for unpacked setups) and verify with `browserpaw status`. No `mcp_servers` or `mcp_allowlist` configuration is required in v5.

### Claude Code

```sh
npm install -g browserpaw@latest
browserpaw setup --no-skill
claude plugin marketplace add GoldenLoaf24h/browserpaw
claude plugin install browserpaw@browserpaw
```

Install BrowserPaw from the Chrome Web Store (or load `~/.browserpaw/extension` for unpacked setups), start a new Claude Code session (or run `/reload-plugins`), and verify with `browserpaw status`.

### ChatGPT / Codex (Portable Agent Plugins v1)

```sh
npm install -g browserpaw@latest
browserpaw setup --no-skill
codex plugin marketplace add GoldenLoaf24h/browserpaw
codex plugin add browserpaw@browserpaw
```

Install BrowserPaw from the Chrome Web Store (or load `~/.browserpaw/extension` for unpacked setups), and verify with `browserpaw status` (to refresh an existing marketplace checkout later, run `codex plugin marketplace upgrade browserpaw`).

## Advanced: Unpacked, Chromium, Offline & Source Builds

Use this section when running **Chromium** without Chrome Web Store access, testing an offline tarball, or building from source as a contributor.

### Unpacked Extension & Chromium

`browserpaw setup` always stages the bundled unpacked MV3 extension at `~/.browserpaw/extension` (`%USERPROFILE%\.browserpaw\extension` on Windows) as a local fallback.

1. Register Native Messaging for your target browser (`browserpaw setup --browser chromium` for Chromium, or `browserpaw setup --browser all` for both Chrome and Chromium).
2. Open `chrome://extensions` (or `chromium://extensions`), enable **Developer mode**, click **Load unpacked**, and select `~/.browserpaw/extension`.
3. Verify exact build identity against `browserpaw-build.json`:

```sh
browserpaw status --extension-dir ~/.browserpaw/extension --strict-build
```

### Offline Release Tarball

```sh
npx --yes --package /path/to/browserpaw-5.2.0.tgz browserpaw setup
```

### Build from Source (Contributors)

From the repository root, run the verification gate and pack the verified build into a local directory.

```sh
pnpm install --frozen-lockfile
pnpm verify
pnpm pack:native --pack-destination ./.artifacts/install-test
npx --yes --package=./.artifacts/install-test/browserpaw-5.2.0.tgz browserpaw setup
```

Use the tarball path printed by `pnpm pack:native` if you choose a different pack destination.

See [docs/development/DEVELOPMENT.md](docs/development/DEVELOPMENT.md) and [docs/QUALITY.md](docs/QUALITY.md) for local verification gates and deployment checks.

## Uninstall

```sh
browserpaw uninstall
```

By default, `browserpaw uninstall` removes the managed Native Host registration, managed base Skill, and staged unpacked copy while preserving learned workflows under `~/.browserpaw`. Pass `--purge` to delete BrowserPaw data inside `~/.browserpaw` as well. If you installed the extension from the Chrome Web Store, remove it directly in `chrome://extensions`.

## Troubleshooting & Policies

- **Check live bridge and host status**: Run `browserpaw status --json` and `browserpaw doctor`. For Chrome Web Store installs, confirm `data.connected` is `true` and `data.buildComparison` is `"store"`. For unpacked fallback installs, compare `data.extension.buildId` with `browserpaw-build.json` in the loaded directory.
- **Avoid duplicate extensions**: Keep only one BrowserPaw extension enabled per Chrome profile; disable or remove any older unpacked copy when switching to the Chrome Web Store version.
- **Repair Native Messaging registration**: Run `browserpaw doctor --fix` (then reload BrowserPaw once in `chrome://extensions` if Chrome previously blocked access). If migrating from v4, confirm Chrome is not running a stale v4 extension tied to `com.chromemcp.nativehost` (port `12306`) instead of v5 `com.browserpaw.nativehost` (port `12307`).
- **Check Agent Control**. Open BrowserPaw's extension Options to inspect persistent pause or edit its site rules. The popup shows the current pause mode and site policy summary. A BrowserPaw command must satisfy both the extension policy and any task domain rules.
- **Further help & policies**: [Troubleshooting Guide](docs/TROUBLESHOOTING.md) · [Migration Guide](docs/MIGRATION.md) · [Security Policy](SECURITY.md) · [Privacy Policy](PRIVACY.md)
