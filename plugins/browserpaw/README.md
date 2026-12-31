# BrowserPaw Portable Plugin (ChatGPT / Codex / Agent Plugins v1)

Portable Agent Plugins v1.0.0 package for **ChatGPT**, **Codex**, and Agent Plugins hosts that provide local shell execution alongside Chrome or Chromium.

## Packaging Capabilities & Boundaries

- **Base Skill only (by OpenAI spec)**: OpenAI's universal ChatGPT and Codex Plugin Directory does not auto-install npm runtime dependencies (npm marketplace sources download without lifecycle scripts and without `bin/` `PATH` injection), and public directory listings cannot bundle lifecycle hooks. Keeping this package pure (`plugin.json` + `assets/` icons + canonical `skills/browserpaw/`) satisfies the Agent Plugins v1.0.0 schema and Codex interface requirements.
- **Zero conflict with self-learned workflows**: The read-only base skill lives inside this plugin package, while evolving site skills and CLI recipes live under `~/.browserpaw` and are discovered via `browserpaw recipe find` / `browserpaw recipe run`.

## Optional cursor activity

The universal listing does not contain hooks. For a separate **manual Codex desktop** installation, build `pnpm pack:codex:desktop` from the repository root. Follow the generated plugin README and review the local manifest and hook scripts before trusting them. The desktop variant uses `browserpaw@browserpaw-desktop` to avoid replacing this portable package. Enable only one variant at a time. Do not submit the desktop build to the public directory.

Set `BROWSERPAW_AGENT_PHASES=0` before launching the client to disable these optional activity signals. The browser must already be under recent BrowserPaw control. Status labels are hints, not a trace of the model's reasoning or confirmation of a successful action.

## Installation

> **Quick Start alternative:** The root [README](../../README.md) explains how to install the Chrome Web Store extension plus the global CLI and Skill (`npm install -g browserpaw@latest && browserpaw setup`).

1. Install **[BrowserPaw from the Chrome Web Store](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac)**, then install the CLI and register the Native Messaging host:

   ```sh
   npm install -g browserpaw@latest
   browserpaw setup --no-skill
   ```

   For Chromium or offline setups without Chrome Web Store access, open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `~/.browserpaw/extension`.

2. Add this repository as a Codex plugin marketplace and install the plugin (or pass a local checkout path via `.agents/plugins/marketplace.json` for local development):

   ```sh
   codex plugin marketplace add GoldenLoaf24h/browserpaw
   codex plugin add browserpaw@browserpaw
   ```

   To refresh an existing marketplace checkout later, run `codex plugin marketplace upgrade browserpaw`. Verify the live browser bridge with `browserpaw status`.

## Upgrading from v4

Remove any legacy `[mcp_servers.browserpaw]` or `[mcp_servers.chrome-mcp]` blocks from `~/.codex/config.toml`, install `browserpaw@latest`, run `browserpaw setup --no-skill`, and switch to the v5 Chrome Web Store extension (removing any older unpacked v4 entry). See [docs/MIGRATION.md](../../docs/MIGRATION.md).

Open [the bundled skill](skills/browserpaw/SKILL.md) for the complete Agent workflow.
