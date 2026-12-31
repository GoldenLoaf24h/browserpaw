# BrowserPaw Bundle for DeepSeek Harness (`dsh-browserpaw`)

DeepSeek Harness (`dsh`) Cordis bundle for **BrowserPaw v5.2.0**. One install brings in both the `browserpaw` npm CLI package (`dependencies.browserpaw`) and the read-only canonical `browserpaw` Agent Skill inside the DeepSeek Harness profile directory.

## Why This Layout Works Cleanly

- **Read-only base skill in DSH**: `skills/browserpaw/` is bundled in this plugin and registered on `ctx.skills` with `source: 'runtime'` and `resourceBase`. The Agent does not need to edit or overwrite the base skill.
- **Local self-learning & workflows in `~/.browserpaw`**: At profile load, the plugin reads `learned-index.json` and includes up to eight compact workflow hints in the skill context. Run `browserpaw recipe find` for the current index, including workflows added after the profile started.
- **Local-first control across Chrome & Microsoft Edge**: Instant pause, host allowlist/blocklist site policy, dedicated tab/window isolation, and zero cloud relay.
- **CLI-first (v5)**: No MCP server, no `@deepseek-ai/dsh-mcp-client` dependency, and no separate tool-schema bloat.

## Optional cursor activity

On hosts exposing `tools/result` and `session/event`, an eligible BrowserPaw shell call can briefly show post-tool activity. Only the same recent session can end its indicator. This observer does not replace or wrap the browser tool, and it never passes shell command text or tool output to the display.

Set `BROWSERPAW_AGENT_PHASES=0` before launching the client to disable these optional activity signals. The browser must already be under recent BrowserPaw control. Status labels are hints, not a trace of the model's reasoning or confirmation of a successful action.

## Installation

> **Quick Start alternative:** For cross-agent setups, see the root [README](../../README.md) for the global CLI and Skill. Use `dsh-browserpaw` for a self-contained DeepSeek Harness profile plugin.

1. Install the bundle into your DeepSeek Harness profile (requires `pnpm` and Node.js `>= 22.6.0`):

   ```sh
   # From npm
   dsh plugin --profile web add dsh-browserpaw

   # Or from a local checkout
   dsh plugin --profile web add /absolute/path/to/plugins/browserpaw-dsh
   ```

2. Initialize the local Native Messaging host and extension directory using the profile's bundled CLI (pass `--no-skill` to keep the base skill exclusively inside DSH):

   ```sh
   # Chrome / Chromium
   dsh plugin --profile web exec browserpaw setup --no-skill

   # Microsoft Edge
   dsh plugin --profile web exec browserpaw setup --browser edge --no-skill
   ```

   Running through `dsh plugin --profile web exec` uses the v5 `browserpaw` binary installed inside the DSH profile instead of any stale global `PATH` binary. The registered skill also prints the exact bundled `node "<path>"` entry point.

3. Install **[BrowserPaw from the Chrome Web Store](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac)** or **[Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo)** and pin it to your toolbar (`browserpaw setup --browser edge` automatically registers the official Edge Add-ons ID). For Chromium or offline setups, open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and select `~/.browserpaw/extension`.

4. Restart the DSH profile so the new bundle activates, then verify with `dsh plugin --profile web exec browserpaw status`.

## Bundle Manifest Declarations

- **`dsh.bundle.patch`** points to `./cordis.patch.yml`, inserting `browserpaw-skill` as a profile bundle layer.
- **`dependencies.browserpaw`** declares `^5.2.0` so DSH installs a compatible CLI alongside the plugin.
- **`engines.dsh`** declares `>=0.2.0-rc.1 <0.3.0-0` (no in-box `@deepseek-ai/*` package is listed in `dependencies`, avoiding duplicate Cordis symbol registration).

## Upgrading from v4 (`dsh-browserpaw` 4.x)

v4's `browserpaw_session` MCP bridge tool and `@deepseek-ai/dsh-mcp-client` integration are retired in v5.0.0. Install the current v5 `dsh-browserpaw` bundle, remove any legacy `127.0.0.1:12306` MCP settings, run `browserpaw setup --no-skill`, and switch to the v5 Chrome Web Store extension (removing any older unpacked v4 entry). See [docs/MIGRATION.md](../../docs/MIGRATION.md).
