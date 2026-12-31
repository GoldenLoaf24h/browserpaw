# BrowserPaw desktop observers

This local, opt-in variant pairs the BrowserPaw skill with five command hooks. Use the portable listing instead if you only need the skill. Enable just one variant to avoid duplicate skill instructions.

1. From the BrowserPaw repository, run `pnpm pack:codex:desktop`. Keep the generated marketplace folder in a stable local location, including its hidden directories.
2. Review `plugins/browserpaw/.codex-plugin/plugin.json`, `hooks/hooks.json` and `hooks/agent-phase.mjs` inside that folder. The hooks require Node and a locally installed BrowserPaw CLI.
3. To opt in, run `codex plugin marketplace add "<absolute marketplace folder>"`, then `codex plugin add browserpaw@browserpaw-desktop`. The separate catalog name keeps the portable cache untouched.
4. Start a fresh client session. Check that `PreToolUse`, `PermissionRequest`, `PostToolUse`, `Stop` and `SessionEnd` appear for the plugin in the client's hook list. Review any trust prompts yourself. Installation does not grant hook trust.

Only simple BrowserPaw commands with an explicit task or tab are eligible. The observer passes a phase and target, not the command, page contents, credentials or model reasoning. A rejected or missing signal never grants permission, changes a tool result or selects a fallback tab. Set `BROWSERPAW_AGENT_PHASES=0` before launching the client to stop these signals. Use `codex plugin remove browserpaw@browserpaw-desktop` to remove this variant.

The desktop build deliberately has no root `plugin.json`. The [Codex 0.147.0 loader](https://github.com/openai/codex/blob/rust-v0.147.0/codex-rs/core-plugins/src/loader.rs#L938-L950) skips hook sources for the portable Agent Plugins format even when the skill is loaded. Do not publish the desktop build to the public plugin directory.
