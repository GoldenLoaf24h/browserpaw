<div align="center">
  <img src="docs/images/logo.png" alt="BrowserPaw" width="88" height="88" />
  <h1>BrowserPaw</h1>
  <p><strong>Any agent. Your real browser.</strong><br />Let Claude Code, Codex, Cursor, or any CLI agent drive the Chrome or Edge you already use — logged in, with no new browser and no built-in agent.</p>
  <p>
    <a href="https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac"><img src="https://img.shields.io/badge/Chrome%20Web%20Store-Add%20to%20Chrome-007AFF?style=flat&logo=googlechrome&logoColor=white" alt="Add to Chrome on Chrome Web Store" /></a>
    <a href="https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo"><img src="https://img.shields.io/badge/Edge%20Add--ons-Get%20for%20Edge-0078D7?style=flat&logo=microsoftedge&logoColor=white" alt="Get BrowserPaw on Microsoft Edge Add-ons" /></a>
    <a href="https://www.npmjs.com/package/browserpaw"><img src="https://img.shields.io/npm/v/browserpaw?style=flat&label=npm&color=1d1d1f" alt="npm version" /></a>
    <a href="INSTALL.md"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.6-3c873a?style=flat" alt="Node.js 22.6 or later" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-6e7681?style=flat" alt="AGPL-3.0 License" /></a>
  </p>
  <p>
    <a href="https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac">Add to Chrome</a>
    &nbsp;·&nbsp;
    <a href="https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo">Add to Edge</a>
    &nbsp;·&nbsp;
    <a href="#quick-start">Quick Start</a>
    &nbsp;·&nbsp;
    <a href="#interface">Interface</a>
    &nbsp;·&nbsp;
    <a href="#client-plugins">Client Plugins</a>
    &nbsp;·&nbsp;
    <a href="INSTALL.md">Install Guide</a>
    &nbsp;·&nbsp;
    <a href="docs/COMMANDS.md">Commands</a>
    &nbsp;·&nbsp;
    <a href="README.zh-CN.md">Simplified Chinese</a>
  </p>
  <br />
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/readme/hero-light.png" />
    <img src="docs/images/readme/overview.png" alt="BrowserPaw Settings Center showing an activity comparison chart and an eight-week heatmap" width="100%" />
  </picture>
  <p><sub>Lightweight Chrome and Edge extension · Local Native Messaging bridge · Zero cloud relay · <em>Screenshots show illustrative demo metrics.</em></sub></p>
</div>

Agents are good at reasoning and bad at getting into your browser. Most tools make you choose between installing a second browser, handing your logins to a cloud service, or running yet another built-in agent.

BrowserPaw is a lightweight bridge instead. Install the extension in the Chrome, Edge, or Chromium you already use, and any shell-capable AI Agent can drive it through compact `browserpaw` CLI commands — reusing your live logins, cookies, and extensions with nothing to migrate and no MCP schemas crowding the Agent's context.

The Agent reads the standard BrowserPaw Agent Skill, runs commands over an authenticated local loopback bridge (`com.browserpaw.nativehost`), and receives concise JSON/text receipts or local file paths for screenshots, traces, and exports.

> **Upgrading from v4.x?** BrowserPaw v5 replaces the legacy MCP server, REPL, and Jev service with the unified `browserpaw` CLI, standard Agent Skill, and Chrome Web Store extension. Read the [Migration Guide](docs/MIGRATION.md) ([Simplified Chinese](docs/MIGRATION.zh-CN.md)), or ask your Agent to follow it end to end.

## Quick Start

Requires **Node.js 22.6+** and desktop Chrome, Microsoft Edge, or Chromium on Windows, macOS, or Linux.

### 1. Install the Extension from Chrome Web Store or Microsoft Edge Add-ons

Install **[BrowserPaw on the Chrome Web Store](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac)** or **[Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo)** and pin it to your toolbar. No Developer mode or manual folder loading is required.

### 2. Connect the Local Bridge (Choose One Track)

#### Track A: Copy the Prompt to Your AI Agent (Recommended)

Paste this prompt into your AI Agent. It follows the [Agent-led setup guide](skills/browserpaw/references/SETUP-GUIDE.md) and verifies the live bridge automatically.

```text
Install BrowserPaw on this computer. Follow the Agent-led setup guide at skills/browserpaw/references/SETUP-GUIDE.md end to end:
1. Confirm Node.js is >= 22.6.0.
2. Install browserpaw@latest globally, or use the CLI bundled with my host plugin.
3. Run browserpaw setup so com.browserpaw.nativehost is registered for the Chrome Web Store extension ID.
4. Give me the Chrome Web Store install link if I have not added BrowserPaw yet, and wait for me to confirm.
5. Poll browserpaw status --json until data.connected is true and run browserpaw doctor to confirm zero issues.
6. Remind me to pin BrowserPaw in the Chrome toolbar and finish the Welcome Setup Assistant.
Do not ask me to run terminal commands.
```

#### Track B: Manual Terminal

```sh
npm install -g browserpaw@latest
browserpaw setup
browserpaw status
```

`browserpaw@5.2.0` automatically registers both the Chrome Web Store extension ID (`kdghgnagnmhiajodpddfjelnfcdmdkac`) and the official Microsoft Edge Add-ons extension ID (`kicdjjpdheljnbcoepjpaaecjlinobfo`) alongside the staged fallback directory (`~/.browserpaw/extension`). Pass `--browser edge` (or `--browser all`) to register Microsoft Edge.

### 3. Finish First-Run Setup

Complete the **Welcome Setup Assistant** inside the extension to confirm bridge connectivity, toolbar pinning, and your starting workflow preferences (including the optional mirror accelerator for the built-in read-only marketplace).

| Install Option                    | Best For                                                                     | Entry Point                                                                            |
| :-------------------------------- | :--------------------------------------------------------------------------- | :------------------------------------------------------------------------------------- |
| **Chrome Web Store + Global CLI** | Everyday Chrome setup across Codex, Claude Code, Cursor, Windsurf, and DSH   | Store + `npm install -g browserpaw@latest && browserpaw setup`                         |
| **`npx` or Project-Scoped Skill** | No global install, or workspace-scoped Skill (`./.agents/skills/browserpaw`) | Store + `npx browserpaw@latest setup --skill-scope project`                            |
| **Official Client Plugin**        | Host-native plugin/marketplace installation                                  | See [Client Plugins](#client-plugins) below                                            |
| **Chromium / Offline / Source**   | Unpacked extension loading, local tarballs, or contributor builds            | See [Installation Guide](INSTALL.md#advanced-unpacked-chromium-offline--source-builds) |

- **Setup flags:** `--skill-scope user` (default), `--skill-scope project`, `--skill-dir DIR`, `--no-skill`, and `--browser chromium`.
- **Upgrades:** Chrome Web Store installs update automatically. On demand (with no background daemon), `browserpaw` checks npm at most once every 24 hours, verifies SHA-512 integrity and extraction guards, and refreshes the staged Native Host, bundled recipes, and managed Skill (`BROWSERPAW_NO_AUTO_UPDATE=1` / `BROWSERPAW_NO_UPDATE_CHECK=1` to opt out). Moving from an older unpacked build to the Chrome Web Store build is covered in the [Upgrade guide](INSTALL.md#upgrade-an-existing-v5-installation).

## Interface

BrowserPaw ships a local Settings Center and compact toolbar Popup built with native macOS visual language, light and dark appearance support, and zero cloud telemetry. _Screenshots below display illustrative demo metrics._

|                                 Real-Time Control & Site Policy                                  |                                  Local Learning                                  |
| :----------------------------------------------------------------------------------------------: | :------------------------------------------------------------------------------: |
|            ![BrowserPaw Control & Site Policy](docs/images/readme/control-policy.png)            |          ![BrowserPaw Local Learning](docs/images/readme/learning.png)           |
| Live Popup/Options sync, persistent pause across restarts, and a 64-host allowlist or blocklist. | Opt-in learning from repeated workflows, with scheduling and retention controls. |

|                                                Curated Read-Only Marketplace                                                |                                      Dark Mode & Secret-Free Backups                                      |
| :-------------------------------------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------: |
|                       ![BrowserPaw Built-In Workflow Marketplace](docs/images/readme/marketplace.png)                       |                   ![BrowserPaw Dark Mode & Backup](docs/images/readme/dark-backup.png)                    |
| 21 verified read-only site workflows across Social, Code, Video, Community, and Research with optional mirror acceleration. | Adaptive dark appearance and portable JSON snapshot export/restore that strips credentials automatically. |

<details>
<summary><strong>Guided First-Run Welcome Setup Assistant</strong></summary>
<br />
<p align="center">
  <img src="docs/images/readme/welcome.png" alt="BrowserPaw Welcome Setup Assistant" width="90%" />
</p>
</details>

## Why BrowserPaw

```text
AI Agent (reads SKILL.md)
   │
   ▼
browserpaw CLI  ──(loopback HTTP + bearer token)──▶  Local Native Host (com.browserpaw.nativehost)
                                                            │
                                               (Chrome Native Messaging)
                                                            ▼
                                                Chrome Extension (MV3)  ──▶  Your Real Chrome Tabs
```

- **Your browser, as it is**: Drive the Chrome, Edge, or Chromium you already use. No second browser to install, no profile import, no cookie export — your logins, tabs, and extensions are already there.
- **Bring any agent, not another one**: The extension carries no agent and no LLM key. Claude Code, Codex, Cursor, Windsurf, DeepSeek Harness, Hermes, or your own script all use the same CLI and Skill.
- **Fast and exact first, vision as the safety net**: `observe` returns compact refs, `--delta` and `--text-diff` return only what changed, `batch` runs several steps in one call, and `webfetch` / `websearch` skip the browser tab when plain HTTP is enough. When a page offers no usable ref, take a screenshot and click or `drag` by coordinates.
- **Sites ready out of the box**: A built-in marketplace installs verified read-only workflows (21 today, covering GitHub, YouTube, Hacker News, MDN, arXiv, and more) that run in your own logged-in session — no per-site API keys, cookie files, or extra tools.
- **You hold the brake**: Pause automation from the toolbar Popup or lock pause across restarts, and bound agents with up to 64 allowlisted or blocklisted hostnames while regular browsing stays untouched.
- **Private by default**: Nothing leaves your machine. `network list` masks query values and URL credentials by default (`--reveal` affects direct terminal output only; saved receipts always remain redacted).
- **Learns locally**: Repeated routines can become reusable workflows stored under `~/.browserpaw` (`skills/`, `recipes/`, and `learned-index.json`), with scheduling and retention controls you set.

### How It Differs

| Approach                        | Typical examples        | What you give up                                               | BrowserPaw                                             |
| :------------------------------ | :---------------------- | :------------------------------------------------------------- | :----------------------------------------------------- |
| A separate browser for agents   | ego lite                | Switch browsers and import your data to share logins           | Keep the browser and profile you already use           |
| Automation libraries and clouds | Browser Use, Playwright | A second browser or remote browser, plus your logins to set up | Reuse the live session in your own browser             |
| An agent inside the browser     | Nanobrowser             | One built-in agent, run with your own LLM key                  | No agent inside — plug in whichever agent you prefer   |
| Per-platform reading toolkits   | Agent Reach             | Third-party CLIs, API keys, or exported cookies per site       | Built-in marketplace running in your logged-in browser |

_Comparison reflects each project's public documentation at the time of writing. These tools solve overlapping problems well, and BrowserPaw targets the case where you want your existing browser and your existing agent._

## Client Plugins

All four official client plugins stay synchronized with the canonical `skills/browserpaw/` base skill and v5 CLI. Install the Chrome Web Store extension once, then pick your preferred host integration:

| Client               | Package                                                          | Included Capabilities                                                                                | Install                                                                                                                                                               |
| :------------------- | :--------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DeepSeek Harness** | [plugins/browserpaw-dsh](plugins/browserpaw-dsh/README.md)       | Bundles `browserpaw` npm package + read-only base skill + `~/.browserpaw` learned-workflow table     | `dsh plugin --profile web add dsh-browserpaw` then `dsh plugin --profile web exec browserpaw setup --no-skill`                                                        |
| **Hermes Agent**     | [plugins/browserpaw-hermes](plugins/browserpaw-hermes/README.md) | Read-only `browserpaw:browserpaw` skill + unified `browserpaw` CLI tool + `MEDIA:` screenshot output | `npm i -g browserpaw@latest && browserpaw setup --no-skill` + `hermes plugins install GoldenLoaf24h/browserpaw#plugins/browserpaw-hermes`                             |
| **Claude Code**      | [plugins/browserpaw-claude](plugins/browserpaw-claude/README.md) | Read-only base skill + `SessionStart` hook (CLI check + `~/.browserpaw` learned-workflow context)    | `npm i -g browserpaw@latest && browserpaw setup --no-skill` + `claude plugin marketplace add GoldenLoaf24h/browserpaw && claude plugin install browserpaw@browserpaw` |
| **ChatGPT / Codex**  | [plugins/browserpaw](plugins/browserpaw/README.md)               | Portable Agent Plugins v1.0.0 base skill + icons (no hooks)                                          | `npm i -g browserpaw@latest && browserpaw setup --no-skill` + `codex plugin marketplace add GoldenLoaf24h/browserpaw && codex plugin add browserpaw@browserpaw`       |

See [Plugin Compatibility & Spec Boundaries](docs/development/PLUGIN_COMPATIBILITY.md) for why npm auto-installation and hooks differ across host specifications.

## Workflows & CLI

```text
browserpaw status
browserpaw help
browserpaw search "network"
browserpaw task start research --json
browserpaw open https://example.com --task TASK_ID
browserpaw observe --task TASK_ID
browserpaw text --task TASK_ID
browserpaw screenshot --task TASK_ID --out page.png
browserpaw task finish --task TASK_ID
```

Use `browserpaw help data` for history, bookmarks, downloads, storage, and cookies; use `browserpaw help debug` for network capture, console, performance, device emulation, PDF, and CDP. See the full [Command Reference](docs/COMMANDS.md) and [Agent Skill](skills/browserpaw/SKILL.md).

<details>
<summary><strong>Tasks, Recipes, Redaction & Maintenance Details</strong></summary>

- **Task budgets & dual domain guardrails**: Use `task start --max-pages N` (`1..32`, default `8`). `task status` reports `data.task.maxPages` and `data.task.domainPolicy`. Every task command must satisfy both the extension Site Policy and the task domain rules.
- **Heartbeats & local receipts**: Long-running commands print a request-stage heartbeat to `stderr` after 5s (`--progress` starts at 1s; `--quiet` suppresses it) while keeping `stdout` valid JSON under `--json`. Failed, blocked, unknown, and cancelled receipts always include a `resultPath`.
- **Recipes & interactive recording**: Discover trusted bundled read-only recipes via `browserpaw recipe find <query>` or `browserpaw recipe list`, and run them with `browserpaw recipe run ID key=value...`. Capture new workflows with `recipe record`, save/patch candidates with `recipe save` / `recipe patch`, and validate read-only candidates with `recipe validate ID`. See [recording and replay](skills/browserpaw/references/recipe-contract.md#record-check-and-share).
- **Diagnostics & clean uninstall**: Run `browserpaw doctor` to inspect connectivity and `browserpaw doctor --fix` to repair `com.browserpaw.nativehost`. For unpacked fallback builds, verify exact build parity with `browserpaw status --extension-dir DIR --strict-build`. Run `browserpaw uninstall` to remove the managed host registration while preserving `~/.browserpaw` workflows (pass `--purge` to remove local data too, and remove the extension from `chrome://extensions`).

</details>

## Security, Privacy & Documentation

- [Security Policy](SECURITY.md) — supported versions, loopback auth, SSRF/path guards, and vulnerability reporting
- [Privacy Policy](PRIVACY.md) — local-first boundaries, update checks, and Chrome permissions
- [Installation Guide](INSTALL.md) · [Migration Guide](docs/MIGRATION.md) · [Command Reference](docs/COMMANDS.md) · [Troubleshooting](docs/TROUBLESHOOTING.md) · [Plugin Compatibility](docs/development/PLUGIN_COMPATIBILITY.md) · [Release History](docs/releases/README.md)

## License

Open source under [AGPL-3.0-or-later](LICENSE).
