<div align="center">
  <img src="docs/images/logo.png" alt="BrowserPaw" width="88" height="88" />
  <h1>BrowserPaw</h1>
  <p><strong>Your agent. Your everyday browser.</strong><br />Connect your AI agent to the browser you already use. Keep your profile and sign-ins without installing another browser or migrating data.</p>
  <p>
    <a href="https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac"><img src="docs/images/readme/badge-chrome-web-store.svg" alt="Available in the Chrome Web Store" height="48" /></a>
    &nbsp;&nbsp;
    <a href="https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo"><img src="docs/images/readme/badge-edge-addons.svg" alt="Get it for Microsoft Edge" height="48" /></a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/browserpaw"><img src="https://img.shields.io/npm/v/browserpaw?style=flat&label=npm&color=1d1d1f" alt="npm version" /></a>
    <a href="INSTALL.md"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.6-3c873a?style=flat" alt="Node.js 22.6 or later" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-6e7681?style=flat" alt="AGPL-3.0 License" /></a>
  </p>
  <p>
    <a href="#why-browserpaw">Why BrowserPaw</a>
    &nbsp;·&nbsp;
    <a href="#quick-start">Quick Start</a>
    &nbsp;·&nbsp;
    <a href="#workflows--cli">Workflows</a>
    &nbsp;·&nbsp;
    <a href="#interface">Interface</a>
    &nbsp;·&nbsp;
    <a href="#client-plugins">Client Plugins</a>
    &nbsp;·&nbsp;
    <a href="INSTALL.md">Install Guide</a>
    &nbsp;·&nbsp;
    <a href="README.zh-CN.md">Simplified Chinese</a>
  </p>
  <br />
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/browser-control-dark.png" />
    <img src="docs/images/readme/browser-control-light.png" alt="BrowserPaw Settings Center showing an activity comparison chart and an eight-week heatmap" width="100%" />
  </picture>
  <p><sub>Local-first Chrome &amp; Edge bridge over Native Messaging · Zero cloud relay · <em>Screenshots show illustrative demo metrics.</em></sub></p>
</div>

BrowserPaw connects any agent that can run commands, including Codex, Claude Code, and Cursor, to your existing desktop browser through a lightweight extension and local CLI.

## Why BrowserPaw

- **Keep your current browser session.** Your existing profile, sign-ins, and extensions are available to the agent. No second browser or data migration is required.
- **Connect the agent you choose.** Shell-capable agents share the same `browserpaw` CLI and Agent Skill. Commands return concise results or local artifact paths.
- **Target elements semantically, then use screenshots when needed.** `observe` turns the DOM into a compact semantic view and enriches it with roles and names from the browser's accessibility tree when available. Agents act on the returned element references and can request only the changes between observations. For interfaces such as a `<canvas>` that expose no usable element target, agents can use a screenshot to click or drag by coordinates.
- **Start with ready-made site workflows.** The built-in marketplace provides read-only workflows for GitHub, YouTube, arXiv, and other sites.

```text
AI Agent (reads SKILL.md)
   │
   ▼
browserpaw CLI  ──(loopback HTTP + bearer token)──▶  Local Native Host (com.browserpaw.nativehost)
                                                            │
                                               (Browser Native Messaging)
                                                            ▼
                                           Chrome / Edge Extension (MV3)  ──▶  Your Real Browser Tabs
```

- **Strict local guardrails**: Pause automation anytime from the toolbar Popup, lock pause across restarts, and enforce up to 64 allowlisted or blocklisted hostnames while normal browsing stays untouched.
- **Default diagnostic redaction**: `network list` masks query values and URL credentials by default (`--reveal` affects direct terminal output only; saved receipts always remain redacted).
- **Self-learning local workflows**: Curated read-only recipes and recorded site workflows live under `~/.browserpaw` (`skills/`, `recipes/`, and `learned-index.json`), completely decoupled from read-only client plugin bundles.

## Quick Start

Requires **Node.js 22.6+** and desktop **Google Chrome**, **Microsoft Edge**, or **Chromium** on Windows, macOS, or Linux.

### 1. Install the Browser Extension

Click the **Chrome Web Store** or **Microsoft Edge** badge at the top of this page to install BrowserPaw and pin it to your browser toolbar — no Developer mode or manual folder loading required. (For Chromium or offline unpacked loading, see [Advanced Builds](INSTALL.md#advanced-unpacked-chromium-offline--source-builds).)

### 2. Connect the Local Bridge (Choose One Track)

#### Track A: Copy the Prompt to Your AI Agent (Recommended)

Paste this self-contained prompt into your AI Agent (Codex, Claude Code, Cursor, Windsurf, Hermes, DSH, etc.). It points the Agent directly to this repository and verifies the live bridge automatically:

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
npm install -g browserpaw@latest
browserpaw setup            # Edge: --browser edge | Chromium: --browser chromium | All: --browser all
browserpaw status
```

### 3. Finish First-Run Setup

Complete the **Welcome Setup Assistant** to confirm connectivity and toolbar pinning. Select any sites or none. CLI learning is optional; human click capture is a separate opt-in. Learning settings apply immediately and exclusions cover subdomains.

**Build a site plugin:** See the [plugin development guide](docs/development/SITE_PLUGINS.md) for a working extraction example, iframe and Shadow DOM support, icons, dependencies, verification, and catalog submission.

- **Need `npx`, project-scoped skills, Edge/Chromium, offline tarballs, or upgrade steps?** See the full **[Installation Guide](INSTALL.md)** ([Upgrades & Store Migration](INSTALL.md#upgrade-an-existing-v5-installation) · [Unpacked, Chromium, Offline & Source](INSTALL.md#advanced-unpacked-chromium-offline--source-builds)).
- **Upgrading from v4.x?** BrowserPaw v5 replaces the retired MCP server, REPL, and Jev service with the unified `browserpaw` CLI and Agent Skill. Read the [Migration Guide](docs/MIGRATION.md) ([Simplified Chinese](docs/MIGRATION.zh-CN.md)) or ask your Agent to follow it.

## Workflows & CLI

```sh
# 1. Start a bounded task (default max 8 pages, dual domain guardrails)
browserpaw task start research --max-pages 8 --json

# 2. Navigate, inspect semantic refs, extract text, or capture screenshots
browserpaw open https://example.com --task TASK_ID
browserpaw observe --task TASK_ID
browserpaw text --task TASK_ID
browserpaw screenshot --task TASK_ID --out page.png
browserpaw task finish --task TASK_ID

# 3. Run curated read-only recipes or record your own reusable workflows
browserpaw search "github readme" --brief --limit 3
browserpaw route https://github.com/vuejs/core --run
browserpaw recipe find "github"
browserpaw recipe run RECIPE_ID key=value
```

`route URL` previews a site reader offline. Add `--run` to execute a single trusted match, or use native browser actions directly. See [site plugin development and publishing](docs/development/SITE_PLUGINS.md) for local imports and community PRs.

Use `browserpaw help` for all commands, `browserpaw help data` for history, bookmarks, downloads, storage, and cookies, and `browserpaw help debug` for network capture, console, performance, device emulation, PDF, and CDP. See the full [Command Reference](docs/COMMANDS.md) and [Agent Skill](skills/browserpaw/SKILL.md).

<details>
<summary><strong>Tasks, Recipes, Diagnostics & Maintenance Details</strong></summary>

- **Task budgets & dual domain guardrails**: Use `task start --max-pages N` (`1..32`, default `8`). `task status` reports `data.task.maxPages` and `data.task.domainPolicy`. Every task command must satisfy both the extension Site Policy and the task domain rules.
- **Heartbeats & local receipts**: Long-running commands print a request-stage heartbeat to `stderr` after 5s (`--progress` starts at 1s; `--quiet` suppresses it) while keeping `stdout` valid JSON under `--json`. Failed, blocked, unknown, and cancelled receipts always include a `resultPath`.
- **Interactive recipe recording**: Capture repeatable workflows with `recipe record`, save/patch candidates with `recipe save` / `recipe patch`, and validate read-only candidates with `recipe validate ID`. See [recording and replay](skills/browserpaw/references/recipe-contract.md#record-check-and-share).
- **Diagnostics & clean uninstall**: Run `browserpaw doctor` to inspect connectivity and `browserpaw doctor --fix` to repair `com.browserpaw.nativehost`. Run `browserpaw uninstall` to remove host registration while keeping `~/.browserpaw` workflows (add `--purge` to delete local data too).

</details>

## Interface

BrowserPaw ships a local Settings Center and compact toolbar Popup built with native macOS visual language, light and dark appearance support, and zero cloud telemetry. _Screenshots below display illustrative demo metrics._

|                                 Real-Time Control & Site Policy                                  |                                  Local Learning                                  |
| :----------------------------------------------------------------------------------------------: | :------------------------------------------------------------------------------: |
|            ![BrowserPaw Control & Site Policy](docs/images/readme/control-policy.png)            |          ![BrowserPaw Local Learning](docs/images/readme/learning.png)           |
| Live Popup/Options sync, persistent pause across restarts, and a 64-host allowlist or blocklist. | Opt-in learning from repeated workflows, with scheduling and retention controls. |

|                                      Curated Read-Only Marketplace                                      |                                      Dark Mode & Secret-Free Backups                                      |
| :-----------------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------: |
|             ![BrowserPaw Built-In Workflow Marketplace](docs/images/readme/marketplace.png)             |                   ![BrowserPaw Dark Mode & Backup](docs/images/readme/dark-backup.png)                    |
| 23 read-only workflows grouped by site, with independent installation and optional mirror acceleration. | Adaptive dark appearance and portable JSON snapshot export/restore that strips credentials automatically. |

<details>
<summary><strong>Guided First-Run Welcome Setup Assistant</strong></summary>
<br />
<p align="center">
  <img src="docs/images/readme/welcome.png" alt="BrowserPaw Welcome Setup Assistant" width="90%" />
</p>
</details>

## Client Plugins

All four official client plugins stay synchronized with the canonical `skills/browserpaw/` base skill and v5 CLI. Install the browser extension once, then pick your host integration (full step-by-step instructions live in [INSTALL.md](INSTALL.md#official-client-plugins)):

| Client               | Package                                                          | Included Capabilities                                                                                | Setup Guide                                                        |
| :------------------- | :--------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------- |
| **DeepSeek Harness** | [plugins/browserpaw-dsh](plugins/browserpaw-dsh/README.md)       | Bundles `browserpaw` npm CLI + read-only base skill + `~/.browserpaw` learned-workflow table         | [DSH Setup](INSTALL.md#deepseek-harness)                           |
| **Hermes Agent**     | [plugins/browserpaw-hermes](plugins/browserpaw-hermes/README.md) | Read-only `browserpaw:browserpaw` skill + unified `browserpaw` CLI tool + `MEDIA:` screenshot output | [Hermes Setup](INSTALL.md#hermes-agent)                            |
| **Claude Code**      | [plugins/browserpaw-claude](plugins/browserpaw-claude/README.md) | Read-only base skill + `SessionStart` hook (CLI check + `~/.browserpaw` learned-workflow context)    | [Claude Code Setup](INSTALL.md#claude-code)                        |
| **ChatGPT / Codex**  | [plugins/browserpaw](plugins/browserpaw/README.md)               | Portable Agent Plugins v1.0.0 base skill + icons (no hooks)                                          | [Codex Setup](INSTALL.md#chatgpt--codex-portable-agent-plugins-v1) |

See [Plugin Compatibility & Spec Boundaries](docs/development/PLUGIN_COMPATIBILITY.md) for why npm bundling and hooks differ across host specifications.

## Security, Privacy & Documentation

- [Security Policy](SECURITY.md) — supported versions, loopback auth, SSRF/path guards, and vulnerability reporting
- [Privacy Policy](PRIVACY.md) — local-first boundaries, update checks, and browser permissions
- [Installation Guide](INSTALL.md) · [Migration Guide](docs/MIGRATION.md) · [Command Reference](docs/COMMANDS.md) · [Troubleshooting](docs/TROUBLESHOOTING.md) · [Plugin Compatibility](docs/development/PLUGIN_COMPATIBILITY.md) · [Release History](docs/releases/README.md)

## License

Open source under [AGPL-3.0-or-later](LICENSE).
