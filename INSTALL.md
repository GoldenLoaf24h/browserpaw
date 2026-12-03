# BrowserPaw Installation Guide

A practical setup guide for the published npm release and the local BrowserPaw v5.1.0 candidate.

> **Upgrading from v4.x?** Read [docs/MIGRATION.md](docs/MIGRATION.md) ([Simplified Chinese](docs/MIGRATION.zh-CN.md)) first to remove retired MCP and REPL configurations before installing v5.

## Dual-Track Setup (Recommended: Copy the Prompt to Your AI Agent vs Manual Terminal)

Pick one track. Both finish with the same extension, the same Native Host registration, and the same `5.1.0` build verification.

| Track                                                   | Who runs the terminal                                                                                                                              | Human effort                                                          |
| :------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------- |
| **A. Copy the prompt to your AI Agent** _(Recommended)_ | The Agent checks Node.js, installs the CLI or host plugin, runs `browserpaw setup`, copies the staged extension path, and verifies the connection. | One click in `chrome://extensions`, then the Welcome Setup Assistant. |
| **B. Manual terminal**                                  | You run the commands yourself, then load the staged directory.                                                                                     | The commands below plus the same single browser step.                 |

### Track A: Copy the Prompt to Your AI Agent (Recommended)

Copy this prompt into your AI Agent. The Agent follows the [Agent-led setup guide](skills/browserpaw/references/SETUP-GUIDE.md), so you do not need to run commands or type a path.

```text
Install BrowserPaw on this computer. Follow the Agent-led setup guide at skills/browserpaw/references/SETUP-GUIDE.md end to end:
1. Confirm Node.js is >= 22.6.0.
2. Install the browserpaw CLI, or use the CLI bundled with my host plugin.
3. Run browserpaw setup and copy the staged extension directory to my clipboard.
4. Give me one short line: open chrome://extensions, enable Developer mode, click "Load unpacked", then paste the copied path.
5. Poll browserpaw status --json until data.connected is true and data.extension.buildId matches browserpaw-build.json.
6. Help me pin BrowserPaw in the Chrome toolbar and complete the Welcome Setup Assistant.
Do not ask me to run terminal commands.
```

The Agent installs everything and prepares the clipboard path. Your only browser action is **Load unpacked** in `chrome://extensions`. After the extension loads, finish the **Welcome Setup Assistant**; it detects whether BrowserPaw is pinned to the toolbar and offers the optional mainland-China mirror plugin marketplace.

### Track B: Manual Terminal

Requires **Node.js 22.6.0+** and desktop Chrome or Chromium.

```sh
node -v   # must be 22.6.0 or newer
npm install -g browserpaw@latest
browserpaw setup
```

Open `chrome://extensions` (or `chromium://extensions`), enable **Developer mode**, click **Load unpacked**, and select the directory printed by `setup` (default `~/.browserpaw/extension`, Windows `%USERPROFILE%\.browserpaw\extension`). Then run `browserpaw status --json` and confirm `data.connected` is `true` and `data.extension.buildId` matches `browserpaw-build.json` in that directory. Finally, pin BrowserPaw in the toolbar and complete the **Welcome Setup Assistant**, including its optional mainland-China mirror marketplace.

## Architecture Overview

BrowserPaw connects any shell-capable AI Agent to your existing Chrome or Chromium profile through three local parts:

```text
[AI Agent + Base Skill] ──► [browserpaw CLI] ──► [Native Host: com.browserpaw.nativehost (127.0.0.1:12307)]
                                                        │  Chrome Native Messaging
                                                        ▼
                                      [Chrome MV3 Extension (~/.browserpaw/extension)]
```

- **Base Skill**: Instructs the Agent on CLI syntax, task lifecycle, and verification. Lives globally in `~/.agents/skills/browserpaw` (recommended Quick Start), in a project at `./.agents/skills/browserpaw`, or read-only inside an optional client plugin directory.
- **Self-Learned Workflows (`~/.browserpaw`)**: Saved recipes (`recipes/`), verified site skills (`skills/`), and the routing index (`learned-index.json`) always stay in `~/.browserpaw` and never conflict with read-only base skills bundled by client plugins.
- **Windows path equivalents**: Replace `~/.browserpaw` with `%USERPROFILE%\.browserpaw` and `~/.agents/skills/browserpaw` with `%USERPROFILE%\.agents\skills\browserpaw`.

## Choose Your Installation Path

Every setup is different. Pick the path in each row that fits your environment:

| Dimension               | Option A: Recommended Quick Start                                                                              | Option B: Temporary / Project Scope                                                               | Option C: Native Client Plugin                                                          |
| :---------------------- | :------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------- |
| **1. CLI & Host**       | `npm install -g browserpaw@latest` + `browserpaw setup`                                                        | `npx browserpaw@latest setup` (or `--package ./browserpaw-5.1.0.tgz`)                             | Same npm CLI (bundled automatically by `dsh-browserpaw` in DeepSeek Harness)            |
| **2. Base Skill**       | Global Agent Skill at `~/.agents/skills/browserpaw` (`--skill-scope user`, auto-synced with learned workflows) | Project-local `./.agents/skills/browserpaw` (`--skill-scope project`) or custom `--skill-dir DIR` | Read-only base skill inside the host's plugin directory (`browserpaw setup --no-skill`) |
| **3. Chrome Extension** | Load unpacked from `~/.browserpaw/extension` (printed by `setup`)                                              | Load unpacked from `~/.browserpaw/extension` or `browserpaw-extension.zip`                        | Same unpacked extension from `~/.browserpaw/extension`                                  |
| **4. Browser Target**   | Google Chrome (default)                                                                                        | Chromium (`--browser chromium`)                                                                   | Chrome or Chromium (`--browser chromium`)                                               |

### Protocol for AI Agents Assisting a User

When an AI Agent executes this guide for a user:

1. **Default to Track A**: Follow the [Agent-led setup guide](skills/browserpaw/references/SETUP-GUIDE.md) unless the user explicitly wants a project-scoped Skill or a specific client plugin.
2. **Reserve browser UI steps for the human**: CLI scripts cannot click **Load unpacked** inside `chrome://extensions`. Complete file installation and Native Host registration first, copy the staged extension path to the clipboard, send one short instruction, and wait for confirmation.
3. **Verify the live connection and build**: Poll `browserpaw status --json` until `data.connected` is `true` and `data.extension.buildId` matches `browserpaw-build.json`; run `browserpaw doctor` if it does not connect.
4. **Finish onboarding**: Guide the user to pin BrowserPaw in the toolbar and complete the Welcome Setup Assistant, including its optional mainland-China mirror marketplace.

## Prerequisites

- **Node.js `>= 22.6.0`** (`node -v`)
- **Google Chrome** or **Chromium** on desktop
- Optional: `pnpm` (`12.6.0`) if building from source (note: CLI installation via `dsh plugin --profile ...` requires `pnpm` on `PATH`; DeepSeek Harness Desktop's built-in plugin manager manages installs separately)

## Path 1: Quick Start — Global Skill + npm + Chrome Extension (Recommended)

This single setup works out of the box across Codex, Claude Code, Cursor, Windsurf, DeepSeek Harness, and any Agent that reads standard `~/.agents/skills/`. For **Hermes Agent**, either add `~/.agents/skills` under `skills.external_dirs` in `~/.hermes/config.yaml` or install the native Hermes plugin below (`browserpaw:browserpaw`).

### 1. Install the CLI and run setup

```sh
npm install -g browserpaw@latest
browserpaw setup
```

> npm commands using `@latest` install the published stable release. To test the local candidate, pack it from source and pass the resulting tarball to `npx --package`.

Alternative without global install (after npm publication) or from a local release tarball:

```sh
# npx without global install (prefix later commands with `npx --yes browserpaw@latest`)
npx browserpaw@latest setup

# Local candidate tarball
npx --yes --package /path/to/browserpaw-5.1.0.tgz browserpaw setup
```

Useful `setup` flags:

- `--skill-scope user` (default): installs the base Skill to `~/.agents/skills/browserpaw`.
- `--skill-scope project`: installs to `./.agents/skills/browserpaw` in the current workspace.
- `--skill-dir DIR`: installs to `DIR/browserpaw`.
- `--no-skill`: skips copying the Skill (use this when a client plugin already provides the base Skill).
- `--browser chromium`: registers Native Messaging for Chromium instead of Google Chrome.
- `--browser auto`: detects installed supported browsers.
- `--system`: registers Native Messaging machine-wide from an administrator-controlled BrowserPaw and Node installation.

Managed base Skill copies are refreshed automatically. Use `--replace-skill` to back up and replace an unmanaged Skill, or use `--no-skill` to keep it in place.

### 2. Load the unpacked Chrome extension

On first setup, `browserpaw setup` installs the host outside npm's cache, registers `com.browserpaw.nativehost`, and prepares the bundled MV3 extension at `~/.browserpaw/extension` (printed in setup output on Windows, macOS, and Linux).

1. Open `chrome://extensions` in Google Chrome (or `chromium://extensions` in Chromium).
2. Enable **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select the `~/.browserpaw/extension` directory printed by `setup`.
4. Click the BrowserPaw toolbar icon to confirm the popup shows **Connected** and **Agent Control** enabled.

Review the required history, bookmarks, and cookies permissions when loading the unpacked extension.

### 3. Verify the live bridge

```sh
browserpaw status
browserpaw doctor
```

`browserpaw status` should report `"connected": true` with a compatible v5 extension. If the host registration needs repair, run `browserpaw doctor --fix`.

### Upgrade an existing v5 installation

When invoked on demand (with no background daemon), the CLI checks npm's stable `latest` tag at most once every 24 hours per BrowserPaw home (with a 10-minute retry backoff on transient errors), downloads and SHA-512-verifies newer stable releases into `~/.browserpaw/cli-versions/<version>`, delegates execution automatically, and refreshes the staged Native Host, bundled recipes, and managed base Skills. Set `BROWSERPAW_NO_AUTO_UPDATE=1` to keep update notices on `stderr` without auto-installing, or `BROWSERPAW_NO_UPDATE_CHECK=1` to disable update checks completely in offline or CI environments.

1. **Automatic or manual CLI upgrade**: With default settings, on-demand CLI auto-update stages newer stable CLI versions under `~/.browserpaw/cli-versions/` automatically. To upgrade the base global or `npx` installation manually (or when `BROWSERPAW_NO_AUTO_UPDATE=1` is set), finish any active browser work and run `npm install -g browserpaw@latest` followed by `browserpaw setup` (or `npx browserpaw@latest setup`).
2. **Skill and host refresh**: Auto-update and `browserpaw setup` both refresh the Native Host, bundled read-only recipes, and any managed base Skills in their existing locations, then regenerate learned routing from `~/.browserpaw`. For a Skill shipped inside a client plugin, run `browserpaw setup --no-skill` and update the client plugin through its manager.
3. **Extension update and reload**: BrowserPaw v5.1 stages an included, verified extension update into the managed unpacked directory. Finish active browser work and click **Reload** on the extension card. For a separately managed unpacked directory, use `browserpaw-extension.zip` from the matching [GitHub release](https://github.com/GoldenLoaf24h/browserpaw/releases) and reload that directory. Releases without an extension archive do not trigger the popup badge.
4. Run `browserpaw status --json`. For build verification, compare `data.extension.buildId` with `browserpaw-build.json` in the folder loaded by Chrome.

## Path 2: Official Client Plugins (Unified v5 Integration)

If you prefer native plugin-manager installation inside a specific Agent host, all four plugins ship the exact same canonical `skills/browserpaw/` base skill while leaving `~/.browserpaw` free for self-learned workflows.

| Client Host                  | Plugin Directory                                                 | What the Plugin Delivers                                                                                           | npm CLI Handling                                                                                                  |
| :--------------------------- | :--------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| **DeepSeek Harness (`dsh`)** | [plugins/browserpaw-dsh](plugins/browserpaw-dsh/README.md)       | Cordis bundle (`dsh-browserpaw`): read-only `browserpaw` skill + `~/.browserpaw` learned-workflow table            | **Bundled** via `dependencies.browserpaw` on `dsh plugin --profile <name> add`                                    |
| **Hermes Agent**             | [plugins/browserpaw-hermes](plugins/browserpaw-hermes/README.md) | Native plugin: read-only `browserpaw:browserpaw` skill + single `browserpaw` CLI tool + `MEDIA:` screenshot output | Install `browserpaw` separately via npm (this plugin declares no bundled Node dependencies)                       |
| **Claude Code**              | [plugins/browserpaw-claude](plugins/browserpaw-claude/README.md) | Marketplace plugin: read-only `browserpaw` skill + `SessionStart` hook for CLI check & `~/.browserpaw` routing     | Install `browserpaw` separately via npm (see [PLUGIN_COMPATIBILITY.md](docs/development/PLUGIN_COMPATIBILITY.md)) |
| **ChatGPT / Codex**          | [plugins/browserpaw](plugins/browserpaw/README.md)               | Portable Agent Plugins v1.0.0 package: read-only `browserpaw` skill + icons (no hooks)                             | Install `browserpaw` separately via npm (OpenAI plugins do not run npm install scripts)                           |

### DeepSeek Harness

```sh
# From npm (after publication) or a local checkout path (requires pnpm on PATH)
dsh plugin --profile web add dsh-browserpaw

# Register host and unpack extension using the profile's bundled CLI
dsh plugin --profile web exec browserpaw setup --no-skill
```

Load the printed `~/.browserpaw/extension` folder in `chrome://extensions`, restart the DSH profile, and run `dsh plugin --profile web exec browserpaw status`.

### Hermes Agent

```sh
npm install -g browserpaw@latest
browserpaw setup --no-skill
hermes plugins install GoldenLoaf24h/browserpaw#plugins/browserpaw-hermes
hermes plugins enable browserpaw
```

If upgrading over an existing `browserpaw` v4 plugin install, pass `--force --no-enable` before enabling (`hermes plugins install --force --no-enable GoldenLoaf24h/browserpaw#plugins/browserpaw-hermes && hermes plugins enable browserpaw`). Load `~/.browserpaw/extension` in `chrome://extensions` and verify with `browserpaw status`. No `mcp_servers` or `mcp_allowlist` configuration is required in v5.

### Claude Code

```sh
npm install -g browserpaw@latest
browserpaw setup --no-skill
claude plugin marketplace add GoldenLoaf24h/browserpaw
claude plugin install browserpaw@browserpaw
```

Load `~/.browserpaw/extension` in `chrome://extensions`, start a new Claude Code session (or run `/reload-plugins`), and verify with `browserpaw status`.

### ChatGPT / Codex (Portable Agent Plugins v1)

```sh
npm install -g browserpaw@latest
browserpaw setup --no-skill
codex plugin marketplace add GoldenLoaf24h/browserpaw
codex plugin add browserpaw@browserpaw
```

Load `~/.browserpaw/extension` in `chrome://extensions`, and verify with `browserpaw status` (to refresh an existing marketplace checkout later, run `codex plugin marketplace upgrade browserpaw`).

## Path 3: Build from Source (Contributors)

From the repository root, run the verification gate and pack the verified build into a local directory.

```sh
pnpm install --frozen-lockfile
pnpm verify
pnpm pack:native --pack-destination ./.artifacts/install-test
npx --yes --package=./.artifacts/install-test/browserpaw-5.1.0.tgz browserpaw setup
```

Use the tarball path printed by `pnpm pack:native` if you choose a different pack destination.

See [docs/development/DEVELOPMENT.md](docs/development/DEVELOPMENT.md) and [docs/QUALITY.md](docs/QUALITY.md) for local verification gates and deployment checks.

## Uninstall

```sh
browserpaw uninstall
```

By default, `browserpaw uninstall` removes the managed host registration and unpacked extension while preserving learned workflows under `~/.browserpaw`. Pass `--purge` to delete BrowserPaw data inside `~/.browserpaw` as well.

## Troubleshooting & Policies

- **Check live bridge and build identity**: Run `browserpaw status --json` and `browserpaw doctor`. Verify `data.extension.buildId` matches `browserpaw-build.json` in the folder Chrome loaded (if not, reload or re-select the unpacked folder).
- **Repair Native Messaging registration**: Run `browserpaw doctor --fix`. If migrating from v4, confirm Chrome is not running a stale v4 unpacked extension tied to `com.chromemcp.nativehost` (port `12306`) instead of v5 `com.browserpaw.nativehost` (port `12307`).
- **Check Agent Control**. Open BrowserPaw's extension Options to inspect persistent pause or edit its site rules. The popup shows the current pause mode and site policy summary. A BrowserPaw command must satisfy both the extension policy and any task domain rules.
- **Further help & policies**: [Troubleshooting Guide](docs/TROUBLESHOOTING.md) · [Migration Guide](docs/MIGRATION.md) · [Security Policy](SECURITY.md) · [Privacy Policy](PRIVACY.md)
