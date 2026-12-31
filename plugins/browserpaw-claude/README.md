# BrowserPaw for Claude Code

Official BrowserPaw plugin for **Claude Code** (**v5.2.0**). It bundles the read-only canonical BrowserPaw Agent Skill (`skills/browserpaw/`) and a lightweight `SessionStart` hook (`hooks/hooks.json` -> `scripts/session-start.mjs`) that checks local `browserpaw` CLI availability and injects active learned workflows from `~/.browserpaw/learned-index.json` into session context.

## Packaging Capabilities & Boundaries

- **Read-only base skill + dynamic learned routing**: Because Claude Code caches marketplace plugins as read-only version directories, `skills/browserpaw/` stays untouched while self-learned workflows evolve inside `~/.browserpaw`. The `SessionStart` hook bridges the two automatically at session start.
- **No top-level `bin/` directory**: Omitted intentionally so the marketplace remains compatible with `claude.ai` and Cowork organization sync (which reject plugins containing top-level `bin/`).
- **Platform support**: **Claude Code** and **Cowork** run the `SessionStart` hook and can execute the local `browserpaw` CLI (requiring Node.js `>= 22.6.0`, the BrowserPaw CLI, and the Chrome extension). **`claude.ai` Chat** loads the skill instructions only and does not run hooks or the local BrowserPaw CLI.
- **Local behavior and data**: On `SessionStart` (10s timeout), `scripts/session-start.mjs` inspects `PATH`, `CLAUDE_PLUGIN_ROOT`, and `CLAUDE_PLUGIN_DATA` for the `browserpaw` executable and reads `~/.browserpaw/learned-index.json` (up to 1 MiB, symlink-protected) to inject active workflow summaries as session `additionalContext`. The hook makes no outbound network requests and reads no browser cookies, credentials, or session tokens.
- **npm dependency note**: Install the CLI directly via npm using the instructions below.

## Optional cursor activity

The shell command observers are separate from `SessionStart`. Supported, explicitly targeted BrowserPaw commands may show a short reading, action, permission, post-tool or failure state. No stdout, prompt or tool argument text is used as a label. A missed signal does not affect the command.

Set `BROWSERPAW_AGENT_PHASES=0` before launching the client to disable these optional activity signals. The browser must already be under recent BrowserPaw control. Status labels are hints, not a trace of the model's reasoning or confirmation of a successful action.

## Installation

> **Quick Start alternative:** For cross-agent setups, see the root [README](../../README.md) for the global CLI and Skill.

1. Install **[BrowserPaw from the Chrome Web Store](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac)**, then install the CLI and register the Native Messaging host:

   ```sh
   npm install -g browserpaw@latest
   browserpaw setup --no-skill
   ```

   For Chromium or offline setups without Chrome Web Store access, open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `~/.browserpaw/extension`.

2. Add the marketplace and install the plugin in Claude Code:

   ```sh
   claude plugin marketplace add GoldenLoaf24h/browserpaw
   claude plugin install browserpaw@browserpaw
   ```

3. Start a new Claude Code session (or run `/reload-plugins`) and verify with `browserpaw status`.

## Upgrading from v4

Remove any legacy v4 `browserpaw` / `chrome-mcp` entries under `mcpServers` in `~/.claude.json`, install `browserpaw@latest`, run `browserpaw setup --no-skill`, switch to the v5 Chrome Web Store extension (removing any older unpacked v4 entry), and run `claude plugin update browserpaw@browserpaw`. See [docs/MIGRATION.md](../../docs/MIGRATION.md).
