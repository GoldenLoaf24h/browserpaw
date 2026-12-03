# BrowserPaw

[Simplified Chinese](README.zh-CN.md)

BrowserPaw gives any shell-capable AI Agent fast, deterministic command-line control of your everyday desktop Chrome or Chromium profile—reusing your active logins, cookies, and extensions without starting a separate headless browser or bloating Agent context with dozens of MCP schemas.

The Agent reads the BrowserPaw Agent Skill, runs compact `browserpaw` CLI commands over an authenticated local loopback bridge (`com.browserpaw.nativehost`), and receives concise JSON/text receipts or local file paths for screenshots, traces, and exports.

> **Upgrading from v4.x?** BrowserPaw v5.0.0 replaces the v4 MCP server, REPL, and Jev service with the unified `browserpaw` CLI, standard Agent Skill, and v5 client plugins. Read the [Migration Guide](docs/MIGRATION.md) ([Simplified Chinese](docs/MIGRATION.zh-CN.md)), or ask your Agent to read `docs/MIGRATION.md` and migrate your configuration.

## Dual-Track Setup (Recommended: Copy the Prompt to Your AI Agent vs Manual Terminal)

Requires **Node.js 22.6+** and desktop Chrome or Chromium on Windows, macOS, or Linux. Choose one track; both produce the same `5.1.0` extension and Native Host registration.

### Track A: Copy the Prompt to Your AI Agent (Recommended)

Copy this prompt into your AI Agent. It follows the [Agent-led setup guide](skills/browserpaw/references/SETUP-GUIDE.md), leaving you one browser click.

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

The Agent installs the CLI, runs `setup`, and puts the extension path on your clipboard. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and paste the path. After it loads, complete the **Welcome Setup Assistant**; it auto-detects toolbar pinning and offers the optional mainland-China mirror plugin marketplace.

### Track B: Manual Terminal

```sh
npm install -g browserpaw@latest
browserpaw setup
```

Open `chrome://extensions` (or `chromium://extensions`), enable **Developer mode**, click **Load unpacked**, and select the extension directory printed by `setup` (default `~/.browserpaw/extension`, Windows `%USERPROFILE%\.browserpaw\extension`). Verify with `browserpaw status --json`, then pin BrowserPaw and complete the **Welcome Setup Assistant**.

> Use the npm `latest` release for everyday installation. To test the local 5.1.0 candidate, use `npx --yes --package /path/to/browserpaw-5.1.0.tgz browserpaw setup`.

| Install Option                      | Best For                                                                    | Command                                                |
| :---------------------------------- | :-------------------------------------------------------------------------- | :----------------------------------------------------- |
| **Global Skill + npm CLI**          | Everyday use across Codex, Claude Code, Cursor, Windsurf, and DSH           | `npm install -g browserpaw@latest && browserpaw setup` |
| **`npx` / Tarball / Project Skill** | No global install or workspace-scoped Skill (`./.agents/skills/browserpaw`) | `npx browserpaw@latest setup --skill-scope project`    |
| **Native Client Plugin**            | Host-native marketplace/plugin install (read-only base Skill + npm CLI)     | See [Client Plugins](#client-plugins) below            |

- **Setup flags:** `--skill-scope user` (default), `--skill-scope project`, `--skill-dir DIR`, `--no-skill`, and `--browser chromium`.
- See the full multi-path [Installation Guide](INSTALL.md) for human and Agent-assisted onboarding.
- **Upgrades:** When invoked on demand (with no background daemon), `browserpaw` checks npm at most once every 24 hours, verifies SHA-512 integrity and tar extraction guards, installs newer stable CLI versions into `~/.browserpaw/cli-versions/`, and automatically refreshes the staged Native Host, bundled recipes, and managed base Skill (`BROWSERPAW_NO_AUTO_UPDATE=1` / `BROWSERPAW_NO_UPDATE_CHECK=1` to opt out). Compatible `5.x` Chrome MV3 extension updates remain optional and manual in `chrome://extensions`. See the [Upgrade guide](INSTALL.md#upgrade-an-existing-v5-installation).

## Client Plugins

All four official client plugins stay synchronized with the canonical `skills/browserpaw/` base skill and v5 CLI. Read-only base skills live inside each host's plugin directory, while evolving self-learned site workflows live separately under `~/.browserpaw` with zero conflict.

| Client               | Package                                                          | Included Capabilities                                                                                | Install                                                                                                                                                               |
| :------------------- | :--------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DeepSeek Harness** | [plugins/browserpaw-dsh](plugins/browserpaw-dsh/README.md)       | Bundles `browserpaw` npm package + read-only base skill + `~/.browserpaw` learned-workflow table     | `dsh plugin --profile web add dsh-browserpaw` then `dsh plugin --profile web exec browserpaw setup --no-skill`                                                        |
| **Hermes Agent**     | [plugins/browserpaw-hermes](plugins/browserpaw-hermes/README.md) | Read-only `browserpaw:browserpaw` skill + unified `browserpaw` CLI tool + `MEDIA:` screenshot output | `npm i -g browserpaw@latest && browserpaw setup --no-skill` + `hermes plugins install GoldenLoaf24h/browserpaw#plugins/browserpaw-hermes`                             |
| **Claude Code**      | [plugins/browserpaw-claude](plugins/browserpaw-claude/README.md) | Read-only base skill + `SessionStart` hook (CLI check + `~/.browserpaw` learned-workflow context)    | `npm i -g browserpaw@latest && browserpaw setup --no-skill` + `claude plugin marketplace add GoldenLoaf24h/browserpaw && claude plugin install browserpaw@browserpaw` |
| **ChatGPT / Codex**  | [plugins/browserpaw](plugins/browserpaw/README.md)               | Portable Agent Plugins v1.0.0 base skill + icons (no hooks)                                          | `npm i -g browserpaw@latest && browserpaw setup --no-skill` + `codex plugin marketplace add GoldenLoaf24h/browserpaw && codex plugin add browserpaw@browserpaw`       |

See [Plugin Compatibility & Spec Boundaries](docs/development/PLUGIN_COMPATIBILITY.md) for why npm auto-installation and hooks differ across host specifications.

## Run

Use `browserpaw help data` for history, bookmarks, downloads, storage and cookies. Use `browserpaw help debug` for network capture, console, performance, device emulation, PDF and CDP.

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

Replace `TASK_ID` with the returned task ID. To operate on an existing page, run `browserpaw tabs` and select it with `--tab ID`. In scripts, use `browserpaw tabs --json` and read `data.windows`. Read [command reference](docs/COMMANDS.md) and the [Agent Skill](skills/browserpaw/SKILL.md) for refs, frames, recipes, and receipts.

Use `task start --max-pages N` to set a page budget from 1 to 32. The default is 8. `task status` shows the budget and domain policy, as `data.task.maxPages` and `data.task.domainPolicy` in JSON. In the extension's **Options**, you can pause agent control across browser restarts and configure a site allowlist or blocklist. Task commands must satisfy both extension and task domain rules. The popup shows the active settings.

`network list` masks query values and URL credentials. A direct CLI invocation with `--reveal` can display them in the terminal. Saved receipts remain redacted.

Long-running commands print a request-stage heartbeat to `stderr` after five seconds. Add `--progress` to start the heartbeat after one second, or `--quiet` to suppress it; `stdout` remains valid JSON when `--json` is used. Failed, blocked, unknown, and cancelled browser receipts always include a `resultPath` for local inspection.

Self-learned site skills and saved CLI recipes live under `~/.browserpaw` (`skills/`, `recipes/`, and `learned-index.json`). Trusted bundled read-only recipes are discoverable directly via `browserpaw recipe find <query>` or `browserpaw recipe list` (status `bundled`) and auto-validate on first `browserpaw recipe run ID key=value...`. For custom or repaired candidates shown in `browserpaw recipe list --all`, use `browserpaw recipe save FILE` to create a candidate, `browserpaw recipe patch ID --step INDEX -- ARGS...` to repair one step, and `browserpaw recipe validate ID` to verify and activate a read-only candidate. Unvalidated candidates remain outside automatic routing, and successful activation refreshes the installed Skill routing table.

Start `recipe record` on a task to capture a workflow that can include filling, selecting, and clicking. Review the saved candidate and provide its inputs before replay. Interactive candidates run explicitly, and automatic validation activates only read-only candidates. See [recording and replay](skills/browserpaw/references/recipe-contract.md#record-check-and-share).

## Troubleshooting & Maintenance

- **Verify bridge & build match**: Run `browserpaw status --json` and compare `data.extension.buildId` with `browserpaw-build.json` inside Chrome's loaded extension folder. Use `browserpaw status --extension-dir DIR --strict-build` to require a matching build in a specific folder, and `browserpaw doctor` for installation diagnostics.
- **Repair host registration**: Run `browserpaw doctor --fix` to re-register `com.browserpaw.nativehost`. If upgrading from v4, confirm Chrome is not pointing to the retired v4 `com.chromemcp.nativehost` (port `12306`) or an old unpacked extension copy.
- **Uninstall cleanly**: `browserpaw uninstall` removes the managed host registration and extension copy while preserving learned workflows under `~/.browserpaw`; pass `--purge` to remove BrowserPaw data there as well.

## Security, Privacy & Documentation

- [Security Policy](SECURITY.md) — supported versions, loopback auth, SSRF/path guards, and vulnerability reporting
- [Privacy Policy](PRIVACY.md) — local-first boundaries, update checks, and Chrome permissions
- [Installation Guide](INSTALL.md) · [Migration Guide](docs/MIGRATION.md) · [Architecture](docs/ARCHITECTURE.md) · [Troubleshooting](docs/TROUBLESHOOTING.md) · [Plugin Compatibility](docs/development/PLUGIN_COMPATIBILITY.md) · [Release History](docs/releases/README.md)
